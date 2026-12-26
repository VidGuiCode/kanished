package bridge

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/VidGuiCode/kanished/internal/mcp"
)

const (
	// maxResponse is the largest response body the bridge reads (16 MiB).
	maxResponse = 16 << 20
	// maxErrorBody is the most of an error response body the bridge reads.
	maxErrorBody = 64 << 10
	// maxBackoff caps the delay between two attempts.
	maxBackoff = 10 * time.Second
	// headerTimeout is how long the bridge waits for the first byte of an answer, requestTimeout for
	// the whole request with its bodies: a large page or snapshot may need longer on a slow link.
	headerTimeout  = 15 * time.Second
	requestTimeout = 60 * time.Second
	// maxTimeoutRetries is how often a request is repeated after no answer came in time. One repeat
	// settles a write that was stored late without holding the tool for minutes.
	maxTimeoutRetries = 1
)

// errPageTooLarge is the answer of a request whose body is over maxResponse.
var errPageTooLarge = errors.New("the response is too large")

// unsureError wraps the error of a request that may have reached the server and may have been
// stored: no answer came, or an answer that is not the server's own.
type unsureError struct{ err error }

func (e *unsureError) Error() string { return e.err.Error() }
func (e *unsureError) Unwrap() error { return e.err }

// newHTTPClient is the default client of the bridge.
func newHTTPClient() *http.Client {
	c := &http.Client{Timeout: requestTimeout}
	if t, ok := http.DefaultTransport.(*http.Transport); ok {
		t = t.Clone()
		t.ResponseHeaderTimeout = headerTimeout
		c.Transport = t
	}
	return c
}

// noRedirects returns a copy of c that never follows a redirect. A followed redirect could carry the
// bearer to a plain http address, and turns a POST into a GET that answers 200 without storing.
func noRedirects(c *http.Client) *http.Client {
	out := *c
	out.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &out
}

// API is the bridge's client of one room of the Kanished HTTP API (PROTOCOL.md §6.1). The bearer
// travels only in the Authorization header; it never reaches an error or a log line.
type API struct {
	base   string // origin without a trailing slash
	roomID string
	bearer string
	client *http.Client
	opts   Options
}

// errorBody is the JSON error of PROTOCOL.md §10.
type errorBody struct {
	Error *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

// attempt is the outcome of one request.
type attempt struct {
	status  int // 0 for a network error
	err     error
	timeout bool // no complete answer came in time
	unsure  bool // the request may have been carried out although err is set
	cut     bool // a 2xx answer whose body is not complete or not JSON
}

// do sends one request with retries and decodes a 2xx answer into out (when out is not nil).
// A read tool may retry one short 429. Writes return 429 immediately. For network errors, answers
// that did not come in time or complete, and transient 5xx responses, the bridge repeats the same
// request: every request is idempotent, a write by its event id and payload (PROTOCOL.md section
// 4.1). When one of the attempts may have been carried out, the error is an *unsureError.
func (a *API) do(ctx context.Context, method, path string, body any, out any) error {
	var payload []byte
	if body != nil {
		var err error
		if payload, err = json.Marshal(body); err != nil {
			return fmt.Errorf("encode request: %w", err)
		}
	}
	unsure, timeouts := false, 0
	fail := func(err error) error {
		if unsure {
			return &unsureError{err}
		}
		return err
	}
	for n := 0; ; n++ {
		at := a.once(ctx, method, path, payload, out)
		if at.err == nil {
			return nil
		}
		unsure = unsure || at.unsure
		if at.timeout {
			timeouts++
		}
		if n >= a.opts.MaxRetries || timeouts > maxTimeoutRetries || ctx.Err() != nil {
			return fail(at.err)
		}
		if at.status == http.StatusTooManyRequests {
			var ae *mcp.APIError
			if method != http.MethodGet || !errors.As(at.err, &ae) || ae.RetryAfter > 10 || !mcp.TakeReadRetry(ctx) {
				return fail(at.err)
			}
			if err := a.opts.Sleep(ctx, time.Duration(ae.RetryAfter)*time.Second); err != nil {
				return err
			}
			return a.once(ctx, method, path, payload, out).err
		}
		if !retryable(at) {
			return fail(at.err)
		}
		delay := a.backoff(n)
		a.opts.Log.Warn("retrying request", "method", method, "path", withoutQuery(path), "status", at.status, "attempt", n+1)
		if err := a.opts.Sleep(ctx, delay); err != nil {
			return fail(err)
		}
	}
}

// withoutQuery cuts the query string off a path, so it never reaches a log line.
func withoutQuery(path string) string {
	if i := strings.IndexByte(path, '?'); i >= 0 {
		return path[:i]
	}
	return path
}

// retryable reports whether an attempt may be repeated. The caller's own cancelled or expired ctx is
// checked in do, so a timeout here is the client's.
func retryable(at attempt) bool {
	switch at.status {
	case 0, http.StatusInternalServerError, http.StatusBadGateway,
		http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return true
	}
	return at.cut
}

// backoff is an exponential delay with jitter, at most ten seconds.
func (a *API) backoff(n int) time.Duration {
	d := a.opts.BaseDelay << n
	if d <= 0 || d > maxBackoff {
		d = maxBackoff
	}
	if half := uint64(d / 2); half > 0 {
		var b [8]byte
		_, _ = rand.Read(b[:]) // it never fails (crypto/rand)
		d += time.Duration(binary.NativeEndian.Uint64(b[:]) % half)
	}
	return min(d, maxBackoff)
}

// once sends one request.
func (a *API) once(ctx context.Context, method, path string, payload []byte, out any) attempt {
	var rdr io.Reader
	if payload != nil {
		rdr = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, method, a.base+path, rdr)
	if err != nil {
		return attempt{err: fmt.Errorf("build request: %w", err)}
	}
	req.Header.Set("Authorization", "Bearer "+a.bearer)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "kanished-bridge/"+a.opts.Version)
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := a.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return attempt{err: ctx.Err(), unsure: true}
		}
		return attempt{err: fmt.Errorf("%s %s: %w", method, withoutQuery(path), unwrapURLError(err)),
			timeout: isTimeout(err), unsure: !neverSent(err)}
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return readAnswer(ctx, resp, out)
	case resp.StatusCode >= 300 && resp.StatusCode < 400:
		return attempt{status: resp.StatusCode, err: mcp.ErrServerMoved}
	}
	at := attempt{status: resp.StatusCode, err: apiError(resp)}
	// A 5xx that is not the server's JSON comes from a proxy, which cannot know what the server did.
	var ae *mcp.APIError
	at.unsure = resp.StatusCode >= 500 && errors.As(at.err, &ae) && ae.Code == "bad_response"
	return at
}

// readAnswer reads and decodes a 2xx answer. A body that is cut off or is not the expected JSON says
// nothing about the request, so the attempt may be repeated.
func readAnswer(ctx context.Context, resp *http.Response, out any) attempt {
	if out == nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxResponse)) // the status is the answer
		return attempt{status: resp.StatusCode}
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse+1))
	if ctx.Err() != nil {
		return attempt{status: resp.StatusCode, err: ctx.Err(), unsure: true}
	}
	if len(b) > maxResponse {
		return attempt{status: resp.StatusCode, err: errPageTooLarge, unsure: true}
	}
	at := attempt{status: resp.StatusCode, timeout: isTimeout(err)}
	if at.timeout {
		at.err = fmt.Errorf("read the answer: %w", context.DeadlineExceeded)
	} else if err != nil || json.Unmarshal(b, out) != nil {
		at.err = &mcp.APIError{Status: resp.StatusCode, Code: "bad_response", Message: "unexpected response"}
	}
	at.cut = at.err != nil
	at.unsure = at.cut
	return at
}

// isTimeout reports whether err is a timeout of the HTTP client.
func isTimeout(err error) bool {
	var ne net.Error
	return errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout())
}

// neverSent reports whether the connection was never made, so the server cannot have seen the
// request.
func neverSent(err error) bool {
	var oe *net.OpError
	return errors.As(err, &oe) && oe.Op == "dial"
}

// unwrapURLError drops the *url.Error wrapper, whose text repeats the method and the URL.
func unwrapURLError(err error) error {
	if u := errors.Unwrap(err); u != nil {
		return u
	}
	return err
}

// retryAfter parses positive decimal seconds. Keep the integer until after
// the ten-second cutoff so a large header cannot overflow time.Duration.
func retryAfter(resp *http.Response) int {
	n, err := strconv.ParseUint(resp.Header.Get("Retry-After"), 10, strconv.IntSize-1)
	if err != nil || n == 0 {
		return 5
	}
	return int(n)
}

// apiError maps an error answer (PROTOCOL.md §10): 401 → mcp.ErrTokenInvalid, 404 room_not_found
// → mcp.ErrRoomNotFound, a JSON error → *mcp.APIError, anything else → APIError bad_response.
func apiError(resp *http.Response) error {
	if resp.StatusCode == http.StatusTooManyRequests {
		// A proxy can return a plain 429. Do not rely on JSON or echo its body.
		seconds := retryAfter(resp)
		return &mcp.APIError{Status: resp.StatusCode, Code: "rate_limited", RetryAfter: seconds, Message: mcp.RateLimitMessage(seconds)}
	}
	var eb errorBody
	decodeErr := json.NewDecoder(io.LimitReader(resp.Body, maxErrorBody)).Decode(&eb)
	if resp.StatusCode == http.StatusUnauthorized {
		return mcp.ErrTokenInvalid
	}
	if decodeErr != nil || eb.Error == nil || eb.Error.Code == "" {
		return &mcp.APIError{Status: resp.StatusCode, Code: "bad_response", Message: "unexpected response"}
	}
	if resp.StatusCode == http.StatusNotFound && eb.Error.Code == "room_not_found" {
		return mcp.ErrRoomNotFound
	}
	return &mcp.APIError{Status: resp.StatusCode, Code: eb.Error.Code, Message: eb.Error.Message}
}

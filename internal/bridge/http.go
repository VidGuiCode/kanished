package bridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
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
)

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
	status int // 0 for a network error
	err    error
}

// do sends one request with retries and decodes a 2xx answer into out (when out is not nil).
// A read tool may retry one short 429. Writes return 429 immediately. For
// network errors and transient 5xx responses, the bridge keeps its existing
// idempotent retries with the same event id and payload (PROTOCOL.md section 4.1).
func (a *API) do(ctx context.Context, method, path string, body any, out any) error {
	var payload []byte
	if body != nil {
		var err error
		if payload, err = json.Marshal(body); err != nil {
			return fmt.Errorf("encode request: %w", err)
		}
	}
	for n := 0; ; n++ {
		at := a.once(ctx, method, path, payload, out)
		if at.err == nil {
			return nil
		}
		if n >= a.opts.MaxRetries || ctx.Err() != nil {
			return at.err
		}
		if at.status == http.StatusTooManyRequests {
			var ae *mcp.APIError
			if method != http.MethodGet || !errors.As(at.err, &ae) || ae.RetryAfter > 10 || !mcp.TakeReadRetry(ctx) {
				return at.err
			}
			if err := a.opts.Sleep(ctx, time.Duration(ae.RetryAfter)*time.Second); err != nil {
				return err
			}
			return a.once(ctx, method, path, payload, out).err
		}
		if !retryable(at) {
			return at.err
		}
		delay := a.backoff(n)
		a.opts.Log.Warn("retrying request", "method", method, "path", withoutQuery(path), "status", at.status, "attempt", n+1)
		if err := a.opts.Sleep(ctx, delay); err != nil {
			return err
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

// retryable reports whether an attempt may be repeated.
func retryable(at attempt) bool {
	switch at.status {
	case 0:
		return !errors.Is(at.err, context.Canceled) && !errors.Is(at.err, context.DeadlineExceeded)
	case http.StatusInternalServerError, http.StatusBadGateway,
		http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return true
	}
	return false
}

// backoff is an exponential delay with jitter, at most ten seconds.
func (a *API) backoff(n int) time.Duration {
	d := a.opts.BaseDelay << n
	if d <= 0 || d > maxBackoff {
		d = maxBackoff
	}
	if half := int64(d / 2); half > 0 {
		d += time.Duration(rand.Int64N(half))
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
			return attempt{err: ctx.Err()}
		}
		return attempt{err: fmt.Errorf("%s %s: %w", method, withoutQuery(path), unwrapURLError(err))}
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		if out == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxResponse))
			return attempt{status: resp.StatusCode}
		}
		if err := json.NewDecoder(io.LimitReader(resp.Body, maxResponse)).Decode(out); err != nil {
			return attempt{status: resp.StatusCode, err: &mcp.APIError{Status: resp.StatusCode, Code: "bad_response", Message: "unexpected response"}}
		}
		return attempt{status: resp.StatusCode}
	}
	return attempt{status: resp.StatusCode, err: apiError(resp)}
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

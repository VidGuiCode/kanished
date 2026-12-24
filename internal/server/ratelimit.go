package server

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"net/netip"
	"sync"
	"time"

	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/limits"
	"github.com/VidGuiCode/kanished/internal/store"
)

// pruneInterval is how often the per-address limiter drops idle keys.
const pruneInterval = time.Minute

// Static files and health checks are free. Before dispatch, creation of rooms and sealed records use the
// strict address budget (ip), OAuth and metadata a wide one of their own (oauth). Room routes and the other
// routes of sealed records require authentication: failures use the strict budget, accepted credentials have
// separate budgets.
// The two endpoints of the consent page use ip as well: a person's browser calls them.
// /mcp and /oauth/token do the same as the room routes with a strict budget of their own (mcp): web AI apps
// share the addresses of their provider, and a wrong token there must not lock those addresses out of the
// rest. token has the API tokens and the AI connections, with their calls and their sign-ins apart, lists
// the calls of list_boards of a connection.
type rateLimits struct {
	ip, link, address, presence, token, mcp, oauth, lists *limits.Limiter
	trusted                                               []netip.Prefix
	warnMu                                                sync.Mutex
	warnAt                                                time.Time // when the next proxy warning is due
}

// proxyWarnEvery is how often the log repeats that X-Forwarded-For is ignored.
const proxyWarnEvery = time.Hour

// warnDue reports whether the proxy warning is due and, when it is, counts it as logged.
func (l *rateLimits) warnDue(now time.Time) bool {
	l.warnMu.Lock()
	defer l.warnMu.Unlock()
	if now.Before(l.warnAt) {
		return false
	}
	l.warnAt = now.Add(proxyWarnEvery)
	return true
}

// chargedByRoute returns the budget that the middleware charges for a request, nil when it is free. The
// decision is by route only, never by a header (a client could send any header to skip the limit).
// OAuth and metadata are constant work and store nothing, and they come from the addresses that all
// people with the same web AI app share: with the strict budget one person who connects again and again
// would lock the others out. They do not use address, which the links need: any web page can send such
// requests from the browser of a person, and would lock that person out of the boards.
func (l *rateLimits) chargedByRoute(r *http.Request) *limits.Limiter {
	p := r.URL.Path
	switch {
	case r.Method == http.MethodPost && (p == "/api/v1/rooms" || p == "/api/v1/ai-connection" || p == "/api/v1/my-boards"):
		return l.ip
	case p == authorizePath: // a page of the web app
		return nil
	case p == infoPath || p == consentPath:
		return l.ip
	case p == tokenPath && r.Method == http.MethodPost: // handleToken charges it
		return nil
	case isOAuthPath(p):
		return l.oauth
	}
	return nil
}

// clientKey returns the limiter key of the request and logs, at most once per proxyWarnEvery, that
// an X-Forwarded-For header from an untrusted peer was ignored (it names the peer, the proxy's
// address, so the operator knows what to set, and says what happens until then).
func (s *Server) clientKey(r *http.Request) string {
	if r.Header.Get("X-Forwarded-For") != "" {
		peer, err := netip.ParseAddrPort(r.RemoteAddr)
		if (err != nil || !limits.IsTrusted(peer.Addr().Unmap(), s.rl.trusted)) && s.rl.warnDue(s.now()) {
			p := r.RemoteAddr
			if err == nil {
				p = peer.Addr().Unmap().String()
			}
			s.log.Warn("X-Forwarded-For ignored: the peer is not in KANISHED_TRUSTED_PROXIES. "+
				"Until it is, all visitors behind this proxy share one address and its limits.", "peer", p)
		}
	}
	return limits.IPKey(limits.ClientIP(r, s.rl.trusted))
}

// rateLimitIP charges one token per request on the routes of chargedByRoute and answers 429 when
// the client address is over its budget.
func (s *Server) rateLimitIP(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if budget := s.rl.chargedByRoute(r); budget != nil {
			if ok, retry := budget.Allow(s.clientKey(r)); !ok {
				if r.URL.Path == registerPath { // the 429 of tokenPath is in handleToken
					writeOAuthLimited(w, retry)
				} else {
					writeRateLimited(w, retry)
				}
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

// chargeFailedAuth charges the client IP for one failed authentication. When the IP is over
// its budget it writes the 429 response and returns false; the caller then writes nothing.
func (s *Server) chargeFailedAuth(w http.ResponseWriter, r *http.Request) bool {
	return charge(w, s.rl.ip, s.clientKey(r))
}

// writeRateLimited writes 429 rate_limited with Retry-After in whole seconds (PROTOCOL.md §10).
func writeRateLimited(w http.ResponseWriter, retry time.Duration) {
	secs := waitSeconds(retry)
	w.Header().Set("Retry-After", fmt.Sprint(secs))
	httpx.WriteError(w, http.StatusTooManyRequests, "rate_limited", fmt.Sprintf("Too many requests. Try again in %d seconds.", secs))
}

// waitSeconds returns a wait in whole seconds, at least one.
func waitSeconds(retry time.Duration) int {
	return max(1, int(math.Ceil(retry.Seconds())))
}

// pruneLimits drops idle limiter keys every pruneInterval until ctx ends.
func (s *Server) pruneLimits(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			for _, budget := range []*limits.Limiter{s.rl.ip, s.rl.link, s.rl.address, s.rl.presence, s.rl.token, s.rl.mcp, s.rl.oauth, s.rl.lists} {
				budget.Prune()
			}
		}
	}
}

// allowCredential charges authenticated requests, including those with insufficient rights.
// A stream is charged once when opened. Only the matched presence handler gets its own budget.
func (s *Server) allowCredential(w http.ResponseWriter, r *http.Request, roomID string, c store.Credential) bool {
	if c.TokenID != "" {
		return charge(w, s.rl.token, "tok:"+c.TokenID)
	}
	key := "cred:" + roomID + ":" + c.ID
	if r.Pattern == "POST /api/v1/rooms/{id}/presence" {
		return charge(w, s.rl.presence, key)
	}
	// The link charge stands even when the address budget refuses.
	return charge(w, s.rl.link, key) && charge(w, s.rl.address, s.clientKey(r))
}

// charge takes one request from a budget. When it is empty it writes the 429 response and returns
// false.
func charge(w http.ResponseWriter, l *limits.Limiter, key string) bool {
	ok, retry := l.Allow(key)
	if !ok {
		writeRateLimited(w, retry)
	}
	return ok
}

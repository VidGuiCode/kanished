package server

import "net/http"

// hstsValue keeps a browser on https for a year, on every port of this host name. No includeSubDomains and no
// preload: the names below it are not ours to speak for.
const hstsValue = "max-age=31536000"

// securityHeaders sets the strict security headers on every response, including API errors.
// The CSP allows no inline scripts or styles and no other origins; Referrer-Policy is no-referrer
// because room links carry secrets in the URL fragment. Strict-Transport-Security is set only when a
// trusted proxy says that the client came over https, never on a plain local server.
func (s *Server) securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		if s.forwardedHTTPS(r) {
			h.Set("Strict-Transport-Security", hstsValue)
		}
		next.ServeHTTP(w, r)
	})
}

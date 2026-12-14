package limits

import (
	"net/http"
	"net/netip"
	"strings"
)

// maxForwardedEntries caps the X-Forwarded-For entries examined, so a huge header costs little.
const maxForwardedEntries = 20

// ClientIP returns the client address. X-Forwarded-For is used only when the direct peer is in
// trusted; then the rightmost address that is not in trusted is the client. Other headers
// (Forwarded, X-Real-IP, CF-Connecting-IP) are ignored. A peer that does not parse gives the zero
// address.
func ClientIP(r *http.Request, trusted []netip.Prefix) netip.Addr {
	peer := parseAddr(r.RemoteAddr)
	if !IsTrusted(peer, trusted) {
		return peer
	}
	var entries []string
	for _, v := range r.Header.Values("X-Forwarded-For") {
		for _, e := range strings.Split(v, ",") {
			entries = append(entries, strings.TrimSpace(e))
		}
	}
	if len(entries) > maxForwardedEntries {
		entries = entries[len(entries)-maxForwardedEntries:]
	}
	last := peer
	for i := len(entries) - 1; i >= 0; i-- {
		a := parseAddr(entries[i])
		if !a.IsValid() {
			return last
		}
		if !IsTrusted(a, trusted) {
			return a
		}
		last = a
	}
	return last
}

// parseAddr parses "ip", "ip:port" or "[ipv6]:port" and unmaps IPv4-mapped IPv6; anything else
// gives the zero address.
func parseAddr(s string) netip.Addr {
	if a, err := netip.ParseAddr(s); err == nil {
		return a.Unmap()
	}
	if ap, err := netip.ParseAddrPort(s); err == nil {
		return ap.Addr().Unmap()
	}
	return netip.Addr{}
}

// IsTrusted reports whether a is inside one of the trusted prefixes. The zero address is never
// trusted.
func IsTrusted(a netip.Addr, trusted []netip.Prefix) bool {
	if !a.IsValid() {
		return false
	}
	for _, p := range trusted {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

// IPKey is the limiter key of an address: the full address for IPv4, the /64 prefix for IPv6,
// and "invalid" for the zero address (all broken peers share one bucket).
func IPKey(a netip.Addr) string {
	switch {
	case !a.IsValid():
		return "invalid"
	case a.Is4():
		return a.String()
	default:
		return netip.PrefixFrom(a.WithZone(""), 64).Masked().String()
	}
}

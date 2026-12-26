// Package config loads Kanished's configuration from environment variables, applies the
// documented defaults and validates every value. Load takes a getenv function so tests can pass
// a map lookup; main passes os.Getenv.
package config

import (
	"cmp"
	"fmt"
	"log/slog"
	"math"
	"net"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// RateLimit is a simple rate limit: N events per Per duration.
type RateLimit struct {
	N   int
	Per time.Duration
}

// String returns the rate in the same format Load accepts, e.g. "60/min".
func (r RateLimit) String() string {
	unit := r.Per.String()
	switch r.Per {
	case time.Second:
		unit = "sec"
	case time.Minute:
		unit = "min"
	case time.Hour:
		unit = "hour"
	}
	return fmt.Sprintf("%d/%s", r.N, unit)
}

// Config holds every server setting. CreatePassword is the only secret field; it is never
// logged and never included in an error message.
type Config struct {
	Addr               string
	DataDir            string
	LogLevel           string
	PublicURL          string // origin people open, without a trailing slash; empty: from the request
	MetricsAddr        string // address of the metrics; empty: off
	TrustedProxies     []netip.Prefix
	MaxRooms           int
	RoomsPerIPPerDay   int
	MaxRoomSize        int64
	MaxTotalStorage    int64
	MaxCardsPerRoom    int
	MaxColumnsPerBoard int
	MaxTokensPerRoom   int
	MaxRecords         int // sealed records of each kind
	UnusedRoomTTL      time.Duration
	RateLimit          RateLimit
	RateLimitToken     RateLimit
	RateLimitLink      RateLimit
	RateLimitAddress   RateLimit
	RateLimitPresence  RateLimit
	CreatePassword     string
}

// maxCreatePasswordBytes is the longest accepted KANISHED_CREATE_PASSWORD (UTF-8 bytes); the
// server's request check uses the same limit (FR-LIMIT-05).
const maxCreatePasswordBytes = 256

// The smallest limits with which a new board works. A lower one would refuse a board that was just made and
// leave a room behind that nobody can use (TestSmallestLimits in internal/server).
const (
	// MinRoomSize: a new room with its first events needs 48 KB. The rest is for about a hundred small changes.
	MinRoomSize = 128 << 10
	// MinTotalStorage: a new room needs 170 KB with instance.db. But the WAL file beside an open room grows to
	// 4 MB, however little the room holds, before SQLite uses it again.
	MinTotalStorage = 8 << 20
	// MinLinkRequests: a new board needs 3 requests to open it and 2 for its first events. With fewer than 3 it could
	// never be opened, because every try begins with the first one.
	MinLinkRequests = 5
	// MinColumnsPerBoard is the number of columns of a new board.
	MinColumnsPerBoard = 3
)

// Default returns the Config with every documented default applied and nothing read from the
// environment.
func Default() Config {
	return Config{
		Addr:               ":8080",
		DataDir:            "/data",
		LogLevel:           "info",
		TrustedProxies:     nil,
		MaxRooms:           500,
		RoomsPerIPPerDay:   10,
		MaxRoomSize:        50 * 1024 * 1024,
		MaxTotalStorage:    5 * 1024 * 1024 * 1024,
		MaxCardsPerRoom:    1000,
		MaxColumnsPerBoard: 20,
		MaxTokensPerRoom:   20,
		MaxRecords:         1000,
		UnusedRoomTTL:      24 * time.Hour,
		RateLimit:          RateLimit{N: 60, Per: time.Minute},
		RateLimitToken:     RateLimit{N: 300, Per: time.Minute},
		RateLimitLink:      RateLimit{N: 600, Per: time.Minute},
		RateLimitAddress:   RateLimit{N: 600, Per: time.Minute},
		RateLimitPresence:  RateLimit{N: 120, Per: time.Minute},
		CreatePassword:     "",
	}
}

// Load reads the environment through getenv (os.Getenv in main, a map lookup in tests), starting
// from Default. Every invalid value returns an error naming the variable; the value of
// KANISHED_CREATE_PASSWORD never appears in an error.
func Load(getenv func(string) string) (Config, error) {
	cfg := Default()
	get := func(name string) (string, bool) {
		v := getenv(name)
		return v, v != ""
	}

	if v, ok := get("KANISHED_ADDR"); ok {
		cfg.Addr = v
	}
	if v, ok := get("KANISHED_DATA_DIR"); ok {
		cfg.DataDir = v
	}
	if v, ok := get("KANISHED_LOG_LEVEL"); ok {
		switch strings.ToLower(v) {
		case "debug", "info", "warn", "error":
			cfg.LogLevel = strings.ToLower(v)
		default:
			return Config{}, fmt.Errorf("KANISHED_LOG_LEVEL: must be one of debug, info, warn, error, got %q", v)
		}
	}
	if v, ok := get("KANISHED_PUBLIC_URL"); ok {
		origin, err := parseOrigin("KANISHED_PUBLIC_URL", v)
		if err != nil {
			return Config{}, err
		}
		cfg.PublicURL = origin
	}
	if v, ok := get("KANISHED_METRICS_ADDR"); ok {
		if err := checkMetricsAddr("KANISHED_METRICS_ADDR", v, cfg.Addr); err != nil {
			return Config{}, err
		}
		cfg.MetricsAddr = v
	}
	if v, ok := get("KANISHED_TRUSTED_PROXIES"); ok {
		prefixes, err := parsePrefixes("KANISHED_TRUSTED_PROXIES", v)
		if err != nil {
			return Config{}, err
		}
		cfg.TrustedProxies = prefixes
	}
	if v, ok := get("KANISHED_MAX_ROOMS"); ok {
		n, err := parseInt("KANISHED_MAX_ROOMS", v)
		if err != nil {
			return Config{}, err
		}
		cfg.MaxRooms = n
	}
	if v, ok := get("KANISHED_ROOMS_PER_IP_PER_DAY"); ok {
		n, err := parseInt("KANISHED_ROOMS_PER_IP_PER_DAY", v)
		if err != nil {
			return Config{}, err
		}
		cfg.RoomsPerIPPerDay = n
	}
	if v, ok := get("KANISHED_MAX_ROOM_SIZE"); ok {
		n, err := parseSizeFrom("KANISHED_MAX_ROOM_SIZE", v, MinRoomSize)
		if err != nil {
			return Config{}, err
		}
		cfg.MaxRoomSize = n
	}
	if v, ok := get("KANISHED_MAX_TOTAL_STORAGE"); ok {
		n, err := parseSizeFrom("KANISHED_MAX_TOTAL_STORAGE", v, MinTotalStorage)
		if err != nil {
			return Config{}, err
		}
		cfg.MaxTotalStorage = n
	}
	if v, ok := get("KANISHED_MAX_CARDS_PER_ROOM"); ok {
		n, err := parseInt("KANISHED_MAX_CARDS_PER_ROOM", v)
		if err != nil {
			return Config{}, err
		}
		cfg.MaxCardsPerRoom = n
	}
	if v, ok := get("KANISHED_MAX_COLUMNS_PER_BOARD"); ok {
		n, err := parseInt("KANISHED_MAX_COLUMNS_PER_BOARD", v)
		if err != nil {
			return Config{}, err
		}
		if n < MinColumnsPerBoard {
			return Config{}, fmt.Errorf("KANISHED_MAX_COLUMNS_PER_BOARD: must be at least %d, because a new board has so many columns, got %q", MinColumnsPerBoard, v)
		}
		cfg.MaxColumnsPerBoard = n
	}
	if v, ok := get("KANISHED_MAX_TOKENS_PER_ROOM"); ok {
		n, err := parseInt("KANISHED_MAX_TOKENS_PER_ROOM", v)
		if err != nil {
			return Config{}, err
		}
		cfg.MaxTokensPerRoom = n
	}
	if v, ok := get("KANISHED_MAX_RECORDS"); ok {
		n, err := parseInt("KANISHED_MAX_RECORDS", v)
		if err != nil {
			return Config{}, err
		}
		cfg.MaxRecords = n
	}
	if v, ok := get("KANISHED_UNUSED_ROOM_TTL"); ok {
		d, err := parseDuration("KANISHED_UNUSED_ROOM_TTL", v)
		if err != nil {
			return Config{}, err
		}
		cfg.UnusedRoomTTL = d
	}
	if v, ok := get("KANISHED_RATE_LIMIT"); ok {
		r, err := parseRate("KANISHED_RATE_LIMIT", v)
		if err != nil {
			return Config{}, err
		}
		cfg.RateLimit = r
	}
	if v, ok := get("KANISHED_RATE_LIMIT_TOKEN"); ok {
		r, err := parseRate("KANISHED_RATE_LIMIT_TOKEN", v)
		if err != nil {
			return Config{}, err
		}
		cfg.RateLimitToken = r
	}
	if v, ok := get("KANISHED_RATE_LIMIT_LINK"); ok {
		r, err := parseLinkRate("KANISHED_RATE_LIMIT_LINK", v)
		if err != nil {
			return Config{}, err
		}
		cfg.RateLimitLink = r
	}
	if v, ok := get("KANISHED_RATE_LIMIT_ADDRESS"); ok {
		r, err := parseLinkRate("KANISHED_RATE_LIMIT_ADDRESS", v)
		if err != nil {
			return Config{}, err
		}
		cfg.RateLimitAddress = r
	}
	if v, ok := get("KANISHED_RATE_LIMIT_PRESENCE"); ok {
		r, err := parseRate("KANISHED_RATE_LIMIT_PRESENCE", v)
		if err != nil {
			return Config{}, err
		}
		cfg.RateLimitPresence = r
	}
	if v, ok := get("KANISHED_CREATE_PASSWORD"); ok {
		// The value never appears in the error (FR-OPS-04).
		if len(v) > maxCreatePasswordBytes {
			return Config{}, fmt.Errorf("KANISHED_CREATE_PASSWORD: must be at most %d bytes", maxCreatePasswordBytes)
		}
		cfg.CreatePassword = v
	}
	return cfg, nil
}

// LogValue returns the config as a slog group for the startup log. CreatePassword is replaced by
// "set" or "unset" so the secret can never reach a log line.
func (c Config) LogValue() slog.Value {
	proxies := make([]string, 0, len(c.TrustedProxies))
	for _, p := range c.TrustedProxies {
		proxies = append(proxies, p.String())
	}
	password := "unset"
	if c.CreatePassword != "" {
		password = "set"
	}
	return slog.GroupValue(
		slog.String("addr", c.Addr),
		slog.String("data_dir", c.DataDir),
		slog.String("log_level", c.LogLevel),
		slog.String("public_url", c.PublicURL),
		slog.String("metrics_addr", cmp.Or(c.MetricsAddr, "off")),
		slog.Any("trusted_proxies", proxies),
		slog.Int("max_rooms", c.MaxRooms),
		slog.Int("rooms_per_ip_per_day", c.RoomsPerIPPerDay),
		slog.Int64("max_room_size", c.MaxRoomSize),
		slog.Int64("max_total_storage", c.MaxTotalStorage),
		slog.Int("max_cards_per_room", c.MaxCardsPerRoom),
		slog.Int("max_columns_per_board", c.MaxColumnsPerBoard),
		slog.Int("max_tokens_per_room", c.MaxTokensPerRoom),
		slog.Int("max_records", c.MaxRecords),
		slog.Duration("unused_room_ttl", c.UnusedRoomTTL),
		slog.String("rate_limit", c.RateLimit.String()),
		slog.String("rate_limit_token", c.RateLimitToken.String()),
		slog.String("rate_limit_link", c.RateLimitLink.String()),
		slog.String("rate_limit_address", c.RateLimitAddress.String()),
		slog.String("rate_limit_presence", c.RateLimitPresence.String()),
		slog.String("create_password", password),
	)
}

// checkMetricsAddr checks the listen address of the metrics, which must not have the port of addr: the
// metrics are never on the public one.
func checkMetricsAddr(name, v, addr string) error {
	port := func(hostport string) uint64 { // 0: it has none
		_, p, err := net.SplitHostPort(hostport)
		if err != nil {
			return 0
		}
		n, err := strconv.ParseUint(p, 10, 16)
		if err != nil {
			return 0
		}
		return n
	}
	switch n := port(v); n {
	case 0:
		return fmt.Errorf("%s: must be host:port like \"127.0.0.1:9090\", got %q", name, v)
	case port(addr):
		return fmt.Errorf("%s: must have another port than KANISHED_ADDR (%s), got %q", name, addr, v)
	}
	return nil
}

// parseInt parses a whole number >= 1.
func parseInt(name, v string) (int, error) {
	n, err := strconv.Atoi(v)
	if err != nil || n < 1 {
		return 0, fmt.Errorf("%s: must be a whole number ≥ 1, got %q", name, v)
	}
	return n, nil
}

var sizeRe = regexp.MustCompile(`(?i)^([0-9]+)(B|KB|MB|GB)$`)

// parseSize parses a byte size with a B, KB, MB or GB suffix (1024-based, case-insensitive).
// A bare number is bytes.
func parseSize(name, v string) (int64, error) {
	m := sizeRe.FindStringSubmatch(strings.TrimSpace(v))
	if m == nil {
		if n, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64); err == nil && n >= 1 {
			return n, nil
		}
		return 0, fmt.Errorf("%s: must be a size like \"50MB\" or \"1GB\", got %q", name, v)
	}
	n, err := strconv.ParseInt(m[1], 10, 64)
	if err != nil {
		return 0, fmt.Errorf("%s: size out of range, got %q", name, v)
	}
	var mult int64 = 1
	switch strings.ToUpper(m[2]) {
	case "KB":
		mult = 1024
	case "MB":
		mult = 1024 * 1024
	case "GB":
		mult = 1024 * 1024 * 1024
	}
	if n < 1 || n > math.MaxInt64/mult {
		return 0, fmt.Errorf("%s: must be a size like \"50MB\" or \"1GB\", got %q", name, v)
	}
	return n * mult, nil
}

// parseSizeFrom is parseSize for a limit that a new board must fit into.
func parseSizeFrom(name, v string, least int64) (int64, error) {
	n, err := parseSize(name, v)
	if err == nil && n < least {
		return 0, fmt.Errorf("%s: must be at least %s, because a new board needs that much, got %q",
			name, strings.ReplaceAll(FormatSize(least), " ", ""), v)
	}
	return n, err
}

// FormatSize writes a size without rounding, in the largest unit that needs at most two decimal places:
// "50 MB", "1.5 GB", "1100 KB", "100001 bytes".
func FormatSize(bytes int64) string {
	for _, u := range []struct {
		size int64
		name string
	}{{1 << 30, "GB"}, {1 << 20, "MB"}, {1 << 10, "KB"}} {
		if bytes >= u.size && bytes%(u.size/4) == 0 { // quarters are all that binary units have with two decimals
			return strconv.FormatFloat(float64(bytes/(u.size/4))/4, 'f', -1, 64) + " " + u.name
		}
	}
	return strconv.FormatInt(bytes, 10) + " bytes"
}

var rateRe = regexp.MustCompile(`(?i)^([0-9]+)/(sec|min|hour)$`)

// parseRate parses a rate like "60/min", "30/sec" or "2/hour".
func parseRate(name, v string) (RateLimit, error) {
	m := rateRe.FindStringSubmatch(strings.TrimSpace(v))
	if m == nil {
		return RateLimit{}, fmt.Errorf("%s: must be a rate like \"60/min\", \"30/sec\" or \"2/hour\", got %q", name, v)
	}
	n, err := strconv.Atoi(m[1])
	if err != nil || n < 1 {
		return RateLimit{}, fmt.Errorf("%s: must be a rate like \"60/min\", got %q", name, v)
	}
	var per time.Duration
	switch strings.ToLower(m[2]) {
	case "sec":
		per = time.Second
	case "min":
		per = time.Minute
	case "hour":
		per = time.Hour
	}
	return RateLimit{N: n, Per: per}, nil
}

// parseLinkRate is parseRate for a limit that counts the requests of a new board.
func parseLinkRate(name, v string) (RateLimit, error) {
	r, err := parseRate(name, v)
	if err == nil && r.N < MinLinkRequests {
		return RateLimit{}, fmt.Errorf("%s: must allow at least %d requests, like \"%d/min\", because a new board needs so many, got %q",
			name, MinLinkRequests, MinLinkRequests, v)
	}
	return r, err
}

// parseDuration parses a positive Go duration like "24h" or "30m".
func parseDuration(name, v string) (time.Duration, error) {
	d, err := time.ParseDuration(strings.TrimSpace(v))
	if err != nil || d <= 0 {
		return 0, fmt.Errorf("%s: must be a positive duration like \"24h\", got %q", name, v)
	}
	return d, nil
}

// originRe matches an http or https address with a host name, an IPv4 address or an IPv6 address in
// brackets, an optional port and nothing behind it but one slash.
var originRe = regexp.MustCompile(`(?i)^(https?)://([a-z0-9](?:[a-z0-9_.-]*[a-z0-9])?|\[[0-9a-f:.]+\])(?::([0-9]{1,5}))?/?$`)

// parseOrigin parses the public address of the server. The result is written as browsers write an
// origin, because clients compare it as text: lower case, without the default port and without a slash
// at the end.
func parseOrigin(name, v string) (string, error) {
	m := originRe.FindStringSubmatch(v)
	ok := m != nil
	if ok && m[3] != "" {
		n, err := strconv.Atoi(m[3])
		ok = err == nil && n >= 1 && n <= 65535
	}
	if ok && m[2][0] == '[' {
		_, err := netip.ParseAddr(strings.Trim(m[2], "[]"))
		ok = err == nil
	}
	if !ok {
		if strings.Contains(v, "@") { // it can hold a password
			return "", fmt.Errorf("%s: must be an origin like https://board.example.com, without a user name", name)
		}
		return "", fmt.Errorf("%s: must be an origin like https://board.example.com, got %q", name, v)
	}
	scheme, host, port := strings.ToLower(m[1]), strings.ToLower(m[2]), m[3]
	if port == "" || scheme == "https" && port == "443" || scheme == "http" && port == "80" {
		return scheme + "://" + host, nil
	}
	return scheme + "://" + host + ":" + port, nil
}

// parsePrefixes parses a comma-separated list of CIDRs or plain IPs into netip prefixes. An
// IPv4-mapped entry (::ffff:172.18.0.1) becomes the IPv4 one: client addresses are compared in
// that form.
func parsePrefixes(name, v string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, part := range strings.Split(v, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if strings.Contains(part, "/") {
			p, err := netip.ParsePrefix(part)
			if err != nil {
				return nil, fmt.Errorf("%s: invalid CIDR %q", name, part)
			}
			if p.Addr().Is4In6() {
				if p.Bits() < 96 {
					return nil, fmt.Errorf("%s: write the IPv4 form of %q", name, part)
				}
				p = netip.PrefixFrom(p.Addr().Unmap(), p.Bits()-96)
			}
			out = append(out, p)
			continue
		}
		addr, err := netip.ParseAddr(part)
		if err != nil {
			return nil, fmt.Errorf("%s: invalid CIDR or IP %q", name, part)
		}
		addr = addr.Unmap()
		out = append(out, netip.PrefixFrom(addr, addr.BitLen()))
	}
	return out, nil
}

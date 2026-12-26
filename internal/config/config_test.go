package config

import (
	"fmt"
	"math"
	"strings"
	"testing"
	"time"
)

// envMap returns a getenv function backed by a map; missing keys behave as unset.
func envMap(m map[string]string) func(string) string {
	return func(key string) string { return m[key] }
}

func TestLoadDefaults(t *testing.T) {
	cfg, err := Load(envMap(map[string]string{}))
	if err != nil {
		t.Fatalf("Load with empty env: %v", err)
	}
	want := Default()
	if cfg.Addr != want.Addr || cfg.DataDir != want.DataDir || cfg.LogLevel != want.LogLevel ||
		cfg.MaxRooms != want.MaxRooms || cfg.RoomsPerIPPerDay != want.RoomsPerIPPerDay ||
		cfg.MaxRoomSize != want.MaxRoomSize || cfg.MaxTotalStorage != want.MaxTotalStorage ||
		cfg.MaxCardsPerRoom != want.MaxCardsPerRoom || cfg.MaxColumnsPerBoard != want.MaxColumnsPerBoard ||
		cfg.MaxTokensPerRoom != want.MaxTokensPerRoom || cfg.MaxRecords != want.MaxRecords || cfg.UnusedRoomTTL != want.UnusedRoomTTL ||
		cfg.RateLimit != want.RateLimit || cfg.RateLimitToken != want.RateLimitToken ||
		cfg.CreatePassword != want.CreatePassword || len(cfg.TrustedProxies) != 0 {
		t.Fatalf("defaults mismatch:\n got %+v\nwant %+v", cfg, want)
	}
	if cfg.MaxRoomSize != 50*1024*1024 {
		t.Errorf("MaxRoomSize = %d, want %d", cfg.MaxRoomSize, 50*1024*1024)
	}
	if cfg.MaxTotalStorage != 5*1024*1024*1024 {
		t.Errorf("MaxTotalStorage = %d, want %d", cfg.MaxTotalStorage, 5*1024*1024*1024)
	}
	if cfg.UnusedRoomTTL != 24*time.Hour {
		t.Errorf("UnusedRoomTTL = %v, want 24h", cfg.UnusedRoomTTL)
	}
	if cfg.RateLimit != (RateLimit{N: 60, Per: time.Minute}) {
		t.Errorf("RateLimit = %+v, want 60/min", cfg.RateLimit)
	}
	if cfg.RateLimitToken != (RateLimit{N: 300, Per: time.Minute}) {
		t.Errorf("RateLimitToken = %+v, want 300/min", cfg.RateLimitToken)
	}
}

func TestLoadMaxRecords(t *testing.T) {
	if n := Default().MaxRecords; n != 1000 {
		t.Errorf("default = %d, want 1000", n)
	}
	cfg, err := Load(envMap(map[string]string{"KANISHED_MAX_RECORDS": "25"}))
	if err != nil || cfg.MaxRecords != 25 {
		t.Fatalf("MaxRecords = %d, %v; want 25", cfg.MaxRecords, err)
	}
	if got := cfg.LogValue().String(); !strings.Contains(got, "max_records=25") {
		t.Errorf("LogValue = %q, want max_records=25 in it", got)
	}
}

func TestPublicURL(t *testing.T) {
	valid := map[string]string{
		"":                               "",
		"https://h":                      "https://h",
		"https://h/":                     "https://h",
		"http://h:8080":                  "http://h:8080",
		"HTTPS://Board.Example.com:443/": "https://board.example.com",
		"http://localhost:80":            "http://localhost",
		"https://h:80":                   "https://h:80",
		"http://192.0.2.1:8080":          "http://192.0.2.1:8080",
		"http://[2001:DB8::1]:8080":      "http://[2001:db8::1]:8080",
	}
	for in, want := range valid {
		cfg, err := Load(envMap(map[string]string{"KANISHED_PUBLIC_URL": in}))
		if err != nil || cfg.PublicURL != want {
			t.Errorf("%q: PublicURL = %q, %v; want %q", in, cfg.PublicURL, err, want)
		}
		if got := cfg.LogValue().String(); !strings.Contains(got, "public_url="+want) {
			t.Errorf("%q: LogValue = %q, want the address in it", in, got)
		}
	}
	for _, in := range []string{
		"h.example.com", "ftp://h", "https://h/x", "https://h//", "https://h?q", "https://h/?", "https://h#f", "https://h/#",
		"https://", "https:///", "https://:443", "https://h:", "https://h:0", "https://h:65536", "https://h:x",
		"https://[::1", "https://[1:2]", "https://::1", "https:h", " https://h", "https://h\n", `https://h"x`, "https://a b",
	} {
		_, err := Load(envMap(map[string]string{"KANISHED_PUBLIC_URL": in}))
		if want := fmt.Sprintf("KANISHED_PUBLIC_URL: must be an origin like https://board.example.com, got %q", in); err == nil || err.Error() != want {
			t.Errorf("%q: error = %v, want %s", in, err, want)
		}
	}
	_, err := Load(envMap(map[string]string{"KANISHED_PUBLIC_URL": "https://ana:hunter2@h"}))
	if err == nil || !strings.Contains(err.Error(), "KANISHED_PUBLIC_URL") || strings.Contains(err.Error(), "hunter2") {
		t.Errorf("address with a password: error = %v, want one without the password", err)
	}
}

func TestLoadSizes(t *testing.T) {
	cases := []struct {
		in   string
		want int64
	}{
		{"50MB", 50 * 1024 * 1024},
		{"512kb", 512 * 1024},
		{"1GB", 1024 * 1024 * 1024},
		{"200000B", 200_000},
		{"200000b", 200_000},
		{"2gb", 2 * 1024 * 1024 * 1024},
		{"131072", 128 * 1024}, // the smallest one
		{"9223372036854775807B", math.MaxInt64},
	}
	for _, c := range cases {
		t.Run(c.in, func(t *testing.T) {
			cfg, err := Load(envMap(map[string]string{"KANISHED_MAX_ROOM_SIZE": c.in}))
			if err != nil {
				t.Fatalf("Load(%q): %v", c.in, err)
			}
			if cfg.MaxRoomSize != c.want {
				t.Errorf("MaxRoomSize = %d, want %d", cfg.MaxRoomSize, c.want)
			}
		})
	}
}

// TestLoadTooSmall: a limit into which no new board fits is refused, and the message names the smallest value.
func TestLoadTooSmall(t *testing.T) {
	const size = `: must be at least %s, because a new board needs that much, got %q`
	const rate = `: must allow at least 5 requests, like "5/min", because a new board needs so many, got %[2]q`
	for _, c := range []struct{ name, format, least, below string }{
		{"KANISHED_MAX_ROOM_SIZE", size, "128KB", "131071"},
		{"KANISHED_MAX_ROOM_SIZE", size, "128KB", "32KB"},
		{"KANISHED_MAX_TOTAL_STORAGE", size, "8MB", "8388607B"},
		{"KANISHED_RATE_LIMIT_LINK", rate, "5/min", "4/min"},
		{"KANISHED_RATE_LIMIT_ADDRESS", rate, "5/hour", "4/sec"},
		{"KANISHED_MAX_COLUMNS_PER_BOARD", `: must be at least %s, because a new board has so many columns, got %q`, "3", "2"},
	} {
		if _, err := Load(envMap(map[string]string{c.name: c.least})); err != nil {
			t.Errorf("%s=%s: %v", c.name, c.least, err)
		}
		_, err := Load(envMap(map[string]string{c.name: c.below}))
		if want := c.name + fmt.Sprintf(c.format, c.least, c.below); err == nil || err.Error() != want {
			t.Errorf("%s=%s: %v, want %s", c.name, c.below, err, want)
		}
	}
}

func TestFormatSize(t *testing.T) {
	for in, want := range map[int64]string{
		32 << 10:              "32 KB",
		1536 << 10:            "1.5 MB",
		5 << 18:               "1.25 MB",
		1100 << 10:            "1100 KB",
		50 << 20:              "50 MB",
		1000 << 20:            "1000 MB",
		5 << 30:               "5 GB",
		1<<20 - 1:             "1048575 bytes",
		100_001:               "100001 bytes",
		512:                   "512 bytes",
		1<<30 + 1:             "1073741825 bytes",
		math.MaxInt64:         "9223372036854775807 bytes",
		math.MaxInt64 &^ 1023: "9007199254740991 KB",
	} {
		if got := FormatSize(in); got != want {
			t.Errorf("%d: %q, want %q", in, got, want)
		}
	}
}

func TestLoadRates(t *testing.T) {
	cases := []struct {
		in   string
		want RateLimit
	}{
		{"60/min", RateLimit{N: 60, Per: time.Minute}},
		{"30/sec", RateLimit{N: 30, Per: time.Second}},
		{"2/hour", RateLimit{N: 2, Per: time.Hour}},
		{"300/MIN", RateLimit{N: 300, Per: time.Minute}},
	}
	for _, c := range cases {
		t.Run(c.in, func(t *testing.T) {
			cfg, err := Load(envMap(map[string]string{"KANISHED_RATE_LIMIT": c.in}))
			if err != nil {
				t.Fatalf("Load(%q): %v", c.in, err)
			}
			if cfg.RateLimit != c.want {
				t.Errorf("RateLimit = %+v, want %+v", cfg.RateLimit, c.want)
			}
			if got := cfg.RateLimit.String(); !strings.EqualFold(got, c.in) {
				t.Errorf("RateLimit.String() = %q, want %q", got, c.in)
			}
		})
	}
}

func TestLoadInvalid(t *testing.T) {
	cases := []struct {
		name string
		env  map[string]string
	}{
		{"invalid int", map[string]string{"KANISHED_MAX_ROOMS": "abc"}},
		{"zero int", map[string]string{"KANISHED_MAX_ROOMS": "0"}},
		{"negative int", map[string]string{"KANISHED_MAX_CARDS_PER_ROOM": "-3"}},
		{"zero records", map[string]string{"KANISHED_MAX_RECORDS": "0"}},
		{"invalid size", map[string]string{"KANISHED_MAX_ROOM_SIZE": "lots"}},
		{"zero size", map[string]string{"KANISHED_MAX_TOTAL_STORAGE": "0MB"}},
		{"size overflows int64", map[string]string{"KANISHED_MAX_ROOM_SIZE": "21474836480GB"}},
		{"bare number out of range", map[string]string{"KANISHED_MAX_TOTAL_STORAGE": "18446744073709551615B"}},
		{"invalid rate", map[string]string{"KANISHED_RATE_LIMIT": "fast"}},
		{"invalid rate unit", map[string]string{"KANISHED_RATE_LIMIT_TOKEN": "10/day"}},
		{"rate overflows int", map[string]string{"KANISHED_RATE_LIMIT": "99999999999999999999/min"}},
		{"invalid duration", map[string]string{"KANISHED_UNUSED_ROOM_TTL": "forever"}},
		{"zero duration", map[string]string{"KANISHED_UNUSED_ROOM_TTL": "0s"}},
		{"invalid CIDR", map[string]string{"KANISHED_TRUSTED_PROXIES": "10.0.0.0/99"}},
		{"invalid IP", map[string]string{"KANISHED_TRUSTED_PROXIES": "not-an-ip"}},
		{"mapped CIDR shorter than /96", map[string]string{"KANISHED_TRUSTED_PROXIES": "::ffff:0.0.0.0/90"}},
		{"invalid link rate", map[string]string{"KANISHED_RATE_LIMIT_LINK": "0/min"}},
		{"invalid log level", map[string]string{"KANISHED_LOG_LEVEL": "shout"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			for k := range c.env {
				_, err := Load(envMap(c.env))
				if err == nil {
					t.Fatalf("Load(%v) succeeded, want error", c.env)
				}
				if !strings.Contains(err.Error(), k) {
					t.Errorf("error %q does not name the variable %s", err.Error(), k)
				}
			}
		})
	}
}

// TestSizeExamples: the message about a wrong size names values that every size setting takes.
func TestSizeExamples(t *testing.T) {
	for _, name := range []string{"KANISHED_MAX_ROOM_SIZE", "KANISHED_MAX_TOTAL_STORAGE"} {
		for _, bad := range []string{"lots", "0MB"} {
			_, err := Load(envMap(map[string]string{name: bad}))
			if want := name + `: must be a size like "50MB" or "1GB", got "` + bad + `"`; err == nil || err.Error() != want {
				t.Errorf("%v, want %s", err, want)
			}
		}
		for _, good := range []string{"50MB", "1GB"} {
			if _, err := Load(envMap(map[string]string{name: good})); err != nil {
				t.Error(err)
			}
		}
	}
}

// TestLoadTrustedProxiesMapped writes IPv4 addresses the way some dual-stack logs show them.
func TestLoadTrustedProxiesMapped(t *testing.T) {
	cfg, err := Load(envMap(map[string]string{"KANISHED_TRUSTED_PROXIES": "::ffff:172.18.0.1,::ffff:172.18.0.0/112"}))
	if err != nil {
		t.Fatal(err)
	}
	if got := fmt.Sprint(cfg.TrustedProxies); got != "[172.18.0.1/32 172.18.0.0/16]" {
		t.Errorf("trusted proxies = %s, want the IPv4 forms", got)
	}
}

func TestLoadTrustedProxies(t *testing.T) {
	cfg, err := Load(envMap(map[string]string{
		"KANISHED_TRUSTED_PROXIES": "10.0.0.0/8, 192.168.1.1, 2001:db8::/32",
	}))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if len(cfg.TrustedProxies) != 3 {
		t.Fatalf("len(TrustedProxies) = %d, want 3", len(cfg.TrustedProxies))
	}
	if cfg.TrustedProxies[0].String() != "10.0.0.0/8" {
		t.Errorf("TrustedProxies[0] = %s, want 10.0.0.0/8", cfg.TrustedProxies[0])
	}
	if cfg.TrustedProxies[1].String() != "192.168.1.1/32" {
		t.Errorf("TrustedProxies[1] = %s, want 192.168.1.1/32", cfg.TrustedProxies[1])
	}
	if cfg.TrustedProxies[2].String() != "2001:db8::/32" {
		t.Errorf("TrustedProxies[2] = %s, want 2001:db8::/32", cfg.TrustedProxies[2])
	}
}

func TestCreatePasswordNeverLeaks(t *testing.T) {
	const secret = "secret123"
	// The password must not appear in an error caused by another variable.
	_, err := Load(envMap(map[string]string{
		"KANISHED_CREATE_PASSWORD": secret,
		"KANISHED_MAX_ROOMS":       "abc",
	}))
	if err == nil {
		t.Fatal("Load succeeded, want error from KANISHED_MAX_ROOMS")
	}
	if strings.Contains(err.Error(), secret) {
		t.Errorf("error leaks the create password: %q", err.Error())
	}

	// LogValue shows "set" and never the value.
	cfg, err := Load(envMap(map[string]string{"KANISHED_CREATE_PASSWORD": secret}))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	logLine := cfg.LogValue().String()
	if strings.Contains(logLine, secret) {
		t.Errorf("LogValue leaks the create password: %q", logLine)
	}
	if !strings.Contains(logLine, "set") {
		t.Errorf("LogValue = %q, want create_password=set", logLine)
	}

	// Unset shows "unset".
	cfg2, err := Load(envMap(map[string]string{}))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got := cfg2.LogValue().String(); !strings.Contains(got, "unset") {
		t.Errorf("LogValue = %q, want create_password=unset", got)
	}
}

func TestMetricsAddrConfig(t *testing.T) {
	load := func(addr, metrics string) (Config, error) {
		return Load(envMap(map[string]string{"KANISHED_ADDR": addr, "KANISHED_METRICS_ADDR": metrics}))
	}
	for _, tc := range []struct{ addr, metrics, logged string }{
		{"", "", "off"},
		{"", "127.0.0.1:9090", "127.0.0.1:9090"},
		{"", ":9090", ":9090"},
		{"127.0.0.1:9090", "[::1]:65535", "[::1]:65535"},
		{"", ":1", ":1"},
		{"unix", ":8080", ":8080"}, // the listener will complain about KANISHED_ADDR
	} {
		cfg, err := load(tc.addr, tc.metrics)
		if err != nil || cfg.MetricsAddr != tc.metrics {
			t.Errorf("%q: %q, %v", tc.metrics, cfg.MetricsAddr, err)
		}
		if got := cfg.LogValue().String(); !strings.Contains(got, " metrics_addr="+tc.logged+" ") {
			t.Errorf("%q: LogValue = %q, want metrics_addr=%s in it", tc.metrics, got, tc.logged)
		}
	}
	for _, v := range []string{"abc", "9090", "127.0.0.1", "127.0.0.1:", ":0", ":65536", ":99999", ":-1", ":+9090", ":http", "::1:9090", "http://127.0.0.1:9090"} {
		want := fmt.Sprintf("KANISHED_METRICS_ADDR: must be host:port like \"127.0.0.1:9090\", got %q", v)
		if _, err := load("", v); err == nil || err.Error() != want {
			t.Errorf("%q: %v, want %s", v, err, want)
		}
	}
	for addr, v := range map[string]string{"": "127.0.0.1:8080", "10.0.0.1:9090": "127.0.0.1:9090", ":9090": ":09090"} {
		if _, err := load(addr, v); err == nil || !strings.HasPrefix(err.Error(), "KANISHED_METRICS_ADDR: must have another port than KANISHED_ADDR") {
			t.Errorf("%q beside %q: %v, want an error about the port", v, addr, err)
		}
	}
}

func TestLogValueContainsAllFields(t *testing.T) {
	cfg, err := Load(envMap(map[string]string{"KANISHED_ADDR": ":9090", "KANISHED_MAX_ROOMS": "42"}))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	got := cfg.LogValue().String()
	for _, want := range []string{"addr=:9090", "max_rooms=42", "data_dir=/data", "rate_limit=60/min", "unused_room_ttl=24h0m0s"} {
		if !strings.Contains(got, want) {
			t.Errorf("LogValue = %q, want it to contain %q", got, want)
		}
	}
}

// TestCreatePasswordLength checks the 256-byte limit of KANISHED_CREATE_PASSWORD (P3-14): one byte
// more stops the server with an error that never holds the value.
func TestCreatePasswordLength(t *testing.T) {
	ok256 := strings.Repeat("я", 128) // 2 bytes each → 256 bytes
	cfg, err := Load(envMap(map[string]string{"KANISHED_CREATE_PASSWORD": ok256}))
	if err != nil {
		t.Fatalf("256 bytes: Load: %v", err)
	}
	if cfg.CreatePassword != ok256 {
		t.Errorf("256 bytes: CreatePassword not kept unchanged")
	}
	long := ok256 + "x" // 257 bytes
	_, err = Load(envMap(map[string]string{"KANISHED_CREATE_PASSWORD": long}))
	if err == nil {
		t.Fatal("257 bytes: Load succeeded, want error")
	}
	if want := "KANISHED_CREATE_PASSWORD: must be at most 256 bytes"; err.Error() != want {
		t.Errorf("257 bytes: error = %q, want %q", err.Error(), want)
	}
	if strings.Contains(err.Error(), "я") {
		t.Errorf("error leaks the value: %q", err.Error())
	}
}

func TestCredentialRates(t *testing.T) {
	for _, tc := range []struct {
		name string
		n    int
		get  func(Config) RateLimit
	}{
		{"KANISHED_RATE_LIMIT_LINK", 600, func(c Config) RateLimit { return c.RateLimitLink }},
		{"KANISHED_RATE_LIMIT_ADDRESS", 600, func(c Config) RateLimit { return c.RateLimitAddress }},
		{"KANISHED_RATE_LIMIT_PRESENCE", 120, func(c Config) RateLimit { return c.RateLimitPresence }},
	} {
		if tc.get(Default()) != (RateLimit{N: tc.n, Per: time.Minute}) {
			t.Error(tc.name, "default")
		}
		cfg, err := Load(envMap(map[string]string{tc.name: "7/sec"}))
		if err != nil || tc.get(cfg) != (RateLimit{N: 7, Per: time.Second}) {
			t.Error(tc.name, "override", err)
		}
		if _, err := Load(envMap(map[string]string{tc.name: "bad"})); err == nil || !strings.Contains(err.Error(), tc.name) {
			t.Error(tc.name, "bad value", err)
		}
	}
}

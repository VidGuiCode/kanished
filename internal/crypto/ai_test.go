package crypto

import (
	"bytes"
	"errors"
	"log/slog"
	"strings"
	"testing"
)

func TestNewAIToken(t *testing.T) {
	a, err := NewAIToken()
	if err != nil {
		t.Fatal(err)
	}
	b, err := NewAIToken()
	if err != nil {
		t.Fatal(err)
	}
	if a == b || a == (AIToken{}) {
		t.Error("tokens are not random")
	}
	back, err := ParseAIToken(a.String())
	if err != nil || back != a {
		t.Errorf("round trip failed: %v", err)
	}
	if len(a.String()) != 50 {
		t.Errorf("length = %d, want 50", len(a.String()))
	}
	// An AI token is no room token, and the other way round.
	if _, err := ParseToken(a.String()); !errors.Is(err, ErrBadToken) {
		t.Errorf("ParseToken(AI token) error = %v, want ErrBadToken", err)
	}
}

// TestAIDerivedValuesDiffer: no two derived values of one connection are equal.
func TestAIDerivedValuesDiffer(t *testing.T) {
	x, tok, code := ManageSecret(seqBytes(1, 32)), AIToken(seqBytes(1, 32)), Code(seqBytes(1, 16))
	seen := map[string]bool{}
	add := func(b []byte, err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		if len(b) != 32 || seen[string(b)] {
			t.Error("a derived value is not 32 bytes or occurs twice")
		}
		seen[string(b)] = true
	}
	key := func(k Key, err error) { t.Helper(); add(k[:], err) }
	add(x[:], nil)
	add(x.Auth())
	key(x.OwnerKey())
	key(tok.WrapKey())
	add(code.Auth())
	key(code.ListKey())
}

// TestSealedRecordsStayApart: a blob of one purpose or id never opens in another.
func TestSealedRecordsStayApart(t *testing.T) {
	k, listKey := testKey1(), Key(seqBytes(0x20, 32))
	ids := []string{B64U(seqBytes(0, 16)), B64U(seqBytes(1, 16))}
	purposes := []string{PurposeAIKey, PurposeAIOwnerKey, PurposeAIList, PurposeMyBoards, PurposeOAuthAccess, PurposeOAuthRefresh, PurposeEvent, PurposeSnapshot, PurposeTokenName, PurposePresence}
	text, err := padRecord(PurposeAIList, listKey[:])
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		for _, p := range purposes {
			blob, err := Seal(k, id, p, text)
			if err != nil {
				t.Fatal(err)
			}
			for _, id2 := range ids {
				for _, p2 := range purposes {
					_, err := Open(k, id2, p2, blob)
					if same := id == id2 && p == p2; same != (err == nil) {
						t.Errorf("sealed as %s, opened as %s, same id %v: error %v", p, p2, id == id2, err)
					}
				}
			}
		}
	}
}

func TestListKeyRoundTrip(t *testing.T) {
	k, listKey, id := testKey1(), Key(seqBytes(0x20, 32)), B64U(seqBytes(0, 16))
	for _, p := range []string{PurposeAIKey, PurposeAIOwnerKey} {
		blob, err := SealListKey(k, id, p, listKey)
		if err != nil {
			t.Fatal(err)
		}
		if got, err := OpenListKey(k, id, p, blob); err != nil || got != listKey {
			t.Errorf("%s: round trip failed: %v", p, err)
		}
	}
	if _, err := SealListKey(k, id, PurposeAIList, listKey); !errors.Is(err, ErrBadPurpose) {
		t.Errorf("SealListKey with a list purpose: %v", err)
	}
	if _, err := OpenListKey(k, id, PurposeEvent, ""); !errors.Is(err, ErrBadPurpose) {
		t.Errorf("OpenListKey with an event purpose: %v", err)
	}
	if ValidConnectionID("short") || !ValidConnectionID(id) {
		t.Error("ValidConnectionID is wrong")
	}
}

func TestRecordLengths(t *testing.T) {
	k, id := testKey1(), B64U(seqBytes(0, 16))
	for _, purpose := range []string{PurposeAIList, PurposeMyBoards} {
		limit := maxRecordBytes(purpose)
		for _, c := range []struct{ length, want int }{
			{0, 0}, {1, 4096}, {4095, 4096}, {4096, 4096}, {4097, 8192}, {limit - 1, limit}, {limit, limit}, {limit + 1, 0},
		} {
			blob, err := SealRecord(k, id, purpose, bytes.Repeat([]byte("x"), c.length))
			if c.want == 0 {
				if !errors.Is(err, ErrBadBlob) {
					t.Errorf("%s, %d bytes: error = %v, want ErrBadBlob", purpose, c.length, err)
				}
				continue
			}
			if err != nil {
				t.Fatal(err)
			}
			text, err := OpenRecord(k, id, purpose, blob)
			if err != nil || len(text) != c.want {
				t.Errorf("%s, %d bytes: opened %d bytes (%v), want %d", purpose, c.length, len(text), err, c.want)
			}
		}
		// A sealed text of a full unit over the limit is refused as well.
		over, err := Seal(k, id, purpose, make([]byte, limit+RecordPadding))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := OpenRecord(k, id, purpose, over); !errors.Is(err, ErrBadBlob) {
			t.Errorf("%s over the limit: error = %v, want ErrBadBlob", purpose, err)
		}
	}
	if _, err := SealRecord(k, id, PurposeEvent, []byte("x")); !errors.Is(err, ErrBadPurpose) {
		t.Errorf("SealRecord with an event purpose: %v", err)
	}
	if _, err := OpenRecord(k, id, PurposeAIKey, ""); !errors.Is(err, ErrBadPurpose) {
		t.Errorf("OpenRecord with a key purpose: %v", err)
	}
}

// TestAISecretsNeverLeak: no log line of these values and no parser error holds a part of them.
func TestAISecretsNeverLeak(t *testing.T) {
	x, tok, code := ManageSecret(seqBytes(1, 32)), AIToken(seqBytes(40, 32)), Code(seqBytes(90, 16))
	var buf bytes.Buffer
	log := slog.New(slog.NewJSONHandler(&buf, nil))
	log.Info("values", "manage", x, "managePtr", &x, "token", tok, "tokenPtr", &tok, "code", code, "codePtr", &code)
	out := buf.String()
	if got := strings.Count(out, "[redacted]"); got != 6 {
		t.Errorf("redacted attributes = %d, want 6: %s", got, out)
	}
	for _, part := range []string{B64U(x[:])[:8], B64U(tok[:])[:8], code.String()[:9]} {
		if strings.Contains(out, part) {
			t.Errorf("a log line holds a part of a secret: %s", out)
		}
	}
	_, tokErr := ParseAIToken(tok.String() + "x")
	_, codeErr := ParseCode(code.String() + "x")
	for _, c := range []struct {
		err   error
		input string
	}{{tokErr, tok.String()}, {codeErr, code.String()}} {
		if c.err == nil {
			t.Fatal("no error for a bad input")
		}
		for i := 0; i+4 <= len(c.input); i++ {
			if strings.Contains(c.err.Error(), c.input[i:i+4]) {
				t.Errorf("error %q holds a part of the input", c.err)
			}
		}
	}
}

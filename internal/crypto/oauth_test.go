package crypto

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"log/slog"
	"strings"
	"testing"
)

// The two tokens were made from the rule in PROTOCOL.md §3.1 with another program: K = bytes 0 to 31, the
// connection id = bytes 0 to 15, W = bytes 100 to 131, step 2^40-1, expiry 2026-12-23 12:00 UTC, client id
// "kc1_x", nonces = bytes 200 to 211 and 220 to 231. AI apps hold such tokens: when this test fails, every
// app has to sign in again.
const (
	fixedAccess  = "kan_oa_AAECAwQFBgcICQoLDA0ODwAcjJysvMzc7P0NHS03UdB7zupZFLGFFx0W53mWeU8prffBLSX5HURZ5aEClqzIwqWW3g1VUy_0UFEtLH4HjRbFfQZgTVnOZNHrMDtFQ"
	fixedRefresh = "kan_or_AAECAwQFBgcICQoLDA0ODwAdzd3t_g4eLj5OXm5woguia6i9veR92caZzWtcE8ru2fstJBe3hpjCieE2zDYIaiIBfVkNJebCwojrO5dy1_YuLYRdb2_2YkdYf19JsrDMy4NpFjbVU6vdH1Fn5cRjDUJylTfOk"
)

func fixedContents() (k Key, id string, a AccessToken, r RefreshToken) {
	w := Key(seqBytes(100, 32))
	return Key(seqBytes(0, 32)), B64U(seqBytes(0, 16)),
		AccessToken{WrapKey: w, Step: 1<<40 - 1, Expires: 1_798_027_200_000},
		RefreshToken{WrapKey: w, Step: 1<<40 - 1, Client: sha256.Sum256([]byte("kc1_x"))}
}

func TestOAuthTokenFormat(t *testing.T) {
	k, id, a, r := fixedContents()
	if len(fixedAccess) != accessTokenLen || len(fixedRefresh) != refreshTokenLen {
		t.Fatalf("lengths %d and %d", len(fixedAccess), len(fixedRefresh))
	}
	parsedA, err := ParseAccessToken(fixedAccess)
	if err != nil || parsedA.ConnectionID != id {
		t.Fatalf("access token of %q, %v", parsedA.ConnectionID, err)
	}
	if got, err := OpenAccessToken(k, parsedA); err != nil || got != a {
		t.Errorf("access token holds %+v, %v", got, err)
	}
	parsedR, err := ParseRefreshToken(fixedRefresh)
	if err != nil || parsedR.ConnectionID != id {
		t.Fatalf("refresh token of %q, %v", parsedR.ConnectionID, err)
	}
	if got, err := OpenRefreshToken(k, parsedR); err != nil || got != r {
		t.Errorf("refresh token holds %+v, %v", got, err)
	}
	// Sealing gives the same bytes when the nonce is the same.
	if blob, err := sealWithNonce(k, id, PurposeOAuthAccess, seqBytes(200, 12), a.bytes()); err != nil || accessTokenPrefix+id+blob != fixedAccess {
		t.Errorf("made %s, %v", blob, err)
	}
	if blob, err := sealWithNonce(k, id, PurposeOAuthRefresh, seqBytes(220, 12), r.bytes()); err != nil || refreshTokenPrefix+id+blob != fixedRefresh {
		t.Errorf("made %s, %v", blob, err)
	}
	one, err1 := a.Seal(k, id)
	two, err2 := a.Seal(k, id)
	if err1 != nil || err2 != nil || one == two || len(one) != accessTokenLen {
		t.Errorf("Seal: %v, %v; the same token twice: %v", err1, err2, one == two)
	}
	if made, err := r.Seal(k, id); err != nil || len(made) != refreshTokenLen {
		t.Errorf("Seal of a refresh token: %d characters, %v", len(made), err)
	}
}

// TestOAuthTokenRefused: a token opens only as what it is, for its connection and with its key.
func TestOAuthTokenRefused(t *testing.T) {
	k, id, a, r := fixedContents()
	other := B64U(seqBytes(1, 16))
	for name, s := range map[string]string{
		"empty": "", "prefix only": accessTokenPrefix, "too short": fixedAccess[:131], "too long": fixedAccess + "A",
		"a refresh token": fixedRefresh, "another prefix": "kan_ai_" + fixedAccess[7:], "no connection id": accessTokenPrefix + strings.Repeat("#", 125),
	} {
		if _, err := ParseAccessToken(s); !errors.Is(err, ErrBadToken) {
			t.Errorf("ParseAccessToken, %s: %v", name, err)
		}
	}
	if _, err := ParseRefreshToken(fixedAccess); !errors.Is(err, ErrBadToken) {
		t.Errorf("ParseRefreshToken of an access token: %v", err)
	}
	access, err := ParseAccessToken(fixedAccess)
	if err != nil {
		t.Fatal(err)
	}
	refresh, err := ParseRefreshToken(fixedRefresh)
	if err != nil {
		t.Fatal(err)
	}
	changed := access
	changed.blob = access.blob[:50] + "AAAA" + access.blob[54:]
	for name, c := range map[string]struct {
		key   Key
		token OAuthToken
		want  error
	}{
		"another key":        {Key(seqBytes(1, 32)), access, ErrDecrypt},
		"another connection": {k, OAuthToken{other, access.blob}, ErrDecrypt},
		"changed":            {k, changed, ErrDecrypt},
		"a refresh token":    {k, refresh, ErrDecrypt},
		"nobody signed in":   {Key{}, access, ErrBadKey},
	} {
		if got, err := OpenAccessToken(c.key, c.token); !errors.Is(err, c.want) || got != (AccessToken{}) {
			t.Errorf("OpenAccessToken, %s: %v, want %v", name, err, c.want)
		}
	}
	if _, err := OpenRefreshToken(k, access); !errors.Is(err, ErrDecrypt) {
		t.Errorf("OpenRefreshToken of an access token: %v", err)
	}
	short, err := Seal(k, id, PurposeOAuthAccess, make([]byte, 47))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := OpenAccessToken(k, OAuthToken{id, short}); !errors.Is(err, ErrBadBlob) {
		t.Errorf("content of another length: %v", err)
	}
	// The zero key means that nobody is signed in, so nothing is ever sealed with it either.
	if _, err := a.Seal(Key{}, id); !errors.Is(err, ErrBadKey) {
		t.Errorf("Seal with the zero key: %v", err)
	}
	if _, err := r.Seal(k, "x"); !errors.Is(err, ErrBadRoomID) {
		t.Errorf("Seal for no connection: %v", err)
	}
}

func TestNewSignInStep(t *testing.T) {
	seen := map[int64]bool{}
	for range 100 {
		step, err := NewSignInStep()
		if err != nil || step < 0 || step >= 1<<40 {
			t.Fatalf("step %d, %v", step, err)
		}
		seen[step] = true
	}
	if len(seen) < 95 {
		t.Errorf("only %d different steps of 100", len(seen))
	}
}

func TestOAuthTokensNeverLogged(t *testing.T) {
	_, _, a, r := fixedContents()
	parsed, err := ParseAccessToken(fixedAccess)
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	slog.New(slog.NewJSONHandler(&buf, nil)).Info("values", "token", parsed, "access", a, "refresh", &r)
	if got := strings.Count(buf.String(), "[redacted]"); got != 3 {
		t.Errorf("logged: %s", &buf)
	}
}

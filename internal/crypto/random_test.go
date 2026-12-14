package crypto

import (
	"encoding/hex"
	"strings"
	"testing"
)

func TestNewKeySecretID(t *testing.T) {
	k1, err := NewKey()
	if err != nil {
		t.Fatal(err)
	}
	k2, err := NewKey()
	if err != nil {
		t.Fatal(err)
	}
	if k1 == k2 {
		t.Error("two NewKey calls returned the same key")
	}
	s1, err := NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	s2, err := NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	if len(s1) != 32 || len(s2) != 32 {
		t.Errorf("NewSecret lengths = %d, %d, want 32, 32", len(s1), len(s2))
	}
	if string(s1) == string(s2) {
		t.Error("two NewSecret calls returned the same secret")
	}
	id8, err := NewID(8)
	if err != nil {
		t.Fatal(err)
	}
	if len(id8) != 11 {
		t.Errorf("NewID(8) = %q, want 11 characters", id8)
	}
	id16, err := NewID(16)
	if err != nil {
		t.Fatal(err)
	}
	if len(id16) != 22 {
		t.Errorf("NewID(16) = %q, want 22 characters", id16)
	}
	if _, err := NewID(5); err == nil {
		t.Error("NewID(5) did not fail")
	}
}

func TestKeyFromBytes(t *testing.T) {
	if _, err := KeyFromBytes(make([]byte, 31)); err != ErrBadKey {
		t.Errorf("KeyFromBytes(31 bytes) error = %v, want ErrBadKey", err)
	}
	k, err := KeyFromBytes(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	if k != (Key{}) {
		t.Error("KeyFromBytes of 32 zero bytes is not the zero key")
	}
}

func TestHashSecret(t *testing.T) {
	// Known SHA-256 of 32 zero bytes.
	got := HashSecret(make([]byte, 32))
	want := "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925"
	if got != want {
		t.Errorf("HashSecret(32 zero bytes) = %q, want %q", got, want)
	}
	if len(got) != 64 || strings.ToLower(got) != got {
		t.Errorf("HashSecret output is not 64 lowercase hex chars: %q", got)
	}
	if _, err := hex.DecodeString(got); err != nil {
		t.Errorf("HashSecret output is not hex: %v", err)
	}
}

func TestValidRoomID(t *testing.T) {
	if !ValidRoomID("AAAAAAAAAAAAAAAAAAAAAA") {
		t.Error("22 A's is a valid room id")
	}
	if ValidRoomID("AAAAAAAAAAAAAAAAAAAAA") {
		t.Error("21 chars is not a valid room id")
	}
	if ValidRoomID("AAAAAAAAAAAAAAAAAAAAAAA") {
		t.Error("23 chars is not a valid room id")
	}
	if ValidRoomID("AAAAAAAAAAAAAAAAAAAAA+") {
		t.Error("id with + is not valid")
	}
	// 22 chars but non-canonical last character (non-zero trailing bits).
	if ValidRoomID("AAAAAAAAAAAAAAAAAAAAAB") {
		t.Error("non-canonical last char must be invalid")
	}
}

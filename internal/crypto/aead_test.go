package crypto

import (
	"bytes"
	"errors"
	"testing"
)

func TestSealOpenRoundTrip(t *testing.T) {
	k, err := NewKey()
	if err != nil {
		t.Fatal(err)
	}
	roomID := "AAAAAAAAAAAAAAAAAAAAAA"
	plaintexts := [][]byte{
		{},
		[]byte("hello"),
		bytes.Repeat([]byte("x"), 64*1024),
	}
	purposes := []string{PurposeEvent, PurposeSnapshot, PurposeTokenName, PurposePresence}
	for _, purpose := range purposes {
		for _, pt := range plaintexts {
			blob, err := Seal(k, roomID, purpose, pt)
			if err != nil {
				t.Fatalf("Seal(%s, %d bytes) error: %v", purpose, len(pt), err)
			}
			back, err := Open(k, roomID, purpose, blob)
			if err != nil {
				t.Fatalf("Open(%s, %d bytes) error: %v", purpose, len(pt), err)
			}
			if !bytes.Equal(back, pt) {
				t.Fatalf("round trip of %d bytes with purpose %s failed", len(pt), purpose)
			}
			if len(pt) == 0 && back == nil {
				t.Fatal("Open of an empty plaintext returned nil")
			}
		}
	}
	// Two seals of the same plaintext differ (random nonce).
	b1, err := Seal(k, roomID, PurposeEvent, []byte("same"))
	if err != nil {
		t.Fatal(err)
	}
	b2, err := Seal(k, roomID, PurposeEvent, []byte("same"))
	if err != nil {
		t.Fatal(err)
	}
	if b1 == b2 {
		t.Error("two seals of the same plaintext are identical")
	}
}

func TestOpenErrors(t *testing.T) {
	k, err := NewKey()
	if err != nil {
		t.Fatal(err)
	}
	other, err := NewKey()
	if err != nil {
		t.Fatal(err)
	}
	roomID := "AAAAAAAAAAAAAAAAAAAAAA"
	otherRoom := "AQIDBAUGBwgJCgsMDQ4PEA"
	blob, err := Seal(k, roomID, PurposeEvent, []byte("hello"))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := DecodeB64U(blob)
	if err != nil {
		t.Fatal(err)
	}

	// Every single-bit flip of every byte position must fail with an error, never panic.
	for i := range raw {
		damaged := make([]byte, len(raw))
		copy(damaged, raw)
		damaged[i] ^= 0x01
		if _, err := Open(k, roomID, PurposeEvent, B64U(damaged)); err == nil {
			t.Errorf("Open accepted a blob with bit flipped at byte %d", i)
		} else if !errors.Is(err, ErrDecrypt) && !errors.Is(err, ErrUnsupportedVersion) && !errors.Is(err, ErrBadBlob) {
			t.Errorf("bit flip at byte %d: error = %v, want a sentinel", i, err)
		}
	}

	cases := []struct {
		name    string
		key     Key
		roomID  string
		purpose string
		blob    string
		want    error
	}{
		{"wrong key", other, roomID, PurposeEvent, blob, ErrDecrypt},
		{"wrong room", k, otherRoom, PurposeEvent, blob, ErrDecrypt},
		{"wrong purpose", k, roomID, PurposeSnapshot, blob, ErrDecrypt},
		{"bad purpose", k, roomID, "card", blob, ErrBadPurpose},
		{"bad room id", k, "short", PurposeEvent, blob, ErrBadRoomID},
		{"empty blob", k, roomID, PurposeEvent, "", ErrBadBlob},
		{"not b64u", k, roomID, PurposeEvent, "+" + blob[1:], ErrBadBlob},
		{"version 0x02", k, roomID, PurposeEvent, B64U(append([]byte{0x02}, raw[1:]...)), ErrUnsupportedVersion},
		{"version 0x00", k, roomID, PurposeEvent, B64U(append([]byte{0x00}, raw[1:]...)), ErrUnsupportedVersion},
		{"truncated to 28 bytes", k, roomID, PurposeEvent, B64U(raw[:28]), ErrBadBlob},
		{"only version byte", k, roomID, PurposeEvent, B64U(raw[:1]), ErrBadBlob},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := Open(c.key, c.roomID, c.purpose, c.blob)
			if !errors.Is(err, c.want) {
				t.Errorf("Open error = %v, want %v", err, c.want)
			}
		})
	}
}

func TestSealValidation(t *testing.T) {
	k, err := NewKey()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Seal(k, "short", PurposeEvent, []byte("x")); !errors.Is(err, ErrBadRoomID) {
		t.Errorf("Seal with bad room id: %v, want ErrBadRoomID", err)
	}
	if _, err := Seal(k, "AAAAAAAAAAAAAAAAAAAAAA", "card", []byte("x")); !errors.Is(err, ErrBadPurpose) {
		t.Errorf("Seal with bad purpose: %v, want ErrBadPurpose", err)
	}
}

func TestAAD(t *testing.T) {
	got := AAD("AAAAAAAAAAAAAAAAAAAAAA", PurposeEvent)
	want := []byte("kanished/1/AAAAAAAAAAAAAAAAAAAAAA/event")
	if !bytes.Equal(got, want) {
		t.Errorf("AAD = %q, want %q", got, want)
	}
}

package crypto

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
)

const aiVectorsPath = "../../testdata/vectors/ai.json"

// nameInput is a vector case that a parser must refuse.
type nameInput struct {
	Name  string `json:"name"`
	Input string `json:"input"`
}

// sealedCase is a blob of ai.json with the key and the id that open it.
type sealedCase struct {
	Name      string `json:"name"`
	Key       string `json:"key"`
	Nonce     string `json:"nonce"`
	ID        string `json:"id"`
	Purpose   string `json:"purpose"`
	Plaintext string `json:"plaintext"` // keyBlobs: the 32 bytes in base64url
	Text      string `json:"text"`      // listBlobs: the JSON text without its spaces
	Length    int    `json:"length"`    // listBlobs: with its spaces
	Blob      string `json:"blob"`
	Error     string `json:"error"` // openErrors
}

// aiVectors is the part of ai.json this package checks (PROTOCOL.md §13). The lists are read by
// internal/ailist, the personal list and the merges by the web app.
type aiVectors struct {
	Version  int `json:"version"`
	AITokens []struct{ Name, Input, Secret, Hash string }
	Derive   []struct{ Name, Secret, Salt, Info, Value, Hash string }

	AITokenErrors []nameInput
	RecordIDs     []struct{ Name, Auth, Hash, ID string }
	KeyBlobs      []sealedCase
	ListBlobs     []sealedCase
	OpenErrors    []sealedCase
	Codes         []struct{ Name, Input, Secret, Formatted string }
	CodeErrors    []nameInput
	CodeTypos     struct {
		Code                                                       string
		WrongCharacters, WrongCharactersCaught, Swaps, SwapsCaught int
	}
}

func loadAIVectors(tb testing.TB) aiVectors {
	tb.Helper()
	raw, err := os.ReadFile(aiVectorsPath)
	if err != nil {
		tb.Fatal(err)
	}
	var v aiVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		tb.Fatal(err)
	}
	if v.Version != 1 {
		tb.Fatalf("version = %d, want 1", v.Version)
	}
	for _, m := range []struct {
		name    string
		n, want int
	}{
		{"aiTokens", len(v.AITokens), 3},
		{"aiTokenErrors", len(v.AITokenErrors), 20},
		{"derive", len(v.Derive), 10},
		{"recordIds", len(v.RecordIDs), 2},
		{"keyBlobs", len(v.KeyBlobs), 3},
		{"listBlobs", len(v.ListBlobs), 6},
		{"openErrors", len(v.OpenErrors), 26},
		{"codes", len(v.Codes), 9},
		{"codeErrors", len(v.CodeErrors), 22},
	} {
		if m.n < m.want {
			tb.Fatalf("section %s has %d cases, want at least %d", m.name, m.n, m.want)
		}
	}
	return v
}

// vecBytes decodes a base64url value of a vector.
func vecBytes(tb testing.TB, s string) []byte {
	tb.Helper()
	b, err := DecodeB64U(s)
	if err != nil {
		tb.Fatalf("bad base64url in vector: %v", err)
	}
	return b
}

func vecKey(tb testing.TB, s string) Key {
	tb.Helper()
	k, err := KeyFromBytes(vecBytes(tb, s))
	if err != nil {
		tb.Fatalf("bad key in vector: %v", err)
	}
	return k
}

func TestAIVectorsTokens(t *testing.T) {
	v := loadAIVectors(t)
	for _, c := range v.AITokens {
		t.Run(c.Name, func(t *testing.T) {
			tok, err := ParseAIToken(c.Input)
			if err != nil {
				t.Fatal(err)
			}
			if B64U(tok[:]) != c.Secret || tok.Hash() != c.Hash || tok.String() != c.Input {
				t.Error("secret, hash or formatted token differs from the vector")
			}
		})
	}
	for _, c := range v.AITokenErrors {
		t.Run("error/"+c.Name, func(t *testing.T) {
			if _, err := ParseAIToken(c.Input); !errors.Is(err, ErrBadToken) {
				t.Errorf("error = %v, want ErrBadToken", err)
			}
		})
	}
}

func TestAIVectorsDerive(t *testing.T) {
	v := loadAIVectors(t)
	key := func(k Key, err error) ([]byte, error) { return k[:], err }
	for _, c := range v.Derive {
		t.Run(c.Name, func(t *testing.T) {
			secret := vecBytes(t, c.Secret)
			var got []byte
			var err error
			switch c.Salt + "/" + c.Info {
			case "kanished ai v1/manage":
				got, err = ManageSecret(secret).Auth()
			case "kanished ai v1/owner":
				got, err = key(ManageSecret(secret).OwnerKey())
			case "kanished ai v1/wrap":
				got, err = key(AIToken(secret).WrapKey())
			case "kanished code v1/auth":
				got, err = Code(secret).Auth()
			case "kanished code v1/key":
				got, err = key(Code(secret).ListKey())
			default:
				t.Fatalf("unknown derivation %s/%s", c.Salt, c.Info)
			}
			if err != nil {
				t.Fatal(err)
			}
			if B64U(got) != c.Value || HashSecret(got) != c.Hash {
				t.Error("derived value differs from the vector")
			}
		})
	}
	for _, c := range v.RecordIDs {
		t.Run(c.Name, func(t *testing.T) {
			auth := vecBytes(t, c.Auth)
			if HashSecret(auth) != c.Hash || RecordID(auth) != c.ID {
				t.Error("hash or record id differs from the vector")
			}
			if !ValidRoomID(c.ID) {
				t.Error("the record id does not have the form of a room id")
			}
		})
	}
}

func TestAIVectorsBlobs(t *testing.T) {
	v := loadAIVectors(t)
	for _, c := range v.KeyBlobs {
		t.Run(c.Name, func(t *testing.T) {
			k, plain := vecKey(t, c.Key), vecBytes(t, c.Plaintext)
			blob, err := sealWithNonce(k, c.ID, c.Purpose, vecBytes(t, c.Nonce), plain)
			if err != nil || blob != c.Blob {
				t.Errorf("sealed blob differs from the vector (%v)", err)
			}
			got, err := OpenListKey(k, c.ID, c.Purpose, c.Blob)
			if err != nil || !bytes.Equal(got[:], plain) {
				t.Errorf("opened key differs from the vector (%v)", err)
			}
		})
	}
	for _, c := range v.ListBlobs {
		t.Run(c.Name, func(t *testing.T) {
			k := vecKey(t, c.Key)
			padded, err := padRecord(c.Purpose, []byte(c.Text))
			if err != nil || len(padded) != c.Length {
				t.Fatalf("padded to %d bytes (%v), want %d", len(padded), err, c.Length)
			}
			blob, err := sealWithNonce(k, c.ID, c.Purpose, vecBytes(t, c.Nonce), padded)
			if err != nil || blob != c.Blob {
				t.Errorf("sealed blob differs from the vector (%v)", err)
			}
			got, err := OpenRecord(k, c.ID, c.Purpose, c.Blob)
			if err != nil {
				t.Fatal(err)
			}
			if string(got) != c.Text+strings.Repeat(" ", c.Length-len(c.Text)) {
				t.Error("opened text differs from the vector")
			}
		})
	}
}

// TestAIVectorsOpenErrors opens every blob that must fail. What a list holds is not this package's
// business: those cases open here and fail in internal/ailist.
func TestAIVectorsOpenErrors(t *testing.T) {
	v := loadAIVectors(t)
	for _, c := range v.OpenErrors {
		t.Run(c.Name, func(t *testing.T) {
			k := vecKey(t, c.Key)
			var err error
			if listKeyPurpose(c.Purpose) {
				_, err = OpenListKey(k, c.ID, c.Purpose, c.Blob)
			} else {
				_, err = OpenRecord(k, c.ID, c.Purpose, c.Blob)
			}
			if c.Name == "AI list of only spaces" || c.Name == "AI list of version 2" {
				if err != nil {
					t.Fatalf("error = %v, want none before the text is read", err)
				}
				return
			}
			want, ok := errByCode[c.Error]
			if !ok {
				t.Fatalf("unknown error code %q", c.Error)
			}
			if !errors.Is(err, want) {
				t.Errorf("error = %v, want %v", err, want)
			}
		})
	}
}

func TestAIVectorsCodes(t *testing.T) {
	v := loadAIVectors(t)
	for _, c := range v.Codes {
		t.Run(c.Name, func(t *testing.T) {
			code, err := ParseCode(c.Input)
			if err != nil {
				t.Fatal(err)
			}
			if B64U(code[:]) != c.Secret || code.String() != c.Formatted {
				t.Error("secret or formatted code differs from the vector")
			}
		})
	}
	for _, c := range v.CodeErrors {
		t.Run("error/"+c.Name, func(t *testing.T) {
			if _, err := ParseCode(c.Input); !errors.Is(err, ErrBadCode) {
				t.Errorf("error = %v, want ErrBadCode", err)
			}
		})
	}
}

// TestCodeTyposAllCaught tries every wrong character (868) and every swap of two neighbours that
// differ (26) in the example code. Of all codes 1 in 4096 mistakes gets past the 12 check bits; in
// this one none does.
func TestCodeTyposAllCaught(t *testing.T) {
	v := loadAIVectors(t).CodeTypos
	chars := strings.ReplaceAll(v.Code, "-", "")
	refused := func(b []byte) int {
		if _, err := ParseCode(string(b)); err != nil {
			return 1
		}
		return 0
	}
	var wrong, wrongCaught, swaps, swapsCaught int
	for i := range len(chars) {
		for _, c := range []byte(codeAlphabet) {
			if c == chars[i] {
				continue
			}
			b := []byte(chars)
			b[i] = c
			wrong++
			wrongCaught += refused(b)
		}
		if i+1 < len(chars) && chars[i] != chars[i+1] {
			b := []byte(chars)
			b[i], b[i+1] = b[i+1], b[i]
			swaps++
			swapsCaught += refused(b)
		}
	}
	if wrong != v.WrongCharacters || wrongCaught != v.WrongCharactersCaught {
		t.Errorf("wrong characters: %d of %d caught, want %d of %d", wrongCaught, wrong, v.WrongCharactersCaught, v.WrongCharacters)
	}
	if swaps != v.Swaps || swapsCaught != v.SwapsCaught {
		t.Errorf("swaps: %d of %d caught, want %d of %d", swapsCaught, swaps, v.SwapsCaught, v.Swaps)
	}
}

package ailist

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

const vectorsPath = "../../testdata/vectors/ai.json"

// vectors is the part of ai.json this package checks (PROTOCOL.md §13).
type vectors struct {
	KeyBlobs  []blobCase `json:"keyBlobs"`
	ListBlobs []blobCase `json:"listBlobs"`
	AITokens  []struct {
		Input string `json:"input"`
	} `json:"aiTokens"`
	OpenErrors []blobCase `json:"openErrors"`
	AILists    []struct {
		Name   string      `json:"name"`
		Text   string      `json:"text"`
		Boards []jsonBoard `json:"boards"`
	} `json:"aiLists"`
	AIListErrors []struct {
		Name string `json:"name"`
		Text string `json:"text"`
	} `json:"aiListErrors"`
}

type blobCase struct {
	Name    string `json:"name"`
	Key     string `json:"key"`
	ID      string `json:"id"`
	Purpose string `json:"purpose"`
	Text    string `json:"text"`
	Blob    string `json:"blob"`
	Error   string `json:"error"`
}

func loadVectors(tb testing.TB) vectors {
	tb.Helper()
	raw, err := os.ReadFile(vectorsPath)
	if err != nil {
		tb.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		tb.Fatal(err)
	}
	if len(v.AILists) < 14 || len(v.AIListErrors) < 45 || len(v.ListBlobs) < 6 || len(v.OpenErrors) < 26 {
		tb.Fatalf("a section is too small: %d lists, %d list errors, %d blobs, %d blob errors",
			len(v.AILists), len(v.AIListErrors), len(v.ListBlobs), len(v.OpenErrors))
	}
	return v
}

func key(tb testing.TB, s string) crypto.Key {
	tb.Helper()
	b, err := crypto.DecodeB64U(s)
	if err != nil {
		tb.Fatal(err)
	}
	k, err := crypto.KeyFromBytes(b)
	if err != nil {
		tb.Fatal(err)
	}
	return k
}

// entries turns a list into the form of the vectors.
func entries(l List) []jsonBoard {
	out := []jsonBoard{}
	for _, b := range l.Boards {
		out = append(out, jsonBoard{R: b.RoomID, T: b.TokenID, S: crypto.B64U(b.Secret), K: crypto.B64U(b.Key[:]), N: b.Name})
	}
	return out
}

func sameBoards(a, b []jsonBoard) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestVectorsParse(t *testing.T) {
	v := loadVectors(t)
	for _, c := range v.AILists {
		t.Run(c.Name, func(t *testing.T) {
			l, err := Parse([]byte(c.Text))
			if err != nil {
				t.Fatal(err)
			}
			if !sameBoards(entries(l), c.Boards) {
				t.Errorf("boards = %+v, want %+v", entries(l), c.Boards)
			}
			text, err := Format(l)
			if err != nil {
				t.Fatal(err)
			}
			back, err := Parse(text)
			if err != nil || !sameBoards(entries(back), c.Boards) {
				t.Errorf("the written list reads differently (%v)", err)
			}
		})
	}
	for _, c := range v.AIListErrors {
		t.Run("error/"+c.Name, func(t *testing.T) {
			l, err := Parse([]byte(c.Text))
			if !errors.Is(err, crypto.ErrBadBlob) {
				t.Errorf("error = %v, want ErrBadBlob", err)
			}
			if len(l.Boards) != 0 {
				t.Error("a refused list still holds boards")
			}
		})
	}
}

func TestVectorsOpen(t *testing.T) {
	v := loadVectors(t)
	n := 0
	for _, c := range v.ListBlobs {
		if c.Purpose != crypto.PurposeAIList {
			continue
		}
		n++
		t.Run(c.Name, func(t *testing.T) {
			got, err := Open(key(t, c.Key), c.ID, c.Blob)
			if err != nil {
				t.Fatal(err)
			}
			want, err := Parse([]byte(c.Text))
			if err != nil {
				t.Fatal(err)
			}
			if !sameBoards(entries(got), entries(want)) {
				t.Error("opened list differs from its text")
			}
		})
	}
	sentinels := map[string]error{
		"decrypt": crypto.ErrDecrypt, "bad_blob": crypto.ErrBadBlob, "bad_room_id": crypto.ErrBadRoomID,
		"unsupported_blob_version": crypto.ErrUnsupportedVersion,
	}
	for _, c := range v.OpenErrors {
		if c.Purpose != crypto.PurposeAIList {
			continue
		}
		n++
		t.Run("error/"+c.Name, func(t *testing.T) {
			want, ok := sentinels[c.Error]
			if !ok {
				t.Fatalf("unknown error code %q", c.Error)
			}
			if _, err := Open(key(t, c.Key), c.ID, c.Blob); !errors.Is(err, want) {
				t.Errorf("error = %v, want %v", err, want)
			}
		})
	}
	if n < 15 {
		t.Errorf("only %d AI list blobs in the vectors", n)
	}
}

// TestFromTokenToList goes the way of a call: token, wrap key, list key, list.
func TestFromTokenToList(t *testing.T) {
	v := loadVectors(t)
	tok, err := crypto.ParseAIToken(v.AITokens[0].Input)
	if err != nil {
		t.Fatal(err)
	}
	wrap, err := tok.WrapKey()
	if err != nil {
		t.Fatal(err)
	}
	wrapped, list := v.KeyBlobs[0], v.ListBlobs[0]
	listKey, err := crypto.OpenListKey(wrap, wrapped.ID, crypto.PurposeAIKey, wrapped.Blob)
	if err != nil {
		t.Fatal(err)
	}
	l, err := Open(listKey, list.ID, list.Blob)
	if err != nil {
		t.Fatal(err)
	}
	if len(l.Boards) != 2 || l.Boards[0].Name != "My project" {
		t.Errorf("list has %d boards", len(l.Boards))
	}
}

func board(room byte, name string) Board {
	return Board{
		RoomID: crypto.B64U(bytes.Repeat([]byte{room}, 16)), TokenID: "tokAAAAAAAA",
		Secret: bytes.Repeat([]byte{0x5a}, 32), Key: crypto.Key(bytes.Repeat([]byte{0xa5}, 32)), Name: name,
	}
}

func TestSealOpen(t *testing.T) {
	listKey, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	id, err := crypto.NewID(16)
	if err != nil {
		t.Fatal(err)
	}
	// The largest list: 20 boards with names that need the most bytes as JSON.
	var l List
	for i := range MaxBoards {
		l.Boards = append(l.Boards, board(byte(i), strings.Repeat("\x01", MaxName)))
	}
	blob, err := Seal(listKey, id, l)
	if err != nil {
		t.Fatal(err)
	}
	got, err := Open(listKey, id, blob)
	if err != nil || !sameBoards(entries(got), entries(l)) {
		t.Errorf("round trip failed: %v", err)
	}
	for name, bad := range map[string]List{
		"21 boards":        {Boards: append(append([]Board{}, l.Boards...), board(200, ""))},
		"a room twice":     {Boards: []Board{board(1, "a"), board(1, "b")}},
		"no secret":        {Boards: []Board{{RoomID: board(1, "").RoomID, TokenID: "tokAAAAAAAA"}}},
		"name with spaces": {Boards: []Board{board(1, " a")}},
	} {
		if _, err := Seal(listKey, id, bad); !errors.Is(err, crypto.ErrBadBlob) {
			t.Errorf("%s: error = %v, want ErrBadBlob", name, err)
		}
	}
}

func TestWipe(t *testing.T) {
	l := List{Boards: []Board{board(1, "a")}}
	secret := l.Boards[0].Secret
	l.Wipe()
	if l.Boards[0].Key != (crypto.Key{}) || !bytes.Equal(secret, make([]byte, 32)) {
		t.Error("a key or secret is left after Wipe")
	}
}

// TestNothingLeaks: no log line of a list and no error of a bad one holds a part of it.
func TestNothingLeaks(t *testing.T) {
	b := board(7, "Secret project")
	l := List{Boards: []Board{b}}
	var buf bytes.Buffer
	log := slog.New(slog.NewJSONHandler(&buf, nil))
	log.Info("values", "list", l, "listPtr", &l, "board", b, "boardPtr", &b)
	out := buf.String()
	if got := strings.Count(out, "[redacted]"); got != 4 {
		t.Errorf("redacted attributes = %d, want 4: %s", got, out)
	}
	parts := []string{b.RoomID, b.TokenID, "Secret project", crypto.B64U(b.Secret)[:8], crypto.B64U(b.Key[:])[:8]}
	for _, p := range parts {
		if strings.Contains(out, p) {
			t.Errorf("a log line holds %q", p)
		}
	}
	text, err := Format(l)
	if err != nil {
		t.Fatal(err)
	}
	for _, broken := range []string{
		string(text) + "x", string(text[:len(text)-1]), strings.Replace(string(text), `"v":1`, `"v":3`, 1),
		strings.Replace(string(text), `"n":"`, `"n":" `, 1), strings.Replace(string(text), b.TokenID, "tok", 1),
	} {
		_, err := Parse([]byte(broken))
		if err == nil {
			t.Fatal("no error for a broken list")
		}
		for _, p := range parts {
			if strings.Contains(err.Error(), p) {
				t.Errorf("error %q holds a part of the list", err)
			}
		}
	}
}

// FuzzParse fuzzes Parse (PROTOCOL.md §9.2): never panics; an error is ErrBadBlob; a success follows
// the limits and reads the same after it was written.
func FuzzParse(f *testing.F) {
	v := loadVectors(f)
	for _, c := range v.AILists {
		f.Add([]byte(c.Text))
	}
	for _, c := range v.AIListErrors {
		f.Add([]byte(c.Text))
	}
	f.Fuzz(func(t *testing.T, text []byte) {
		l, err := Parse(text)
		if err != nil {
			if !errors.Is(err, crypto.ErrBadBlob) {
				t.Fatalf("unexpected error %v", err)
			}
			return
		}
		if len(l.Boards) > MaxBoards {
			t.Fatalf("%d boards", len(l.Boards))
		}
		out, err := Format(l)
		if err != nil {
			t.Fatalf("an accepted list cannot be written: %v", err)
		}
		if len(out) > crypto.MaxAIListBytes {
			t.Fatalf("a valid list has %d bytes", len(out))
		}
		back, err := Parse(out)
		if err != nil || !sameBoards(entries(back), entries(l)) {
			t.Fatalf("the written list reads differently: %v", err)
		}
	})
}

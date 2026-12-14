package events

import (
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// newData returns a new pointer to the data struct of an event type, or nil for an unknown type.
func newData(typ string) any {
	switch typ {
	case TypeRoomCreated:
		return &RoomCreated{}
	case TypeRoomRenamed:
		return &RoomRenamed{}
	case TypeMemberJoined:
		return &MemberJoined{}
	case TypeMemberRenamed:
		return &MemberRenamed{}
	case TypeColumnCreated:
		return &ColumnCreated{}
	case TypeColumnRenamed:
		return &ColumnRenamed{}
	case TypeColumnMoved:
		return &ColumnMoved{}
	case TypeColumnUpdated:
		return &ColumnUpdated{}
	case TypeColumnDeleted:
		return &ColumnDeleted{}
	case TypeCardCreated:
		return &CardCreated{}
	case TypeCardMoved:
		return &CardMoved{}
	case TypeCardUpdated:
		return &CardUpdated{}
	case TypeCardArchived:
		return &CardArchived{}
	case TypeCardRestored:
		return &CardRestored{}
	case TypeCardDeleted:
		return &CardDeleted{}
	case TypeCardAssigned:
		return &CardAssigned{}
	case TypeCardUnassigned:
		return &CardUnassigned{}
	case TypeLabelCreated:
		return &LabelCreated{}
	case TypeLabelUpdated:
		return &LabelUpdated{}
	case TypeLabelDeleted:
		return &LabelDeleted{}
	case TypeCardLabeled:
		return &CardLabeled{}
	case TypeCardUnlabeled:
		return &CardUnlabeled{}
	case TypeChecklistAdded:
		return &ChecklistAdded{}
	case TypeChecklistUpdated:
		return &ChecklistUpdated{}
	case TypeChecklistMoved:
		return &ChecklistMoved{}
	case TypeChecklistDeleted:
		return &ChecklistDeleted{}
	case TypeCommentAdded:
		return &CommentAdded{}
	case TypeCommentEdited:
		return &CommentEdited{}
	case TypeCommentDeleted:
		return &CommentDeleted{}
	case TypeLinkAdded:
		return &LinkAdded{}
	case TypeLinkDeleted:
		return &LinkDeleted{}
	case TypeDependencyAdded:
		return &DependencyAdded{}
	case TypeDependencyRemoved:
		return &DependencyRemoved{}
	}
	return nil
}

// samplePayloads holds one valid data object per event type (PROTOCOL.md §4.3), each with every
// key its struct can write, so a lost or renamed key shows in the round trip.
var samplePayloads = map[string]string{
	TypeRoomCreated:       `{"name":"My project","columns":[{"columnId":"colTodo0001","title":"To do","done":false},{"columnId":"colDone0001","title":"Done","done":true}]}`,
	TypeRoomRenamed:       `{"name":"Renamed"}`,
	TypeMemberJoined:      `{"memberId":"tok_abcdefghijk","name":"Claude","kind":"agent"}`,
	TypeMemberRenamed:     `{"memberId":"memberAna01","name":"Ana B"}`,
	TypeColumnCreated:     `{"columnId":"colExtra001","title":"Extra","after":null}`,
	TypeColumnRenamed:     `{"columnId":"colExtra001","title":"Backlog"}`,
	TypeColumnMoved:       `{"columnId":"colExtra001","after":"colTodo0001"}`,
	TypeColumnUpdated:     `{"columnId":"colExtra001","done":false,"limit":null}`,
	TypeColumnDeleted:     `{"columnId":"colExtra001"}`,
	TypeCardCreated:       `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":"card0000002"}`,
	TypeCardMoved:         `{"cardId":"card0000001","columnId":"colDone0001","after":null}`,
	TypeCardUpdated:       `{"cardId":"card0000001","title":"T","description":"","priority":"high","startDate":"2026-01-01","dueDate":null}`,
	TypeCardArchived:      `{"cardId":"card0000001"}`,
	TypeCardRestored:      `{"cardId":"card0000001"}`,
	TypeCardDeleted:       `{"cardId":"card0000001"}`,
	TypeCardAssigned:      `{"cardId":"card0000001","memberId":"ai"}`,
	TypeCardUnassigned:    `{"cardId":"card0000001","memberId":"memberAna01"}`,
	TypeLabelCreated:      `{"labelId":"label000001","name":"bug","color":"red"}`,
	TypeLabelUpdated:      `{"labelId":"label000001","name":"Bug","color":"teal"}`,
	TypeLabelDeleted:      `{"labelId":"label000001"}`,
	TypeCardLabeled:       `{"cardId":"card0000001","labelId":"label000001"}`,
	TypeCardUnlabeled:     `{"cardId":"card0000001","labelId":"label000001"}`,
	TypeChecklistAdded:    `{"cardId":"card0000001","itemId":"item0000001","text":"Step","after":null}`,
	TypeChecklistUpdated:  `{"cardId":"card0000001","itemId":"item0000001","text":"Step 1","done":true}`,
	TypeChecklistMoved:    `{"cardId":"card0000001","itemId":"item0000001","after":"item0000002"}`,
	TypeChecklistDeleted:  `{"cardId":"card0000001","itemId":"item0000001"}`,
	TypeCommentAdded:      `{"cardId":"card0000001","commentId":"comment0001","text":"Looks good"}`,
	TypeCommentEdited:     `{"cardId":"card0000001","commentId":"comment0001","text":"Looks fine"}`,
	TypeCommentDeleted:    `{"cardId":"card0000001","commentId":"comment0001"}`,
	TypeLinkAdded:         `{"cardId":"card0000001","linkId":"link0000001","url":"https://example.com/a?b=1&c=<d>","title":""}`,
	TypeLinkDeleted:       `{"cardId":"card0000001","linkId":"link0000001"}`,
	TypeDependencyAdded:   `{"cardId":"card0000001","blockedBy":"card0000002"}`,
	TypeDependencyRemoved: `{"cardId":"card0000001","blockedBy":"card0000002"}`,
}

// jsonEqual reports whether two JSON texts hold the same value.
func jsonEqual(t *testing.T, a, b []byte) bool {
	t.Helper()
	var va, vb any
	if err := json.Unmarshal(a, &va); err != nil {
		t.Fatalf("not JSON: %s", a)
	}
	if err := json.Unmarshal(b, &vb); err != nil {
		t.Fatalf("not JSON: %s", b)
	}
	return reflect.DeepEqual(va, vb)
}

// TestPayloadStructs checks that one valid payload of each of the 33 types decodes into its data
// struct and encodes back to the same JSON, with encoding/json and encoding/json/v2.
func TestPayloadStructs(t *testing.T) {
	if len(samplePayloads) != len(AllTypes()) {
		t.Fatalf("%d sample payloads for %d types", len(samplePayloads), len(AllTypes()))
	}
	for _, typ := range AllTypes() {
		t.Run(typ, func(t *testing.T) {
			data, ok := samplePayloads[typ]
			if !ok {
				t.Fatal("no sample payload")
			}
			p := Payload{V: 1, Type: typ, By: "memberAna01", At: 1, Data: json.RawMessage(data)}
			if err := Validate(p); err != nil {
				t.Fatalf("the sample is not a valid payload: %v", err)
			}
			v := newData(typ)
			if v == nil {
				t.Fatal("no data struct")
			}
			if err := decodeData(p.Data, v); err != nil {
				t.Fatalf("decode: %v", err)
			}
			out, err := json.Marshal(v)
			if err != nil {
				t.Fatal(err)
			}
			if !jsonEqual(t, out, p.Data) {
				t.Errorf("encoding/json round trip\n got: %s\nwant: %s", out, data)
			}
			out2, err := jsonv2.Marshal(v)
			if err != nil {
				t.Fatal(err)
			}
			if !jsonEqual(t, out2, p.Data) {
				t.Errorf("encoding/json/v2 round trip\n got: %s\nwant: %s", out2, data)
			}
			// The encoded struct is a payload Validate accepts.
			if err := Validate(Payload{V: 1, Type: typ, By: "memberAna01", At: 1, Data: out}); err != nil {
				t.Errorf("re-encoded payload is invalid: %v", err)
			}
		})
	}
	if newData("card.invented") != nil {
		t.Error("newData knows an invented type")
	}
}

// TestPayloadStructsOptionalFields checks that absent optional fields stay absent after a round
// trip, so a struct never turns "keep" into "clear".
func TestPayloadStructsOptionalFields(t *testing.T) {
	for typ, data := range map[string]string{
		TypeCardUpdated:      `{"cardId":"card0000001","dueDate":"2026-02-01"}`,
		TypeColumnUpdated:    `{"columnId":"colExtra001","limit":5}`,
		TypeLabelUpdated:     `{"labelId":"label000001","color":"blue"}`,
		TypeChecklistUpdated: `{"cardId":"card0000001","itemId":"item0000001","done":false}`,
	} {
		v := newData(typ)
		if err := decodeData(json.RawMessage(data), v); err != nil {
			t.Fatalf("%s: decode: %v", typ, err)
		}
		out, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		if !jsonEqual(t, out, []byte(data)) {
			t.Errorf("%s: got %s, want %s", typ, out, data)
		}
	}

	// A field set to the empty string or false is kept: it is a change, not an absent field.
	desc, done := "", false
	out, err := json.Marshal(CardUpdated{CardID: "card0000001", Description: &desc})
	if err != nil {
		t.Fatal(err)
	}
	if string(out) != `{"cardId":"card0000001","description":""}` {
		t.Errorf("empty description: %s", out)
	}
	out, err = json.Marshal(ColumnUpdated{ColumnID: "colExtra001", Done: &done})
	if err != nil {
		t.Fatal(err)
	}
	if string(out) != `{"columnId":"colExtra001","done":false}` {
		t.Errorf("done false: %s", out)
	}
	// A required nullable `after` is written as null.
	out, err = json.Marshal(CardCreated{CardID: "card0000001", ColumnID: "colTodo0001", Title: "One"})
	if err != nil {
		t.Fatal(err)
	}
	if string(out) != `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}` {
		t.Errorf("after nil: %s", out)
	}
}

// TestPayloadStructsAcceptVectors checks that every vector payload Validate accepts decodes into
// its data struct.
func TestPayloadStructsAcceptVectors(t *testing.T) {
	paths, err := filepath.Glob(filepath.Join(vectorsDir, "*.json"))
	if err != nil || len(paths) == 0 {
		t.Fatalf("no vector files: %v", err)
	}
	n := 0
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var vf vectorFile
		if err := json.Unmarshal(raw, &vf); err != nil {
			t.Fatal(err)
		}
		for _, c := range vf.Cases {
			for _, e := range c.Events {
				p, err := DecodePayload(e.Payload)
				if err != nil {
					continue // invalid payloads are the reducer's business, not the structs'
				}
				v := newData(p.Type)
				if v == nil {
					t.Errorf("%s/%s seq %d: no data struct for %q", filepath.Base(path), c.Name, e.Seq, p.Type)
					continue
				}
				if err := decodeData(p.Data, v); err != nil {
					t.Errorf("%s/%s seq %d: %s does not decode: %v", filepath.Base(path), c.Name, e.Seq, p.Type, err)
				}
				n++
			}
		}
	}
	if n == 0 {
		t.Fatal("no valid vector payload was checked")
	}
}

// TestOptJSON checks Opt: absent, null and a value survive a round trip; omitzero drops absent;
// a value of the wrong type is ErrInvalidPayload.
func TestOptJSON(t *testing.T) {
	type holder struct {
		X Opt[int] `json:"x,omitzero"`
	}
	cases := []struct {
		name string
		in   string
		want Opt[int]
	}{
		{"absent", `{}`, Opt[int]{}},
		{"null", `{"x":null}`, Opt[int]{Set: true, Null: true}},
		{"value", `{"x":7}`, Opt[int]{Set: true, Value: 7}},
		{"zero value", `{"x":0}`, Opt[int]{Set: true, Value: 0}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var h holder
			if err := decodeData(json.RawMessage(c.in), &h); err != nil {
				t.Fatalf("decode (json/v2): %v", err)
			}
			if h.X != c.want {
				t.Errorf("decode (json/v2) = %+v, want %+v", h.X, c.want)
			}
			var h1 holder
			if err := json.Unmarshal([]byte(c.in), &h1); err != nil {
				t.Fatalf("decode (json): %v", err)
			}
			if h1.X != c.want {
				t.Errorf("decode (json) = %+v, want %+v", h1.X, c.want)
			}
			out, err := json.Marshal(h)
			if err != nil {
				t.Fatal(err)
			}
			if string(out) != c.in {
				t.Errorf("encode (json) = %s, want %s", out, c.in)
			}
			out2, err := jsonv2.Marshal(h)
			if err != nil {
				t.Fatal(err)
			}
			if string(out2) != c.in {
				t.Errorf("encode (json/v2) = %s, want %s", out2, c.in)
			}
		})
	}

	t.Run("decoding resets a reused value", func(t *testing.T) {
		o := Opt[string]{Set: true, Null: true}
		if err := o.UnmarshalJSON([]byte(`"2026-01-01"`)); err != nil {
			t.Fatal(err)
		}
		if o != (Opt[string]{Set: true, Value: "2026-01-01"}) {
			t.Errorf("got %+v", o)
		}
	})

	t.Run("wrong type", func(t *testing.T) {
		var o Opt[int]
		if err := o.UnmarshalJSON([]byte(`"5"`)); !errors.Is(err, ErrInvalidPayload) {
			t.Errorf("string for int: err = %v, want ErrInvalidPayload", err)
		}
		var h holder
		if err := decodeData(json.RawMessage(`{"x":true}`), &h); !errors.Is(err, ErrInvalidPayload) {
			t.Errorf("bool for int: err = %v, want ErrInvalidPayload", err)
		}
	})

	t.Run("without omitzero an absent value encodes as its value", func(t *testing.T) {
		out, err := json.Marshal(struct {
			X Opt[string] `json:"x"`
		}{})
		if err != nil {
			t.Fatal(err)
		}
		if string(out) != `{"x":""}` {
			t.Errorf("got %s", out)
		}
		if !(Opt[int]{}).IsZero() || (Opt[int]{Set: true}).IsZero() {
			t.Error("IsZero must be !Set")
		}
	})
}

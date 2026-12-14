package events

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// mustPayload parses a payload JSON string for tests.
func mustPayload(t *testing.T, s string) Payload {
	t.Helper()
	var p Payload
	if err := json.Unmarshal([]byte(s), &p); err != nil {
		t.Fatal(err)
	}
	return p
}

// applySeq applies one payload at the given seq and fails the test when it is ignored.
func applySeq(t *testing.T, s *State, seq int, actor string, p Payload) {
	t.Helper()
	if !s.Apply(Envelope{Seq: int64(seq), ID: fmt.Sprintf("evt%019d", seq), Actor: actor, TS: 1795770000000 + int64(seq)*1000}, p) {
		t.Fatalf("seq %d (%s) was ignored", seq, p.Type)
	}
}

const testRoom = `{"name":"R","columns":[{"columnId":"colTodo0001","title":"To do","done":false},{"columnId":"colDone0001","title":"Done","done":true}]}`

// newTestState returns a state with a two-column room created at seq 1.
func newTestState(t *testing.T) *State {
	t.Helper()
	s := NewState(Limits{})
	applySeq(t, s, 1, ActorLinkOwner, mustPayload(t, pl(1, TypeRoomCreated, "memberAna01", testRoom)))
	return s
}

func TestValidate(t *testing.T) {
	valid := []string{
		pl(1, TypeRoomCreated, "memberAna01", `{"name":"R","columns":[{"columnId":"colTodo0001","title":"To do","done":false}]}`),
		pl(2, TypeRoomRenamed, "memberAna01", `{"name":"R2"}`),
		pl(3, TypeMemberJoined, "memberAna01", `{"memberId":"memberAna01","name":"Ana","kind":"human"}`),
		pl(4, TypeMemberJoined, "tok_AAAAAAAAAAA", `{"memberId":"tok_AAAAAAAAAAA","name":"Bot","kind":"agent"}`),
		pl(5, TypeMemberRenamed, "memberAna01", `{"memberId":"memberAna01","name":"Ana B"}`),
		pl(6, TypeColumnCreated, "memberAna01", `{"columnId":"colExtra001","title":"X","after":null}`),
		pl(7, TypeColumnRenamed, "memberAna01", `{"columnId":"colExtra001","title":"Y"}`),
		pl(8, TypeColumnMoved, "memberAna01", `{"columnId":"colExtra001","after":"colTodo0001"}`),
		pl(9, TypeColumnUpdated, "memberAna01", `{"columnId":"colExtra001","done":true}`),
		pl(10, TypeColumnUpdated, "memberAna01", `{"columnId":"colExtra001","limit":5.0}`),
		pl(11, TypeColumnUpdated, "memberAna01", `{"columnId":"colExtra001","limit":null}`),
		pl(12, TypeColumnDeleted, "memberAna01", `{"columnId":"colExtra001"}`),
		pl(13, TypeCardCreated, "memberAna01", `{"cardId":"card0000001","columnId":"colTodo0001","title":"T","after":null}`),
		pl(14, TypeCardMoved, "memberAna01", `{"cardId":"card0000001","columnId":"colTodo0001","after":null}`),
		pl(15, TypeCardUpdated, "memberAna01", `{"cardId":"card0000001","title":"T2","description":"d","priority":"urgent","startDate":"2026-01-01","dueDate":"2026-01-02"}`),
		pl(16, TypeCardUpdated, "memberAna01", `{"cardId":"card0000001","dueDate":null}`),
		pl(17, TypeCardArchived, "memberAna01", `{"cardId":"card0000001"}`),
		pl(18, TypeCardRestored, "memberAna01", `{"cardId":"card0000001"}`),
		pl(19, TypeCardDeleted, "memberAna01", `{"cardId":"card0000001"}`),
	}
	for _, v := range valid {
		if err := Validate(mustPayload(t, v)); err != nil {
			t.Errorf("valid payload rejected: %s: %v", v, err)
		}
	}

	invalid := []struct{ name, payload string }{
		{"v 2", `{"v":2,"type":"room.renamed","by":"memberAna01","at":1,"data":{"name":"x"}}`},
		{"unknown type", pl(1, "card.exploded", "memberAna01", `{"cardId":"card0000001"}`)},
		{"by ai", pl(1, TypeCardDeleted, "ai", `{"cardId":"card0000001"}`)},
		{"by short", pl(1, TypeCardDeleted, "abc", `{"cardId":"card0000001"}`)},
		{"at negative", `{"v":1,"type":"card.deleted","by":"memberAna01","at":-1,"data":{"cardId":"card0000001"}}`},
		{"data not object", `{"v":1,"type":"card.updated","by":"memberAna01","at":1,"data":[1]}`},
		{"data missing", `{"v":1,"type":"card.updated","by":"memberAna01","at":1}`},
		{"room.created no columns", pl(1, TypeRoomCreated, "memberAna01", `{"name":"R","columns":[]}`)},
		{"room.created dup column id", pl(1, TypeRoomCreated, "memberAna01", `{"name":"R","columns":[{"columnId":"colTodo0001","title":"A","done":false},{"columnId":"colTodo0001","title":"B","done":false}]}`)},
		{"room name 101", pl(1, TypeRoomRenamed, "memberAna01", `{"name":"`+strings.Repeat("x", 101)+`"}`)},
		{"member name 41", pl(1, TypeMemberJoined, "memberAna01", `{"memberId":"memberAna01","name":"`+strings.Repeat("x", 41)+`","kind":"human"}`)},
		{"bad kind", pl(1, TypeMemberJoined, "memberAna01", `{"memberId":"memberAna01","name":"A","kind":"robot"}`)},
		{"column title 61", pl(1, TypeColumnCreated, "memberAna01", `{"columnId":"colExtra001","title":"`+strings.Repeat("x", 61)+`","after":null}`)},
		{"card title 201", pl(1, TypeCardCreated, "memberAna01", `{"cardId":"card0000001","columnId":"colTodo0001","title":"`+strings.Repeat("x", 201)+`","after":null}`)},
		{"card title empty after trim", pl(1, TypeCardCreated, "memberAna01", `{"cardId":"card0000001","columnId":"colTodo0001","title":"  ","after":null}`)},
		{"description 20001", pl(1, TypeCardUpdated, "memberAna01", `{"cardId":"card0000001","description":"`+strings.Repeat("x", 20001)+`"}`)},
		{"bad card id", pl(1, TypeCardCreated, "memberAna01", `{"cardId":"card00001","columnId":"colTodo0001","title":"T","after":null}`)},
		{"after missing key", pl(1, TypeCardCreated, "memberAna01", `{"cardId":"card0000001","columnId":"colTodo0001","title":"T"}`)},
		{"after bad id", pl(1, TypeCardCreated, "memberAna01", `{"cardId":"card0000001","columnId":"colTodo0001","title":"T","after":"x"}`)},
		{"column.updated no optional", pl(1, TypeColumnUpdated, "memberAna01", `{"columnId":"colTodo0001"}`)},
		{"limit 0", pl(1, TypeColumnUpdated, "memberAna01", `{"columnId":"colTodo0001","limit":0}`)},
		{"limit 1000", pl(1, TypeColumnUpdated, "memberAna01", `{"columnId":"colTodo0001","limit":1000}`)},
		{"limit 1.5", pl(1, TypeColumnUpdated, "memberAna01", `{"columnId":"colTodo0001","limit":1.5}`)},
		{"limit string", pl(1, TypeColumnUpdated, "memberAna01", `{"columnId":"colTodo0001","limit":"5"}`)},
		{"limit true", pl(1, TypeColumnUpdated, "memberAna01", `{"columnId":"colTodo0001","limit":true}`)},
		{"dependency.added bad cardId", pl(1, TypeDependencyAdded, "memberAna01", `{"cardId":"x","blockedBy":"card0000001"}`)},
		{"dependency.added missing blockedBy", pl(1, TypeDependencyAdded, "memberAna01", `{"cardId":"card0000001"}`)},
		{"dependency.removed bad blockedBy", pl(1, TypeDependencyRemoved, "memberAna01", `{"cardId":"card0000001","blockedBy":"nope"}`)},
		{"card.archived bad cardId", pl(1, TypeCardArchived, "memberAna01", `{"cardId":"x"}`)},
		{"card.archived missing cardId", pl(1, TypeCardArchived, "memberAna01", `{}`)},
		{"card.restored bad cardId", pl(1, TypeCardRestored, "memberAna01", `{"cardId":5}`)},
		{"card.restored missing cardId", pl(1, TypeCardRestored, "memberAna01", `{}`)},
		{"done not bool", pl(1, TypeColumnUpdated, "memberAna01", `{"columnId":"colTodo0001","done":"yes"}`)},
		{"card.updated no field", pl(1, TypeCardUpdated, "memberAna01", `{"cardId":"card0000001"}`)},
		{"bad priority", pl(1, TypeCardUpdated, "memberAna01", `{"cardId":"card0000001","priority":"critical"}`)},
		{"bad date", pl(1, TypeCardUpdated, "memberAna01", `{"cardId":"card0000001","dueDate":"2026-02-30"}`)},
		{"date wrong shape", pl(1, TypeCardUpdated, "memberAna01", `{"cardId":"card0000001","dueDate":"2026-1-1"}`)},
		{"start after due in one update", pl(1, TypeCardUpdated, "memberAna01", `{"cardId":"card0000001","startDate":"2026-02-02","dueDate":"2026-02-01"}`)},
		{"null is not a value: column created done", pl(1, TypeRoomCreated, "memberAna01", `{"name":"R","columns":[{"columnId":"colTodo0001","title":"To do","done":null}]}`)},
		{"null is not a value: column.updated done", pl(1, TypeColumnUpdated, "memberAna01", `{"columnId":"colTodo0001","done":null}`)},
		{"null is not a value: card.updated description", pl(1, TypeCardUpdated, "memberAna01", `{"cardId":"card0000001","description":null}`)},
		{"null is not a value: checklist.updated done", pl(1, TypeChecklistUpdated, "memberAna01", `{"cardId":"card0000001","itemId":"item000001","done":null}`)},
		{"null is not a value: link.added title", pl(1, TypeLinkAdded, "memberAna01", `{"cardId":"card0000001","linkId":"link0000001","title":null,"url":"https://example.com"}`)},
		{"null is not a value: card.updated title", pl(1, TypeCardUpdated, "memberAna01", `{"cardId":"card0000001","title":null}`)},
		{"null is not a value: label.created name", pl(1, TypeLabelCreated, "memberAna01", `{"labelId":"label000001","name":null,"color":"red"}`)},
	}
	for _, c := range invalid {
		err := Validate(mustPayload(t, c.payload))
		if err == nil {
			t.Errorf("%s: accepted", c.name)
			continue
		}
		if !errors.Is(err, ErrInvalidPayload) && !errors.Is(err, ErrUnknownType) {
			t.Errorf("%s: error %v is not a sentinel", c.name, err)
		}
	}
	if err := Validate(mustPayload(t, pl(1, "card.exploded", "memberAna01", `{}`))); !errors.Is(err, ErrUnknownType) {
		t.Errorf("unknown type: %v, want ErrUnknownType", err)
	}
	// A float "at" fails at decode time with ErrInvalidPayload.
	if _, err := DecodePayload([]byte(`{"v":1,"type":"card.deleted","by":"memberAna01","at":1.5,"data":{"cardId":"card0000001"}}`)); !errors.Is(err, ErrInvalidPayload) {
		t.Errorf("float at: %v, want ErrInvalidPayload", err)
	}
}

// TestIsCalendarDate pins the Date rule of PROTOCOL.md §1 as P2-10 defines it (rule 11): a
// real calendar date YYYY-MM-DD with a year from 0001 to 9999 — the same table as the TypeScript
// isCalendarDate test. Year 0000 is refused; Go time.Parse alone would accept it.
func TestIsCalendarDate(t *testing.T) {
	valid := []string{"2024-02-29", "2000-02-29", "2026-12-31", "0001-01-01", "0099-12-31", "0100-01-01"}
	for _, d := range valid {
		if !IsCalendarDate(d) {
			t.Errorf("IsCalendarDate(%q) = false, want true", d)
		}
	}
	invalid := []string{"2023-02-29", "1900-02-29", "2026-04-31", "2026-02-30", "0000-01-01", "2026-1-01",
		"2026-01-01T00:00", " 2026-01-01", "", "2026-13-01", "2026-00-10", "20260101", "abcd-ef-gh"}
	for _, d := range invalid {
		if IsCalendarDate(d) {
			t.Errorf("IsCalendarDate(%q) = true, want false", d)
		}
	}
}

func TestTrimASCIIOnly(t *testing.T) {
	if got := TrimASCII(" x "); got != " x " {
		t.Errorf("TrimASCII kept no-break spaces: %q", got)
	}
	if got := TrimASCII(" \t x \n\r\v\f"); got != "x" {
		t.Errorf("TrimASCII = %q, want %q", got, "x")
	}
	if got := TrimASCII("　x　"); got != "　x　" {
		t.Errorf("TrimASCII removed U+3000: %q", got)
	}
}

func TestApplyDuplicateSeq(t *testing.T) {
	s := newTestState(t)
	p := mustPayload(t, pl(2, TypeCardCreated, "memberAna01", `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`))
	applySeq(t, s, 2, ActorLinkOwner, p)
	before, err := s.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	// Same seq again: nothing changes, not even Ignored.
	if s.Apply(Envelope{Seq: 2, ID: "evt0000000000000000002", Actor: ActorLinkOwner, TS: 1795770002000}, p) {
		t.Error("duplicate seq returned true")
	}
	if s.Ignored != 0 {
		t.Errorf("Ignored = %d after duplicate, want 0", s.Ignored)
	}
	after, err := s.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Error("state changed on duplicate seq")
	}
	// A lower seq is skipped the same way.
	if s.Apply(Envelope{Seq: 1, ID: "evt0000000000000000001", Actor: ActorLinkOwner, TS: 1795770001000}, p) {
		t.Error("lower seq returned true")
	}
}

func TestApplyRoomCreatedOnlyAtSeq1(t *testing.T) {
	s := NewState(Limits{})
	p := mustPayload(t, pl(5, TypeRoomCreated, "memberAna01", testRoom))
	if s.Apply(Envelope{Seq: 5, ID: "evt0000000000000000005", Actor: ActorLinkOwner, TS: 1795770005000}, p) {
		t.Error("room.created at seq 5 applied")
	}
	if s.Ignored != 1 {
		t.Errorf("Ignored = %d, want 1", s.Ignored)
	}
}

func TestApplyRoomCreatedBeyondColumnLimit(t *testing.T) {
	s := NewState(Limits{MaxCardsPerRoom: 1000, MaxColumnsPerBoard: 4})
	cols := make([]string, 0, 5)
	for i := 0; i < 5; i++ {
		cols = append(cols, fmt.Sprintf(`{"columnId":"colExtra%03d","title":"C%d","done":false}`, i, i))
	}
	p := mustPayload(t, pl(1, TypeRoomCreated, "memberAna01", `{"name":"R","columns":[`+strings.Join(cols, ",")+`]}`))
	// The column limit never makes room.created invalid (OQ-21, PROTOCOL.md §4.4).
	if !s.Apply(Envelope{Seq: 1, ID: "evt0000000000000000001", Actor: ActorLinkOwner, TS: 1795770001000}, p) {
		t.Fatal("room.created with 5 columns over the limit of 4 was ignored")
	}
	if len(s.Columns) != 5 {
		t.Fatalf("columns = %d, want 5", len(s.Columns))
	}
}

func TestApplyOrdering(t *testing.T) {
	s := newTestState(t)
	applySeq(t, s, 2, ActorLinkOwner, mustPayload(t, pl(2, TypeCardCreated, "memberAna01", `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)))
	applySeq(t, s, 3, ActorLinkOwner, mustPayload(t, pl(3, TypeCardCreated, "memberAna01", `{"cardId":"card0000002","columnId":"colTodo0001","title":"Two","after":"card0000001"}`)))
	applySeq(t, s, 4, ActorLinkOwner, mustPayload(t, pl(4, TypeCardCreated, "memberAna01", `{"cardId":"card0000003","columnId":"colTodo0001","title":"Three","after":"card0000001"}`)))
	// Later seq goes directly after the reference: [1, 3, 2].
	want := []string{"card0000001", "card0000003", "card0000002"}
	col := s.column("colTodo0001")
	if col == nil || !equalStrings(col.Cards, want) {
		t.Errorf("cards = %v, want %v", colCards(col), want)
	}
	// after missing → end.
	applySeq(t, s, 5, ActorLinkOwner, mustPayload(t, pl(5, TypeCardCreated, "memberAna01", `{"cardId":"card0000004","columnId":"colTodo0001","title":"Four","after":"card0009999"}`)))
	want = []string{"card0000001", "card0000003", "card0000002", "card0000004"}
	if !equalStrings(s.column("colTodo0001").Cards, want) {
		t.Errorf("cards = %v, want %v", s.column("colTodo0001").Cards, want)
	}
}

func colCards(c *Column) []string {
	if c == nil {
		return nil
	}
	return c.Cards
}

func equalStrings(a, b []string) bool {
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

func TestApplyColumnDeleted(t *testing.T) {
	s := newTestState(t)
	applySeq(t, s, 2, ActorLinkOwner, mustPayload(t, pl(2, TypeCardCreated, "memberAna01", `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)))
	applySeq(t, s, 3, ActorLinkOwner, mustPayload(t, pl(3, TypeColumnDeleted, "memberAna01", `{"columnId":"colTodo0001"}`)))
	if s.column("colTodo0001") != nil {
		t.Error("column still exists")
	}
	card := s.Cards["card0000001"]
	if card == nil || !card.Archived || card.ColumnID != "colTodo0001" {
		t.Errorf("card not archived with kept columnId: %+v", card)
	}
	if len(card.History) != 2 || card.History[1].Type != TypeColumnDeleted ||
		card.History[1].CardID != "card0000001" || card.History[1].ColumnID != "colTodo0001" {
		t.Errorf("history = %+v", card.History)
	}
	// Deleting the last remaining column is refused.
	s2 := NewState(Limits{})
	applySeq(t, s2, 1, ActorLinkOwner, mustPayload(t, pl(1, TypeRoomCreated, "memberAna01",
		`{"name":"R","columns":[{"columnId":"colTodo0001","title":"To do","done":false}]}`)))
	if s2.Apply(Envelope{Seq: 2, ID: "evt0000000000000000002", Actor: ActorLinkOwner, TS: 1795770002000},
		mustPayload(t, pl(2, TypeColumnDeleted, "memberAna01", `{"columnId":"colTodo0001"}`))) {
		t.Error("last column deleted")
	}
}

func TestApplyCardDeletedRemovesBlockedBy(t *testing.T) {
	s := newTestState(t)
	applySeq(t, s, 2, ActorLinkOwner, mustPayload(t, pl(2, TypeCardCreated, "memberAna01", `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)))
	applySeq(t, s, 3, ActorLinkOwner, mustPayload(t, pl(3, TypeCardCreated, "memberAna01", `{"cardId":"card0000002","columnId":"colTodo0001","title":"Two","after":null}`)))
	// Dependencies are a Phase 2 type; set BlockedBy directly to test the delete rule.
	s.Cards["card0000002"].BlockedBy = []string{"card0000001"}
	applySeq(t, s, 4, ActorLinkOwner, mustPayload(t, pl(4, TypeCardDeleted, "memberAna01", `{"cardId":"card0000001"}`)))
	if _, ok := s.Cards["card0000001"]; ok {
		t.Error("card still exists")
	}
	if len(s.Cards["card0000002"].BlockedBy) != 0 {
		t.Errorf("BlockedBy = %v, want empty", s.Cards["card0000002"].BlockedBy)
	}
}

func TestEntryContext(t *testing.T) {
	s := newTestState(t)
	applySeq(t, s, 2, ActorLinkOwner, mustPayload(t, pl(2, TypeCardCreated, "memberAna01", `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)))
	applySeq(t, s, 3, ActorLinkOwner, mustPayload(t, pl(3, TypeCardMoved, "memberAna01", `{"cardId":"card0000001","columnId":"colDone0001","after":null}`)))
	applySeq(t, s, 4, ActorLinkOwner, mustPayload(t, pl(4, TypeCardUpdated, "memberAna01", `{"cardId":"card0000001","title":"One v2"}`)))
	applySeq(t, s, 5, ActorLinkOwner, mustPayload(t, pl(5, TypeColumnRenamed, "memberAna01", `{"columnId":"colTodo0001","title":"Backlog"}`)))

	card := s.Cards["card0000001"]
	if len(card.History) != 3 {
		t.Fatalf("history len = %d, want 3", len(card.History))
	}
	if card.History[0].CardID != "card0000001" || card.History[0].ColumnID != "colTodo0001" {
		t.Errorf("card.created history = %+v, want cardId+columnId", card.History[0])
	}
	if card.History[1].CardID != "card0000001" || card.History[1].ColumnID != "colDone0001" {
		t.Errorf("card.moved history = %+v, want cardId+target columnId", card.History[1])
	}
	if card.History[2].CardID != "card0000001" || card.History[2].ColumnID != "" {
		t.Errorf("card.updated history = %+v, want cardId only", card.History[2])
	}
	last := s.Audit[len(s.Audit)-1]
	if last.Type != TypeColumnRenamed || last.ColumnID != "colTodo0001" || last.CardID != "" {
		t.Errorf("column.renamed audit = %+v, want columnId only", last)
	}
	// room.created has neither context key in its canonical JSON.
	raw, err := s.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	var v map[string]any
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	audit := v["audit"].([]any)
	first := audit[0].(map[string]any)
	if _, ok := first["cardId"]; ok {
		t.Error("room.created audit has cardId")
	}
	if _, ok := first["columnId"]; ok {
		t.Error("room.created audit has columnId")
	}
}

func TestHistoryAndAuditCaps(t *testing.T) {
	s := newTestState(t)
	applySeq(t, s, 2, ActorLinkOwner, mustPayload(t, pl(2, TypeCardCreated, "memberAna01", `{"cardId":"card0000001","columnId":"colTodo0001","title":"T","after":null}`)))
	for i := 3; i <= 2003; i++ {
		applySeq(t, s, i, ActorLinkOwner, mustPayload(t, pl(i, TypeCardUpdated, "memberAna01", fmt.Sprintf(`{"cardId":"card0000001","title":"T%d"}`, i))))
	}
	if len(s.Audit) != MaxAudit {
		t.Errorf("audit len = %d, want %d", len(s.Audit), MaxAudit)
	}
	if s.Audit[0].Seq != 4 {
		t.Errorf("oldest audit seq = %d, want 4 (newest 2000 kept)", s.Audit[0].Seq)
	}
	if len(s.Cards["card0000001"].History) != MaxHistoryPerCard {
		t.Errorf("history len = %d, want %d", len(s.Cards["card0000001"].History), MaxHistoryPerCard)
	}
}

func TestBlockedOverdue(t *testing.T) {
	s := newTestState(t)
	applySeq(t, s, 2, ActorLinkOwner, mustPayload(t, pl(2, TypeCardCreated, "memberAna01", `{"cardId":"card0000001","columnId":"colTodo0001","title":"Blocker","after":null}`)))
	applySeq(t, s, 3, ActorLinkOwner, mustPayload(t, pl(3, TypeCardCreated, "memberAna01", `{"cardId":"card0000002","columnId":"colTodo0001","title":"Blocked","after":null}`)))
	applySeq(t, s, 4, ActorLinkOwner, mustPayload(t, pl(4, TypeCardUpdated, "memberAna01", `{"cardId":"card0000002","dueDate":"2026-11-01"}`)))
	s.Cards["card0000002"].BlockedBy = []string{"card0000001"}

	if !s.Blocked("card0000002") {
		t.Error("card0000002 should be blocked")
	}
	if s.Blocked("card0000001") || s.Blocked("card0009999") {
		t.Error("blocker or unknown card reported blocked")
	}
	// Blocker in a done column does not block.
	s.Cards["card0000001"].ColumnID = "colDone0001"
	if s.Blocked("card0000002") {
		t.Error("blocked by a card in a done column")
	}
	// Blocker archived does not block.
	s.Cards["card0000001"].ColumnID = "colTodo0001"
	s.Cards["card0000001"].Archived = true
	if s.Blocked("card0000002") {
		t.Error("blocked by an archived card")
	}
	s.Cards["card0000001"].Archived = false
	// A blocker id with no card does not block; next to a real blocker it does.
	s.Cards["card0000002"].BlockedBy = []string{"card0009999"}
	if s.Blocked("card0000002") {
		t.Error("blocked by a card that does not exist")
	}
	s.Cards["card0000002"].BlockedBy = []string{"card0009999", "card0000001"}
	if !s.Blocked("card0000002") {
		t.Error("not blocked by the existing blocker of the pair")
	}

	if !s.Overdue("card0000002", "2026-11-02") {
		t.Error("due 2026-11-01 should be overdue on 2026-11-02")
	}
	if s.Overdue("card0000002", "2026-11-01") || s.Overdue("card0000002", "2026-10-31") {
		t.Error("due date equal or after today must not be overdue")
	}
	s.Cards["card0000002"].ColumnID = "colDone0001"
	if s.Overdue("card0000002", "2026-11-02") {
		t.Error("card in a done column is not overdue")
	}
	s.Cards["card0000002"].ColumnID = "colTodo0001"
	s.Cards["card0000002"].Archived = true
	if s.Overdue("card0000002", "2026-11-02") {
		t.Error("archived card is not overdue")
	}
	if s.Overdue("card0009999", "2026-11-02") {
		t.Error("unknown card is not overdue")
	}
}

func TestCanonicalJSONAndLoadState(t *testing.T) {
	s := NewState(Limits{})
	got, err := s.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	want := `{"audit":[],"cards":{},"columns":[],"ignored":0,"labels":{},"lastSeq":0,"members":{},"name":""}`
	if string(got) != want {
		t.Errorf("empty state = %s, want %s", got, want)
	}
	// The empty state is no snapshot: lastSeq 0 is refused, as the browser's parseSnapshotState
	// refuses it (P3-11). The full state below round-trips.
	if _, err := LoadState(got, Limits{}); err == nil {
		t.Error("LoadState accepted a state with lastSeq 0")
	}
	// LoadState rejects null lists, arrays and invalid JSON.
	for _, bad := range []string{
		`{"audit":null,"cards":{},"columns":[],"ignored":0,"labels":{},"lastSeq":0,"members":{},"name":""}`,
		`[]`,
		`not json`,
		`{"audit":[],"cards":null,"columns":[],"ignored":0,"labels":{},"lastSeq":0,"members":{},"name":""}`,
	} {
		if _, err := LoadState([]byte(bad), Limits{}); err == nil {
			t.Errorf("LoadState accepted %s", bad)
		}
	}
	// Round trip of a full state.
	s = newTestState(t)
	applySeq(t, s, 2, ActorLinkOwner, mustPayload(t, pl(2, TypeCardCreated, "memberAna01", `{"cardId":"card0000001","columnId":"colTodo0001","title":"One <b>","after":null}`)))
	raw, err := s.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadState(raw, Limits{})
	if err != nil {
		t.Fatal(err)
	}
	raw2, err := loaded.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != string(raw2) {
		t.Errorf("full round trip mismatch")
	}
}

func TestEncryptDecrypt(t *testing.T) {
	k, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	roomID := "AAAAAAAAAAAAAAAAAAAAAA"
	p := mustPayload(t, pl(1, TypeCardCreated, "memberAna01",
		`{"cardId":"card0000001","columnId":"colTodo0001","title":"Hello <b> & \"quotes\"","after":null}`))
	blob, err := Encrypt(k, roomID, p)
	if err != nil {
		t.Fatal(err)
	}
	env := Envelope{Seq: 1, ID: "evt0000000000000000001", Actor: ActorLinkOwner, TS: 1795770001000, Blob: blob}
	back, err := Decrypt(k, roomID, env)
	if err != nil {
		t.Fatal(err)
	}
	if back.Type != p.Type || back.By != p.By || string(back.Data) != string(p.Data) {
		t.Errorf("round trip mismatch: %+v", back)
	}
	// Wrong key → crypto.ErrDecrypt still matches through the wrap.
	k2, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Decrypt(k2, roomID, env); !errors.Is(err, crypto.ErrDecrypt) {
		t.Errorf("wrong key: %v, want crypto.ErrDecrypt", err)
	}
	// A blob whose plaintext is not JSON → ErrInvalidPayload.
	notJSON, err := crypto.Seal(k, roomID, crypto.PurposeEvent, []byte("not json"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Decrypt(k, roomID, Envelope{Blob: notJSON}); !errors.Is(err, ErrInvalidPayload) {
		t.Errorf("not-JSON plaintext: %v, want ErrInvalidPayload", err)
	}
	// The "event payload json" seal case of crypto.json decrypts to the expected payload.
	vectors, err := os.ReadFile("../../testdata/vectors/crypto.json")
	if err != nil {
		t.Fatal(err)
	}
	var vf struct {
		Seal []struct {
			Name      string `json:"name"`
			Key       string `json:"key"`
			RoomID    string `json:"roomId"`
			Purpose   string `json:"purpose"`
			Plaintext string `json:"plaintext"`
			Blob      string `json:"blob"`
		} `json:"seal"`
	}
	if err := json.Unmarshal(vectors, &vf); err != nil {
		t.Fatal(err)
	}
	for _, sc := range vf.Seal {
		if sc.Name != "event payload json" {
			continue
		}
		keyBytes, err := crypto.DecodeB64U(sc.Key)
		if err != nil {
			t.Fatal(err)
		}
		key, err := crypto.KeyFromBytes(keyBytes)
		if err != nil {
			t.Fatal(err)
		}
		got, err := Decrypt(key, sc.RoomID, Envelope{Blob: sc.Blob})
		if err != nil {
			t.Fatal(err)
		}
		if got.Type != "card.created" || got.By != "memberAna01" || got.At != 1795770000000 {
			t.Errorf("vector payload = %+v", got)
		}
		wantData := `{"cardId":"card0000001","columnId":"colTodo0001","title":"Hello","after":null}`
		if string(got.Data) != wantData {
			t.Errorf("data = %s, want %s", got.Data, wantData)
		}
		return
	}
	t.Fatal("event payload json case not found in crypto.json")
}

func TestErrorsContainNoText(t *testing.T) {
	secret := "SECRET-TITLE-"
	p := mustPayload(t, pl(1, TypeCardCreated, "memberAna01",
		fmt.Sprintf(`{"cardId":"card0000001","columnId":"colTodo0001","title":%q,"after":null}`, secret+strings.Repeat("x", 300))))
	err := Validate(p)
	if err == nil {
		t.Fatal("expected an error")
	}
	if strings.Contains(err.Error(), secret) {
		t.Errorf("error contains the payload text: %q", err.Error())
	}
}

// TestValidateChecklist checks the checklist.* shapes of P2-06 (PROTOCOL.md §4.3): every valid
// shape passes, every invalid one fails with an error naming the offending field.
func TestValidateChecklist(t *testing.T) {
	valid := []string{
		pl(1, TypeChecklistAdded, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","text":"Alpha","after":null}`),
		pl(2, TypeChecklistAdded, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","text":"Alpha","after":"item0000002"}`),
		pl(3, TypeChecklistUpdated, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","text":"Beta"}`),
		pl(4, TypeChecklistUpdated, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","done":true}`),
		pl(5, TypeChecklistUpdated, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","text":"Beta","done":false}`),
		pl(6, TypeChecklistMoved, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","after":null}`),
		pl(7, TypeChecklistMoved, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","after":"item0000002"}`),
		pl(8, TypeChecklistDeleted, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001"}`),
	}
	for _, v := range valid {
		if err := Validate(mustPayload(t, v)); err != nil {
			t.Errorf("valid payload rejected: %s: %v", v, err)
		}
	}

	invalid := []struct{ name, payload, field string }{
		{"added missing cardId", pl(1, TypeChecklistAdded, "memberAna01", `{"itemId":"item0000001","text":"A","after":null}`), "cardId"},
		{"added bad cardId", pl(1, TypeChecklistAdded, "memberAna01", `{"cardId":"nope","itemId":"item0000001","text":"A","after":null}`), "cardId"},
		{"added missing itemId", pl(1, TypeChecklistAdded, "memberAna01", `{"cardId":"card0000001","text":"A","after":null}`), "itemId"},
		{"added bad itemId", pl(1, TypeChecklistAdded, "memberAna01", `{"cardId":"card0000001","itemId":"short","text":"A","after":null}`), "itemId"},
		{"added missing text", pl(1, TypeChecklistAdded, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","after":null}`), "text"},
		{"added empty text", pl(1, TypeChecklistAdded, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","text":"  ","after":null}`), "text"},
		{"added text not a string", pl(1, TypeChecklistAdded, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","text":5,"after":null}`), "text"},
		{"added text 501", pl(1, TypeChecklistAdded, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","text":"`+strings.Repeat("x", 501)+`","after":null}`), "text"},
		{"added after missing key", pl(1, TypeChecklistAdded, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","text":"A"}`), "after"},
		{"added after bad id", pl(1, TypeChecklistAdded, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","text":"A","after":"x"}`), "after"},
		{"updated no field", pl(1, TypeChecklistUpdated, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001"}`), "text or done"},
		{"updated text empty", pl(1, TypeChecklistUpdated, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","text":" "}`), "text"},
		{"updated text 501", pl(1, TypeChecklistUpdated, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","text":"`+strings.Repeat("x", 501)+`"}`), "text"},
		{"updated done not bool", pl(1, TypeChecklistUpdated, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","done":"yes"}`), "done"},
		{"updated bad cardId", pl(1, TypeChecklistUpdated, "memberAna01", `{"cardId":"x","itemId":"item0000001","done":true}`), "cardId"},
		{"moved after missing key", pl(1, TypeChecklistMoved, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001"}`), "after"},
		{"moved after bad id", pl(1, TypeChecklistMoved, "memberAna01", `{"cardId":"card0000001","itemId":"item0000001","after":5}`), "after"},
		{"moved bad itemId", pl(1, TypeChecklistMoved, "memberAna01", `{"cardId":"card0000001","itemId":"x","after":null}`), "itemId"},
		{"deleted bad cardId", pl(1, TypeChecklistDeleted, "memberAna01", `{"cardId":"x","itemId":"item0000001"}`), "cardId"},
		{"deleted missing itemId", pl(1, TypeChecklistDeleted, "memberAna01", `{"cardId":"card0000001"}`), "itemId"},
	}
	for _, c := range invalid {
		err := Validate(mustPayload(t, c.payload))
		if err == nil {
			t.Errorf("%s: accepted", c.name)
			continue
		}
		if !errors.Is(err, ErrInvalidPayload) {
			t.Errorf("%s: error %v is not ErrInvalidPayload", c.name, err)
		}
		if !strings.Contains(err.Error(), c.field) {
			t.Errorf("%s: error %q does not name the field %q", c.name, err.Error(), c.field)
		}
	}
}

// TestValidateComments checks the comment.* shapes of P2-07 (PROTOCOL.md §4.3): every valid shape
// passes, every invalid one fails with an error naming the offending field.
func TestValidateComments(t *testing.T) {
	valid := []string{
		pl(1, TypeCommentAdded, "memberAna01", `{"cardId":"card0000001","commentId":"cmt00000001","text":"Hello **team**"}`),
		pl(2, TypeCommentAdded, "memberAna01", `{"cardId":"card0000001","commentId":"cmt00000001","text":"  Padded  "}`),
		pl(3, TypeCommentAdded, "memberAna01", `{"cardId":"card0000001","commentId":"cmt00000001","text":"`+strings.Repeat("x", 5000)+`"}`),
		pl(4, TypeCommentEdited, "memberAna01", `{"cardId":"card0000001","commentId":"cmt00000001","text":"Edited"}`),
		pl(5, TypeCommentDeleted, "memberAna01", `{"cardId":"card0000001","commentId":"cmt00000001"}`),
	}
	for _, v := range valid {
		if err := Validate(mustPayload(t, v)); err != nil {
			t.Errorf("valid payload rejected: %s: %v", v, err)
		}
	}

	invalid := []struct{ name, payload, field string }{
		{"added missing cardId", pl(1, TypeCommentAdded, "memberAna01", `{"commentId":"cmt00000001","text":"Hi"}`), "cardId"},
		{"added bad cardId", pl(1, TypeCommentAdded, "memberAna01", `{"cardId":"nope","commentId":"cmt00000001","text":"Hi"}`), "cardId"},
		{"added missing commentId", pl(1, TypeCommentAdded, "memberAna01", `{"cardId":"card0000001","text":"Hi"}`), "commentId"},
		{"added bad commentId", pl(1, TypeCommentAdded, "memberAna01", `{"cardId":"card0000001","commentId":"short","text":"Hi"}`), "commentId"},
		{"added missing text", pl(1, TypeCommentAdded, "memberAna01", `{"cardId":"card0000001","commentId":"cmt00000001"}`), "text"},
		{"added text not a string", pl(1, TypeCommentAdded, "memberAna01", `{"cardId":"card0000001","commentId":"cmt00000001","text":7}`), "text"},
		{"added text empty", pl(1, TypeCommentAdded, "memberAna01", `{"cardId":"card0000001","commentId":"cmt00000001","text":"   "}`), "text"},
		{"added text 5001", pl(1, TypeCommentAdded, "memberAna01", `{"cardId":"card0000001","commentId":"cmt00000001","text":"`+strings.Repeat("x", 5001)+`"}`), "text"},
		{"edited missing text", pl(1, TypeCommentEdited, "memberAna01", `{"cardId":"card0000001","commentId":"cmt00000001"}`), "text"},
		{"edited text empty", pl(1, TypeCommentEdited, "memberAna01", `{"cardId":"card0000001","commentId":"cmt00000001","text":" "}`), "text"},
		{"edited bad commentId", pl(1, TypeCommentEdited, "memberAna01", `{"cardId":"card0000001","commentId":"x","text":"Hi"}`), "commentId"},
		{"deleted bad cardId", pl(1, TypeCommentDeleted, "memberAna01", `{"cardId":"x","commentId":"cmt00000001"}`), "cardId"},
		{"deleted missing commentId", pl(1, TypeCommentDeleted, "memberAna01", `{"cardId":"card0000001"}`), "commentId"},
	}
	for _, c := range invalid {
		err := Validate(mustPayload(t, c.payload))
		if err == nil {
			t.Errorf("%s: accepted", c.name)
			continue
		}
		if !errors.Is(err, ErrInvalidPayload) {
			t.Errorf("%s: error %v is not ErrInvalidPayload", c.name, err)
		}
		if !strings.Contains(err.Error(), c.field) {
			t.Errorf("%s: error %q does not name the field %q", c.name, err.Error(), c.field)
		}
	}
}

// TestValidateAssignees checks the card.assigned/unassigned shapes of P2-08 (PROTOCOL.md §4.3):
// memberId may be "ai", a member id, or "tok_"+11; every valid shape passes, every invalid one
// fails with an error naming the offending field.
func TestValidateAssignees(t *testing.T) {
	valid := []string{
		pl(1, TypeCardAssigned, "memberAna01", `{"cardId":"card0000001","memberId":"ai"}`),
		pl(2, TypeCardAssigned, "memberAna01", `{"cardId":"card0000001","memberId":"memberBo001"}`),
		pl(3, TypeCardAssigned, "memberAna01", `{"cardId":"card0000001","memberId":"tok_abcdefghijk"}`),
		pl(4, TypeCardUnassigned, "memberAna01", `{"cardId":"card0000001","memberId":"ai"}`),
		pl(5, TypeCardUnassigned, "memberAna01", `{"cardId":"card0000001","memberId":"tok_abcdefghijk"}`),
	}
	for _, v := range valid {
		if err := Validate(mustPayload(t, v)); err != nil {
			t.Errorf("valid payload rejected: %s: %v", v, err)
		}
	}

	invalid := []struct{ name, payload, field string }{
		{"assigned missing cardId", pl(1, TypeCardAssigned, "memberAna01", `{"memberId":"ai"}`), "cardId"},
		{"assigned bad cardId", pl(1, TypeCardAssigned, "memberAna01", `{"cardId":"nope","memberId":"ai"}`), "cardId"},
		{"assigned missing memberId", pl(1, TypeCardAssigned, "memberAna01", `{"cardId":"card0000001"}`), "memberId"},
		{"assigned empty memberId", pl(1, TypeCardAssigned, "memberAna01", `{"cardId":"card0000001","memberId":""}`), "memberId"},
		{"assigned short memberId", pl(1, TypeCardAssigned, "memberAna01", `{"cardId":"card0000001","memberId":"x"}`), "memberId"},
		{"assigned bare tok_", pl(1, TypeCardAssigned, "memberAna01", `{"cardId":"card0000001","memberId":"tok_"}`), "memberId"},
		{"assigned short tok_", pl(1, TypeCardAssigned, "memberAna01", `{"cardId":"card0000001","memberId":"tok_abcdefghij"}`), "memberId"},
		{"assigned memberId not a string", pl(1, TypeCardAssigned, "memberAna01", `{"cardId":"card0000001","memberId":9}`), "memberId"},
		{"unassigned bad memberId", pl(1, TypeCardUnassigned, "memberAna01", `{"cardId":"card0000001","memberId":"AI"}`), "memberId"},
		{"unassigned bad cardId", pl(1, TypeCardUnassigned, "memberAna01", `{"cardId":"x","memberId":"ai"}`), "cardId"},
	}
	for _, c := range invalid {
		err := Validate(mustPayload(t, c.payload))
		if err == nil {
			t.Errorf("%s: accepted", c.name)
			continue
		}
		if !errors.Is(err, ErrInvalidPayload) {
			t.Errorf("%s: error %v is not ErrInvalidPayload", c.name, err)
		}
		if !strings.Contains(err.Error(), c.field) {
			t.Errorf("%s: error %q does not name the field %q", c.name, err.Error(), c.field)
		}
	}
}

// TestLabelKey checks the ASCII-only case folding of label names (P2-09, PROTOCOL.md §4.3) with
// the same table as the TypeScript labelKey test.
func TestLabelKey(t *testing.T) {
	cases := []struct{ in, want string }{
		{" Bug ", "bug"},
		{"BUG", "bug"},
		{"Ä", "Ä"}, // non-ASCII is compared exactly
		{"İ", "İ"},
		{"a-B_c", "a-b_c"},
		{"", ""},
	}
	for _, c := range cases {
		if got := LabelKey(c.in); got != c.want {
			t.Errorf("LabelKey(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

// TestValidateLabels checks the label.*/card.labeled/unlabeled shapes of P2-09 (PROTOCOL.md §4.3).
func TestValidateLabels(t *testing.T) {
	valid := []string{
		pl(1, TypeLabelCreated, "memberAna01", `{"labelId":"label000001","name":"Bug","color":"red"}`),
		pl(2, TypeLabelCreated, "memberAna01", `{"labelId":"label000001","name":"  Padded  ","color":"gray"}`),
		pl(3, TypeLabelUpdated, "memberAna01", `{"labelId":"label000001","name":"Bug report"}`),
		pl(4, TypeLabelUpdated, "memberAna01", `{"labelId":"label000001","color":"teal"}`),
		pl(5, TypeLabelUpdated, "memberAna01", `{"labelId":"label000001","name":"Bug report","color":"teal"}`),
		pl(6, TypeLabelDeleted, "memberAna01", `{"labelId":"label000001"}`),
		pl(7, TypeCardLabeled, "memberAna01", `{"cardId":"card0000001","labelId":"label000001"}`),
		pl(8, TypeCardUnlabeled, "memberAna01", `{"cardId":"card0000001","labelId":"label000001"}`),
	}
	for _, v := range valid {
		if err := Validate(mustPayload(t, v)); err != nil {
			t.Errorf("valid payload rejected: %s: %v", v, err)
		}
	}

	invalid := []struct{ name, payload, field string }{
		{"created bad labelId", pl(1, TypeLabelCreated, "memberAna01", `{"labelId":"x","name":"Bug","color":"red"}`), "labelId"},
		{"created missing name", pl(1, TypeLabelCreated, "memberAna01", `{"labelId":"label000001","color":"red"}`), "name"},
		{"created empty name", pl(1, TypeLabelCreated, "memberAna01", `{"labelId":"label000001","name":"  ","color":"red"}`), "name"},
		{"created name 41", pl(1, TypeLabelCreated, "memberAna01", `{"labelId":"label000001","name":"`+strings.Repeat("x", 41)+`","color":"red"}`), "name"},
		{"created bad colour", pl(1, TypeLabelCreated, "memberAna01", `{"labelId":"label000001","name":"Bug","color":"chartreuse"}`), "color"},
		{"created missing colour", pl(1, TypeLabelCreated, "memberAna01", `{"labelId":"label000001","name":"Bug"}`), "color"},
		{"updated no field", pl(1, TypeLabelUpdated, "memberAna01", `{"labelId":"label000001"}`), "name or color"},
		{"updated bad colour", pl(1, TypeLabelUpdated, "memberAna01", `{"labelId":"label000001","color":"mauve"}`), "color"},
		{"updated name empty", pl(1, TypeLabelUpdated, "memberAna01", `{"labelId":"label000001","name":" "}`), "name"},
		{"deleted bad labelId", pl(1, TypeLabelDeleted, "memberAna01", `{"labelId":"nope"}`), "labelId"},
		{"labeled missing labelId", pl(1, TypeCardLabeled, "memberAna01", `{"cardId":"card0000001"}`), "labelId"},
		{"labeled bad cardId", pl(1, TypeCardLabeled, "memberAna01", `{"cardId":"x","labelId":"label000001"}`), "cardId"},
		{"unlabeled missing cardId", pl(1, TypeCardUnlabeled, "memberAna01", `{"labelId":"label000001"}`), "cardId"},
	}
	for _, c := range invalid {
		err := Validate(mustPayload(t, c.payload))
		if err == nil {
			t.Errorf("%s: accepted", c.name)
			continue
		}
		if !errors.Is(err, ErrInvalidPayload) {
			t.Errorf("%s: error %v is not ErrInvalidPayload", c.name, err)
		}
		if !strings.Contains(err.Error(), c.field) {
			t.Errorf("%s: error %q does not name the field %q", c.name, err.Error(), c.field)
		}
	}
}

// TestIsLinkURL pins the Link URL rule (PROTOCOL.md §4.3): the same table as the TypeScript
// isLinkUrl test — every URL of vector cases 2 and 3 plus the trimming edges.
func TestIsLinkURL(t *testing.T) {
	// The two length cases sit exactly at the limit and one past it: "https://a.b/" holds 12 code
	// points (PROTOCOL.md §4.3 link rule a).
	long2000 := "https://a.b/" + strings.Repeat("x", 2000-12)
	long2001 := "https://a.b/" + strings.Repeat("x", 2000-12+1)
	if n := utf8.RuneCountInString(long2000); n != 2000 {
		t.Fatalf("the long valid url has %d code points, want 2000", n)
	}
	if n := utf8.RuneCountInString(long2001); n != 2001 {
		t.Fatalf("the long invalid url has %d code points, want 2001", n)
	}
	valid := []string{
		"https://example.com",
		"HTTP://EXAMPLE.COM/a?b#c",
		"https://ex.com:8080/x",
		"https://xn--r8jz45g.jp/パス",
		"https://例え.jp/パス",
		long2000,
		"  https://a.b  ",
		"https://a.b\n",
	}
	for _, u := range valid {
		if !IsLinkURL(u) {
			t.Errorf("IsLinkURL(%q) = false, want true", u)
		}
	}
	invalid := []string{
		"ftp://x",
		"javascript:alert(1)",
		"https://",
		"https:///path",
		"https://ex ample.com",
		"https://ex.com/\x07",
		"//example.com",
		"example.com",
		"",
		long2001,
		"https://a.b/\nx",
		"https://a.b\x7f",
	}
	for _, u := range invalid {
		if IsLinkURL(u) {
			t.Errorf("IsLinkURL(%q) = true, want false", u)
		}
	}
}

// TestValidateLinks checks the link.*/link deletion shapes of P2-11 (PROTOCOL.md §4.3).
func TestValidateLinks(t *testing.T) {
	valid := []string{
		pl(1, TypeLinkAdded, "memberAna01", `{"cardId":"card0000001","linkId":"link0000001","url":"https://example.com/docs","title":"Docs"}`),
		pl(2, TypeLinkAdded, "memberAna01", `{"cardId":"card0000001","linkId":"link0000001","url":"  https://example.com  ","title":"  Padded  "}`),
		pl(3, TypeLinkAdded, "memberAna01", `{"cardId":"card0000001","linkId":"link0000001","url":"http://a.b","title":""}`),
		pl(4, TypeLinkDeleted, "memberAna01", `{"cardId":"card0000001","linkId":"link0000001"}`),
	}
	for _, v := range valid {
		if err := Validate(mustPayload(t, v)); err != nil {
			t.Errorf("valid payload rejected: %s: %v", v, err)
		}
	}

	invalid := []struct{ name, payload, field string }{
		{"added bad cardId", pl(1, TypeLinkAdded, "memberAna01", `{"cardId":"x","linkId":"link0000001","url":"https://a.b","title":""}`), "cardId"},
		{"added bad linkId", pl(1, TypeLinkAdded, "memberAna01", `{"cardId":"card0000001","linkId":"nope","url":"https://a.b","title":""}`), "linkId"},
		{"added missing url", pl(1, TypeLinkAdded, "memberAna01", `{"cardId":"card0000001","linkId":"link0000001","title":""}`), "url"},
		{"added bad url", pl(1, TypeLinkAdded, "memberAna01", `{"cardId":"card0000001","linkId":"link0000001","url":"javascript:alert(1)","title":""}`), "url"},
		{"added missing title", pl(1, TypeLinkAdded, "memberAna01", `{"cardId":"card0000001","linkId":"link0000001","url":"https://a.b"}`), "title"},
		{"added title 201", pl(1, TypeLinkAdded, "memberAna01", `{"cardId":"card0000001","linkId":"link0000001","url":"https://a.b","title":"`+strings.Repeat("x", 201)+`"}`), "title"},
		{"deleted missing linkId", pl(1, TypeLinkDeleted, "memberAna01", `{"cardId":"card0000001"}`), "linkId"},
		{"deleted bad cardId", pl(1, TypeLinkDeleted, "memberAna01", `{"cardId":"x","linkId":"link0000001"}`), "cardId"},
	}
	for _, c := range invalid {
		err := Validate(mustPayload(t, c.payload))
		if err == nil {
			t.Errorf("%s: accepted", c.name)
			continue
		}
		if !errors.Is(err, ErrInvalidPayload) {
			t.Errorf("%s: error %v is not ErrInvalidPayload", c.name, err)
		}
		if !strings.Contains(err.Error(), c.field) {
			t.Errorf("%s: error %q does not name the field %q", c.name, err.Error(), c.field)
		}
	}
}

// depState returns a state with the cards c1..c4 in To do and the given blockedBy edges
// (pairs of the last two digits of the ids: 1→2 means card0000001 blocked by card0000002).
func depState(t *testing.T, edges ...[2]string) *State {
	t.Helper()
	s := newTestState(t)
	for i := 1; i <= 4; i++ {
		applySeq(t, s, i+1, ActorLinkOwner, mustPayload(t, pl(i+1, TypeCardCreated, "memberAna01",
			`{"cardId":"card000000`+string(rune('0'+i))+`","columnId":"colTodo0001","title":"C`+string(rune('0'+i))+`","after":null}`)))
	}
	for _, e := range edges {
		card := s.Cards[e[0]]
		card.BlockedBy = append(card.BlockedBy, e[1])
	}
	return s
}

// TestWouldCreateCycle pins the cycle check (PROTOCOL.md §4.5 rule 14): the same table as the
// TypeScript wouldCreateCycle test — self, direct, long, diamond, archived, unknown, and a
// 1000-card chain closing the loop without overflowing the stack.
func TestWouldCreateCycle(t *testing.T) {
	// Self.
	s := depState(t)
	if !s.WouldCreateCycle("card0000001", "card0000001") {
		t.Error("self dependency must be a cycle")
	}
	// Direct: B blocked by A already, so A blocked by B is a cycle.
	s = depState(t, [2]string{"card0000002", "card0000001"})
	if !s.WouldCreateCycle("card0000001", "card0000002") {
		t.Error("direct cycle not detected")
	}
	if s.WouldCreateCycle("card0000002", "card0000001") {
		t.Error("the existing edge alone is not a cycle")
	}
	// Long: A by B, B by C — C by A is a cycle.
	s = depState(t, [2]string{"card0000001", "card0000002"}, [2]string{"card0000002", "card0000003"})
	if !s.WouldCreateCycle("card0000003", "card0000001") {
		t.Error("long cycle not detected")
	}
	// Diamond: A by B, A by C, B by D, C by D — D by A would be a cycle, D by B is not.
	s = depState(t,
		[2]string{"card0000001", "card0000002"}, [2]string{"card0000001", "card0000003"},
		[2]string{"card0000002", "card0000004"}, [2]string{"card0000003", "card0000004"})
	if !s.WouldCreateCycle("card0000004", "card0000001") {
		t.Error("diamond closing the loop must be a cycle")
	}
	// B blocked by C is not a cycle: from C the edges reach D, never B.
	if s.WouldCreateCycle("card0000002", "card0000003") {
		t.Error("diamond without a loop must not be a cycle")
	}
	// Through an archived card: the edge still counts.
	s = depState(t, [2]string{"card0000002", "card0000001"})
	s.Cards["card0000002"].Archived = true
	if !s.WouldCreateCycle("card0000001", "card0000002") {
		t.Error("edges through archived cards count")
	}
	// Unknown cards: no edges, no cycle.
	s = depState(t)
	if s.WouldCreateCycle("card0000001", "card0009999") {
		t.Error("unknown blockedBy has no edges")
	}
	// A 1000-card chain closing the loop: true, and the iterative search must not overflow.
	s = NewState(Limits{})
	applySeq(t, s, 1, ActorLinkOwner, mustPayload(t, pl(1, TypeRoomCreated, "memberAna01", testRoom)))
	for i := 1; i <= 1000; i++ {
		id := fmt.Sprintf("card%07d", i)
		applySeq(t, s, i+1, ActorLinkOwner, mustPayload(t, pl(i+1, TypeCardCreated, "memberAna01",
			`{"cardId":"`+id+`","columnId":"colTodo0001","title":"C","after":null}`)))
	}
	for i := 1; i < 1000; i++ {
		s.Cards[fmt.Sprintf("card%07d", i)].BlockedBy = []string{fmt.Sprintf("card%07d", i+1)}
	}
	if !s.WouldCreateCycle("card0001000", "card0000001") {
		t.Error("1000-card cycle not detected")
	}
	if s.WouldCreateCycle("card0000001", "card0001000") {
		t.Error("the chain top blocks the head without a loop")
	}
}

// TestDecodePayloadExactKeys pins the key rule of PROTOCOL.md §4.2 "Decoding the payload": keys
// are compared exactly, a key that differs only in case is unknown, and the last duplicate wins.
func TestDecodePayloadExactKeys(t *testing.T) {
	const data = `,"at":1,"data":{"cardId":"card0000001"}`
	cases := []struct {
		name     string
		text     string
		wantType string
		wantErr  bool
	}{
		{"type in the wrong case", `{"v":1,"TYPE":"card.deleted","by":"memberAna01"` + data, "", true},
		{"type and TYPE", `{"v":1,"type":"card.deleted","TYPE":"card.archived","by":"memberAna01"` + data, TypeCardDeleted, false},
		{"type twice", `{"v":1,"type":"card.archived","type":"card.deleted","by":"memberAna01"` + data, TypeCardDeleted, false},
		{"by in the wrong case", `{"v":1,"type":"card.deleted","BY":"memberAna01"` + data, "", true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p, err := DecodePayload([]byte(c.text + "}"))
			if c.wantErr {
				if !errors.Is(err, ErrInvalidPayload) {
					t.Fatalf("err = %v, want ErrInvalidPayload", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("DecodePayload: %v", err)
			}
			if p.Type != c.wantType {
				t.Errorf("type = %q, want %q", p.Type, c.wantType)
			}
		})
	}
}

// TestDecodePayloadNumberForms pins the number rule for v and at: a JSON number with the same
// value (1, 1.0, 1e0) is accepted, a string, a bool, null or a missing key is not.
func TestDecodePayloadNumberForms(t *testing.T) {
	const rest = `"type":"card.deleted","by":"memberAna01","data":{"cardId":"card0000001"}`
	vCases := []struct {
		name    string
		raw     string // the "v" key, or "" when the key is absent
		wantErr bool
	}{
		{"v 1", `"v":1,`, false},
		{"v 1.0", `"v":1.0,`, false},
		{"v 1e0", `"v":1e0,`, false},
		{"v string", `"v":"1",`, true},
		{"v 2", `"v":2,`, true},
		{"v true", `"v":true,`, true},
		{"v null", `"v":null,`, true},
		{"v missing", ``, true},
	}
	for _, c := range vCases {
		t.Run(c.name, func(t *testing.T) {
			_, err := DecodePayload([]byte(`{` + c.raw + rest + `,"at":1}`))
			if gotErr := err != nil; gotErr != c.wantErr {
				t.Fatalf("err = %v, want error %v", err, c.wantErr)
			}
			if c.wantErr && !errors.Is(err, ErrInvalidPayload) {
				t.Fatalf("err = %v, want ErrInvalidPayload", err)
			}
		})
	}

	atCases := []struct {
		name    string
		raw     string // the "at" key, or "" when the key is absent
		wantAt  int64
		wantErr bool
	}{
		{"at 0", `"at":0`, 0, false},
		{"at 1e3", `"at":1e3`, 1000, false},
		{"at 1000.0", `"at":1000.0`, 1000, false},
		{"at 2^53-1", `"at":9007199254740991`, 9007199254740991, false},
		{"at 1.5", `"at":1.5`, 0, true},
		{"at -1", `"at":-1`, 0, true},
		{"at 2^53", `"at":9007199254740992`, 0, true},
		{"at string", `"at":"5"`, 0, true},
		{"at null", `"at":null`, 0, true},
		{"at missing", ``, 0, true},
	}
	for _, c := range atCases {
		t.Run(c.name, func(t *testing.T) {
			p, err := DecodePayload([]byte(`{"v":1,` + rest + `,` + c.raw + `}`))
			if c.wantErr {
				if !errors.Is(err, ErrInvalidPayload) {
					t.Fatalf("err = %v, want ErrInvalidPayload", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("DecodePayload: %v", err)
			}
			if p.At != c.wantAt {
				t.Errorf("at = %d, want %d", p.At, c.wantAt)
			}
		})
	}
}

// TestDecodePayloadNotAnObject: the plaintext must be one JSON object (PROTOCOL.md §4.2).
func TestDecodePayloadNotAnObject(t *testing.T) {
	for _, text := range []string{`null`, `[]`, `"x"`, `5`, `{"v":1,`} {
		t.Run(text, func(t *testing.T) {
			if _, err := DecodePayload([]byte(text)); !errors.Is(err, ErrInvalidPayload) {
				t.Fatalf("DecodePayload(%s) err = %v, want ErrInvalidPayload", text, err)
			}
		})
	}
}

// TestDecodeDataExactKeys pins decodeData (D-026): exact key names, the last duplicate wins,
// invalid UTF-8 becomes U+FFFD, and an error carries no payload text.
func TestDecodeDataExactKeys(t *testing.T) {
	type item struct {
		CardID string `json:"cardId"`
	}
	t.Run("case-variant key is ignored", func(t *testing.T) {
		var d item
		if err := decodeData([]byte(`{"cardId":"a","CARDID":"b"}`), &d); err != nil {
			t.Fatalf("decodeData: %v", err)
		}
		if d.CardID != "a" {
			t.Errorf("cardId = %q, want %q", d.CardID, "a")
		}
	})
	t.Run("last duplicate wins", func(t *testing.T) {
		var d item
		if err := decodeData([]byte(`{"cardId":"a","cardId":"b"}`), &d); err != nil {
			t.Fatalf("decodeData: %v", err)
		}
		if d.CardID != "b" {
			t.Errorf("cardId = %q, want %q", d.CardID, "b")
		}
	})
	t.Run("nested case-variant key is ignored", func(t *testing.T) {
		var d struct {
			Columns []item `json:"columns"`
		}
		if err := decodeData([]byte(`{"columns":[{"cardId":"a","CARDID":"b"}]}`), &d); err != nil {
			t.Fatalf("decodeData: %v", err)
		}
		if len(d.Columns) != 1 || d.Columns[0].CardID != "a" {
			t.Errorf("columns = %+v, want one entry with cardId %q", d.Columns, "a")
		}
	})
	t.Run("invalid UTF-8 becomes U+FFFD", func(t *testing.T) {
		var d item
		if err := decodeData([]byte("{\"cardId\":\"A\xff\"}"), &d); err != nil {
			t.Fatalf("decodeData: %v", err)
		}
		if d.CardID != "A\uFFFD" {
			t.Errorf("cardId = %q, want %q", d.CardID, "A\uFFFD")
		}
	})
	t.Run("wrong type is ErrInvalidPayload without details", func(t *testing.T) {
		var d item
		err := decodeData([]byte(`{"cardId":5}`), &d)
		if !errors.Is(err, ErrInvalidPayload) {
			t.Fatalf("err = %v, want ErrInvalidPayload", err)
		}
		if err.Error() != ErrInvalidPayload.Error() {
			t.Errorf("err = %q, want %q", err.Error(), ErrInvalidPayload.Error())
		}
	})
}

// TestApplyPlaintext: a decrypted payload is decoded and applied, a duplicate seq changes nothing
// (not even Ignored), and text that does not decode is counted in Ignored with LastSeq set.
func TestApplyPlaintext(t *testing.T) {
	room := []byte(pl(1, TypeRoomCreated, "memberAna01", testRoom))
	s := NewState(Limits{})
	env := func(seq int64) Envelope {
		return Envelope{Seq: seq, ID: fmt.Sprintf("evt%019d", seq), Actor: ActorLinkOwner, TS: 1795770000000 + seq*1000}
	}
	if !s.ApplyPlaintext(env(1), room) {
		t.Fatal("a valid payload was not applied")
	}
	if s.LastSeq != 1 || s.Ignored != 0 || len(s.Columns) != 2 {
		t.Fatalf("after apply: lastSeq %d, ignored %d, columns %d", s.LastSeq, s.Ignored, len(s.Columns))
	}
	// A duplicate seq changes nothing at all.
	if s.ApplyPlaintext(env(1), []byte(pl(1, TypeRoomRenamed, "memberAna01", `{"name":"Other"}`))) {
		t.Fatal("a duplicate seq was applied")
	}
	if s.LastSeq != 1 || s.Ignored != 0 || s.Name != "R" {
		t.Fatalf("after duplicate: lastSeq %d, ignored %d, name %q", s.LastSeq, s.Ignored, s.Name)
	}
	// Text that is not JSON sets LastSeq and counts in Ignored.
	if s.ApplyPlaintext(env(2), []byte(`{"v":1,`)) {
		t.Fatal("a payload that does not decode was applied")
	}
	if s.LastSeq != 2 || s.Ignored != 1 {
		t.Fatalf("after bad text: lastSeq %d, ignored %d", s.LastSeq, s.Ignored)
	}
}

// TestValidateUnknownTypeNoText: the unknown-type error carries no decrypted text (AGENTS.md rule
// 10).
func TestValidateUnknownTypeNoText(t *testing.T) {
	err := Validate(Payload{
		V: 1, Type: "secret-text-1234", By: "memberAna01", At: 1, Data: json.RawMessage(`{}`),
	})
	if !errors.Is(err, ErrUnknownType) {
		t.Fatalf("err = %v, want ErrUnknownType", err)
	}
	if strings.Contains(err.Error(), "secret-text-1234") {
		t.Errorf("error %q contains the payload's type text", err.Error())
	}
}

// TestLoweredLimitKeepsCards is the owner's example of OQ-21 option C (PROTOCOL.md §4.4): a board
// built while the limit was higher keeps every card and column after the limit is lowered. Only the
// sending app refuses a new one (P4-07, P3-05).
func TestLoweredLimitKeepsCards(t *testing.T) {
	t.Run("800 cards with a limit of 500", func(t *testing.T) {
		s := NewState(Limits{MaxCardsPerRoom: 500, MaxColumnsPerBoard: 20})
		applySeq(t, s, 1, ActorLinkOwner, mustPayload(t, pl(1, TypeRoomCreated, "memberAna01", testRoom)))
		for i := 1; i <= 800; i++ {
			id := fmt.Sprintf("card%07d", i)
			applySeq(t, s, i+1, ActorLinkOwner, mustPayload(t, pl(i+1, TypeCardCreated, "memberAna01",
				`{"cardId":"`+id+`","columnId":"colTodo0001","title":"C","after":null}`)))
		}
		if len(s.Cards) != 800 {
			t.Fatalf("cards = %d, want 800", len(s.Cards))
		}
		if s.Ignored != 0 {
			t.Errorf("ignored = %d, want 0", s.Ignored)
		}
	})

	t.Run("25 columns with a limit of 20", func(t *testing.T) {
		s := NewState(Limits{MaxCardsPerRoom: 1000, MaxColumnsPerBoard: 20})
		// room.created itself is not limited either: 25 columns arrive at once.
		var cols []string
		for i := 1; i <= 25; i++ {
			cols = append(cols, fmt.Sprintf(`{"columnId":"colC%07d","title":"C","done":false}`, i))
		}
		applySeq(t, s, 1, ActorLinkOwner, mustPayload(t, pl(1, TypeRoomCreated, "memberAna01",
			`{"name":"R","columns":[`+strings.Join(cols, ",")+`]}`)))
		if len(s.Columns) != 25 {
			t.Fatalf("columns = %d, want 25", len(s.Columns))
		}
		// A column created past the limit is applied too.
		applySeq(t, s, 2, ActorLinkOwner, mustPayload(t, pl(2, TypeColumnCreated, "memberAna01",
			`{"columnId":"colExtra001","title":"Extra","after":null}`)))
		if len(s.Columns) != 26 {
			t.Fatalf("columns = %d after column.created, want 26", len(s.Columns))
		}
		if s.Ignored != 0 {
			t.Errorf("ignored = %d, want 0", s.Ignored)
		}
	})
}

// TestMergeCases pins the -update lock of the Go vector runner (PROTOCOL.md §13): a case that is on
// disk keeps its expectedState, a difference in its events, limits or expectedDerived is an error,
// and a case that is only in the source is filled only with -update.
func TestMergeCases(t *testing.T) {
	srcCase := func(name string) vectorCase {
		return vectorCase{
			Name:   name,
			Events: []vectorEvent{ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3))},
		}
	}
	withState := func(name, state string) vectorCase {
		c := srcCase(name)
		c.ExpectedState = json.RawMessage(state)
		return c
	}

	t.Run("same case keeps the disk expectedState", func(t *testing.T) {
		cases, adds, err := mergeCases([]vectorCase{srcCase("a")}, []vectorCase{withState("a", `{"lastSeq":1}`)}, false)
		if err != nil {
			t.Fatal(err)
		}
		if len(adds) != 0 {
			t.Errorf("newNames = %v, want none", adds)
		}
		if len(cases) != 1 || string(cases[0].ExpectedState) != `{"lastSeq":1}` {
			t.Fatalf("cases = %+v, want the disk expectedState", cases)
		}
	})

	t.Run("changed events are an error, with and without -update", func(t *testing.T) {
		disk := withState("a", `{"lastSeq":1}`)
		disk.Events = []vectorEvent{ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, testRoom))}
		for _, upd := range []bool{false, true} {
			if _, _, err := mergeCases([]vectorCase{srcCase("a")}, []vectorCase{disk}, upd); err == nil {
				t.Errorf("update=%v: changed events accepted", upd)
			}
		}
	})

	t.Run("changed limits are an error", func(t *testing.T) {
		disk := withState("a", `{"lastSeq":1}`)
		disk.Limits = &Limits{MaxCardsPerRoom: 2, MaxColumnsPerBoard: 4}
		if _, _, err := mergeCases([]vectorCase{srcCase("a")}, []vectorCase{disk}, false); err == nil {
			t.Error("limits only on disk accepted")
		}
		src := srcCase("a")
		src.Limits = &Limits{MaxCardsPerRoom: 3, MaxColumnsPerBoard: 4}
		if _, _, err := mergeCases([]vectorCase{src}, []vectorCase{disk}, false); err == nil {
			t.Error("different limits accepted")
		}
	})

	t.Run("nil expectedDerived differs from an empty one", func(t *testing.T) {
		disk := withState("a", `{"lastSeq":1}`)
		disk.ExpectedDerived = &derivedSpec{}
		if _, _, err := mergeCases([]vectorCase{srcCase("a")}, []vectorCase{disk}, false); err == nil {
			t.Error("nil vs {} expectedDerived accepted")
		}
		src := srcCase("a")
		src.ExpectedDerived = &derivedSpec{}
		if _, _, err := mergeCases([]vectorCase{src}, []vectorCase{disk}, false); err != nil {
			t.Errorf("equal expectedDerived refused: %v", err)
		}
	})

	t.Run("a case only on disk is an error", func(t *testing.T) {
		if _, _, err := mergeCases(nil, []vectorCase{withState("b", `{"lastSeq":1}`)}, true); err == nil {
			t.Error("case only on disk accepted")
		}
	})

	t.Run("duplicate case names are an error", func(t *testing.T) {
		if _, _, err := mergeCases([]vectorCase{srcCase("a"), srcCase("a")}, nil, true); err == nil {
			t.Error("duplicate name in source accepted")
		}
		if _, _, err := mergeCases(nil, []vectorCase{withState("a", `{}`), withState("a", `{}`)}, true); err == nil {
			t.Error("duplicate name on disk accepted")
		}
	})

	t.Run("a new case needs -update and keeps the source order", func(t *testing.T) {
		src := []vectorCase{srcCase("a"), srcCase("b"), srcCase("c")}
		disk := []vectorCase{withState("a", `{"lastSeq":1}`), withState("c", `{"lastSeq":1}`)}
		if _, _, err := mergeCases(src, disk, false); err == nil {
			t.Error("new case without -update accepted")
		}
		cases, adds, err := mergeCases(src, disk, true)
		if err != nil {
			t.Fatal(err)
		}
		if len(adds) != 1 || adds[0] != "b" {
			t.Fatalf("newNames = %v, want [b]", adds)
		}
		if len(cases) != 3 || cases[0].Name != "a" || cases[1].Name != "b" || cases[2].Name != "c" {
			t.Fatalf("order = %v, want a, b, c", []string{cases[0].Name, cases[1].Name, cases[2].Name})
		}
		if len(cases[1].ExpectedState) != 0 {
			t.Errorf("new case carries an expectedState: %s", cases[1].ExpectedState)
		}
	})
}

// TestApplyCardRestoredNoColumnIgnored covers the last clause of PROTOCOL.md §4.5 rule 10: with no
// column at all, card.restored is ignored. No event sequence reaches that state (room.created needs
// a column and the last column is never deleted, rules 7 and 8), so the columns are cleared here.
func TestApplyCardRestoredNoColumnIgnored(t *testing.T) {
	s := newTestState(t)
	applySeq(t, s, 2, ActorLinkOwner, mustPayload(t, pl(2, TypeCardCreated, "memberAna01",
		`{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)))
	applySeq(t, s, 3, ActorLinkOwner, mustPayload(t, pl(3, TypeCardArchived, "memberAna01",
		`{"cardId":"card0000001"}`)))
	s.Columns = s.Columns[:0]

	applied := s.Apply(
		Envelope{Seq: 4, ID: "evt0000000000000000004", Actor: ActorLinkOwner, TS: 1795770004000},
		mustPayload(t, pl(4, TypeCardRestored, "memberAna01", `{"cardId":"card0000001"}`)))
	if applied {
		t.Error("card.restored with no column at all was applied")
	}
	card := s.Cards["card0000001"]
	if card == nil || !card.Archived {
		t.Fatalf("card is not archived: %+v", card)
	}
	if s.Ignored != 1 {
		t.Errorf("Ignored = %d, want 1", s.Ignored)
	}
	if s.LastSeq != 4 {
		t.Errorf("LastSeq = %d, want 4 (the seq is taken even when the event is ignored)", s.LastSeq)
	}
	if len(card.History) != 2 {
		t.Errorf("history = %d entries, want 2 (an ignored event adds none)", len(card.History))
	}
}

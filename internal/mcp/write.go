package mcp

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
)

// newID returns a fresh id for a card, label, checklist item or comment: 8 random bytes in
// base64url, 11 characters (PROTOCOL.md §1).
func newID() (string, error) {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("random id: %w", err)
	}
	return crypto.B64U(b), nil
}

// post builds one payload with by = the token's member id, checks it with events.Validate and
// appends it. An invalid payload is a bug of the tool and is never sent.
func (t *Tools) post(ctx context.Context, typ string, data any) (int64, error) {
	raw, err := json.Marshal(data)
	if err != nil {
		t.log.Error("invalid event built", "type", typ, "error", err)
		return 0, toolErrorf("Internal error: the tool built an invalid %s event.", typ)
	}
	p := events.Payload{V: 1, Type: typ, By: t.id.MemberID(), At: t.now().UnixMilli(), Data: raw}
	if err := events.Validate(p); err != nil {
		t.log.Error("invalid event built", "type", typ, "error", err)
		return 0, toolErrorf("Internal error: the tool built an invalid %s event.", typ)
	}
	seq, err := t.rc.Append(ctx, p)
	if err != nil {
		return 0, clientError(err, t.log)
	}
	return seq, nil
}

// requireEdit refuses a read token. Every write tool calls it first, before Load.
func (t *Tools) requireEdit() error {
	if !t.id.CanEdit() {
		return errReadOnly()
	}
	return nil
}

// newRandomID is newID as a tool error.
func newRandomID() (string, error) {
	id, err := newID()
	if err != nil {
		return "", toolErrorf("Could not create an id. Try again.")
	}
	return id, nil
}

// checkText checks a text field like the reducer does (PROTOCOL.md §4.3): the length in code
// points after ASCII trimming. It returns the trimmed text.
func checkText(field, s string, max int, required bool) (string, error) {
	trimmed := events.TrimASCII(s)
	if required && trimmed == "" {
		return "", toolErrorf("%s must not be empty.", field)
	}
	if utf8.RuneCountInString(trimmed) > max {
		return "", toolErrorf("%s is longer than %d characters.", field, max)
	}
	return trimmed, nil
}

// checkPriority accepts the five priorities of PROTOCOL.md §4.3.
func checkPriority(p string) error {
	switch p {
	case events.PriorityNone, events.PriorityLow, events.PriorityMedium, events.PriorityHigh, events.PriorityUrgent:
		return nil
	}
	return &ToolError{Msg: "Priority must be one of: none, low, medium, high, urgent."}
}

// checkDate accepts a calendar date YYYY-MM-DD.
func checkDate(field, s string) error {
	if _, err := time.Parse("2006-01-02", s); err != nil || !events.IsCalendarDate(s) {
		return toolErrorf("%s must be a date like 2026-12-31.", field)
	}
	return nil
}

// lastCardID is the last card of the column that is not exclude, or nil (JSON null) — the
// "after" that puts a card at the bottom.
func lastCardID(col *events.Column, exclude string) *string {
	for i := len(col.Cards) - 1; i >= 0; i-- {
		if col.Cards[i] != exclude {
			id := col.Cards[i]
			return &id
		}
	}
	return nil
}

// activeCards is the number of non-archived cards in the column's list.
func activeCards(st *events.State, col *events.Column) int {
	n := 0
	for _, id := range col.Cards {
		if c, ok := st.Cards[id]; ok && !c.Archived {
			n++
		}
	}
	return n
}

// columnOf returns the column with the id (it must exist).
func columnOf(st *events.State, id string) *events.Column {
	return &st.Columns[st.ColumnIndex(id)]
}

// columnFull returns the column-limit sentence when the column has a limit and is full.
func columnFull(st *events.State, col *events.Column) error {
	if col.Limit == nil {
		return nil
	}
	if n := activeCards(st, col); n >= *col.Limit {
		return toolErrorf("Column limit reached (%d/%d) in %s.", n, *col.Limit, oneLine(col.Title))
	}
	return nil
}

// resolveMember turns a member reference into a member id (P3-05 step 5): "me", "ai"/"@ai", an
// exact member id, or a unique member name (case-insensitive, a leading "@" removed). self
// reports that the reference was "me".
func (t *Tools) resolveMember(st *events.State, ref string) (id string, self bool, err error) {
	r := cleanID(ref)
	switch {
	case r == "me":
		return t.id.MemberID(), true, nil
	case r == "ai" || r == "@ai":
		return "ai", false, nil
	}
	if _, ok := st.Members[r]; ok {
		return r, false, nil
	}
	name := strings.TrimPrefix(strings.TrimSpace(ref), "@")
	var ids []string
	for _, mid := range sortedKeys(st.Members) {
		if strings.EqualFold(st.Members[mid].Name, name) {
			ids = append(ids, mid)
		}
	}
	switch len(ids) {
	case 1:
		return ids[0], false, nil
	case 0:
		parts := make([]string, 0, len(st.Members)+1)
		for _, mid := range sortedMembers(st) {
			parts = append(parts, fmt.Sprintf("%s (%s)", oneLine(st.Members[mid].Name), mid))
		}
		parts = append(parts, "any agent (ai)")
		return "", false, toolErrorf("Member %q not found. Members: %s.", name, strings.Join(parts, ", "))
	default:
		return "", false, toolErrorf("More than one member is named %q; use a member id: %s.", name, strings.Join(ids, ", "))
	}
}

// selfJoinNote is appended to a tool's text when it posted the token's member.joined.
const selfJoinNote = ` Added this token to the board as "Agent".`

// joinedDone is what succeeded after the self-join, for the partial-failure text.
const joinedDone = `Added this token to the board as "Agent"`

// needsSelfJoin reports whether the token is not a member of the board yet.
func (t *Tools) needsSelfJoin(st *events.State) bool {
	_, ok := st.Members[t.id.MemberID()]
	return !ok
}

// ensureSelfMember posts member.joined for the token (name "Agent", kind agent) when the token is
// not a member yet (OQ-23, option A); a member already is left alone (nothing posted).
func (t *Tools) ensureSelfMember(ctx context.Context, st *events.State) error {
	if !t.needsSelfJoin(st) {
		return nil
	}
	_, err := t.post(ctx, events.TypeMemberJoined, events.MemberJoined{
		MemberID: t.id.MemberID(), Name: "Agent", Kind: events.KindAgent,
	})
	return err
}

// steps tracks what a multi-event tool posted, so a failure after the first event says what
// succeeded (P3-05 step 1).
type steps struct {
	done string // e.g. `Created card c4rd0000010`; "" while nothing was posted
}

// fail builds the error of a failed event: the error as it is when nothing was posted yet, else
// "<done>, but <what> failed: <reason>".
func (s *steps) fail(what string, err error) error {
	if s.done == "" {
		return err
	}
	return toolErrorf("%s, but %s failed: %s", s.done, what, err.Error())
}

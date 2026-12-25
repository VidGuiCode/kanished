package mcp

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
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

// maxEventBlob is the server's limit of one encrypted event (PROTOCOL.md §4.1).
const maxEventBlob = 64 << 10

// blobOverhead is what a blob adds to its plaintext: version byte, nonce and tag (PROTOCOL.md §3).
const blobOverhead = 1 + 12 + 16

// marshalPlain encodes v without HTML escaping, as events.Encrypt does: "<" takes one byte, not six.
func marshalPlain(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

// build makes one payload with by = the token's member id and checks it with events.Validate and
// against the size of one event. An invalid payload is a bug of the tool and is never sent. A tool
// that posts several events builds the large one before it posts the first.
func (t *Tools) build(typ string, data any) (events.Payload, error) {
	raw, err := marshalPlain(data)
	if err != nil {
		t.log.Error("invalid event built", "type", typ, "error", err)
		return events.Payload{}, toolErrorf("Internal error: the tool built an invalid %s event.", typ)
	}
	p := events.Payload{V: 1, Type: typ, By: t.id.MemberID(), At: t.now().UnixMilli(), Data: raw}
	if err := events.Validate(p); err != nil {
		t.log.Error("invalid event built", "type", typ, "error", err)
		return events.Payload{}, toolErrorf("Internal error: the tool built an invalid %s event.", typ)
	}
	whole, err := marshalPlain(p)
	if err != nil {
		return events.Payload{}, toolErrorf("Internal error: the tool built an invalid %s event.", typ)
	}
	if size := base64.RawURLEncoding.EncodedLen(len(whole) + blobOverhead); size > maxEventBlob {
		return events.Payload{}, toolErrorf("The text is too large to save: it needs %d KB and one change can hold %d KB. "+
			"Characters outside plain English letters take more room. Shorten the text.", (size+1023)/1024, maxEventBlob/1024)
	}
	return p, nil
}

// post builds one payload and appends it. An event that the reducer ignored, because the board
// changed at the same moment, is ErrNotApplied, except when the board already is as wanted. When the
// board cannot be read after the write, nobody knows whether the event had an effect: ErrUnconfirmed.
func (t *Tools) post(ctx context.Context, typ string, data any) (int64, error) {
	p, err := t.build(typ, data)
	if err != nil {
		return 0, err
	}
	seq, err := t.rc.Append(ctx, p)
	if err != nil {
		return 0, clientError(err, t.log)
	}
	applied, known := t.rc.Applied(seq)
	if !known {
		if _, err := t.rc.Load(ctx); err == nil {
			applied, known = t.rc.Applied(seq)
		}
		if !known {
			return 0, ErrUnconfirmed
		}
	}
	if !applied {
		if st, err := t.rc.Load(ctx); err == nil && alreadySo(st, data) {
			return seq, nil
		}
		return 0, ErrNotApplied
	}
	return seq, nil
}

// alreadySo reports whether the board already is as an ignored event wanted it: someone else made
// the same change first.
func alreadySo(st *events.State, data any) bool {
	card := func(id string) *events.Card {
		if c := st.Cards[id]; c != nil {
			return c
		}
		return &events.Card{}
	}
	switch d := data.(type) {
	case events.CardLabeled:
		return containsID(card(d.CardID).Labels, d.LabelID)
	case events.CardAssigned:
		return containsID(card(d.CardID).Assignees, d.MemberID)
	case events.DependencyAdded:
		return containsID(card(d.CardID).BlockedBy, d.BlockedBy)
	case events.CardArchived:
		return card(d.CardID).Archived
	case events.CardUnlabeled:
		return st.Cards[d.CardID] != nil && !containsID(card(d.CardID).Labels, d.LabelID)
	case events.CardUnassigned:
		return st.Cards[d.CardID] != nil && !containsID(card(d.CardID).Assignees, d.MemberID)
	case events.DependencyRemoved:
		return st.Cards[d.CardID] != nil && !containsID(card(d.CardID).BlockedBy, d.BlockedBy)
	case events.CardRestored:
		return st.Cards[d.CardID] != nil && !card(d.CardID).Archived
	case events.ChecklistDeleted:
		return st.Cards[d.CardID] != nil && !hasItem(card(d.CardID), d.ItemID)
	}
	return false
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
	ids := membersNamed(st, name)
	if len(ids) == 0 {
		ids = membersNamed(st, unescapeInline(name))
	}
	switch len(ids) {
	case 1:
		return ids[0], false, nil
	case 0:
		members := sortedMembers(st)
		list := joinItems(errorItems, ", ", len(members), func(i int) string {
			return fmt.Sprintf("%s (`%s`)", listed(st.Members[members[i]].Name), members[i])
		})
		if list != "" {
			list += ", "
		}
		return "", false, toolErrorf("Member %q not found. Members: %sany agent (`ai`).", name, list)
	default:
		return "", false, toolErrorf("More than one member is named %q; use a member id: %s.", name, someIDs(ids))
	}
}

// membersNamed returns the ids of the members with the name, as columnsTitled does it.
func membersNamed(st *events.State, name string) []string {
	var ids []string
	for _, mid := range sortedKeys(st.Members) {
		if sameName(st.Members[mid].Name, name) {
			ids = append(ids, mid)
		}
	}
	return ids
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

package events

import (
	"bytes"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"io"
	"math"
	"slices"
	"strings"
	"unicode/utf8"
)

// maxSnapshotText is the size guard of LoadState, in UTF-16 code units like the browser's
// MAX_SNAPSHOT_TEXT: the server accepts request bodies up to 8 MiB (PROTOCOL.md §6.1), so a longer
// plaintext can never have been stored.
const maxSnapshotText = 8 * 1024 * 1024

// errSnapshot is the error of a refused snapshot. The reason is a fixed text: it never holds a
// value of the snapshot, which is decrypted content.
func errSnapshot(reason string) error {
	return fmt.Errorf("state: %s", reason)
}

// LoadState parses and fully checks a snapshot plaintext, the inverse of CanonicalJSON. It
// follows the browser's parseSnapshotState (web/src/model/snapshot.ts) exactly, so both refuse
// the same snapshots (PROTOCOL.md §5, §6.3, P3-11):
//   - JSON is read like JavaScript's JSON.parse: key names are exact (a key that differs only in
//     case is an unknown key), and of a duplicate key the last one wins and replaces the first;
//   - the shape is exact: every key of §5 is present, no other key, every value has its type;
//   - the cross-references hold: a card listed in a column exists, is not archived, names that
//     column and is listed once; every card that is not archived is listed;
//   - the content follows the reducer rules of §6.3.
//
// Any mismatch returns an error, and the caller loads the room from its events instead.
func LoadState(b []byte, l Limits) (*State, error) {
	// No text has more units than bytes, so most need no count.
	if len(b) > maxSnapshotText && utf16Len(b) > maxSnapshotText {
		return nil, errSnapshot("snapshot too large")
	}
	s, ok, err := readSnapshot(b)
	if err != nil {
		return nil, errSnapshot("not JSON")
	}
	if !ok {
		return nil, errSnapshot("not a board state")
	}
	if !snapshotCrossRefsOK(s) {
		return nil, errSnapshot("broken card or column reference")
	}
	if !snapshotRulesOK(s) {
		return nil, errSnapshot("content breaks a reducer rule")
	}
	s.limits = l
	if s.limits.MaxCardsPerRoom <= 0 {
		s.limits.MaxCardsPerRoom = DefaultMaxCardsPerRoom
	}
	if s.limits.MaxColumnsPerBoard <= 0 {
		s.limits.MaxColumnsPerBoard = DefaultMaxColumnsPerBoard
	}
	return s, nil
}

// utf16Len is the length JavaScript gives the decoded text: one unit per code point, two for a
// code point above U+FFFF. An invalid byte counts as one U+FFFD, as the browser's decodeUtf8 makes it.
func utf16Len(b []byte) int {
	n := 0
	for len(b) > 0 {
		r, size := utf8.DecodeRune(b)
		b = b[size:]
		n++
		if r > 0xFFFF {
			n++
		}
	}
	return n
}

// snapshotReader reads the JSON of a snapshot like JavaScript's JSON.parse, but keeps only what has its
// place in a board: a value of a wrong shape is read over at once. Any edit credential may store a
// snapshot, and 8 MiB of small junk values would take several hundred MB as a tree.
//
// Every method reads exactly one value and reports whether that has the right shape. A wrong value
// does not end the reading: a later one under the same key replaces it. err is the first error of the
// JSON itself; after it every method reports false.
type snapshotReader struct {
	dec *jsontext.Decoder
	err error
}

// readSnapshot reads the whole plaintext. Its error says only that the text is not JSON.
func readSnapshot(b []byte) (s *State, ok bool, err error) {
	// The Decoder reads from a bytes.Buffer without a copy of the text.
	r := &snapshotReader{dec: jsontext.NewDecoder(bytes.NewBuffer(b),
		jsontext.AllowDuplicateNames(true), jsontext.AllowInvalidUTF8(true))}
	s, ok = r.state()
	if r.err != nil {
		return nil, false, r.err
	}
	if _, err := r.dec.ReadToken(); !errors.Is(err, io.EOF) {
		return nil, false, errors.New("data after the JSON value")
	}
	return s, ok, nil
}

// token reads the next token. It is void after the next call of the Decoder.
func (r *snapshotReader) token() jsontext.Token {
	tok, err := r.dec.ReadToken()
	if err != nil && r.err == nil {
		r.err = err
	}
	return tok
}

// starts reports whether the next value is of one of the kinds, and reads over any other one.
func (r *snapshotReader) starts(kinds ...jsontext.Kind) bool {
	if r.err != nil {
		return false
	}
	if slices.Contains(kinds, r.dec.PeekKind()) {
		return true
	}
	r.skip()
	return false
}

// skip reads over one value.
func (r *snapshotReader) skip() {
	if err := r.dec.SkipValue(); err != nil && r.err == nil {
		r.err = err
	}
}

func (r *snapshotReader) text() (string, bool) {
	if !r.starts('"') {
		return "", false
	}
	return r.token().String(), r.err == nil
}

// textOf reads a text that valid accepts.
func (r *snapshotReader) textOf(valid func(string) bool) (string, bool) {
	s, ok := r.text()
	return s, ok && valid(s)
}

func (r *snapshotReader) boolean() (bool, bool) {
	if !r.starts('t', 'f') {
		return false, false
	}
	return r.token().Kind() == 't', r.err == nil
}

// integer reads a number that asInt accepts.
func (r *snapshotReader) integer() (int64, bool) {
	if !r.starts('0') {
		return 0, false
	}
	// A number too large for float64 is infinite in JavaScript, so it is no integer.
	f, err := r.token().Float()
	if err != nil {
		return 0, false
	}
	return asInt(f)
}

// time reads a time of the state (§6.3): an integer from 0 to maxTime.
func (r *snapshotReader) time() (int64, bool) {
	n, ok := r.integer()
	return n, ok && n >= 0 && n <= maxTime
}

// date reads a §5 date: null (nil) or a calendar date.
func (r *snapshotReader) date() (*string, bool) {
	if !r.starts('n', '"') {
		return nil, false
	}
	if r.dec.PeekKind() == 'n' {
		r.token()
		return nil, r.err == nil
	}
	s, ok := r.textOf(IsCalendarDate)
	return &s, ok
}

// object reads an object with exactly these keys, of which the last optional ones may be missing. read
// reads the value of the key with that index; of a key that comes twice the last value counts.
func (r *snapshotReader) object(keys []string, optional int, read func(key int) bool) bool {
	if !r.starts('{') {
		return false
	}
	r.token()
	good := true
	var seen, bad uint32 // one bit for each key
	for r.err == nil && r.dec.PeekKind() != '}' {
		key := slices.Index(keys, r.token().String())
		if good = good && key >= 0; !good {
			r.skip()
			continue
		}
		seen |= 1 << key
		if read(key) {
			bad &^= 1 << key
		} else {
			bad |= 1 << key
		}
	}
	r.token()
	required := uint32(1)<<(len(keys)-optional) - 1
	return r.err == nil && good && bad == 0 && seen&required == required
}

// readRecords reads an object whose keys are ids. Of a key that comes twice the last value counts.
func readRecords[T any](r *snapshotReader, validID func(string) bool, read func() (T, bool)) (map[string]T, bool) {
	if !r.starts('{') {
		return nil, false
	}
	r.token()
	out, bad, good := map[string]T{}, map[string]bool{}, true
	for r.err == nil && r.dec.PeekKind() != '}' {
		id := r.token().String()
		if good = good && validID(id); !good {
			r.skip()
			continue
		}
		if v, ok := read(); ok {
			out[id] = v
			delete(bad, id)
		} else {
			delete(out, id)
			bad[id] = true
		}
	}
	r.token()
	return out, r.err == nil && good && len(bad) == 0
}

// readList reads an array of at most limit values.
func readList[T any](r *snapshotReader, limit int, read func() (T, bool)) ([]T, bool) {
	if !r.starts('[') {
		return nil, false
	}
	r.token()
	out, good := []T{}, true
	for r.err == nil && r.dec.PeekKind() != ']' {
		if good = good && len(out) < limit; !good {
			r.skip()
			continue
		}
		var v T
		if v, good = read(); good {
			out = append(out, v)
		}
	}
	r.token()
	return out, r.err == nil && good
}

// ids reads a list of ids that valid accepts.
func (r *snapshotReader) ids(valid func(string) bool) ([]string, bool) {
	return readList(r, math.MaxInt, func() (string, bool) { return r.textOf(valid) })
}

// asInt is JavaScript's Number.isInteger limited to the integers a float64 holds exactly
// (|v| <= 2^53 - 1), so the value fits int64 without loss.
func asInt(f float64) (int64, bool) {
	if f != math.Trunc(f) || math.Abs(f) > float64(maxAT) {
		return 0, false
	}
	return int64(f), true
}

// maxTime is the last millisecond a JavaScript Date can hold: the browser cannot show a later time.
const maxTime = 8_640_000_000_000_000

// validActorID follows §6.3 for history and audit `by`: a member id of §1 or "ai".
func validActorID(s string) bool { return validMemberID(s) || s == "ai" }

// state reads the board state of §5.
func (r *snapshotReader) state() (*State, bool) {
	s := &State{}
	ok := r.object([]string{"name", "members", "columns", "cards", "labels", "audit", "lastSeq", "ignored"}, 0, func(key int) (ok bool) {
		switch key {
		case 0:
			s.Name, ok = r.text()
		case 1:
			s.Members, ok = readRecords(r, validMemberID, r.member)
		case 2:
			s.Columns, ok = readList(r, math.MaxInt, r.column)
		case 3:
			s.Cards, ok = readRecords(r, validShortID, r.card)
		case 4:
			s.Labels, ok = readRecords(r, validShortID, r.label)
		case 5:
			s.Audit, ok = readList(r, MaxAudit, r.auditEntry)
		case 6:
			s.LastSeq, ok = r.integer()
			ok = ok && s.LastSeq >= 1
		case 7:
			var n int64
			n, ok = r.integer()
			s.Ignored, ok = int(n), ok && n >= 0
		}
		return ok
	})
	return s, ok
}

func (r *snapshotReader) member() (m Member, ok bool) {
	ok = r.object([]string{"name", "kind"}, 0, func(key int) (ok bool) {
		if key == 0 {
			m.Name, ok = r.text()
		} else {
			m.Kind, ok = r.textOf(func(s string) bool { return memberKinds[s] })
		}
		return ok
	})
	return m, ok
}

func (r *snapshotReader) label() (l Label, ok bool) {
	ok = r.object([]string{"name", "color"}, 0, func(key int) (ok bool) {
		if key == 0 {
			l.Name, ok = r.text()
		} else {
			l.Color, ok = r.text()
		}
		return ok
	})
	return l, ok
}

func (r *snapshotReader) column() (c Column, ok bool) {
	ok = r.object([]string{"columnId", "title", "done", "limit", "cards"}, 0, func(key int) (ok bool) {
		switch key {
		case 0:
			c.ColumnID, ok = r.text()
		case 1:
			c.Title, ok = r.text()
		case 2:
			c.Done, ok = r.boolean()
		case 3:
			c.Limit, ok = r.columnLimit()
		case 4:
			c.Cards, ok = r.ids(validShortID)
		}
		return ok
	})
	return c, ok
}

// columnLimit reads null (nil) or a number from 1 to MaxColumnLimit.
func (r *snapshotReader) columnLimit() (*int, bool) {
	if !r.starts('n', '0') {
		return nil, false
	}
	if r.dec.PeekKind() == 'n' {
		r.token()
		return nil, r.err == nil
	}
	n, ok := r.integer()
	limit := int(n)
	return &limit, ok && n >= 1 && n <= MaxColumnLimit
}

// cardKeys are the keys of a card (§5).
var cardKeys = []string{
	"title", "description", "columnId", "archived", "priority", "startDate", "dueDate",
	"assignees", "labels", "checklist", "comments", "links", "blockedBy", "createdBy",
	"createdAt", "history",
}

func (r *snapshotReader) card() (*Card, bool) {
	c := &Card{}
	ok := r.object(cardKeys, 0, func(key int) (ok bool) {
		switch cardKeys[key] {
		case "title":
			c.Title, ok = r.text()
		case "description":
			c.Description, ok = r.text()
		case "columnId":
			c.ColumnID, ok = r.text()
		case "archived":
			c.Archived, ok = r.boolean()
		case "priority":
			c.Priority, ok = r.textOf(func(s string) bool { return priorities[s] })
		case "startDate":
			c.StartDate, ok = r.date()
		case "dueDate":
			c.DueDate, ok = r.date()
		case "assignees":
			ai := 0 // it is short, and may be there once
			c.Assignees, ok = r.ids(func(id string) bool {
				if id == "ai" {
					ai++
				}
				return validActorID(id) && ai <= 1
			})
		case "labels":
			c.Labels, ok = r.ids(validShortID)
		case "checklist":
			c.Checklist, ok = readList(r, math.MaxInt, r.checklistItem)
		case "comments":
			c.Comments, ok = readList(r, math.MaxInt, r.comment)
		case "links":
			c.Links, ok = readList(r, math.MaxInt, r.cardLink)
		case "blockedBy":
			c.BlockedBy, ok = r.ids(validShortID)
		case "createdBy":
			c.CreatedBy, ok = r.text()
		case "createdAt":
			c.CreatedAt, ok = r.time()
		case "history":
			c.History, ok = readList(r, MaxHistoryPerCard, r.historyEntry)
		}
		return ok
	})
	return c, ok
}

func (r *snapshotReader) checklistItem() (it ChecklistItem, ok bool) {
	ok = r.object([]string{"itemId", "text", "done"}, 0, func(key int) (ok bool) {
		switch key {
		case 0:
			it.ItemID, ok = r.text()
		case 1:
			it.Text, ok = r.text()
		case 2:
			it.Done, ok = r.boolean()
		}
		return ok
	})
	return it, ok
}

func (r *snapshotReader) comment() (c Comment, ok bool) {
	ok = r.object([]string{"commentId", "by", "at", "text", "edited"}, 0, func(key int) (ok bool) {
		switch key {
		case 0:
			c.CommentID, ok = r.text()
		case 1:
			c.By, ok = r.text()
		case 2:
			c.At, ok = r.time()
		case 3:
			c.Text, ok = r.text()
		case 4:
			c.Edited, ok = r.boolean()
		}
		return ok
	})
	return c, ok
}

func (r *snapshotReader) cardLink() (l CardLink, ok bool) {
	ok = r.object([]string{"linkId", "url", "title"}, 0, func(key int) (ok bool) {
		switch key {
		case 0:
			l.LinkID, ok = r.text()
		case 1:
			l.URL, ok = r.text()
		case 2:
			l.Title, ok = r.text()
		}
		return ok
	})
	return l, ok
}

// historyEntry reads seq >= 1, type, by (a member id or "ai"), at (a time of the state), and the
// optional cardId and columnId.
func (r *snapshotReader) historyEntry() (e HistoryEntry, ok bool) {
	ok = r.object([]string{"seq", "type", "by", "at", "cardId", "columnId"}, 2, func(key int) (ok bool) {
		switch key {
		case 0:
			e.Seq, ok = r.integer()
			ok = ok && e.Seq >= 1
		case 1:
			e.Type, ok = r.text()
		case 2:
			e.By, ok = r.textOf(validActorID)
		case 3:
			e.At, ok = r.time()
		case 4:
			e.CardID, ok = r.textOf(validShortID)
		case 5:
			e.ColumnID, ok = r.textOf(validShortID)
		}
		return ok
	})
	return e, ok
}

// auditEntry reads a historyEntry with an actor.
func (r *snapshotReader) auditEntry() (e AuditEntry, ok bool) {
	ok = r.object([]string{"seq", "type", "by", "at", "actor", "cardId", "columnId"}, 2, func(key int) (ok bool) {
		switch key {
		case 0:
			e.Seq, ok = r.integer()
			ok = ok && e.Seq >= 1
		case 1:
			e.Type, ok = r.text()
		case 2:
			e.By, ok = r.textOf(validActorID)
		case 3:
			e.At, ok = r.time()
		case 4:
			e.Actor, ok = r.text()
		case 5:
			e.CardID, ok = r.textOf(validShortID)
		case 6:
			e.ColumnID, ok = r.textOf(validShortID)
		}
		return ok
	})
	return e, ok
}

// snapshotCrossRefsOK checks the column lists: a listed card exists, is not archived, is listed
// in exactly one column and names that column; a card that is not archived is listed.
func snapshotCrossRefsOK(s *State) bool {
	listed := map[string]bool{}
	for _, col := range s.Columns {
		for _, id := range col.Cards {
			c, ok := s.Cards[id]
			if !ok || c.Archived || listed[id] || c.ColumnID != col.ColumnID {
				return false
			}
			listed[id] = true
		}
	}
	for id, c := range s.Cards {
		if !c.Archived && !listed[id] {
			return false
		}
	}
	return true
}

// trimmedText reports whether s has no ASCII whitespace at its ends and 1..max code points — the
// form the reducer stores for every required text.
func trimmedText(s string, max int) bool {
	return TrimASCII(s) == s && s != "" && runeLen(s) <= max
}

// trimmedWithin is trimmedText without the non-empty part (the room name may be "").
func trimmedWithin(s string, max int) bool {
	return TrimASCII(s) == s && runeLen(s) <= max
}

// snapshotRulesOK checks the content rules of PROTOCOL.md §6.3: what the reducer guarantees. Any
// edit credential may store a snapshot, so a reader refuses one the reducer could not have
// produced. Card and column counts are not checked: the limits may be lowered later and existing
// cards always stay (OQ-21).
func snapshotRulesOK(s *State) bool {
	if !trimmedWithin(s.Name, MaxRoomName) {
		return false
	}
	for id, m := range s.Members {
		if !validMemberID(id) || !trimmedText(m.Name, MaxMemberName) {
			return false
		}
	}
	keys := map[string]bool{}
	for id, l := range s.Labels {
		if !validShortID(id) || !trimmedText(l.Name, MaxLabelName) || !labelColors[l.Color] {
			return false
		}
		k := LabelKey(l.Name)
		// Two names that differed only in a broken character are both U+FFFD once decoded. Snapshots
		// hold such labels from before the rule of §4.2, and their rooms must still open.
		if keys[k] && !strings.ContainsRune(k, utf8.RuneError) {
			return false
		}
		keys[k] = true
	}
	columns := map[string]bool{}
	for _, col := range s.Columns {
		if !validShortID(col.ColumnID) || columns[col.ColumnID] || !trimmedText(col.Title, MaxColumnTitle) {
			return false
		}
		columns[col.ColumnID] = true
	}
	for id, c := range s.Cards {
		if !snapshotCardOK(s, id, c) {
			return false
		}
	}
	return len(s.Audit) <= MaxAudit
}

// snapshotCardOK checks the §6.3 rules of one card.
func snapshotCardOK(s *State, id string, c *Card) bool {
	if !validShortID(id) || !trimmedText(c.Title, MaxCardTitle) {
		return false
	}
	if runeLen(TrimASCII(c.Description)) > MaxDescription {
		return false
	}
	if !validShortID(c.ColumnID) || !validMemberID(c.CreatedBy) {
		return false
	}
	if c.StartDate != nil && c.DueDate != nil && *c.StartDate > *c.DueDate {
		return false
	}
	if len(c.History) > MaxHistoryPerCard {
		return false
	}
	return uniqueRefs(c.Assignees, func(a string) bool { _, ok := s.Members[a]; return ok || a == "ai" }) &&
		uniqueRefs(c.Labels, func(l string) bool { _, ok := s.Labels[l]; return ok }) &&
		uniqueRefs(c.BlockedBy, func(b string) bool { _, ok := s.Cards[b]; return ok && b != id }) &&
		checklistOK(c.Checklist) && commentsOK(c.Comments) && linksOK(c.Links)
}

// uniqueRefs reports whether every id passes exists and no id repeats.
func uniqueRefs(ids []string, exists func(string) bool) bool {
	seen := map[string]bool{}
	for _, id := range ids {
		if !exists(id) || seen[id] {
			return false
		}
		seen[id] = true
	}
	return true
}

// checklistOK: valid unique item ids, trimmed non-empty text within the limit.
func checklistOK(items []ChecklistItem) bool {
	seen := map[string]bool{}
	for _, it := range items {
		if !validShortID(it.ItemID) || seen[it.ItemID] || !trimmedText(it.Text, MaxChecklist) {
			return false
		}
		seen[it.ItemID] = true
	}
	return true
}

// commentsOK: valid unique comment ids, a member id as author, and 1..MaxComment code points
// after trimming (the stored text keeps its own whitespace).
func commentsOK(items []Comment) bool {
	seen := map[string]bool{}
	for _, c := range items {
		if !validShortID(c.CommentID) || seen[c.CommentID] || !validMemberID(c.By) {
			return false
		}
		seen[c.CommentID] = true
		if n := runeLen(TrimASCII(c.Text)); n < 1 || n > MaxComment {
			return false
		}
	}
	return true
}

// linksOK: valid unique link ids, a trimmed URL that passes the link rule, a trimmed title within
// the limit.
func linksOK(items []CardLink) bool {
	seen := map[string]bool{}
	for _, l := range items {
		if !validShortID(l.LinkID) || seen[l.LinkID] {
			return false
		}
		seen[l.LinkID] = true
		if TrimASCII(l.URL) != l.URL || !IsLinkURL(l.URL) || !trimmedWithin(l.Title, MaxLinkTitle) {
			return false
		}
	}
	return true
}

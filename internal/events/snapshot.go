package events

import (
	"bytes"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"io"
	"math"
	"strings"
	"unicode/utf8"
)

// maxSnapshotText is the size guard of LoadState, in UTF-16 code units like the browser's
// MAX_SNAPSHOT_TEXT: the server accepts request bodies up to 8 MiB (PROTOCOL.md §6.1), so a longer
// plaintext can never have been stored.
const maxSnapshotText = 8 * 1024 * 1024

// errSnapshot is the error of a refused snapshot. The reason is a fixed text: it never holds a
// value of the snapshot (AGENTS.md rule 10).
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
	if utf16Len(b) > maxSnapshotText {
		return nil, errSnapshot("snapshot too large")
	}
	tree, err := decodeTree(b)
	if err != nil {
		return nil, errSnapshot("not JSON")
	}
	s, err := parseSnapshot(tree)
	if err != nil {
		return nil, err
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
	for _, r := range string(b) {
		n++
		if r > 0xFFFF {
			n++
		}
	}
	return n
}

// decodeTree parses JSON like JavaScript's JSON.parse into map[string]any, []any, string,
// float64, bool and nil. Of a duplicate key the last value replaces the earlier one; encoding/json
// v2 would merge two objects under the same key, so the tree is built here from the tokens.
func decodeTree(b []byte) (any, error) {
	dec := jsontext.NewDecoder(bytes.NewReader(b),
		jsontext.AllowDuplicateNames(true),
		jsontext.AllowInvalidUTF8(true),
	)
	v, err := readTree(dec)
	if err != nil {
		return nil, err
	}
	if _, err := dec.ReadToken(); !errors.Is(err, io.EOF) {
		return nil, errors.New("data after the JSON value")
	}
	return v, nil
}

// readTree reads one JSON value from dec.
func readTree(dec *jsontext.Decoder) (any, error) {
	tok, err := dec.ReadToken()
	if err != nil {
		return nil, err
	}
	switch tok.Kind() {
	case 'n':
		return nil, nil
	case 't', 'f':
		return tok.Bool(), nil
	case '"':
		return tok.String(), nil
	case '0':
		// A number too large for float64 is ±Infinity in JavaScript; it is never an integer.
		f, err := tok.Float()
		if err != nil {
			f = math.Inf(1)
			if strings.HasPrefix(tok.String(), "-") {
				f = math.Inf(-1)
			}
		}
		return f, nil
	case '{':
		m := map[string]any{}
		for {
			if dec.PeekKind() == '}' {
				if _, err := dec.ReadToken(); err != nil {
					return nil, err
				}
				return m, nil
			}
			nameTok, err := dec.ReadToken()
			if err != nil {
				return nil, err
			}
			name := nameTok.String() // read before the next call voids the token
			v, err := readTree(dec)
			if err != nil {
				return nil, err
			}
			m[name] = v
		}
	case '[':
		list := []any{}
		for {
			if dec.PeekKind() == ']' {
				if _, err := dec.ReadToken(); err != nil {
					return nil, err
				}
				return list, nil
			}
			v, err := readTree(dec)
			if err != nil {
				return nil, err
			}
			list = append(list, v)
		}
	}
	return nil, errors.New("unexpected JSON token")
}

// object is a decoded JSON object.
type object = map[string]any

// exactKeys reports whether m has exactly the given keys.
func exactKeys(m object, keys ...string) bool {
	if len(m) != len(keys) {
		return false
	}
	for _, k := range keys {
		if _, ok := m[k]; !ok {
			return false
		}
	}
	return true
}

// onlyKeys reports whether every key of m is one of keys.
func onlyKeys(m object, keys ...string) bool {
	for k := range m {
		found := false
		for _, want := range keys {
			if k == want {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

// asInt is JavaScript's Number.isInteger limited to the integers a float64 holds exactly
// (|v| <= 2^53 - 1), so the value fits int64 without loss.
func asInt(v any) (int64, bool) {
	f, ok := v.(float64)
	if !ok || f != math.Trunc(f) || math.Abs(f) > float64(maxAT) {
		return 0, false
	}
	return int64(f), true
}

// maxTime is the last millisecond a JavaScript Date can hold: the browser cannot show a later time.
const maxTime = 8_640_000_000_000_000

// asTime returns a time of the state (§6.3): an integer from 0 to maxTime.
func asTime(v any) (int64, bool) {
	n, ok := asInt(v)
	return n, ok && n >= 0 && n <= maxTime
}

// asStrings returns a list of strings; anything else fails.
func asStrings(v any) ([]string, bool) {
	list, ok := v.([]any)
	if !ok {
		return nil, false
	}
	out := make([]string, 0, len(list))
	for _, x := range list {
		s, ok := x.(string)
		if !ok {
			return nil, false
		}
		out = append(out, s)
	}
	return out, true
}

// asDate returns a §5 date: null (nil) or a calendar date.
func asDate(v any) (*string, bool) {
	if v == nil {
		return nil, true
	}
	s, ok := v.(string)
	if !ok || !IsCalendarDate(s) {
		return nil, false
	}
	return &s, true
}

// actorIDOK follows §6.3 for history and audit `by`: a member id of §1 or "ai".
func actorIDOK(v any) bool {
	s, ok := v.(string)
	return ok && (validMemberID(s) || s == "ai")
}

// optionalRecordID reads an optional cardId or columnId context field: absent → "", present → a
// record id of §1.
func optionalRecordID(m object, key string) (string, bool) {
	v, present := m[key]
	if !present {
		return "", true
	}
	s, ok := v.(string)
	if !ok || !validShortID(s) {
		return "", false
	}
	return s, true
}

// parseSnapshot checks the shape of §5 and builds the state.
func parseSnapshot(tree any) (*State, error) {
	top, ok := tree.(object)
	if !ok || !exactKeys(top, "name", "members", "columns", "cards", "labels", "audit", "lastSeq", "ignored") {
		return nil, errSnapshot("not a board state")
	}
	s := &State{}
	var okName, okSeq, okIgnored bool
	s.Name, okName = top["name"].(string)
	s.LastSeq, okSeq = asInt(top["lastSeq"])
	ignored, okIgnored := asInt(top["ignored"])
	if !okName || !okSeq || s.LastSeq < 1 || !okIgnored || ignored < 0 {
		return nil, errSnapshot("bad name, lastSeq or ignored")
	}
	s.Ignored = int(ignored)
	if s.Members, ok = parseMembers(top["members"]); !ok {
		return nil, errSnapshot("bad member")
	}
	if s.Labels, ok = parseLabels(top["labels"]); !ok {
		return nil, errSnapshot("bad label")
	}
	if s.Columns, ok = parseColumns(top["columns"]); !ok {
		return nil, errSnapshot("bad column")
	}
	if s.Cards, ok = parseCards(top["cards"]); !ok {
		return nil, errSnapshot("bad card")
	}
	if s.Audit, ok = parseAudit(top["audit"]); !ok {
		return nil, errSnapshot("bad audit entry")
	}
	return s, nil
}

// parseMembers reads the members map: {name, kind} with a known kind.
func parseMembers(v any) (map[string]Member, bool) {
	m, ok := v.(object)
	if !ok {
		return nil, false
	}
	out := make(map[string]Member, len(m))
	for id, raw := range m {
		o, ok := raw.(object)
		if !ok || !exactKeys(o, "name", "kind") {
			return nil, false
		}
		name, ok1 := o["name"].(string)
		kind, ok2 := o["kind"].(string)
		if !ok1 || !ok2 || !memberKinds[kind] {
			return nil, false
		}
		out[id] = Member{Name: name, Kind: kind}
	}
	return out, true
}

// parseLabels reads the labels map: {name, color}.
func parseLabels(v any) (map[string]Label, bool) {
	m, ok := v.(object)
	if !ok {
		return nil, false
	}
	out := make(map[string]Label, len(m))
	for id, raw := range m {
		o, ok := raw.(object)
		if !ok || !exactKeys(o, "name", "color") {
			return nil, false
		}
		name, ok1 := o["name"].(string)
		color, ok2 := o["color"].(string)
		if !ok1 || !ok2 {
			return nil, false
		}
		out[id] = Label{Name: name, Color: color}
	}
	return out, true
}

// parseColumns reads the column list; column ids are unique.
func parseColumns(v any) ([]Column, bool) {
	list, ok := v.([]any)
	if !ok {
		return nil, false
	}
	out := make([]Column, 0, len(list))
	seen := map[string]bool{}
	for _, raw := range list {
		o, ok := raw.(object)
		if !ok || !exactKeys(o, "columnId", "title", "done", "limit", "cards") {
			return nil, false
		}
		var c Column
		var ok1, ok2, ok3, ok4 bool
		c.ColumnID, ok1 = o["columnId"].(string)
		c.Title, ok2 = o["title"].(string)
		c.Done, ok3 = o["done"].(bool)
		c.Cards, ok4 = asStrings(o["cards"])
		if !ok1 || !ok2 || !ok3 || !ok4 || seen[c.ColumnID] {
			return nil, false
		}
		if o["limit"] != nil {
			n, ok := asInt(o["limit"])
			if !ok || n < 1 || n > MaxColumnLimit {
				return nil, false
			}
			limit := int(n)
			c.Limit = &limit
		}
		seen[c.ColumnID] = true
		out = append(out, c)
	}
	return out, true
}

// cardKeys are the keys of a card (§5).
var cardKeys = []string{
	"title", "description", "columnId", "archived", "priority", "startDate", "dueDate",
	"assignees", "labels", "checklist", "comments", "links", "blockedBy", "createdBy",
	"createdAt", "history",
}

// parseCards reads the cards map.
func parseCards(v any) (map[string]*Card, bool) {
	m, ok := v.(object)
	if !ok {
		return nil, false
	}
	out := make(map[string]*Card, len(m))
	for id, raw := range m {
		c, ok := parseCard(raw)
		if !ok {
			return nil, false
		}
		out[id] = c
	}
	return out, true
}

// parseCard reads one card.
func parseCard(v any) (*Card, bool) {
	o, ok := v.(object)
	if !ok || !exactKeys(o, cardKeys...) {
		return nil, false
	}
	c := &Card{}
	var oks [10]bool
	c.Title, oks[0] = o["title"].(string)
	c.Description, oks[1] = o["description"].(string)
	c.ColumnID, oks[2] = o["columnId"].(string)
	c.Archived, oks[3] = o["archived"].(bool)
	c.Priority, oks[4] = o["priority"].(string)
	c.StartDate, oks[5] = asDate(o["startDate"])
	c.DueDate, oks[6] = asDate(o["dueDate"])
	c.Assignees, oks[7] = asStrings(o["assignees"])
	c.Labels, oks[8] = asStrings(o["labels"])
	c.BlockedBy, oks[9] = asStrings(o["blockedBy"])
	for _, ok := range oks {
		if !ok {
			return nil, false
		}
	}
	if !priorities[c.Priority] {
		return nil, false
	}
	if c.Checklist, ok = parseChecklist(o["checklist"]); !ok {
		return nil, false
	}
	if c.Comments, ok = parseComments(o["comments"]); !ok {
		return nil, false
	}
	if c.Links, ok = parseLinks(o["links"]); !ok {
		return nil, false
	}
	var okBy, okAt bool
	c.CreatedBy, okBy = o["createdBy"].(string)
	c.CreatedAt, okAt = asTime(o["createdAt"])
	if !okBy || !okAt {
		return nil, false
	}
	if c.History, ok = parseHistory(o["history"]); !ok {
		return nil, false
	}
	return c, true
}

// parseChecklist reads a card's checklist: {itemId, text, done}.
func parseChecklist(v any) ([]ChecklistItem, bool) {
	list, ok := v.([]any)
	if !ok {
		return nil, false
	}
	out := make([]ChecklistItem, 0, len(list))
	for _, raw := range list {
		o, ok := raw.(object)
		if !ok || !exactKeys(o, "itemId", "text", "done") {
			return nil, false
		}
		var it ChecklistItem
		var ok1, ok2, ok3 bool
		it.ItemID, ok1 = o["itemId"].(string)
		it.Text, ok2 = o["text"].(string)
		it.Done, ok3 = o["done"].(bool)
		if !ok1 || !ok2 || !ok3 {
			return nil, false
		}
		out = append(out, it)
	}
	return out, true
}

// parseComments reads a card's comments: {commentId, by, at, text, edited}.
func parseComments(v any) ([]Comment, bool) {
	list, ok := v.([]any)
	if !ok {
		return nil, false
	}
	out := make([]Comment, 0, len(list))
	for _, raw := range list {
		o, ok := raw.(object)
		if !ok || !exactKeys(o, "commentId", "by", "at", "text", "edited") {
			return nil, false
		}
		var c Comment
		var oks [5]bool
		c.CommentID, oks[0] = o["commentId"].(string)
		c.By, oks[1] = o["by"].(string)
		c.At, oks[2] = asTime(o["at"])
		c.Text, oks[3] = o["text"].(string)
		c.Edited, oks[4] = o["edited"].(bool)
		for _, ok := range oks {
			if !ok {
				return nil, false
			}
		}
		out = append(out, c)
	}
	return out, true
}

// parseLinks reads a card's links: {linkId, url, title}.
func parseLinks(v any) ([]CardLink, bool) {
	list, ok := v.([]any)
	if !ok {
		return nil, false
	}
	out := make([]CardLink, 0, len(list))
	for _, raw := range list {
		o, ok := raw.(object)
		if !ok || !exactKeys(o, "linkId", "url", "title") {
			return nil, false
		}
		var l CardLink
		var ok1, ok2, ok3 bool
		l.LinkID, ok1 = o["linkId"].(string)
		l.URL, ok2 = o["url"].(string)
		l.Title, ok3 = o["title"].(string)
		if !ok1 || !ok2 || !ok3 {
			return nil, false
		}
		out = append(out, l)
	}
	return out, true
}

// parseEntry reads the fields history and audit entries share: seq >= 1, type, by (a member id
// or "ai"), at (a time of the state), and the optional cardId and columnId.
func parseEntry(o object) (seq int64, typ, by string, at int64, cardID, columnID string, ok bool) {
	var okSeq, okType, okAt, okCard, okCol bool
	seq, okSeq = asInt(o["seq"])
	typ, okType = o["type"].(string)
	at, okAt = asTime(o["at"])
	cardID, okCard = optionalRecordID(o, "cardId")
	columnID, okCol = optionalRecordID(o, "columnId")
	if !okSeq || seq < 1 || !okType || !actorIDOK(o["by"]) || !okAt || !okCard || !okCol {
		return 0, "", "", 0, "", "", false
	}
	by, _ = o["by"].(string)
	return seq, typ, by, at, cardID, columnID, true
}

// parseHistory reads a card's history entries.
func parseHistory(v any) ([]HistoryEntry, bool) {
	list, ok := v.([]any)
	if !ok {
		return nil, false
	}
	out := make([]HistoryEntry, 0, len(list))
	for _, raw := range list {
		o, ok := raw.(object)
		if !ok || !onlyKeys(o, "seq", "type", "by", "at", "cardId", "columnId") {
			return nil, false
		}
		seq, typ, by, at, cardID, columnID, ok := parseEntry(o)
		if !ok {
			return nil, false
		}
		out = append(out, HistoryEntry{Seq: seq, Type: typ, By: by, At: at, CardID: cardID, ColumnID: columnID})
	}
	return out, true
}

// parseAudit reads the room audit entries (history fields plus actor).
func parseAudit(v any) ([]AuditEntry, bool) {
	list, ok := v.([]any)
	if !ok {
		return nil, false
	}
	out := make([]AuditEntry, 0, len(list))
	for _, raw := range list {
		o, ok := raw.(object)
		if !ok || !onlyKeys(o, "seq", "type", "by", "at", "actor", "cardId", "columnId") {
			return nil, false
		}
		seq, typ, by, at, cardID, columnID, ok := parseEntry(o)
		actor, okActor := o["actor"].(string)
		if !ok || !okActor {
			return nil, false
		}
		out = append(out, AuditEntry{Seq: seq, Type: typ, By: by, Actor: actor, At: at, CardID: cardID, ColumnID: columnID})
	}
	return out, true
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
	for _, col := range s.Columns {
		if !validShortID(col.ColumnID) || !trimmedText(col.Title, MaxColumnTitle) {
			return false
		}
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

package events

import "encoding/json"

// Apply applies one event to the state in seq order (PROTOCOL.md §4.5). It returns false when the
// event changes nothing: an envelope with seq ≤ LastSeq is skipped entirely (not even Ignored),
// an invalid event is counted in Ignored. It never panics: every lookup is checked.
func (s *State) Apply(env Envelope, p Payload) bool {
	if env.Seq <= s.LastSeq {
		return false
	}
	s.LastSeq = env.Seq
	if err := Validate(p); err != nil {
		s.Ignored++
		return false
	}
	if !actorAllowed(env, p) {
		s.Ignored++
		return false
	}
	var cardID, columnID string
	ok := false
	switch p.Type {
	case TypeRoomCreated:
		ok = s.applyRoomCreated(env, p)
	case TypeRoomRenamed:
		ok = s.applyRoomRenamed(env, p)
	case TypeMemberJoined:
		ok = s.applyMemberJoined(env, p)
	case TypeMemberRenamed:
		ok = s.applyMemberRenamed(env, p)
	case TypeColumnCreated:
		columnID, ok = s.applyColumnCreated(env, p)
	case TypeColumnRenamed:
		columnID, ok = s.applyColumnRenamed(env, p)
	case TypeColumnMoved:
		columnID, ok = s.applyColumnMoved(env, p)
	case TypeColumnUpdated:
		columnID, ok = s.applyColumnUpdated(env, p)
	case TypeColumnDeleted:
		columnID, ok = s.applyColumnDeleted(env, p)
	case TypeCardCreated:
		cardID, columnID, ok = s.applyCardCreated(env, p)
	case TypeCardMoved:
		cardID, columnID, ok = s.applyCardMoved(env, p)
	case TypeCardUpdated:
		cardID, ok = s.applyCardUpdated(env, p)
	case TypeCardArchived:
		cardID, ok = s.applyCardArchived(env, p)
	case TypeCardRestored:
		cardID, ok = s.applyCardRestored(env, p)
	case TypeCardDeleted:
		cardID, ok = s.applyCardDeleted(env, p)
	case TypeCardAssigned:
		cardID, ok = s.applyCardAssigned(env, p)
	case TypeCardUnassigned:
		cardID, ok = s.applyCardUnassigned(env, p)
	case TypeLabelCreated:
		ok = s.applyLabelCreated(p)
	case TypeLabelUpdated:
		ok = s.applyLabelUpdated(p)
	case TypeLabelDeleted:
		ok = s.applyLabelDeleted(p)
	case TypeCardLabeled:
		cardID, ok = s.applyCardLabeled(env, p)
	case TypeCardUnlabeled:
		cardID, ok = s.applyCardUnlabeled(env, p)
	case TypeLinkAdded:
		cardID, ok = s.applyLinkAdded(env, p)
	case TypeLinkDeleted:
		cardID, ok = s.applyLinkDeleted(env, p)
	case TypeDependencyAdded:
		cardID, ok = s.applyDependencyAdded(env, p)
	case TypeDependencyRemoved:
		cardID, ok = s.applyDependencyRemoved(env, p)
	case TypeChecklistAdded:
		cardID, ok = s.applyChecklistAdded(env, p)
	case TypeChecklistUpdated:
		cardID, ok = s.applyChecklistUpdated(env, p)
	case TypeChecklistMoved:
		cardID, ok = s.applyChecklistMoved(env, p)
	case TypeChecklistDeleted:
		cardID, ok = s.applyChecklistDeleted(env, p)
	case TypeCommentAdded:
		cardID, ok = s.applyCommentAdded(env, p)
	case TypeCommentEdited:
		cardID, ok = s.applyCommentEdited(env, p)
	case TypeCommentDeleted:
		cardID, ok = s.applyCommentDeleted(env, p)
	}
	if !ok {
		s.Ignored++
		return false
	}
	s.addAudit(env, p, cardID, columnID)
	return true
}

// ApplyPlaintext decodes a decrypted payload with DecodePayload and applies it (PROTOCOL.md
// §4.2, §4.5). A duplicate seq changes nothing; a payload that does not decode is counted in
// Ignored like any invalid event.
func (s *State) ApplyPlaintext(env Envelope, plaintext []byte) bool {
	if env.Seq <= s.LastSeq {
		return false
	}
	p, err := DecodePayload(plaintext)
	if err != nil {
		s.LastSeq = env.Seq
		s.Ignored++
		return false
	}
	return s.Apply(env, p)
}

// addAudit appends the audit entry of an applied event, keeping the newest MaxAudit.
func (s *State) addAudit(env Envelope, p Payload, cardID, columnID string) {
	s.Audit = append(s.Audit, AuditEntry{
		Seq: env.Seq, Type: p.Type, By: p.By, Actor: env.Actor, At: env.TS,
		CardID: cardID, ColumnID: columnID,
	})
	if len(s.Audit) > MaxAudit {
		kept := make([]AuditEntry, MaxAudit)
		copy(kept, s.Audit[len(s.Audit)-MaxAudit:])
		s.Audit = kept
	}
}

// addHistory appends a history entry to a card, keeping the newest MaxHistoryPerCard.
func addHistory(c *Card, e HistoryEntry) {
	c.History = append(c.History, e)
	if len(c.History) > MaxHistoryPerCard {
		kept := make([]HistoryEntry, MaxHistoryPerCard)
		copy(kept, c.History[len(c.History)-MaxHistoryPerCard:])
		c.History = kept
	}
}

// insertAfter inserts item into list per PROTOCOL.md §4.5 rule 5: after "" (null) at index 0,
// directly after the reference when found, at the end when the reference is missing.
func insertAfter[T any](list []T, item T, after string, key func(T) string) []T {
	idx := 0
	if after != "" {
		idx = len(list)
		for i, v := range list {
			if key(v) == after {
				idx = i + 1
				break
			}
		}
	}
	out := make([]T, 0, len(list)+1)
	out = append(out, list[:idx]...)
	out = append(out, item)
	out = append(out, list[idx:]...)
	return out
}

// removeID removes every occurrence of id from list.
func removeID[T any](list []T, id string, key func(T) string) []T {
	out := make([]T, 0, len(list))
	for _, v := range list {
		if key(v) != id {
			out = append(out, v)
		}
	}
	return out
}

func strKey(s string) string { return s }
func colKey(c Column) string { return c.ColumnID }

// rawID decodes an "after" value: JSON null → "", otherwise the id string.
func rawID(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return ""
	}
	return s
}

// rawStringOrNil decodes a date field: JSON null → nil, otherwise the string.
func rawStringOrNil(raw json.RawMessage) *string {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return nil
	}
	return &s
}

func (s *State) applyRoomCreated(env Envelope, p Payload) bool {
	if env.Seq != 1 || len(s.Columns) != 0 {
		return false
	}
	var d struct {
		Name    string `json:"name"`
		Columns []struct {
			ColumnID string `json:"columnId"`
			Title    string `json:"title"`
			Done     bool   `json:"done"`
		} `json:"columns"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return false
	}
	s.Name = TrimASCII(d.Name)
	s.Columns = make([]Column, 0, len(d.Columns))
	for _, c := range d.Columns {
		s.Columns = append(s.Columns, Column{
			ColumnID: c.ColumnID, Title: TrimASCII(c.Title), Done: c.Done, Limit: nil, Cards: []string{},
		})
	}
	return true
}

func (s *State) applyRoomRenamed(env Envelope, p Payload) bool {
	if env.Actor != ActorLinkOwner {
		return false
	}
	var d struct {
		Name string `json:"name"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return false
	}
	s.Name = TrimASCII(d.Name)
	return true
}

func (s *State) applyMemberJoined(env Envelope, p Payload) bool {
	var d struct {
		MemberID string `json:"memberId"`
		Name     string `json:"name"`
		Kind     string `json:"kind"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return false
	}
	// Upsert: re-join with the same id = rename and kind update.
	s.Members[d.MemberID] = Member{Name: TrimASCII(d.Name), Kind: d.Kind}
	return true
}

func (s *State) applyMemberRenamed(env Envelope, p Payload) bool {
	var d struct {
		MemberID string `json:"memberId"`
		Name     string `json:"name"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return false
	}
	m, ok := s.Members[d.MemberID]
	if !ok {
		return false
	}
	s.Members[d.MemberID] = Member{Name: TrimASCII(d.Name), Kind: m.Kind}
	return true
}

func (s *State) applyColumnCreated(env Envelope, p Payload) (string, bool) {
	var d struct {
		ColumnID string          `json:"columnId"`
		Title    string          `json:"title"`
		After    json.RawMessage `json:"after"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	if s.column(d.ColumnID) != nil {
		return "", false
	}
	c := Column{ColumnID: d.ColumnID, Title: TrimASCII(d.Title), Done: false, Limit: nil, Cards: []string{}}
	s.Columns = insertAfter(s.Columns, c, rawID(d.After), colKey)
	return d.ColumnID, true
}

func (s *State) applyColumnRenamed(env Envelope, p Payload) (string, bool) {
	var d struct {
		ColumnID string `json:"columnId"`
		Title    string `json:"title"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	col := s.column(d.ColumnID)
	if col == nil {
		return "", false
	}
	col.Title = TrimASCII(d.Title)
	return d.ColumnID, true
}

func (s *State) applyColumnMoved(env Envelope, p Payload) (string, bool) {
	var d struct {
		ColumnID string          `json:"columnId"`
		After    json.RawMessage `json:"after"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	if s.column(d.ColumnID) == nil {
		return "", false
	}
	after := rawID(d.After)
	if after == d.ColumnID {
		return "", false
	}
	col := *s.column(d.ColumnID)
	s.Columns = removeID(s.Columns, d.ColumnID, colKey)
	s.Columns = insertAfter(s.Columns, col, after, colKey)
	return d.ColumnID, true
}

func (s *State) applyColumnUpdated(env Envelope, p Payload) (string, bool) {
	var d struct {
		ColumnID string `json:"columnId"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	col := s.column(d.ColumnID)
	if col == nil {
		return "", false
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(p.Data, &m); err != nil {
		return "", false
	}
	if raw, ok := m["done"]; ok {
		var b bool
		if err := json.Unmarshal(raw, &b); err != nil {
			return "", false
		}
		col.Done = b
	}
	if raw, ok := m["limit"]; ok {
		if string(raw) == "null" {
			col.Limit = nil
		} else {
			n, err := parseIntJSON(raw, 1, MaxColumnLimit)
			if err != nil {
				return "", false
			}
			i := int(n)
			col.Limit = &i
		}
	}
	return d.ColumnID, true
}

func (s *State) applyColumnDeleted(env Envelope, p Payload) (string, bool) {
	var d struct {
		ColumnID string `json:"columnId"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	col := s.column(d.ColumnID)
	if col == nil || len(s.Columns) == 1 {
		return "", false
	}
	for _, cardID := range col.Cards {
		if card := s.Cards[cardID]; card != nil {
			card.Archived = true
			addHistory(card, HistoryEntry{
				Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: cardID, ColumnID: d.ColumnID,
			})
		}
	}
	s.Columns = removeID(s.Columns, d.ColumnID, colKey)
	return d.ColumnID, true
}

func (s *State) applyCardCreated(env Envelope, p Payload) (string, string, bool) {
	var d struct {
		CardID   string          `json:"cardId"`
		ColumnID string          `json:"columnId"`
		Title    string          `json:"title"`
		After    json.RawMessage `json:"after"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", "", false
	}
	col := s.column(d.ColumnID)
	if col == nil {
		return "", "", false
	}
	if _, exists := s.Cards[d.CardID]; exists {
		return "", "", false
	}
	card := &Card{
		Title: TrimASCII(d.Title), Description: "", ColumnID: d.ColumnID, Archived: false,
		Priority: PriorityNone, Assignees: []string{}, Labels: []string{},
		Checklist: []ChecklistItem{}, Comments: []Comment{}, Links: []CardLink{}, BlockedBy: []string{},
		CreatedBy: p.By, CreatedAt: env.TS, History: []HistoryEntry{},
	}
	s.Cards[d.CardID] = card
	col.Cards = insertAfter(col.Cards, d.CardID, rawID(d.After), strKey)
	addHistory(card, HistoryEntry{
		Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID, ColumnID: d.ColumnID,
	})
	return d.CardID, d.ColumnID, true
}

func (s *State) applyCardMoved(env Envelope, p Payload) (string, string, bool) {
	var d struct {
		CardID   string          `json:"cardId"`
		ColumnID string          `json:"columnId"`
		After    json.RawMessage `json:"after"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok || card.Archived {
		return "", "", false
	}
	newCol := s.column(d.ColumnID)
	if newCol == nil {
		return "", "", false
	}
	after := rawID(d.After)
	if after == d.CardID {
		return "", "", false
	}
	if oldCol := s.column(card.ColumnID); oldCol != nil {
		oldCol.Cards = removeID(oldCol.Cards, d.CardID, strKey)
	}
	card.ColumnID = d.ColumnID
	newCol.Cards = insertAfter(newCol.Cards, d.CardID, after, strKey)
	addHistory(card, HistoryEntry{
		Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID, ColumnID: d.ColumnID,
	})
	return d.CardID, d.ColumnID, true
}

func (s *State) applyCardUpdated(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID string `json:"cardId"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok {
		return "", false
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(p.Data, &m); err != nil {
		return "", false
	}
	title, desc, prio := card.Title, card.Description, card.Priority
	start, due := card.StartDate, card.DueDate
	if raw, ok := m["title"]; ok {
		var v string
		if err := json.Unmarshal(raw, &v); err != nil {
			return "", false
		}
		title = TrimASCII(v)
	}
	if raw, ok := m["description"]; ok {
		var v string
		if err := json.Unmarshal(raw, &v); err != nil {
			return "", false
		}
		desc = v
	}
	if raw, ok := m["priority"]; ok {
		var v string
		if err := json.Unmarshal(raw, &v); err != nil {
			return "", false
		}
		prio = v
	}
	if raw, ok := m["startDate"]; ok {
		start = rawStringOrNil(raw)
	}
	if raw, ok := m["dueDate"]; ok {
		due = rawStringOrNil(raw)
	}
	if start != nil && due != nil && *start > *due {
		return "", false
	}
	card.Title, card.Description, card.Priority, card.StartDate, card.DueDate = title, desc, prio, start, due
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

func (s *State) applyCardArchived(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID string `json:"cardId"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok || card.Archived {
		return "", false
	}
	if col := s.column(card.ColumnID); col != nil {
		col.Cards = removeID(col.Cards, d.CardID, strKey)
	}
	card.Archived = true
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

func (s *State) applyCardRestored(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID string `json:"cardId"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok || !card.Archived {
		return "", false
	}
	col := s.column(card.ColumnID)
	if col == nil {
		if len(s.Columns) == 0 {
			return "", false
		}
		col = &s.Columns[0]
		card.ColumnID = col.ColumnID
	}
	col.Cards = append(col.Cards, d.CardID)
	card.Archived = false
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

func (s *State) applyCardDeleted(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID string `json:"cardId"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	if _, ok := s.Cards[d.CardID]; !ok {
		return "", false
	}
	if col := s.column(s.Cards[d.CardID].ColumnID); col != nil {
		col.Cards = removeID(col.Cards, d.CardID, strKey)
	}
	delete(s.Cards, d.CardID)
	for _, c := range s.Cards {
		c.BlockedBy = removeID(c.BlockedBy, d.CardID, strKey)
	}
	return d.CardID, true
}

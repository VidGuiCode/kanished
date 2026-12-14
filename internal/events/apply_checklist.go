package events

import "encoding/json"

// Checklist events (PROTOCOL.md §4.5 rules 5, 6, 11). Events on an archived card are applied; a
// checklist.moved whose after equals the moved item is ignored. Every applied event appends a
// history entry to the card. The item text is stored trimmed (§4.3 "Trimming").

func itemKey(c ChecklistItem) string { return c.ItemID }

// applyChecklistAdded applies checklist.added: the card must exist, the itemId must be unused in
// it; the item is inserted by the after rule with done false.
func (s *State) applyChecklistAdded(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID string          `json:"cardId"`
		ItemID string          `json:"itemId"`
		Text   string          `json:"text"`
		After  json.RawMessage `json:"after"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok {
		return "", false
	}
	for _, it := range card.Checklist {
		if it.ItemID == d.ItemID {
			return "", false
		}
	}
	card.Checklist = insertAfter(card.Checklist, ChecklistItem{
		ItemID: d.ItemID, Text: TrimASCII(d.Text), Done: false,
	}, rawID(d.After), itemKey)
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

// applyChecklistUpdated applies checklist.updated: the item must exist; only the present fields
// change.
func (s *State) applyChecklistUpdated(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID string `json:"cardId"`
		ItemID string `json:"itemId"`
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
	idx := -1
	for i, it := range card.Checklist {
		if it.ItemID == d.ItemID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return "", false
	}
	item := card.Checklist[idx]
	if raw, ok := m["text"]; ok {
		var v string
		if err := json.Unmarshal(raw, &v); err != nil {
			return "", false
		}
		item.Text = TrimASCII(v)
	}
	if raw, ok := m["done"]; ok {
		var b bool
		if err := json.Unmarshal(raw, &b); err != nil {
			return "", false
		}
		item.Done = b
	}
	card.Checklist[idx] = item
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

// applyChecklistMoved applies checklist.moved: remove from the old position first, then insert by
// the after rule (§4.5 rule 5); after equal to the moved item is ignored.
func (s *State) applyChecklistMoved(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID string          `json:"cardId"`
		ItemID string          `json:"itemId"`
		After  json.RawMessage `json:"after"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	after := rawID(d.After)
	if after == d.ItemID {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok {
		return "", false
	}
	idx := -1
	for i, it := range card.Checklist {
		if it.ItemID == d.ItemID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return "", false
	}
	item := card.Checklist[idx]
	rest := make([]ChecklistItem, 0, len(card.Checklist)-1)
	for i, it := range card.Checklist {
		if i != idx {
			rest = append(rest, it)
		}
	}
	card.Checklist = insertAfter(rest, item, after, itemKey)
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

// applyChecklistDeleted applies checklist.deleted: the item must exist in the card.
func (s *State) applyChecklistDeleted(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID string `json:"cardId"`
		ItemID string `json:"itemId"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok {
		return "", false
	}
	idx := -1
	for i, it := range card.Checklist {
		if it.ItemID == d.ItemID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return "", false
	}
	card.Checklist = append(card.Checklist[:idx], card.Checklist[idx+1:]...)
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

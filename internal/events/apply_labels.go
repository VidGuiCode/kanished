package events

// Label events (PROTOCOL.md §4.3 "Label names", §4.5 rule 13). Label names are unique per room,
// compared with LabelKey (ASCII-only case folding), and stored trimmed. Label events add an audit
// entry but no card history; card.labeled/unlabeled add card history.

// applyLabelCreated applies label.created: the labelId must be new and the name's key must not
// collide with another label's.
func (s *State) applyLabelCreated(p Payload) bool {
	var d struct {
		LabelID string `json:"labelId"`
		Name    string `json:"name"`
		Color   string `json:"color"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return false
	}
	if _, ok := s.Labels[d.LabelID]; ok {
		return false
	}
	key := LabelKey(d.Name)
	for _, l := range s.Labels {
		if LabelKey(l.Name) == key {
			return false
		}
	}
	s.Labels[d.LabelID] = Label{Name: TrimASCII(d.Name), Color: d.Color}
	return true
}

// applyLabelUpdated applies label.updated: at least one of name (its own key is fine, so "Bug" →
// "bug" is allowed) and color; a name colliding with another label's key is ignored.
func (s *State) applyLabelUpdated(p Payload) bool {
	var d struct {
		LabelID string  `json:"labelId"`
		Name    *string `json:"name"`
		Color   *string `json:"color"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return false
	}
	cur, ok := s.Labels[d.LabelID]
	if !ok {
		return false
	}
	if d.Name != nil {
		key := LabelKey(*d.Name)
		for id, l := range s.Labels {
			if id != d.LabelID && LabelKey(l.Name) == key {
				return false
			}
		}
		cur.Name = TrimASCII(*d.Name)
	}
	if d.Color != nil {
		cur.Color = *d.Color
	}
	s.Labels[d.LabelID] = cur
	return true
}

// applyLabelDeleted applies label.deleted: the label is removed from the room's set and from
// every card (archived cards too).
func (s *State) applyLabelDeleted(p Payload) bool {
	var d struct {
		LabelID string `json:"labelId"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return false
	}
	if _, ok := s.Labels[d.LabelID]; !ok {
		return false
	}
	delete(s.Labels, d.LabelID)
	for _, c := range s.Cards {
		for i, l := range c.Labels {
			if l == d.LabelID {
				c.Labels = append(c.Labels[:i], c.Labels[i+1:]...)
				break
			}
		}
	}
	return true
}

// applyCardLabeled applies card.labeled: the card and label must exist and the label must not be
// on the card already.
func (s *State) applyCardLabeled(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID  string `json:"cardId"`
		LabelID string `json:"labelId"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok {
		return "", false
	}
	if _, ok := s.Labels[d.LabelID]; !ok {
		return "", false
	}
	for _, l := range card.Labels {
		if l == d.LabelID {
			return "", false
		}
	}
	card.Labels = append(card.Labels, d.LabelID)
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

// applyCardUnlabeled applies card.unlabeled: the label must be on the card.
func (s *State) applyCardUnlabeled(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID  string `json:"cardId"`
		LabelID string `json:"labelId"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok {
		return "", false
	}
	idx := -1
	for i, l := range card.Labels {
		if l == d.LabelID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return "", false
	}
	card.Labels = append(card.Labels[:idx], card.Labels[idx+1:]...)
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

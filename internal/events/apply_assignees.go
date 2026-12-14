package events

// Assignee events (PROTOCOL.md §4.5 rule 7): card.assigned appends the member to the card's
// assignees (assignment order kept), card.unassigned removes it. Assignments on archived cards are
// applied. The memberId may be "ai" (any agent) or any known member, including a tok_ member.

// applyCardAssigned applies card.assigned: the card must exist, the memberId must be "ai" or a
// known member, and not already an assignee.
func (s *State) applyCardAssigned(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID   string `json:"cardId"`
		MemberID string `json:"memberId"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok {
		return "", false
	}
	if d.MemberID != "ai" {
		if _, known := s.Members[d.MemberID]; !known {
			return "", false
		}
	}
	for _, m := range card.Assignees {
		if m == d.MemberID {
			return "", false
		}
	}
	card.Assignees = append(card.Assignees, d.MemberID)
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

// applyCardUnassigned applies card.unassigned: the memberId must be an assignee of the card.
func (s *State) applyCardUnassigned(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID   string `json:"cardId"`
		MemberID string `json:"memberId"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok {
		return "", false
	}
	idx := -1
	for i, m := range card.Assignees {
		if m == d.MemberID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return "", false
	}
	card.Assignees = append(card.Assignees[:idx], card.Assignees[idx+1:]...)
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

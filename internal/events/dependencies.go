package events

import "slices"

// Dependency events (PROTOCOL.md §4.3, §4.5 rule 14): a card can be "blocked by" other cards; a
// dependency that would create a cycle is ignored. Dependency events add card history to cardId.

// WouldCreateCycle reports whether making cardId blocked by blockedBy would create a cycle:
// true when cardId == blockedBy, or when cardId is reachable from blockedBy along blockedBy
// edges (blockedBy → its blockedBy list → …). Iterative depth-first search with an explicit stack
// and a visited set — a 1000-card chain must not overflow the call stack. Archived cards and
// edges through them count (they may be restored); unknown ids have no edges.
func (s *State) WouldCreateCycle(cardID, blockedBy string) bool {
	if cardID == blockedBy {
		return true
	}
	visited := map[string]bool{blockedBy: true}
	stack := []string{blockedBy}
	for len(stack) > 0 {
		cur := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		c, ok := s.Cards[cur]
		if !ok {
			continue
		}
		for _, id := range c.BlockedBy {
			if id == cardID {
				return true
			}
			if !visited[id] {
				visited[id] = true
				stack = append(stack, id)
			}
		}
	}
	return false
}

// applyDependencyAdded applies dependency.added: both cards must exist, the pair must be new and
// must not create a cycle (PROTOCOL.md §4.5 rule 14).
func (s *State) applyDependencyAdded(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID    string `json:"cardId"`
		BlockedBy string `json:"blockedBy"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	if _, ok := s.Cards[d.CardID]; !ok {
		return "", false
	}
	if _, ok := s.Cards[d.BlockedBy]; !ok {
		return "", false
	}
	card := s.Cards[d.CardID]
	if slices.Contains(card.BlockedBy, d.BlockedBy) {
		return "", false
	}
	if s.WouldCreateCycle(d.CardID, d.BlockedBy) {
		return "", false
	}
	card.BlockedBy = append(card.BlockedBy, d.BlockedBy)
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

// applyDependencyRemoved applies dependency.removed: the pair must exist on the card.
func (s *State) applyDependencyRemoved(env Envelope, p Payload) (string, bool) {
	var d struct {
		CardID    string `json:"cardId"`
		BlockedBy string `json:"blockedBy"`
	}
	if err := decodeData(p.Data, &d); err != nil {
		return "", false
	}
	card, ok := s.Cards[d.CardID]
	if !ok {
		return "", false
	}
	idx := slices.Index(card.BlockedBy, d.BlockedBy)
	if idx < 0 {
		return "", false
	}
	card.BlockedBy = slices.Delete(card.BlockedBy, idx, idx+1)
	addHistory(card, HistoryEntry{Seq: env.Seq, Type: p.Type, By: p.By, At: env.TS, CardID: d.CardID})
	return d.CardID, true
}

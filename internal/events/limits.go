package events

import "errors"

var (
	// ErrCardLimit means that the room cannot accept another card.
	ErrCardLimit = errors.New("card limit reached")
	// ErrColumnLimit means that the board cannot accept another column.
	ErrColumnLimit = errors.New("column limit reached")
)

// CardCount counts active and archived cards. Deleting a card removes it from Cards.
func (s *State) CardCount() int {
	return len(s.Cards)
}

// CanCreateCard checks a proposed new card before sending it. Replay always
// keeps existing cards, even when the operator has lowered the limit.
func (s *State) CanCreateCard() error {
	if s.CardCount() >= s.limits.MaxCardsPerRoom {
		return ErrCardLimit
	}
	return nil
}

// CanCreateColumn checks a proposed new column before sending it. This is
// independent of the optional work-in-progress limit within each column.
func (s *State) CanCreateColumn() error {
	if len(s.Columns) >= s.limits.MaxColumnsPerBoard {
		return ErrColumnLimit
	}
	return nil
}

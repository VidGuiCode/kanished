package events

import (
	"errors"
	"fmt"
	"testing"
)

func TestCanCreateCard(t *testing.T) {
	s := NewState(Limits{MaxCardsPerRoom: 2})
	applySeq(t, s, 1, ActorLinkOwner, mustPayload(t, pl(1, TypeRoomCreated, "memberAna01", testRoom)))
	for i := 1; i <= 3; i++ {
		data := fmt.Sprintf(`{"cardId":"card%07d","columnId":"colTodo0001","title":"C","after":null}`, i)
		applySeq(t, s, i+1, ActorLinkOwner, mustPayload(t, pl(i+1, TypeCardCreated, "memberAna01", data)))
		var want error
		if i >= 2 {
			want = ErrCardLimit
		}
		if err := s.CanCreateCard(); s.CardCount() != i || !errors.Is(err, want) {
			t.Fatalf("after %d cards: count %d, error %v, want %v", i, s.CardCount(), err, want)
		}
	}
	applySeq(t, s, 5, ActorLinkOwner, mustPayload(t, pl(5, TypeCardDeleted, "memberAna01", `{"cardId":"card0000003"}`)))
	applySeq(t, s, 6, ActorLinkOwner, mustPayload(t, pl(6, TypeCardArchived, "memberAna01", `{"cardId":"card0000001"}`)))
	if s.CardCount() != 2 || !errors.Is(s.CanCreateCard(), ErrCardLimit) {
		t.Fatal("archiving should not free a card slot")
	}
	applySeq(t, s, 7, ActorLinkOwner, mustPayload(t, pl(7, TypeCardDeleted, "memberAna01", `{"cardId":"card0000001"}`)))
	if s.CardCount() != 1 || s.CanCreateCard() != nil {
		t.Fatal("deleting an archived card should free a slot")
	}
}

func TestCanCreateColumn(t *testing.T) {
	s := NewState(Limits{MaxColumnsPerBoard: 3})
	applySeq(t, s, 1, ActorLinkOwner, mustPayload(t, pl(1, TypeRoomCreated, "memberAna01", testRoom)))
	if err := s.CanCreateColumn(); err != nil {
		t.Fatalf("two of three columns: %v", err)
	}
	for i := 3; i <= 4; i++ {
		data := fmt.Sprintf(`{"columnId":"colExtra%03d","title":"X","after":null}`, i)
		applySeq(t, s, i-1, ActorLinkOwner, mustPayload(t, pl(i-1, TypeColumnCreated, "memberAna01", data)))
		if len(s.Columns) != i || !errors.Is(s.CanCreateColumn(), ErrColumnLimit) {
			t.Fatalf("after %d columns: count %d, error %v", i, len(s.Columns), s.CanCreateColumn())
		}
	}
}

func TestDefaultBoardLimits(t *testing.T) {
	s := NewState(Limits{})
	if s.Limits() != (Limits{MaxCardsPerRoom: 1000, MaxColumnsPerBoard: 20}) || s.CanCreateCard() != nil || s.CanCreateColumn() != nil {
		t.Fatalf("unexpected defaults for an empty board: %+v", s.Limits())
	}
}

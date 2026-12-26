package events

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"
)

// checkInvariants returns the list of violated board invariants (PROTOCOL.md §4.5/§5) — empty when
// the state is consistent. Shared by FuzzApply and the unit tests (P1-14).
func checkInvariants(s *State) []string {
	var problems []string
	fail := func(format string, args ...any) {
		problems = append(problems, fmt.Sprintf(format, args...))
	}

	// Text limits (§4.3, in code points).
	if n := utf8.RuneCountInString(s.Name); n > MaxRoomName {
		fail("room name %d code points > %d", n, MaxRoomName)
	}
	for id, m := range s.Members {
		if n := utf8.RuneCountInString(m.Name); n > MaxMemberName {
			fail("member %s name %d code points > %d", id, n, MaxMemberName)
		}
		if m.Kind != KindHuman && m.Kind != KindAgent {
			fail("member %s kind %q", id, m.Kind)
		}
	}

	// Columns: unique ids, titles within the limit.
	seenCol := map[string]bool{}
	for _, c := range s.Columns {
		if seenCol[c.ColumnID] {
			fail("duplicate column id %q", c.ColumnID)
		}
		seenCol[c.ColumnID] = true
		if n := utf8.RuneCountInString(c.Title); n > MaxColumnTitle {
			fail("column %s title %d code points > %d", c.ColumnID, n, MaxColumnTitle)
		}
		if c.Limit != nil && (*c.Limit < 1 || *c.Limit > MaxColumnLimit) {
			fail("column %s limit %d out of range", c.ColumnID, *c.Limit)
		}
	}
	// A name alone does not say that the board was created: the owner link can send a room.renamed first.
	created := slices.ContainsFunc(s.Audit, func(e AuditEntry) bool { return e.Type == TypeRoomCreated })
	if created && len(s.Columns) == 0 {
		fail("the board was created but has no columns")
	}

	// Cards: texts and priority within the rules.
	for cardID, c := range s.Cards {
		if c == nil {
			fail("card %s is nil", cardID)
			continue
		}
		if n := utf8.RuneCountInString(c.Title); n > MaxCardTitle {
			fail("card %s title %d code points > %d", cardID, n, MaxCardTitle)
		}
		if n := utf8.RuneCountInString(c.Description); n > MaxDescription {
			fail("card %s description %d code points > %d", cardID, n, MaxDescription)
		}
		if !priorities[c.Priority] {
			fail("card %s priority %q", cardID, c.Priority)
		}
		if len(c.History) > MaxHistoryPerCard {
			fail("card %s history %d > %d", cardID, len(c.History), MaxHistoryPerCard)
		}
	}
	listed := map[string]string{} // cardId -> columnId that lists it
	for _, col := range s.Columns {
		for _, cardID := range col.Cards {
			c, ok := s.Cards[cardID]
			if !ok {
				fail("column %s lists unknown card %s", col.ColumnID, cardID)
				continue
			}
			if c.Archived {
				fail("column %s lists archived card %s", col.ColumnID, cardID)
			}
			if c.ColumnID != col.ColumnID {
				fail("card %s columnId %q but listed in %q", cardID, c.ColumnID, col.ColumnID)
			}
			if prev, dup := listed[cardID]; dup {
				fail("card %s listed in two columns %q and %q", cardID, prev, col.ColumnID)
			}
			listed[cardID] = col.ColumnID
		}
	}
	for cardID, c := range s.Cards {
		if c == nil {
			continue
		}
		if c.Archived {
			if _, ok := listed[cardID]; ok {
				fail("archived card %s is listed in column %s", cardID, listed[cardID])
			}
		} else if _, ok := listed[cardID]; !ok {
			fail("non-archived card %s is listed in no column", cardID)
		}
	}
	if len(s.Audit) > MaxAudit {
		fail("audit %d > %d", len(s.Audit), MaxAudit)
	}
	return problems
}

// TestCheckInvariantsDetectsBrokenState builds broken states by hand and expects each problem to be
// reported (P1-14).
func TestCheckInvariantsDetectsBrokenState(t *testing.T) {
	newState := func() *State {
		s := NewState(Limits{MaxCardsPerRoom: 50, MaxColumnsPerBoard: 8})
		s.Name = "room"
		s.Columns = []Column{{ColumnID: "colA00000001", Title: "A", Cards: []string{"cardA0000001"}}}
		s.Cards = map[string]*Card{
			"cardA0000001": {Title: "a", ColumnID: "colA00000001", Priority: PriorityNone},
		}
		return s
	}

	t.Run("valid state has no problems", func(t *testing.T) {
		if p := checkInvariants(newState()); len(p) != 0 {
			t.Fatalf("unexpected problems: %v", p)
		}
	})

	t.Run("card listed in two columns", func(t *testing.T) {
		s := newState()
		s.Columns = append(s.Columns, Column{ColumnID: "colB00000001", Title: "B", Cards: []string{"cardA0000001"}})
		s.Cards["cardA0000001"].ColumnID = "colB00000001"
		p := checkInvariants(s)
		if len(p) == 0 {
			t.Fatal("expected problems")
		}
		joined := fmt.Sprint(p)
		if !strings.Contains(joined, "two columns") && !strings.Contains(joined, "columnId") {
			t.Fatalf("problems do not mention the duplicate listing: %v", p)
		}
	})

	t.Run("archived card in a list", func(t *testing.T) {
		s := newState()
		s.Cards["cardA0000001"].Archived = true
		p := checkInvariants(s)
		if !strings.Contains(fmt.Sprint(p), "archived") {
			t.Fatalf("problems do not mention the archived card: %v", p)
		}
	})

	t.Run("duplicate column id", func(t *testing.T) {
		s := newState()
		s.Columns = append(s.Columns, Column{ColumnID: "colA00000001", Title: "dup"})
		if !strings.Contains(fmt.Sprint(checkInvariants(s)), "duplicate column") {
			t.Fatal("duplicate column id not reported")
		}
	})

	t.Run("over-limit texts", func(t *testing.T) {
		s := newState()
		s.Name = repeatRune('x', MaxRoomName+1)
		s.Columns = append(s.Columns, Column{ColumnID: "colC00000001", Title: repeatRune('y', MaxColumnTitle+1)})
		p := checkInvariants(s)
		if !strings.Contains(fmt.Sprint(p), "code points") {
			t.Fatalf("text limits not reported: %v", p)
		}
		if !strings.Contains(fmt.Sprint(p), "colC00000001 title") {
			t.Fatalf("column title limit not reported: %v", p)
		}
	})
}

func repeatRune(r rune, n int) string {
	out := make([]rune, n)
	for i := range out {
		out[i] = r
	}
	return string(out)
}

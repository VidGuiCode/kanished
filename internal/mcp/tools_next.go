package mcp

import (
	"context"
	"sort"

	"github.com/VidGuiCode/kanished/internal/events"
)

// NextTaskInput is the input of next_task (none).
type NextTaskInput struct{}

// noNextTask is the answer when no card qualifies.
const noNextTask = "No unblocked task for you."

// priorityRank orders priorities for next_task: urgent first.
var priorityRank = map[string]int{
	events.PriorityUrgent: 4, events.PriorityHigh: 3, events.PriorityMedium: 2, events.PriorityLow: 1, events.PriorityNone: 0,
}

// pickNextTask returns the card FR-MCP-09 picks for memberID: not archived, in an existing column
// that is not a done column, not blocked, assigned to memberID or to "ai". Order: priority
// (highest first), then due date (earliest first; no due date after every due date), then board
// order (column, then position in the column).
func pickNextTask(st *events.State, memberID string) (string, bool) {
	var cands []string
	for _, col := range st.Columns { // board order
		if col.Done {
			continue
		}
		for _, cid := range col.Cards {
			c, ok := st.Cards[cid]
			if !ok || c.Archived || c.ColumnID != col.ColumnID || st.Blocked(cid) {
				continue
			}
			if containsID(c.Assignees, memberID) || containsID(c.Assignees, "ai") {
				cands = append(cands, cid)
			}
		}
	}
	if len(cands) == 0 {
		return "", false
	}
	sort.SliceStable(cands, func(i, j int) bool {
		a, b := st.Cards[cands[i]], st.Cards[cands[j]]
		if ra, rb := priorityRank[a.Priority], priorityRank[b.Priority]; ra != rb {
			return ra > rb
		}
		switch {
		case a.DueDate != nil && b.DueDate != nil:
			return *a.DueDate < *b.DueDate
		case a.DueDate != nil:
			return true
		default:
			return false // b has a due date and a not, or neither has one: keep board order
		}
	})
	return cands[0], true
}

// NextTask answers next_task. The read right is enough.
func (t *Tools) NextTask(ctx context.Context, _ NextTaskInput) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	st, err := t.rc.Load(readToolContext(ctx))
	if err != nil {
		return "", clientError(err, t.log)
	}
	cid, ok := pickNextTask(st, t.id.MemberID())
	if !ok {
		return noNextTask, nil
	}
	return "Next task for you:\n\n" + cardMarkdown(st, cid, t.today(), t.maxText()), nil
}

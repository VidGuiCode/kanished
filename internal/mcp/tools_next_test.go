package mcp

import (
	"fmt"
	"testing"

	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/mcp/mcptest"
)

// nextMe is the token member that next_task picks for in TestPickNextTask.
const nextMe = "tok_n3xtT4sk001"

// nextCard is one card of a TestPickNextTask board.
type nextCard struct {
	id, col, priority, due string
	assignees              []string
	archived               bool
	blockedBy              string
}

// nextBoard builds a board with the columns To do, Doing and Done (a done column), the members
// Ana and nextMe, and the cards in the given order (each at the bottom of its column).
func nextBoard(t *testing.T, cards ...nextCard) *events.State {
	t.Helper()
	f := mcptest.NewFakeRoom("link:owner", events.Limits{})
	by := "m3mb3rAna01"
	p := func(typ, data string) events.Payload { return mcptest.P(t, by, "", typ, data) }
	f.Seed(t,
		p(events.TypeRoomCreated, `{"name":"Next","columns":[`+
			`{"columnId":"c0lTodo0001","title":"To do","done":false},`+
			`{"columnId":"c0lDoing001","title":"Doing","done":false},`+
			`{"columnId":"c0lDone0001","title":"Done","done":true}]}`),
		p(events.TypeMemberJoined, `{"memberId":"m3mb3rAna01","name":"Ana","kind":"human"}`),
		p(events.TypeMemberJoined, fmt.Sprintf(`{"memberId":%q,"name":"Agent","kind":"agent"}`, nextMe)),
	)
	last := map[string]string{}
	for _, c := range cards {
		after := "null"
		if l, ok := last[c.col]; ok {
			after = fmt.Sprintf("%q", l)
		}
		last[c.col] = c.id
		f.Seed(t, p(events.TypeCardCreated, fmt.Sprintf(`{"cardId":%q,"columnId":%q,"title":"Card %s","after":%s}`, c.id, c.col, c.id, after)))
		if c.priority != "" {
			f.Seed(t, p(events.TypeCardUpdated, fmt.Sprintf(`{"cardId":%q,"priority":%q}`, c.id, c.priority)))
		}
		if c.due != "" {
			f.Seed(t, p(events.TypeCardUpdated, fmt.Sprintf(`{"cardId":%q,"dueDate":%q}`, c.id, c.due)))
		}
		for _, a := range c.assignees {
			f.Seed(t, p(events.TypeCardAssigned, fmt.Sprintf(`{"cardId":%q,"memberId":%q}`, c.id, a)))
		}
	}
	// Dependencies and archiving after every card exists.
	for _, c := range cards {
		if c.blockedBy != "" {
			f.Seed(t, p(events.TypeDependencyAdded, fmt.Sprintf(`{"cardId":%q,"blockedBy":%q}`, c.id, c.blockedBy)))
		}
		if c.archived {
			f.Seed(t, p(events.TypeCardArchived, fmt.Sprintf(`{"cardId":%q}`, c.id)))
		}
	}
	return f.State()
}

func TestPickNextTask(t *testing.T) {
	me := []string{nextMe}
	ai := []string{"ai"}
	cases := []struct {
		name  string
		cards []nextCard
		want  string // "" = no card
	}{
		{"priority beats due date", []nextCard{
			{id: "c4rdLow0001", col: "c0lTodo0001", priority: "low", due: "2026-12-01", assignees: me},
			{id: "c4rdHigh001", col: "c0lTodo0001", priority: "high", assignees: me},
		}, "c4rdHigh001"},
		{"every priority rank in order", []nextCard{
			{id: "c4rdNone001", col: "c0lTodo0001", assignees: me},
			{id: "c4rdLow0001", col: "c0lTodo0001", priority: "low", assignees: me},
			{id: "c4rdMed0001", col: "c0lTodo0001", priority: "medium", assignees: me},
			{id: "c4rdUrg0001", col: "c0lDoing001", priority: "urgent", assignees: me},
			{id: "c4rdHigh001", col: "c0lTodo0001", priority: "high", assignees: me},
		}, "c4rdUrg0001"},
		{"due date beats board order", []nextCard{
			{id: "c4rdLate001", col: "c0lTodo0001", priority: "high", due: "2026-12-20", assignees: me},
			{id: "c4rdSoon001", col: "c0lDoing001", priority: "high", due: "2026-12-10", assignees: me},
		}, "c4rdSoon001"},
		{"a card without due date comes after one with a due date", []nextCard{
			{id: "c4rdNoDue01", col: "c0lTodo0001", assignees: me},
			{id: "c4rdDue0001", col: "c0lDoing001", due: "2030-01-01", assignees: me},
		}, "c4rdDue0001"},
		{"board order: column index first", []nextCard{
			{id: "c4rdDoing01", col: "c0lDoing001", assignees: me},
			{id: "c4rdTodo001", col: "c0lTodo0001", assignees: me},
		}, "c4rdTodo001"},
		{"board order: position in the column", []nextCard{
			{id: "c4rdFirst01", col: "c0lTodo0001", assignees: me},
			{id: "c4rdSecnd01", col: "c0lTodo0001", assignees: me},
		}, "c4rdFirst01"},
		{"any agent (ai) qualifies", []nextCard{
			{id: "c4rdAi00001", col: "c0lTodo0001", assignees: ai},
		}, "c4rdAi00001"},
		{"excludes archived, done column, blocked, unassigned and assigned to another", []nextCard{
			{id: "c4rdArch001", col: "c0lTodo0001", priority: "urgent", assignees: me, archived: true},
			{id: "c4rdDone001", col: "c0lDone0001", priority: "urgent", assignees: me},
			{id: "c4rdBlock01", col: "c0lTodo0001", priority: "urgent", assignees: me, blockedBy: "c4rdOpen001"},
			{id: "c4rdOpen001", col: "c0lTodo0001", priority: "urgent"},
			{id: "c4rdAna0001", col: "c0lTodo0001", priority: "urgent", assignees: []string{"m3mb3rAna01"}},
		}, ""},
		{"the remaining card wins over the excluded ones", []nextCard{
			{id: "c4rdArch001", col: "c0lTodo0001", priority: "urgent", assignees: me, archived: true},
			{id: "c4rdAna0001", col: "c0lTodo0001", priority: "urgent", assignees: []string{"m3mb3rAna01"}},
			{id: "c4rdMine001", col: "c0lDoing001", priority: "none", assignees: me},
		}, "c4rdMine001"},
		{"a blocker in a done column no longer blocks", []nextCard{
			{id: "c4rdWait001", col: "c0lTodo0001", assignees: me, blockedBy: "c4rdFini001"},
			{id: "c4rdFini001", col: "c0lDone0001"},
		}, "c4rdWait001"},
		{"an archived blocker no longer blocks", []nextCard{
			{id: "c4rdWait001", col: "c0lTodo0001", assignees: me, blockedBy: "c4rdGone001"},
			{id: "c4rdGone001", col: "c0lTodo0001", archived: true},
		}, "c4rdWait001"},
		{"empty board", nil, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			st := nextBoard(t, c.cards...)
			// Every seeded card must exist, or the case tests less than it claims.
			for _, nc := range c.cards {
				if _, ok := st.Cards[nc.id]; !ok {
					t.Fatalf("fixture card %s was not created", nc.id)
				}
			}
			got, ok := pickNextTask(st, nextMe)
			if c.want == "" {
				if ok {
					t.Fatalf("picked %s, want none", got)
				}
				return
			}
			if !ok || got != c.want {
				t.Fatalf("picked %q (%v), want %s", got, ok, c.want)
			}
		})
	}
}

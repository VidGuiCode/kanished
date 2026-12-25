package e2e

import (
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
)

// toolNames are the tools of PROTOCOL.md §11, sorted.
var toolNames = []string{
	"add_comment", "add_dependency", "archive_card", "assign_card", "create_card", "delete_card", "get_board", "get_card", "list_boards",
	"move_card", "next_task", "remove_dependency", "set_dates", "set_labels", "set_priority", "update_card", "update_checklist",
}

// What the scenario writes. None of it may be readable outside the board.
const (
	descriptionText  = "Use **Markdown** here."
	otherDescription = "Every push, on every branch"
	commentText      = "Looks *good* to me"
)

var createdCard = regexp.MustCompile("^Created card ([A-Za-z0-9_-]{11}) ")

// TestMCPEndToEnd: an agent uses every tool, and after each step the board is read back through the HTTP
// API as a browser reads it. The same steps run over all three transports.
func TestMCPEndToEnd(t *testing.T) {
	t.Parallel()
	everyTransport(t, func(t *testing.T, b *board, open func(string) (*agent, crypto.Token)) {
		a, tok := open("edit")
		runScenario(t, b, a, tok)
	})
}

// create makes a card with create_card and returns the id that the tool names.
func (a *agent) create(t *testing.T, b *board, args fields) string {
	t.Helper()
	text := a.ok(t, b, "create_card", args)
	m := createdCard.FindStringSubmatch(text)
	if m == nil {
		t.Fatalf("create_card: %s", text)
	}
	return m[1]
}

func wantIn(t *testing.T, what, text string, parts ...string) {
	t.Helper()
	for _, part := range parts {
		if !strings.Contains(text, part) {
			t.Errorf("%s has no %q:\n%s", what, part, text)
		}
	}
}

// scenario is a run of the steps: want is the board as it has to be, changed by hand with every step.
type scenario struct {
	b                *board
	a                *agent
	me               string // the member id of the agent
	want             *view
	tests, ci, relse string // the ids of the three cards
}

func runScenario(t *testing.T, b *board, a *agent, tok crypto.Token) {
	t.Helper()
	b.in.hideText("Write tests", "Set up CI", "Release it", descriptionText, otherDescription, commentText, "first step", "second step", "third step", "quality", "infrastructure")
	s := &scenario{b: b, a: a, me: "tok_" + tok.TokenID, want: &view{
		Name:    boardName,
		Members: []string{agentName + " (agent)", anaName + " (human)"},
		Columns: map[string][]string{"To do": nil, "Doing": nil, "Done": nil},
		Cards:   map[string]*card{},
	}}
	s.wantTools(t)
	s.cards(t)
	s.details(t)
	s.finish(t)
	s.archive(t)
	s.audit(t)
	for _, name := range toolNames {
		if !a.called[name] {
			t.Errorf("%s was never called", name)
		}
	}
}

// step reads the board back and compares it.
func (s *scenario) step(t *testing.T, name string) {
	t.Helper()
	s.b.wantView(t, name, s.want)
}

func (s *scenario) wantTools(t *testing.T) {
	list, err := s.a.session.ListTools(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, tool := range list.Tools {
		names = append(names, tool.Name)
	}
	slices.Sort(names)
	if !slices.Equal(names, toolNames) {
		t.Errorf("tools: %v", names)
	}
	text, isErr := s.a.call(t, "list_boards", nil)
	if isErr {
		t.Fatal(text)
	}
	wantIn(t, "list_boards", text, "**"+boardName+"**", "`"+s.b.id+"`", map[bool]string{false: "To do 0", true: "read and edit"}[s.a.web])
}

// cards creates three cards and a dependency, and asks for the next task.
func (s *scenario) cards(t *testing.T) {
	a, b, want := s.a, s.b, s.want
	s.tests = a.create(t, b, fields{"title": "Write tests", "column": "To do", "priority": "high", "dueDate": "2099-01-15",
		"assignees": []string{"me"}, "labels": []string{"quality"}, "description": descriptionText})
	want.Cards[s.tests] = &card{Title: "Write tests", Description: descriptionText, Column: "To do", Priority: "high", Due: "2099-01-15",
		Assignees: []string{s.me}, Labels: []string{"quality"}, CreatedBy: s.me}
	want.Columns["To do"] = []string{s.tests}
	want.Labels = []string{"quality (gray)"}
	s.step(t, "create_card with everything")

	s.ci = a.create(t, b, fields{"title": "Set up CI", "column": "to do", "assignees": []string{"ai"}, "startDate": "2098-12-20", "dueDate": "2099-01-01"})
	want.Cards[s.ci] = &card{Title: "Set up CI", Column: "To do", Priority: "none", Start: "2098-12-20", Due: "2099-01-01", Assignees: []string{"ai"}, CreatedBy: s.me}
	want.Columns["To do"] = []string{s.tests, s.ci}
	s.step(t, "create_card below another")
	s.relse = a.create(t, b, fields{"title": "Release it", "column": "Doing", "priority": "urgent", "assignees": []string{"me"}})
	want.Cards[s.relse] = &card{Title: "Release it", Column: "Doing", Priority: "urgent", Assignees: []string{s.me}, CreatedBy: s.me}
	want.Columns["Doing"] = []string{s.relse}
	s.step(t, "a third card")
	s.moves(t)

	a.ok(t, b, "add_dependency", fields{"cardId": s.relse, "blockedBy": s.tests})
	want.Cards[s.relse].BlockedBy = []string{s.tests}
	wantIn(t, "get_board", a.ok(t, b, "get_board", nil), "`"+s.relse+"` **Release it** · priority urgent · assigned: "+agentName+" · blocked by `"+s.tests+"`\n")
	wantIn(t, "a cycle", a.refused(t, b, "add_dependency", fields{"cardId": s.tests, "blockedBy": s.relse}), "would create a cycle")
	s.step(t, "add_dependency")

	// "Release it" is more urgent, but blocked. "Set up CI" stands higher on the board and is due earlier,
	// but has no priority.
	wantIn(t, "next_task", a.ok(t, b, "next_task", nil), "# Write tests\n", s.tests)
}

// moves moves cards to every kind of position, within a column and into another.
func (s *scenario) moves(t *testing.T) {
	move := func(id, column, position string, toDo, doing []string) {
		t.Helper()
		args := fields{"cardId": id, "column": column}
		if position != "" {
			args["position"] = position
		}
		s.a.ok(t, s.b, "move_card", args)
		s.want.Columns["To do"], s.want.Columns["Doing"], s.want.Cards[id].Column = toDo, doing, column
		s.step(t, "move_card to "+column+", position "+position)
	}
	move(s.ci, "To do", "top", []string{s.ci, s.tests}, []string{s.relse})
	move(s.relse, "To do", "", []string{s.ci, s.tests, s.relse}, nil)
	move(s.relse, "To do", "after:"+s.ci, []string{s.ci, s.relse, s.tests}, nil)
	move(s.ci, "To do", "bottom", []string{s.relse, s.tests, s.ci}, nil)
	move(s.ci, "To do", "top", []string{s.ci, s.relse, s.tests}, nil)
	move(s.relse, "Doing", "bottom", []string{s.ci, s.tests}, []string{s.relse})
}

// details changes everything a card has.
func (s *scenario) details(t *testing.T) {
	a, b, tests, ci := s.a, s.b, s.want.Cards[s.tests], s.want.Cards[s.ci]
	a.ok(t, b, "update_checklist", fields{"cardId": s.tests, "add": []string{"first step", "second step", "third step"}})
	tests.Checklist = []string{"[ ] first step", "[ ] second step", "[ ] third step"}
	s.step(t, "update_checklist adds")
	items := regexp.MustCompile("(?m)^- \\[ \\] (?:first|second|third) step \\(`([A-Za-z0-9_-]{11})`\\)$").FindAllStringSubmatch(a.ok(t, b, "get_card", fields{"cardId": s.tests}), -1)
	if len(items) != 3 {
		t.Fatalf("get_card shows the ids of %d items", len(items))
	}
	first, second, third := items[0][1], items[1][1], items[2][1]
	a.ok(t, b, "update_checklist", fields{"cardId": s.tests, "check": []string{first, second}})
	tests.Checklist = []string{"[x] first step", "[x] second step", "[ ] third step"}
	s.step(t, "update_checklist ticks")
	a.ok(t, b, "update_checklist", fields{"cardId": s.tests, "uncheck": []string{second}, "remove": []string{third}})
	tests.Checklist = []string{"[x] first step", "[ ] second step"}
	s.step(t, "update_checklist unticks and removes")

	a.ok(t, b, "add_comment", fields{"cardId": s.tests, "text": commentText})
	tests.Comments = []string{s.me + ": " + commentText}
	s.step(t, "add_comment")

	a.ok(t, b, "set_priority", fields{"cardId": s.ci, "priority": "urgent"})
	ci.Priority = "urgent"
	s.step(t, "set_priority")
	a.ok(t, b, "set_dates", fields{"cardId": s.tests, "startDate": "2099-01-10"})
	tests.Start = "2099-01-10"
	s.step(t, "set_dates sets one")
	a.ok(t, b, "set_dates", fields{"cardId": s.tests, "dueDate": nil})
	tests.Due = ""
	s.step(t, "set_dates clears the other")
	a.ok(t, b, "update_card", fields{"cardId": s.ci, "title": "Set up CI pipeline"})
	ci.Title = "Set up CI pipeline"
	s.step(t, "update_card with a title")
	a.ok(t, b, "update_card", fields{"cardId": s.ci, "description": otherDescription})
	ci.Description = otherDescription
	s.step(t, "update_card with a description")

	a.ok(t, b, "assign_card", fields{"cardId": s.ci, "add": []string{anaName}, "remove": []string{"ai"}})
	ci.Assignees = []string{ana}
	s.step(t, "assign_card")
	a.ok(t, b, "set_labels", fields{"cardId": s.ci, "labels": []string{"quality", "infrastructure"}})
	ci.Labels = []string{"infrastructure", "quality"}
	s.want.Labels = []string{"infrastructure (gray)", "quality (gray)"}
	s.step(t, "set_labels")
	a.ok(t, b, "set_labels", fields{"cardId": s.ci, "labels": []string{"infrastructure"}})
	ci.Labels = []string{"infrastructure"}
	s.step(t, "set_labels with fewer")
}

// finish brings the first card to Done and reads the board as the agent sees it.
func (s *scenario) finish(t *testing.T) {
	a, b, want := s.a, s.b, s.want
	a.ok(t, b, "move_card", fields{"cardId": s.tests, "column": "Done"})
	want.Cards[s.tests].Column = "Done"
	want.Columns["To do"], want.Columns["Done"] = []string{s.ci}, []string{s.tests}
	s.step(t, "move_card")
	wantIn(t, "next_task with a blocker that is done", a.ok(t, b, "next_task", nil), "# Release it\n", "- **Blocked by:** `"+s.tests+"` Write tests (Done)")
	a.ok(t, b, "assign_card", fields{"cardId": s.relse, "remove": []string{"me"}})
	want.Cards[s.relse].Assignees = nil
	s.step(t, "assign_card takes the agent off")
	// One card is done, one is Ana's now, and the third is nobody's.
	if text := a.ok(t, b, "next_task", nil); !strings.HasPrefix(text, "No unblocked task for you. Only cards assigned to the agent "+agentName+" (`tok_") {
		t.Errorf("next_task: %s", text)
	}
	a.ok(t, b, "remove_dependency", fields{"cardId": s.relse, "blockedBy": s.tests})
	want.Cards[s.relse].BlockedBy = nil
	s.step(t, "remove_dependency")

	s.reads(t)
}

// reads compares what the tools show of the finished board with what an agent has to learn from them.
func (s *scenario) reads(t *testing.T) {
	a, b := s.a, s.b
	if !a.web { // /mcp does not open a board for this list, so it has no counts there
		text, _ := a.call(t, "list_boards", nil)
		wantIn(t, "list_boards", text, "To do 1 · Doing 1 · Done 1")
	}
	wantIn(t, "get_board", a.ok(t, b, "get_board", nil), "## Done — 1 card", "- `"+s.relse+"` **Release it** · priority urgent\n",
		"- `"+s.ci+"` **Set up CI pipeline** · priority urgent · start 2098-12-20 · due 2099-01-01 · assigned: "+anaName+" · labels: infrastructure\n",
		"- `"+s.tests+"` **Write tests** · priority high · start 2099-01-10 · assigned: "+agentName+" · labels: quality · checklist 1/2\n")
	text := a.ok(t, b, "get_card", fields{"cardId": s.tests})
	wantIn(t, "get_card", text, "# Write tests\n", "- **Column:** Done (", "- **Priority:** high\n", "- **Dates:** start 2099-01-10\n",
		"- **Assigned:** "+agentName+" (`"+s.me+"`)\n", "- **Labels:** quality (gray)\n", "\n"+descriptionText+"\n", "## Checklist — 1/2 done")
	const at = ` · \d{4}-\d\d-\d\d \d\d:\d\d UTC · `
	for what, line := range map[string]string{
		"comment":       `(?m)^\*\*` + agentName + `\*\*` + at + "`[A-Za-z0-9_-]{11}`\n\n" + regexp.QuoteMeta(commentText) + `$`,
		"history entry": `(?m)^- #\d+` + at + agentName + ` · comment\.added$`,
	} {
		if !regexp.MustCompile(line).MatchString(text) {
			t.Errorf("get_card does not show the %s with its author:\n%s", what, text)
		}
	}
	const unknown = "AAAAAAAAAAA"
	if text := a.refused(t, b, "get_card", fields{"cardId": unknown}); !strings.HasPrefix(text, "Card "+unknown+" not found.") {
		t.Errorf("get_card of an unknown card: %s", text)
	}
}

// archive puts a card away twice. An agent cannot delete one for good.
func (s *scenario) archive(t *testing.T) {
	a, b, want := s.a, s.b, s.want
	away := func(name string) {
		t.Helper()
		want.Cards[s.relse].Archived = true
		want.Columns["Doing"] = nil
		s.step(t, name)
	}
	a.ok(t, b, "archive_card", fields{"cardId": s.relse})
	away("archive_card")
	if text := a.refused(t, b, "move_card", fields{"cardId": s.relse, "column": "To do"}); !strings.HasPrefix(text, "Card "+s.relse+" is archived.") {
		t.Errorf("move_card of an archived card: %s", text)
	}
	s.step(t, "move_card refused")
	wantIn(t, "get_board with the archive", a.ok(t, b, "get_board", fields{"includeArchived": true}), "## Archived — 1 card", "**Release it**")
	if text := a.ok(t, b, "get_board", nil); strings.Contains(text, "Release it") {
		t.Errorf("get_board shows the archived card:\n%s", text)
	}
	a.ok(t, b, "archive_card", fields{"cardId": s.relse, "restore": true})
	want.Cards[s.relse].Archived = false
	want.Columns["Doing"] = []string{s.relse}
	s.step(t, "archive_card restores")
	wantIn(t, "delete_card", a.ok(t, b, "delete_card", fields{"cardId": s.relse}), "can be restored")
	away("delete_card")
}

// audit: the log says for every change that the token made it, and no card was deleted.
func (s *scenario) audit(t *testing.T) {
	log := s.b.log(t)
	mine := 0
	for _, e := range log[3:] { // the room, Ana and the browser's note about the token come first
		if e.By != s.me || e.Actor != "token:"+strings.TrimPrefix(s.me, "tok_") {
			t.Errorf("event %d (%s) is by %s, sent by %s", e.Seq, e.Payload.Type, e.By, e.Actor)
		}
		if e.TS <= 0 || e.Payload.Type == events.TypeCardDeleted {
			t.Errorf("event %d: %s at %d", e.Seq, e.Payload.Type, e.TS)
		}
		mine++
	}
	// Every step above that changed something stored at least one event.
	if mine < 20 {
		t.Errorf("only %d events by the agent", mine)
	}
}

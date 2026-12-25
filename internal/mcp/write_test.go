package mcp_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/mcp"
	"github.com/VidGuiCode/kanished/internal/mcp/mcptest"
)

// fixtureTools returns the board fixture and tools for the fixture's own token (a member).
func fixtureTools(t *testing.T) (*mcptest.FakeRoom, *mcp.Tools) {
	t.Helper()
	f := mcptest.BoardFixture(t)
	return f, mcp.NewTools(f, agentID, fixedNow, nil)
}

// tokenPayloads checks that every posted payload is valid and carries by = tok_<tokenId>.
func tokenPayloads(t *testing.T, f *mcptest.FakeRoom, id mcp.Identity) {
	t.Helper()
	for i, p := range f.Payloads {
		if p.By != id.MemberID() {
			t.Errorf("payload %d (%s) by %q, want %q", i, p.Type, p.By, id.MemberID())
		}
		if err := events.Validate(p); err != nil {
			t.Errorf("payload %d (%s) invalid: %v", i, p.Type, err)
		}
	}
}

// types lists the types of the posted payloads.
func types(f *mcptest.FakeRoom) []string {
	out := make([]string, 0, len(f.Payloads))
	for _, p := range f.Payloads {
		out = append(out, p.Type)
	}
	return out
}

// wantErr checks a tool error text and that nothing was posted.
func wantErr(t *testing.T, f *mcptest.FakeRoom, err error, want string) {
	t.Helper()
	if err == nil || err.Error() != want {
		t.Fatalf("error %v, want %q", err, want)
	}
	if len(f.Payloads) != 0 {
		t.Fatalf("posted %v after a refusal", types(f))
	}
}

// colCards returns the card ids of a column of the fake room's state.
func colCards(f *mcptest.FakeRoom, colID string) string {
	st := f.State()
	return strings.Join(st.Columns[st.ColumnIndex(colID)].Cards, ",")
}

// setColumnLimit seeds a column limit as the owner.
func setColumnLimit(t *testing.T, f *mcptest.FakeRoom, colID string, n int) {
	t.Helper()
	f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeColumnUpdated, fmt.Sprintf(`{"columnId":%q,"limit":%d}`, colID, n)))
}

func sp(s string) *string { return &s }

func TestWriteToolsRefuseReadToken(t *testing.T) {
	calls := map[string]map[string]any{
		"create_card":       {"title": "x", "column": "To do"},
		"move_card":         {"cardId": "c4rd0000001", "column": "Doing"},
		"update_card":       {"cardId": "c4rd0000001", "title": "x"},
		"set_priority":      {"cardId": "c4rd0000001", "priority": "low"},
		"set_dates":         {"cardId": "c4rd0000001", "dueDate": nil},
		"assign_card":       {"cardId": "c4rd0000001", "add": []string{"me"}},
		"set_labels":        {"cardId": "c4rd0000001", "labels": []string{}},
		"update_checklist":  {"cardId": "c4rd0000001", "add": []string{"x"}},
		"add_comment":       {"cardId": "c4rd0000001", "text": "x"},
		"add_dependency":    {"cardId": "c4rd0000002", "blockedBy": "c4rd0000004"},
		"remove_dependency": {"cardId": "c4rd0000001", "blockedBy": "c4rd0000007"},
		"archive_card":      {"cardId": "c4rd0000001"},
		"delete_card":       {"cardId": "c4rd0000001"},
	}
	if len(calls) != 13 {
		t.Fatalf("%d write tools in the table, want 13", len(calls))
	}
	f := mcptest.BoardFixture(t)
	read := agentID
	read.Rights = "read"
	var log bytes.Buffer
	cs := connect(t, f, read, &log)
	for name, args := range calls {
		r, err := cs.CallTool(context.Background(), &mcpsdk.CallToolParams{Name: name, Arguments: args})
		if err != nil {
			t.Fatalf("%s: protocol error %v", name, err)
		}
		if !r.IsError || textOf(t, r) != "This token is read-only. Its rights cannot be changed: a person who can edit this board can create a new token with Read and edit in Kanished, under Room > API tokens." {
			t.Errorf("%s: isError %v %q", name, r.IsError, textOf(t, r))
		}
	}
	if len(f.Payloads) != 0 || f.Loads != 0 {
		t.Fatalf("a read token posted %v / loaded %d times", types(f), f.Loads)
	}
}

func TestCreateCard(t *testing.T) {
	ctx := context.Background()
	t.Run("minimal at the bottom", func(t *testing.T) {
		f, tools := fixtureTools(t)
		text, err := tools.CreateCard(ctx, mcp.CreateCardInput{Title: "  New  ", Column: "doing"})
		if err != nil {
			t.Fatal(err)
		}
		if slices.Compare(types(f), []string{"card.created"}) != 0 {
			t.Fatalf("posted %v", types(f))
		}
		var d events.CardCreated
		if err := json.Unmarshal(f.Payloads[0].Data, &d); err != nil || d.After == nil || *d.After != "c4rd0000009" || d.Title != "New" {
			t.Fatalf("card.created data %s", f.Payloads[0].Data)
		}
		if text != fmt.Sprintf("Created card %s \"New\" in Doing.", d.CardID) || len(d.CardID) != 11 {
			t.Fatalf("text %q", text)
		}
		if colCards(f, "c0lDoing001") != "c4rd0000003,c4rd0000009,"+d.CardID {
			t.Fatalf("Doing: %s", colCards(f, "c0lDoing001"))
		}
		tokenPayloads(t, f, agentID)
	})
	t.Run("full", func(t *testing.T) {
		f, tools := fixtureTools(t)
		_, err := tools.CreateCard(ctx, mcp.CreateCardInput{
			Title: "Full", Column: "c0lDoing001", Description: sp("Body"), Priority: sp("high"),
			Assignees: []string{"ana", "me", "@Ana"}, Labels: []string{"COPY", "urgent-fix", "Urgent-Fix"},
			StartDate: sp("2026-12-01"), DueDate: sp("2026-12-05"),
		})
		if err != nil {
			t.Fatal(err)
		}
		want := []string{"card.created", "card.updated", "card.assigned", "card.assigned", "label.created", "card.labeled", "card.labeled"}
		if slices.Compare(types(f), want) != 0 {
			t.Fatalf("posted %v", types(f))
		}
		tokenPayloads(t, f, agentID)
		var d events.CardCreated
		_ = json.Unmarshal(f.Payloads[0].Data, &d) // checked by the state below
		c := f.State().Cards[d.CardID]
		if c == nil || c.Description != "Body" || c.Priority != "high" || *c.StartDate != "2026-12-01" || *c.DueDate != "2026-12-05" ||
			strings.Join(c.Assignees, ",") != "m3mb3rAna01,tok_x1Yz9AbCdEf" || len(c.Labels) != 2 || c.Labels[0] != "l4b3l000001" {
			t.Fatalf("card %+v", c)
		}
		if l := f.State().Labels[c.Labels[1]]; l.Name != "urgent-fix" || l.Color != "gray" {
			t.Fatalf("new label %+v", l)
		}
	})
	refusals := []struct {
		name  string
		setup func(*testing.T, *mcptest.FakeRoom)
		in    mcp.CreateCardInput
		want  string
	}{
		{"card limit", func(_ *testing.T, f *mcptest.FakeRoom) { f.Lim = events.Limits{MaxCardsPerRoom: 7} },
			mcp.CreateCardInput{Title: "x", Column: "To do"}, "Card limit reached (7/7) for this room, archived cards included. Agents cannot make room: a person must delete cards for good in the web app."},
		{"column limit", func(t *testing.T, f *mcptest.FakeRoom) { setColumnLimit(t, f, "c0lTodo0001", 3) },
			mcp.CreateCardInput{Title: "x", Column: "To do"}, "Column limit reached (3/3) in To do. Move or archive a card of that column first, or ask a person to raise its limit."},
		{"unknown column", nil, mcp.CreateCardInput{Title: "x", Column: "Later"},
			"Column \"Later\" not found. Columns: To do (`c0lTodo0001`), Doing (`c0lDoing001`), Done (`c0lDone0001`)."},
		{"start after due", nil, mcp.CreateCardInput{Title: "x", Column: "To do", StartDate: sp("2026-12-05"), DueDate: sp("2026-12-01")},
			"startDate 2026-12-05 is after dueDate 2026-12-01."},
		{"title 201", nil, mcp.CreateCardInput{Title: strings.Repeat("é", 201), Column: "To do"}, "title is longer than 200 characters."},
		{"title spaces", nil, mcp.CreateCardInput{Title: " \t ", Column: "To do"}, "title must not be empty."},
		{"no title", nil, mcp.CreateCardInput{Column: "To do"}, "title is required."},
		{"no column", nil, mcp.CreateCardInput{Title: "x"}, "column is required."},
		{"bad priority", nil, mcp.CreateCardInput{Title: "x", Column: "To do", Priority: sp("critical")}, "Priority must be one of: none, low, medium, high, urgent."},
		{"bad date", nil, mcp.CreateCardInput{Title: "x", Column: "To do", DueDate: sp("2026-13-01")}, "dueDate must be a date like 2026-12-31."},
		{"bad start date", nil, mcp.CreateCardInput{Title: "x", Column: "To do", StartDate: sp("tomorrow")}, "startDate must be a date like 2026-12-31."},
		{"long description", nil, mcp.CreateCardInput{Title: "x", Column: "To do", Description: sp(strings.Repeat("a", 20001))}, "description is longer than 20000 characters."},
		{"bad assignee", nil, mcp.CreateCardInput{Title: "x", Column: "To do", Assignees: []string{"Bob"}},
			"Member \"Bob\" not found. Members: Ana (`m3mb3rAna01`), Claude backend (`tok_x1Yz9AbCdEf`), any agent (`ai`)."},
		{"long label", nil, mcp.CreateCardInput{Title: "x", Column: "To do", Labels: []string{strings.Repeat("l", 41)}}, "label name is longer than 40 characters."},
	}
	for _, c := range refusals {
		t.Run(c.name, func(t *testing.T) {
			f, tools := fixtureTools(t)
			if c.setup != nil {
				c.setup(t, f)
			}
			_, err := tools.CreateCard(ctx, c.in)
			wantErr(t, f, err, c.want)
		})
	}
}

func TestMoveCard(t *testing.T) {
	ctx := context.Background()
	ok := []struct {
		name, card, col, pos, text, colID, order string
		limit                                    int
	}{
		{"bottom by default", "c4rd0000002", "Doing", "", "Moved card c4rd0000002 to Doing (bottom).", "c0lDoing001", "c4rd0000003,c4rd0000009,c4rd0000002", 0},
		{"bottom", "c4rd0000002", "Doing", "BOTTOM", "Moved card c4rd0000002 to Doing (bottom).", "c0lDoing001", "c4rd0000003,c4rd0000009,c4rd0000002", 0},
		{"top", "c4rd0000002", "c0lDoing001", "top", "Moved card c4rd0000002 to Doing (top).", "c0lDoing001", "c4rd0000002,c4rd0000003,c4rd0000009", 0},
		{"after", "c4rd0000002", "Doing", "after:`c4rd0000003`", "Moved card c4rd0000002 to Doing (after c4rd0000003).", "c0lDoing001", "c4rd0000003,c4rd0000002,c4rd0000009", 0},
		{"within a full column", "c4rd0000007", "To do", "top", "Moved card c4rd0000007 to To do (top).", "c0lTodo0001", "c4rd0000007,c4rd0000001,c4rd0000002", 3},
		{"bottom of its own column", "c4rd0000001", "To do", "", "Moved card c4rd0000001 to To do (bottom).", "c0lTodo0001", "c4rd0000002,c4rd0000007,c4rd0000001", 0},
	}
	for _, c := range ok {
		t.Run(c.name, func(t *testing.T) {
			f, tools := fixtureTools(t)
			if c.limit > 0 {
				setColumnLimit(t, f, c.colID, c.limit)
			}
			text, err := tools.MoveCard(ctx, mcp.MoveCardInput{CardID: c.card, Column: c.col, Position: c.pos})
			if err != nil || text != c.text {
				t.Fatalf("%q %v", text, err)
			}
			if got := colCards(f, c.colID); got != c.order {
				t.Fatalf("column %s", got)
			}
			tokenPayloads(t, f, agentID)
		})
	}
	bad := []struct {
		name string
		in   mcp.MoveCardInput
		want string
	}{
		{"after a card in another column", mcp.MoveCardInput{CardID: "c4rd0000002", Column: "Doing", Position: "after:c4rd0000001"}, "Card c4rd0000001 is not in column Doing."},
		{"after itself", mcp.MoveCardInput{CardID: "c4rd0000003", Column: "Doing", Position: "after:c4rd0000003"}, "Card c4rd0000003 is not in column Doing."},
		{"bad position", mcp.MoveCardInput{CardID: "c4rd0000002", Column: "Doing", Position: "middle"}, "position must be top, bottom or after:<cardId>."},
		{"archived card", mcp.MoveCardInput{CardID: "c4rd0000005", Column: "Doing"}, "Card c4rd0000005 is archived. Restore it with archive_card first."},
		{"unknown card", mcp.MoveCardInput{CardID: "zzz", Column: "Doing"}, "Card zzz not found. Use get_board to see card ids."},
		{"no card id", mcp.MoveCardInput{Column: "Doing"}, "cardId is required."},
		{"no column", mcp.MoveCardInput{CardID: "c4rd0000002"}, "column is required."},
		{"into a full column", mcp.MoveCardInput{CardID: "c4rd0000003", Column: "To do"}, "Column limit reached (3/3) in To do. Move or archive a card of that column first, or ask a person to raise its limit."},
	}
	for _, c := range bad {
		t.Run(c.name, func(t *testing.T) {
			f, tools := fixtureTools(t)
			setColumnLimit(t, f, "c0lTodo0001", 3)
			_, err := tools.MoveCard(ctx, c.in)
			wantErr(t, f, err, c.want)
		})
	}
}

func TestUpdateCard(t *testing.T) {
	ctx := context.Background()
	f, tools := fixtureTools(t)
	if text, err := tools.UpdateCard(ctx, mcp.UpdateCardInput{CardID: "c4rd0000002", Title: sp(" Fix the footer ")}); err != nil || text != "Updated card c4rd0000002." {
		t.Fatalf("%q %v", text, err)
	}
	if _, err := tools.UpdateCard(ctx, mcp.UpdateCardInput{CardID: "c4rd0000002", Description: sp("  Markdown *kept*  ")}); err != nil {
		t.Fatal(err)
	}
	c := f.State().Cards["c4rd0000002"]
	if c.Title != "Fix the footer" || c.Description != "  Markdown *kept*  " {
		t.Fatalf("card %q %q", c.Title, c.Description)
	}
	if slices.Compare(types(f), []string{"card.updated", "card.updated"}) != 0 || strings.Contains(string(f.Payloads[0].Data), "description") {
		t.Fatalf("posted %v %s", types(f), f.Payloads[0].Data)
	}
	tokenPayloads(t, f, agentID)
	for name, c := range map[string]struct {
		in   mcp.UpdateCardInput
		want string
	}{
		"neither":     {mcp.UpdateCardInput{CardID: "c4rd0000002"}, "Give a title or a description to change."},
		"empty title": {mcp.UpdateCardInput{CardID: "c4rd0000002", Title: sp("")}, "title must not be empty."},
		"long desc":   {mcp.UpdateCardInput{CardID: "c4rd0000002", Description: sp(strings.Repeat("d", 20001))}, "description is longer than 20000 characters."},
	} {
		t.Run(name, func(t *testing.T) {
			f, tools := fixtureTools(t)
			_, err := tools.UpdateCard(ctx, c.in)
			wantErr(t, f, err, c.want)
		})
	}
}

func TestSetPriority(t *testing.T) {
	ctx := context.Background()
	f, tools := fixtureTools(t)
	if text, err := tools.SetPriority(ctx, mcp.SetPriorityInput{CardID: "c4rd0000002", Priority: "medium"}); err != nil || text != "Priority of card c4rd0000002 is now medium." {
		t.Fatalf("%q %v", text, err)
	}
	if f.State().Cards["c4rd0000002"].Priority != "medium" {
		t.Fatal("priority not set")
	}
	tokenPayloads(t, f, agentID)
	f, tools = fixtureTools(t)
	_, err := tools.SetPriority(ctx, mcp.SetPriorityInput{CardID: "c4rd0000002", Priority: "critical"})
	wantErr(t, f, err, "Priority must be one of: none, low, medium, high, urgent.")
	_, err = tools.SetPriority(ctx, mcp.SetPriorityInput{CardID: "c4rd0000002"})
	wantErr(t, f, err, "priority is required.")
}

func date(v string) events.Opt[string] { return events.Opt[string]{Set: true, Value: v} }

var null = events.Opt[string]{Set: true, Null: true}

func TestSetDates(t *testing.T) {
	ctx := context.Background()
	f, tools := fixtureTools(t)
	text, err := tools.SetDates(ctx, mcp.SetDatesInput{CardID: "c4rd0000002", StartDate: date("2026-12-01"), DueDate: date("2026-12-24")})
	if err != nil || text != "Dates of card c4rd0000002: start 2026-12-01 · due 2026-12-24." {
		t.Fatalf("%q %v", text, err)
	}
	text, err = tools.SetDates(ctx, mcp.SetDatesInput{CardID: "c4rd0000002", DueDate: null})
	if err != nil || text != "Dates of card c4rd0000002: start 2026-12-01 · due none." {
		t.Fatalf("%q %v", text, err)
	}
	c := f.State().Cards["c4rd0000002"]
	if c.DueDate != nil || c.StartDate == nil || *c.StartDate != "2026-12-01" {
		t.Fatalf("dates %v %v", c.StartDate, c.DueDate)
	}
	if string(f.Payloads[1].Data) != `{"cardId":"c4rd0000002","dueDate":null}` {
		t.Fatalf("clear payload %s", f.Payloads[1].Data)
	}
	tokenPayloads(t, f, agentID)
	for name, c := range map[string]struct {
		in   mcp.SetDatesInput
		want string
	}{
		"start after the existing due": {mcp.SetDatesInput{CardID: "c4rd0000001", StartDate: date("2026-11-21")}, "startDate 2026-11-21 is after dueDate 2026-11-20."},
		"bad date":                     {mcp.SetDatesInput{CardID: "c4rd0000001", DueDate: date("2026-13-01")}, "dueDate must be a date like 2026-12-31."},
		"bad start":                    {mcp.SetDatesInput{CardID: "c4rd0000001", StartDate: date("2026-02-30")}, "startDate must be a date like 2026-12-31."},
		"nothing given":                {mcp.SetDatesInput{CardID: "c4rd0000001"}, "Give startDate or dueDate (null clears it)."},
	} {
		t.Run(name, func(t *testing.T) {
			f, tools := fixtureTools(t)
			_, err := tools.SetDates(ctx, c.in)
			wantErr(t, f, err, c.want)
		})
	}
}

func TestSetDatesOverSDK(t *testing.T) {
	f := mcptest.BoardFixture(t)
	var log bytes.Buffer
	cs := connect(t, f, agentID, &log)
	ctx := context.Background()
	r, err := cs.CallTool(ctx, &mcpsdk.CallToolParams{Name: "set_dates", Arguments: json.RawMessage(`{"cardId":"c4rd0000001","dueDate":null}`)})
	if err != nil || r.IsError {
		t.Fatalf("clear due: %v %+v", err, r)
	}
	if got := textOf(t, r); got != "Dates of card c4rd0000001: start 2026-11-10 · due none." {
		t.Fatalf("text %q", got)
	}
	if c := f.State().Cards["c4rd0000001"]; c.DueDate != nil || *c.StartDate != "2026-11-10" {
		t.Fatalf("dates %v %v", c.StartDate, c.DueDate)
	}
	r, err = cs.CallTool(ctx, &mcpsdk.CallToolParams{Name: "set_dates", Arguments: json.RawMessage(`{"cardId":"c4rd0000001"}`)})
	if err != nil || !r.IsError || textOf(t, r) != "Give startDate or dueDate (null clears it)." {
		t.Fatalf("nothing given: %v %+v", err, r)
	}
	r, err = cs.CallTool(ctx, &mcpsdk.CallToolParams{Name: "set_dates", Arguments: json.RawMessage(`{"cardId":"c4rd0000001","startDate":"2026-11-01","dueDate":"2026-11-30"}`)})
	if err != nil || r.IsError || textOf(t, r) != "Dates of card c4rd0000001: start 2026-11-01 · due 2026-11-30." {
		t.Fatalf("set both: %v %+v", err, r)
	}
	if len(f.Payloads) != 2 {
		t.Fatalf("posted %v", types(f))
	}
}

func TestAssignCard(t *testing.T) {
	ctx := context.Background()
	f, tools := fixtureTools(t)
	text, err := tools.AssignCard(ctx, mcp.AssignCardInput{CardID: "c4rd0000002", Add: []string{"me", "@ai", "ANA", "m3mb3rAna01"}})
	if err != nil || text != "Card c4rd0000002 is now assigned to: Claude backend, any agent, Ana." {
		t.Fatalf("%q %v", text, err)
	}
	if slices.Compare(types(f), []string{"card.assigned", "card.assigned", "card.assigned"}) != 0 {
		t.Fatalf("posted %v", types(f))
	}
	text, err = tools.AssignCard(ctx, mcp.AssignCardInput{CardID: "c4rd0000002", Add: []string{"ai"}, Remove: []string{"Ana", "Claude backend"}})
	if err != nil || text != "Card c4rd0000002 is now assigned to: any agent." {
		t.Fatalf("%q %v", text, err)
	}
	text, err = tools.AssignCard(ctx, mcp.AssignCardInput{CardID: "c4rd0000002", Remove: []string{"ai"}})
	if err != nil || text != "Card c4rd0000002 is now assigned to: nobody." {
		t.Fatalf("%q %v", text, err)
	}
	if got := f.State().Cards["c4rd0000002"].Assignees; len(got) != 0 {
		t.Fatalf("assignees %v", got)
	}
	if len(f.Payloads) != 6 { // 3 assigned, 2 unassigned, 1 unassigned; "ai" already assigned was skipped
		t.Fatalf("posted %v", types(f))
	}
	tokenPayloads(t, f, agentID)

	f, tools = fixtureTools(t)
	f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeMemberJoined, `{"memberId":"m3mb3rAna02","name":"ana","kind":"human"}`))
	_, err = tools.AssignCard(ctx, mcp.AssignCardInput{CardID: "c4rd0000002", Add: []string{"Ana"}})
	wantErr(t, f, err, `More than one member is named "Ana"; use a member id: m3mb3rAna01, m3mb3rAna02.`)
	_, err = tools.AssignCard(ctx, mcp.AssignCardInput{CardID: "c4rd0000002", Add: []string{"@Zed"}})
	wantErr(t, f, err, "Member \"Zed\" not found. Members: Ana (`m3mb3rAna01`), ana (`m3mb3rAna02`), Claude backend (`tok_x1Yz9AbCdEf`), any agent (`ai`).")
	_, err = tools.AssignCard(ctx, mcp.AssignCardInput{CardID: "c4rd0000002"})
	wantErr(t, f, err, "Give members to add or remove.")
}

// otherToken is a token that is not a member of the fixture board.
var otherToken = mcp.Identity{RoomID: mcptest.FixtureRoomID, TokenID: "n0tAMemb3r1", Rights: "edit"}

// otherRoom is the board fixture whose appended events come from otherToken.
func otherRoom(t *testing.T) (*mcptest.FakeRoom, *mcp.Tools) {
	t.Helper()
	f := mcptest.BoardFixture(t)
	f.Actor = events.ActorTokenPrefix + otherToken.TokenID
	return f, mcp.NewTools(f, otherToken, fixedNow, nil)
}

func TestAssignMeNotMember(t *testing.T) {
	ctx := context.Background()
	f, tools := otherRoom(t)
	text, err := tools.AssignCard(ctx, mcp.AssignCardInput{CardID: "c4rd0000002", Add: []string{"me"}})
	if err != nil || text != `Card c4rd0000002 is now assigned to: Agent. Added this token to the board as "Agent".` {
		t.Fatalf("%q %v", text, err)
	}
	if slices.Compare(types(f), []string{"member.joined", "card.assigned"}) != 0 {
		t.Fatalf("posted %v", types(f))
	}
	if string(f.Payloads[0].Data) != `{"memberId":"tok_n0tAMemb3r1","name":"Agent","kind":"agent"}` {
		t.Fatalf("join %s", f.Payloads[0].Data)
	}
	tokenPayloads(t, f, otherToken)
	st := f.State()
	if m := st.Members["tok_n0tAMemb3r1"]; m.Name != "Agent" || m.Kind != "agent" || !slices.Contains(st.Cards["c4rd0000002"].Assignees, "tok_n0tAMemb3r1") {
		t.Fatalf("member %+v assignees %v", m, st.Cards["c4rd0000002"].Assignees)
	}

	f, tools = otherRoom(t)
	text, err = tools.CreateCard(ctx, mcp.CreateCardInput{Title: "Mine", Column: "To do", Assignees: []string{"me"}})
	if err != nil || !strings.HasSuffix(text, `in To do. Added this token to the board as "Agent".`) {
		t.Fatalf("%q %v", text, err)
	}
	if slices.Compare(types(f), []string{"member.joined", "card.created", "card.assigned"}) != 0 {
		t.Fatalf("posted %v", types(f))
	}
}

func TestAssignMeAlreadyMember(t *testing.T) {
	f, tools := fixtureTools(t)
	text, err := tools.AssignCard(context.Background(), mcp.AssignCardInput{CardID: "c4rd0000002", Add: []string{"me"}})
	if err != nil || strings.Contains(text, "Added this token") {
		t.Fatalf("%q %v", text, err)
	}
	if slices.Compare(types(f), []string{"card.assigned"}) != 0 {
		t.Fatalf("posted %v", types(f))
	}
}

func TestAssignMeJoinFails(t *testing.T) {
	f, tools := otherRoom(t)
	f.FailAppendN = 1
	_, err := tools.AssignCard(context.Background(), mcp.AssignCardInput{CardID: "c4rd0000002", Add: []string{"me"}})
	wantErr(t, f, err, "Could not reach the Kanished server. Try again.")

	f, tools = otherRoom(t)
	f.FailAppendN = 2
	_, err = tools.AssignCard(context.Background(), mcp.AssignCardInput{CardID: "c4rd0000002", Add: []string{"me"}})
	if err == nil || err.Error() != `Added this token to the board as "Agent", but assigning tok_n0tAMemb3r1 failed: Could not reach the Kanished server. Try again.` {
		t.Fatalf("second event fails: %v", err)
	}
}

func TestSelfJoinPassesActorRule(t *testing.T) {
	f, tools := otherRoom(t)
	if _, err := tools.AssignCard(context.Background(), mcp.AssignCardInput{CardID: "c4rd0000002", Add: []string{"me"}}); err != nil {
		t.Fatal(err)
	}
	// Replay the posted payloads on a fresh copy of the fixture under the token's own actor.
	st := mcptest.BoardFixture(t).State()
	for i, p := range f.Payloads {
		env := events.Envelope{Seq: st.LastSeq + 1, ID: fmt.Sprintf("evt%019d", i), Actor: "token:n0tAMemb3r1", TS: 1795770000000}
		if !st.Apply(env, p) {
			t.Fatalf("payload %d (%s) was ignored under the token's actor", i, p.Type)
		}
	}
	// Under another actor the same payloads are refused (PROTOCOL.md §4.5 rule 18).
	st2 := mcptest.BoardFixture(t).State()
	if st2.Apply(events.Envelope{Seq: st2.LastSeq + 1, ID: "x", Actor: "token:x1Yz9AbCdEf", TS: 1}, f.Payloads[1]) {
		t.Fatal("a payload by another token was applied")
	}
}

func TestSetLabels(t *testing.T) {
	ctx := context.Background()
	f, tools := fixtureTools(t)
	text, err := tools.SetLabels(ctx, mcp.SetLabelsInput{CardID: "c4rd0000001", Labels: []string{"copy", " Bug ", "design", "DESIGN"}})
	if err != nil || text != "Labels of card c4rd0000001: copy, bug, design." {
		t.Fatalf("%q %v", text, err)
	}
	if slices.Compare(types(f), []string{"label.created", "card.labeled", "card.labeled"}) != 0 {
		t.Fatalf("posted %v", types(f))
	}
	text, err = tools.SetLabels(ctx, mcp.SetLabelsInput{CardID: "c4rd0000001", Labels: []string{"design"}})
	if err != nil || text != "Labels of card c4rd0000001: design." {
		t.Fatalf("%q %v", text, err)
	}
	text, err = tools.SetLabels(ctx, mcp.SetLabelsInput{CardID: "c4rd0000001", Labels: []string{}})
	if err != nil || text != "Labels of card c4rd0000001: none." || len(f.State().Cards["c4rd0000001"].Labels) != 0 {
		t.Fatalf("%q %v", text, err)
	}
	tokenPayloads(t, f, agentID)
	f, tools = fixtureTools(t)
	_, err = tools.SetLabels(ctx, mcp.SetLabelsInput{CardID: "c4rd0000001", Labels: []string{strings.Repeat("x", 41)}})
	wantErr(t, f, err, "label name is longer than 40 characters.")
	_, err = tools.SetLabels(ctx, mcp.SetLabelsInput{CardID: "c4rd0000001", Labels: []string{"  "}})
	wantErr(t, f, err, "label name must not be empty.")

	f, tools = fixtureTools(t)
	f.FailAppendN = 2
	_, err = tools.SetLabels(ctx, mcp.SetLabelsInput{CardID: "c4rd0000001", Labels: []string{"new"}})
	if err == nil || !strings.HasPrefix(err.Error(), "Made 1 label change to card c4rd0000001, but removing label l4b3l000001 failed: ") {
		t.Fatalf("partial: %v", err)
	}
}

// TestLabelsAsShown: set_labels and create_card take the label names as get_card lists them. The 40
// characters count for the name itself, not for the backslashes of the output.
func TestLabelsAsShown(t *testing.T) {
	long := "Backend, API and the database migrations"
	for _, name := range []string{long, "Frontend, web", strings.Repeat("x", 36) + " · y", `a\*b, c`} {
		t.Run(name, func(t *testing.T) {
			f, tools := fixtureTools(t)
			f.Seed(t,
				p(t, events.TypeLabelCreated, fmt.Sprintf(`{"labelId":"l4b3l00000A","name":%q,"color":"red"}`, name)),
				p(t, events.TypeCardLabeled, `{"cardId":"c4rd0000003","labelId":"l4b3l00000A"}`),
			)
			card, err := tools.GetCard(t.Context(), mcp.GetCardInput{CardID: "c4rd0000003"})
			if err != nil {
				t.Fatal(err)
			}
			_, shown, _ := strings.Cut(card, "**Labels:** ")
			shown, _, ok := strings.Cut(shown, " (red)")
			if !ok || shown == name {
				t.Fatalf("label shown as %q", shown)
			}
			if _, err := tools.SetLabels(t.Context(), mcp.SetLabelsInput{CardID: "c4rd0000003", Labels: []string{" " + shown + " ", "extra"}}); err != nil {
				t.Fatal(err)
			}
			if _, err := tools.CreateCard(t.Context(), mcp.CreateCardInput{Title: "New", Column: "To do", Labels: []string{shown}}); err != nil {
				t.Fatal(err)
			}
			if got := types(f); slices.Compare(got, []string{"label.created", "card.labeled", "card.created", "card.labeled"}) != 0 {
				t.Fatalf("posted %v", got)
			}
			// On a board without the label the shown name makes the same label, without the escapes.
			f, tools = fixtureTools(t)
			if _, err := tools.SetLabels(t.Context(), mcp.SetLabelsInput{CardID: "c4rd0000003", Labels: []string{shown, name}}); err != nil {
				t.Fatal(err)
			}
			labels := f.State().Cards["c4rd0000003"].Labels
			if len(labels) != 1 || f.State().Labels[labels[0]].Name != name {
				t.Fatalf("labels %v", labels)
			}
		})
	}
	f, tools := fixtureTools(t)
	_, err := tools.SetLabels(t.Context(), mcp.SetLabelsInput{CardID: "c4rd0000003", Labels: []string{strings.ReplaceAll(long, ",", "s\\,")}})
	wantErr(t, f, err, "label name is longer than 40 characters.")
	_, err = tools.SetLabels(t.Context(), mcp.SetLabelsInput{CardID: "c4rd0000003", Labels: []string{" \t"}})
	wantErr(t, f, err, "label name must not be empty.")
}

func TestUpdateChecklist(t *testing.T) {
	ctx := context.Background()
	f, tools := fixtureTools(t)
	text, err := tools.UpdateChecklist(ctx, mcp.UpdateChecklistInput{CardID: "c4rd0000001", Add: []string{" Proofread ", "Publish"}})
	if err != nil {
		t.Fatal(err)
	}
	var a1, a2 events.ChecklistAdded
	if json.Unmarshal(f.Payloads[0].Data, &a1) != nil || json.Unmarshal(f.Payloads[1].Data, &a2) != nil {
		t.Fatal("bad payloads")
	}
	if a1.After == nil || *a1.After != "it3m0000002" || a2.After == nil || *a2.After != a1.ItemID || a1.Text != "Proofread" {
		t.Fatalf("after chain: %s / %s", f.Payloads[0].Data, f.Payloads[1].Data)
	}
	want := fmt.Sprintf("Checklist of card c4rd0000001: added 2 (%s, %s), checked 0, unchecked 0, removed 0. Now 1/4 done.", a1.ItemID, a2.ItemID)
	if text != want {
		t.Fatalf("text %q, want %q", text, want)
	}
	text, err = tools.UpdateChecklist(ctx, mcp.UpdateChecklistInput{CardID: "c4rd0000001",
		Check: []string{"`it3m0000002`", a1.ItemID, a1.ItemID}, Uncheck: []string{"it3m0000001"}, Remove: []string{a2.ItemID}})
	if err != nil || text != "Checklist of card c4rd0000001: added 0, checked 2, unchecked 1, removed 1. Now 2/3 done." {
		t.Fatalf("%q %v", text, err)
	}
	var items []string
	for _, it := range f.State().Cards["c4rd0000001"].Checklist {
		items = append(items, fmt.Sprintf("%s:%v", it.Text, it.Done))
	}
	if strings.Join(items, ",") != "Draft headline:false,Draft body:true,Proofread:true" {
		t.Fatalf("checklist %v", items)
	}
	tokenPayloads(t, f, agentID)
	for name, c := range map[string]struct {
		in   mcp.UpdateChecklistInput
		want string
	}{
		"nothing":      {mcp.UpdateChecklistInput{CardID: "c4rd0000001"}, "Give items to add, check, uncheck or remove."},
		"unknown item": {mcp.UpdateChecklistInput{CardID: "c4rd0000001", Check: []string{"it3m0000009"}}, "Checklist item it3m0000009 not found on card c4rd0000001."},
		"listed twice": {mcp.UpdateChecklistInput{CardID: "c4rd0000001", Check: []string{"it3m0000001"}, Remove: []string{"it3m0000001"}}, "Checklist item it3m0000001 is listed twice."},
		"empty text":   {mcp.UpdateChecklistInput{CardID: "c4rd0000001", Add: []string{""}}, "checklist item must not be empty."},
		"long text":    {mcp.UpdateChecklistInput{CardID: "c4rd0000001", Add: []string{strings.Repeat("t", 501)}}, "checklist item is longer than 500 characters."},
	} {
		t.Run(name, func(t *testing.T) {
			f, tools := fixtureTools(t)
			_, err := tools.UpdateChecklist(ctx, c.in)
			wantErr(t, f, err, c.want)
		})
	}
	f, tools = fixtureTools(t)
	f.FailAppendN = 2
	_, err = tools.UpdateChecklist(ctx, mcp.UpdateChecklistInput{CardID: "c4rd0000001", Check: []string{"it3m0000002"}, Uncheck: []string{"it3m0000001"}})
	if err == nil || err.Error() != "Made 1 of 2 checklist changes to card c4rd0000001, but unchecking item it3m0000001 failed: Could not reach the Kanished server. Try again." {
		t.Fatalf("partial: %v", err)
	}
}

func TestAddComment(t *testing.T) {
	ctx := context.Background()
	f, tools := fixtureTools(t)
	text, err := tools.AddComment(ctx, mcp.AddCommentInput{CardID: "c4rd0000002", Text: "  Done, see *PR*.  "})
	if err != nil {
		t.Fatal(err)
	}
	cm := f.State().Cards["c4rd0000002"].Comments
	if len(cm) != 1 || text != fmt.Sprintf("Added comment %s to card c4rd0000002.", cm[0].CommentID) || cm[0].Text != "  Done, see *PR*.  " {
		t.Fatalf("%q %+v", text, cm)
	}
	tokenPayloads(t, f, agentID)
	f, tools = fixtureTools(t)
	_, err = tools.AddComment(ctx, mcp.AddCommentInput{CardID: "c4rd0000002"})
	wantErr(t, f, err, "text is required.")
	_, err = tools.AddComment(ctx, mcp.AddCommentInput{CardID: "c4rd0000002", Text: " \n "})
	wantErr(t, f, err, "text must not be empty.")
	_, err = tools.AddComment(ctx, mcp.AddCommentInput{CardID: "c4rd0000002", Text: strings.Repeat("c", 5001)})
	wantErr(t, f, err, "text is longer than 5000 characters.")
}

func TestDependencies(t *testing.T) {
	ctx := context.Background()
	f, tools := fixtureTools(t)
	if text, err := tools.AddDependency(ctx, mcp.DependencyInput{CardID: "c4rd0000002", BlockedBy: "#c4rd0000003"}); err != nil || text != "Card c4rd0000002 is now blocked by c4rd0000003." {
		t.Fatalf("%q %v", text, err)
	}
	if text, err := tools.RemoveDependency(ctx, mcp.DependencyInput{CardID: "c4rd0000002", BlockedBy: "c4rd0000003"}); err != nil || text != "Card c4rd0000002 is no longer blocked by c4rd0000003." {
		t.Fatalf("%q %v", text, err)
	}
	if slices.Compare(types(f), []string{"dependency.added", "dependency.removed"}) != 0 || len(f.State().Cards["c4rd0000002"].BlockedBy) != 0 {
		t.Fatalf("posted %v", types(f))
	}
	tokenPayloads(t, f, agentID)
	for name, c := range map[string]struct {
		add  bool
		in   mcp.DependencyInput
		want string
	}{
		"self":           {true, mcp.DependencyInput{CardID: "c4rd0000002", BlockedBy: "c4rd0000002"}, "A card cannot block itself."},
		"duplicate":      {true, mcp.DependencyInput{CardID: "c4rd0000001", BlockedBy: "c4rd0000007"}, "Card c4rd0000001 is already blocked by c4rd0000007."},
		"cycle":          {true, mcp.DependencyInput{CardID: "c4rd0000001", BlockedBy: "c4rd0000009"}, "That would create a cycle: c4rd0000009 already depends on c4rd0000001."},
		"unknown":        {true, mcp.DependencyInput{CardID: "c4rd0000001", BlockedBy: "zzz"}, "Card zzz not found. Use get_board to see card ids."},
		"no blocker":     {true, mcp.DependencyInput{CardID: "c4rd0000001"}, "blockedBy is required."},
		"remove missing": {false, mcp.DependencyInput{CardID: "c4rd0000002", BlockedBy: "c4rd0000001"}, "Card c4rd0000002 is not blocked by c4rd0000001."},
		"remove no id":   {false, mcp.DependencyInput{CardID: "c4rd0000002"}, "blockedBy is required."},
	} {
		t.Run(name, func(t *testing.T) {
			f, tools := fixtureTools(t)
			var err error
			if c.add {
				_, err = tools.AddDependency(ctx, c.in)
			} else {
				_, err = tools.RemoveDependency(ctx, c.in)
			}
			wantErr(t, f, err, c.want)
		})
	}
}

func TestArchiveCard(t *testing.T) {
	ctx := context.Background()
	f, tools := fixtureTools(t)
	if text, err := tools.ArchiveCard(ctx, mcp.ArchiveCardInput{CardID: "c4rd0000002"}); err != nil || text != "Archived card c4rd0000002." {
		t.Fatalf("%q %v", text, err)
	}
	if _, err := tools.ArchiveCard(ctx, mcp.ArchiveCardInput{CardID: "c4rd0000002"}); err == nil || err.Error() != "Card c4rd0000002 is already archived." {
		t.Fatalf("twice: %v", err)
	}
	if text, err := tools.ArchiveCard(ctx, mcp.ArchiveCardInput{CardID: "c4rd0000002", Restore: true}); err != nil || text != "Restored card c4rd0000002 to To do." {
		t.Fatalf("%q %v", text, err)
	}
	if _, err := tools.ArchiveCard(ctx, mcp.ArchiveCardInput{CardID: "c4rd0000002", Restore: true}); err == nil || err.Error() != "Card c4rd0000002 is not archived." {
		t.Fatalf("restore not archived: %v", err)
	}
	if slices.Compare(types(f), []string{"card.archived", "card.restored"}) != 0 {
		t.Fatalf("posted %v", types(f))
	}
	tokenPayloads(t, f, agentID)
	// The archived card's column is gone: it is restored to the first column.
	f, tools = fixtureTools(t)
	f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeColumnDeleted, `{"columnId":"c0lDoing001"}`))
	text, err := tools.ArchiveCard(ctx, mcp.ArchiveCardInput{CardID: "c4rd0000003", Restore: true})
	if err != nil || text != "Restored card c4rd0000003 to To do." {
		t.Fatalf("%q %v", text, err)
	}
	if c := f.State().Cards["c4rd0000003"]; c.Archived || c.ColumnID != "c0lTodo0001" {
		t.Fatalf("card %+v", c)
	}
}

// TestRestoreIntoFullColumn: a restored card counts towards the column limit like a new or a moved one,
// in its own column and in the first one, which takes a card whose column is gone.
func TestRestoreIntoFullColumn(t *testing.T) {
	f, tools := fixtureTools(t)
	setColumnLimit(t, f, "c0lTodo0001", 3) // 3 cards; c4rd0000005 is archived in it
	_, err := tools.ArchiveCard(t.Context(), mcp.ArchiveCardInput{CardID: "c4rd0000005", Restore: true})
	wantErr(t, f, err, "Column limit reached (3/3) in To do. Move or archive a card of that column first, or ask a person to raise its limit.")

	f, tools = fixtureTools(t)
	setColumnLimit(t, f, "c0lTodo0001", 3)
	ana(t, f, events.TypeColumnDeleted, `{"columnId":"c0lDoing001"}`)
	_, err = tools.ArchiveCard(t.Context(), mcp.ArchiveCardInput{CardID: "c4rd0000003", Restore: true})
	wantErr(t, f, err, "Column limit reached (3/3) in To do. Move or archive a card of that column first, or ask a person to raise its limit.")

	setColumnLimit(t, f, "c0lTodo0001", 4)
	if text, err := tools.ArchiveCard(t.Context(), mcp.ArchiveCardInput{CardID: "c4rd0000003", Restore: true}); err != nil || text != "Restored card c4rd0000003 to To do." {
		t.Fatalf("%q %v", text, err)
	}
}

func TestDeleteCard(t *testing.T) {
	ctx := context.Background()
	f, tools := fixtureTools(t)
	text, err := tools.DeleteCard(ctx, mcp.DeleteCardInput{CardID: "c4rd0000002"})
	if err != nil || text != `Archived card c4rd0000002 "Fix footer". It can be restored from the Archived list.` {
		t.Fatalf("%q %v", text, err)
	}
	if slices.Compare(types(f), []string{"card.archived"}) != 0 {
		t.Fatalf("posted %v", types(f))
	}
	if c := f.State().Cards["c4rd0000002"]; c == nil || !c.Archived {
		t.Fatalf("card %+v", c)
	}
	tokenPayloads(t, f, agentID)
	f, tools = fixtureTools(t)
	_, err = tools.DeleteCard(ctx, mcp.DeleteCardInput{CardID: "c4rd0000005"})
	wantErr(t, f, err, "Card c4rd0000005 is already archived.")
	_, err = tools.DeleteCard(ctx, mcp.DeleteCardInput{CardID: "nope"})
	wantErr(t, f, err, "Card nope not found. Use get_board to see card ids.")
}

func TestNextTaskText(t *testing.T) {
	f, tools := fixtureTools(t)
	text, err := tools.NextTask(context.Background(), mcp.NextTaskInput{})
	if err != nil {
		t.Fatal(err)
	}
	if want := "Next task for you:\n\n" + mcp.CardMarkdown(f.State(), "c4rd0000003", today); text != want {
		t.Fatalf("text:\n%s", text)
	}
	_, tools = otherRoom(t)
	text, err = tools.NextTask(context.Background(), mcp.NextTaskInput{})
	if err != nil || text != "No unblocked task for you. Only cards assigned to this token (`tok_n0tAMemb3r1`) or to any agent were looked at, not the cards of people: get_board shows them." {
		t.Fatalf("%q %v", text, err)
	}
	f.Err = mcp.ErrRoomNotFound
	if _, err := mcp.NewTools(f, agentID, nil, nil).NextTask(context.Background(), mcp.NextTaskInput{}); err == nil || err.Error() != "This room was burned or has expired." {
		t.Fatalf("load error: %v", err)
	}
}

func TestAfterNullMarshals(t *testing.T) {
	b, err := json.Marshal(events.CardCreated{CardID: "card0000001", ColumnID: "colTodo0001", Title: "A"})
	if err != nil || !strings.Contains(string(b), `"after":null`) {
		t.Fatalf("%s %v", b, err)
	}
	f, tools := fixtureTools(t)
	if _, err := tools.MoveCard(context.Background(), mcp.MoveCardInput{CardID: "c4rd0000002", Column: "Doing", Position: "top"}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(f.Payloads[0].Data), `"after":null`) {
		t.Fatalf("move to top: %s", f.Payloads[0].Data)
	}
}

func TestServerRegistersAllTools(t *testing.T) {
	var log bytes.Buffer
	cs := connect(t, mcptest.BoardFixture(t), agentID, &log)
	res, err := cs.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	schemas := map[string]map[string]any{}
	var names []string
	for _, tool := range res.Tools {
		names = append(names, tool.Name)
		raw, err := json.Marshal(tool.InputSchema)
		if err != nil {
			t.Fatal(err)
		}
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatal(err)
		}
		schemas[tool.Name] = m
		read := tool.Name == "list_boards" || tool.Name == "get_board" || tool.Name == "get_card" || tool.Name == "next_task"
		if read && (tool.Annotations == nil || !tool.Annotations.ReadOnlyHint) {
			t.Errorf("%s is not read-only", tool.Name)
		}
		if !read && (tool.Annotations == nil || tool.Annotations.DestructiveHint == nil || *tool.Annotations.DestructiveHint) {
			t.Errorf("%s is not marked non-destructive", tool.Name)
		}
	}
	slices.Sort(names)
	want := "add_comment,add_dependency,archive_card,assign_card,create_card,delete_card,get_board,get_card,list_boards,move_card,next_task,remove_dependency,set_dates,set_labels,set_priority,update_card,update_checklist"
	if strings.Join(names, ",") != want || len(names) != 17 {
		t.Fatalf("tools: %v", names)
	}
	prop := func(tool, name string) map[string]any {
		props, _ := schemas[tool]["properties"].(map[string]any)
		p, _ := props[name].(map[string]any)
		if p == nil {
			t.Fatalf("%s has no property %s: %v", tool, name, schemas[tool])
		}
		return p
	}
	for _, tool := range []string{"create_card", "set_priority"} {
		if got := fmt.Sprint(prop(tool, "priority")["enum"]); got != "[none low medium high urgent]" {
			t.Errorf("%s priority enum %s", tool, got)
		}
	}
	for _, name := range []string{"startDate", "dueDate"} {
		if got := fmt.Sprint(prop("set_dates", name)["type"]); got != "[string null]" {
			t.Errorf("set_dates %s type %s", name, got)
		}
	}
	if req := fmt.Sprint(schemas["set_dates"]["required"]); req != "[cardId]" {
		t.Errorf("set_dates required %s", req)
	}
}

func TestPartialFailure(t *testing.T) {
	f, tools := fixtureTools(t)
	f.FailAppendN = 2
	_, err := tools.CreateCard(context.Background(), mcp.CreateCardInput{Title: "Half", Column: "To do", Priority: sp("low")})
	if err == nil || !strings.HasPrefix(err.Error(), "Created card ") ||
		!strings.HasSuffix(err.Error(), ", but setting its details failed: Could not reach the Kanished server. Try again.") {
		t.Fatalf("got %v", err)
	}
	if slices.Compare(types(f), []string{"card.created"}) != 0 {
		t.Fatalf("posted %v", types(f))
	}
	f, tools = fixtureTools(t)
	f.FailAppendN = 1
	f.FailAppendErr = &mcp.APIError{Status: 507, Code: "room_full", Message: "full"}
	_, err = tools.CreateCard(context.Background(), mcp.CreateCardInput{Title: "None", Column: "To do"})
	wantErr(t, f, err, "The room has reached its size limit. No more changes can be saved.")
	f, tools = fixtureTools(t)
	f.FailAppendN = 3
	_, err = tools.CreateCard(context.Background(), mcp.CreateCardInput{Title: "Lbl", Column: "To do", Assignees: []string{"ai"}, Labels: []string{"bug"}})
	if err == nil || !strings.HasSuffix(err.Error(), ", but labelling it failed: Could not reach the Kanished server. Try again.") {
		t.Fatalf("labels: %v", err)
	}
	f, tools = fixtureTools(t)
	f.FailAppendN = 2
	_, err = tools.CreateCard(context.Background(), mcp.CreateCardInput{Title: "Asg", Column: "To do", Assignees: []string{"ai"}})
	if err == nil || !strings.HasSuffix(err.Error(), ", but assigning it failed: Could not reach the Kanished server. Try again.") {
		t.Fatalf("assign: %v", err)
	}
	f, tools = otherRoom(t)
	f.FailAppendN = 2
	_, err = tools.CreateCard(context.Background(), mcp.CreateCardInput{Title: "Me", Column: "To do", Assignees: []string{"me"}})
	if err == nil || err.Error() != `Added this token to the board as "Agent", but creating the card failed: Could not reach the Kanished server. Try again.` {
		t.Fatalf("join then create: %v", err)
	}
	if slices.Compare(types(f), []string{"member.joined"}) != 0 {
		t.Fatalf("posted %v", types(f))
	}
}

// cardLimitRoom seeds a real board through the reducer, including any cards
// that predate a lower limit. Seeding must not count as a tool append.
func cardLimitRoom(t *testing.T, count, limit int) (*mcptest.FakeRoom, *mcp.Tools) {
	t.Helper()
	f := mcptest.NewFakeRoom(events.ActorTokenPrefix+agentID.TokenID, events.Limits{MaxCardsPerRoom: limit})
	f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeRoomCreated,
		`{"name":"Room","columns":[{"columnId":"c0lTodo0001","title":"To do","done":false}]}`))
	for i := 1; i <= count; i++ {
		f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeCardCreated,
			fmt.Sprintf(`{"cardId":"card%07d","columnId":"c0lTodo0001","title":"Card","after":null}`, i)))
	}
	return f, mcp.NewTools(f, agentID, fixedNow, nil)
}

func TestLoweredLimit(t *testing.T) {
	f, tools := cardLimitRoom(t, 800, 500)
	st := f.State()
	if st.CardCount() != 800 || len(st.Columns[0].Cards) != 800 || st.CanCreateCard() != events.ErrCardLimit {
		t.Fatalf("after replay: count %d, visible %d, error %v", st.CardCount(), len(st.Columns[0].Cards), st.CanCreateCard())
	}
	_, err := tools.CreateCard(t.Context(), mcp.CreateCardInput{Title: "Card 801", Column: "To do"})
	wantErr(t, f, err, "Card limit reached (800/500) for this room, archived cards included. Agents cannot make room: a person must delete cards for good in the web app.")
}

func TestCreateCardToolLimit(t *testing.T) {
	f, tools := cardLimitRoom(t, 3, 3)
	f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeCardArchived, `{"cardId":"card0000001"}`))
	in := mcp.CreateCardInput{Title: "Next", Column: "To do"}
	_, err := tools.CreateCard(t.Context(), in)
	wantErr(t, f, err, "Card limit reached (3/3) for this room, archived cards included. Agents cannot make room: a person must delete cards for good in the web app.")
	// delete_card only archives, so it makes no room and its description says so.
	if _, err := tools.DeleteCard(t.Context(), mcp.DeleteCardInput{CardID: "card0000002"}); err != nil {
		t.Fatal(err)
	}
	if _, again := tools.CreateCard(t.Context(), in); again == nil || again.Error() != err.Error() {
		t.Fatalf("after delete_card: %v", again)
	}
	f.Payloads = nil
	// The same client sees a raised limit without rebuilding the board.
	f.Lim.MaxCardsPerRoom = 4
	if _, err := tools.CreateCard(t.Context(), in); err != nil {
		t.Fatal(err)
	}
	if len(f.Payloads) != 1 || f.Payloads[0].Type != events.TypeCardCreated || f.State().CardCount() != 4 {
		t.Fatalf("posted %v, count %d", types(f), f.State().CardCount())
	}
}

// TestDescriptionTooLargeForOneEvent: a description within the character limit whose encoded event is
// too large is refused before the card is created (PROTOCOL.md §4.1, §4.3).
func TestDescriptionTooLargeForOneEvent(t *testing.T) {
	cjk := strings.Repeat("\u8a9e", 17_000)
	want := "The text is too large to save: it needs 67 KB and one change can hold 64 KB. " +
		"Characters outside plain English letters take more room. Shorten the text."
	f, tools := fixtureTools(t)
	_, err := tools.CreateCard(t.Context(), mcp.CreateCardInput{Title: "x", Column: "To do", Description: sp(cjk)})
	wantErr(t, f, err, want)
	_, err = tools.UpdateCard(t.Context(), mcp.UpdateCardInput{CardID: "c4rd0000002", Description: sp(cjk)})
	wantErr(t, f, err, want)

	// "<", ">" and "&" are not escaped, so 20,000 of them fit.
	html := strings.Repeat("<&>&", 5_000)
	if _, err := tools.CreateCard(t.Context(), mcp.CreateCardInput{Title: "x", Column: "To do", Description: sp(html)}); err != nil {
		t.Fatal(err)
	}
	if data := string(f.Payloads[1].Data); strings.Contains(data, "u003c") || !strings.Contains(data, html) {
		t.Fatal("the description was HTML-escaped")
	}
}

// ana posts one event as another client.
func ana(t *testing.T, f *mcptest.FakeRoom, typ, data string) {
	t.Helper()
	f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", typ, data))
}

// TestConcurrentChange: a tool never reports success for a change the reducer ignored because of
// another client's event in the same moment.
func TestConcurrentChange(t *testing.T) {
	const c3 = `{"cardId":"c4rd0000003"}`
	first := func(t *testing.T, f *mcptest.FakeRoom, typ, data string) {
		f.BeforeAppend = func(n int) {
			if n == 1 {
				ana(t, f, typ, data)
			}
		}
	}
	t.Run("card archived before the move", func(t *testing.T) {
		f, tools := fixtureTools(t)
		first(t, f, events.TypeCardArchived, c3)
		text, err := tools.MoveCard(t.Context(), mcp.MoveCardInput{CardID: "c4rd0000003", Column: "To do"})
		if err != mcp.ErrNotApplied {
			t.Fatalf("%q, %v", text, err)
		}
	})
	t.Run("same label created before", func(t *testing.T) {
		f, tools := fixtureTools(t)
		first(t, f, events.TypeLabelCreated, `{"labelId":"l4b3l00000X","name":"Backend","color":"red"}`)
		text, err := tools.SetLabels(t.Context(), mcp.SetLabelsInput{CardID: "c4rd0000003", Labels: []string{"backend"}})
		if err != nil || !strings.HasPrefix(text, "Labels of card c4rd0000003: ") {
			t.Fatalf("%q, %v", text, err)
		}
		if got := f.State().Cards["c4rd0000003"].Labels; !slices.Equal(got, []string{"l4b3l00000X"}) {
			t.Fatalf("labels %v", got)
		}
	})
	t.Run("the board already is as wanted", func(t *testing.T) {
		f, tools := fixtureTools(t)
		first(t, f, events.TypeCardArchived, c3)
		if text, err := tools.DeleteCard(t.Context(), mcp.DeleteCardInput{CardID: "c4rd0000003"}); err != nil {
			t.Fatalf("%q, %v", text, err)
		}
		f, tools = fixtureTools(t)
		first(t, f, events.TypeCardAssigned, `{"cardId":"c4rd0000003","memberId":"ai"}`)
		if text, err := tools.AssignCard(t.Context(), mcp.AssignCardInput{CardID: "c4rd0000003", Add: []string{"ai"}}); err != nil {
			t.Fatalf("%q, %v", text, err)
		}
	})
	t.Run("card deleted before the unassign", func(t *testing.T) {
		f, tools := fixtureTools(t)
		first(t, f, events.TypeCardDeleted, c3)
		if _, err := tools.AssignCard(t.Context(), mcp.AssignCardInput{CardID: "c4rd0000003", Remove: []string{"me"}}); err != mcp.ErrNotApplied {
			t.Fatalf("err = %v", err)
		}
	})
}

// TestReadAfterWriteFails: when the board cannot be read after a write, a tool never says that the
// change had its effect. One more look at the board can still tell.
func TestReadAfterWriteFails(t *testing.T) {
	down := errors.New("no answer")
	comment := mcp.AddCommentInput{CardID: "c4rd0000003", Text: "Done"}
	t.Run("the next look works", func(t *testing.T) {
		f, tools := fixtureTools(t)
		f.ReadsAfterAppend = func() error { return nil }
		if text, err := tools.AddComment(t.Context(), comment); err != nil || len(f.Payloads) != 1 {
			t.Fatalf("%q, %v", text, err)
		}
		// Somebody deletes the card right before the next comment.
		f.BeforeAppend = func(int) { ana(t, f, events.TypeCardDeleted, `{"cardId":"c4rd0000003"}`) }
		if text, err := tools.AddComment(t.Context(), comment); err != mcp.ErrNotApplied {
			t.Fatalf("%q, %v", text, err)
		}
	})
	t.Run("the board already is as wanted", func(t *testing.T) {
		f, tools := fixtureTools(t)
		f.ReadsAfterAppend = func() error { return nil }
		f.BeforeAppend = func(int) { ana(t, f, events.TypeCardArchived, `{"cardId":"c4rd0000003"}`) }
		if text, err := tools.DeleteCard(t.Context(), mcp.DeleteCardInput{CardID: "c4rd0000003"}); err != nil {
			t.Fatalf("%q, %v", text, err)
		}
	})
	t.Run("the next look fails", func(t *testing.T) {
		f, tools := fixtureTools(t)
		f.ReadsAfterAppend = func() error { return down }
		if text, err := tools.AddComment(t.Context(), comment); err != mcp.ErrUnconfirmed || len(f.Payloads) != 1 {
			t.Fatalf("%q, %v", text, err)
		}
	})
	t.Run("between two changes", func(t *testing.T) {
		f, tools := fixtureTools(t)
		reads := 0
		f.ReadsAfterAppend = func() error {
			if reads++; reads > 1 {
				return down
			}
			return nil
		}
		_, err := tools.SetLabels(t.Context(), mcp.SetLabelsInput{CardID: "c4rd0000003", Labels: []string{"copy", "bug"}})
		want := "Made 1 label change to card c4rd0000003, but adding label l4b3l000002 failed: " + mcp.ErrUnconfirmed.Error()
		if err == nil || err.Error() != want {
			t.Fatalf("%v\nwant %s", err, want)
		}
	})
}

// panicRoom panics on Load, as a bug in a tool would.
type panicRoom struct{ *mcptest.FakeRoom }

func (panicRoom) Load(context.Context) (*events.State, error) { panic("Secret title") }

// TestToolsSurviveSurprises: the target column deleted during the self-join is an error, and a panic
// in a tool is a tool error; the session goes on in both cases.
func TestToolsSurviveSurprises(t *testing.T) {
	call := func(t *testing.T, cs *mcpsdk.ClientSession, name string, args map[string]any) (string, bool) {
		t.Helper()
		r, err := cs.CallTool(t.Context(), &mcpsdk.CallToolParams{Name: name, Arguments: args})
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		return textOf(t, r), r.IsError
	}
	t.Run("column deleted during the self-join", func(t *testing.T) {
		f, _ := otherRoom(t)
		f.BeforeAppend = func(n int) {
			if n == 1 {
				ana(t, f, events.TypeColumnDeleted, `{"columnId":"c0lDoing001"}`)
			}
		}
		var log bytes.Buffer
		cs := connect(t, f, otherToken, &log)
		text, isErr := call(t, cs, "create_card", map[string]any{"title": "x", "column": "Doing", "assignees": []string{"me"}})
		if want := `Added this token to the board as "Agent", but creating the card failed: ` + mcp.ErrNotApplied.Error(); !isErr || text != want {
			t.Fatalf("%v %q", isErr, text)
		}
		if text, isErr := call(t, cs, "get_board", nil); isErr || strings.Contains(text, "Doing") {
			t.Fatalf("%v %s", isErr, text)
		}
	})
	t.Run("panic", func(t *testing.T) {
		var log bytes.Buffer
		cs := connect(t, panicRoom{mcptest.BoardFixture(t)}, agentID, &log)
		for range 2 {
			text, isErr := call(t, cs, "get_board", nil)
			if !isErr || !strings.HasPrefix(text, "Internal error in get_board.") {
				t.Fatalf("%v %q", isErr, text)
			}
		}
		if !strings.Contains(log.String(), "tool panicked") || strings.Contains(log.String(), "Secret title") {
			t.Fatalf("log: %s", log.String())
		}
	})
}

// TestLabelsDifferByNonASCIICase: label names are unique with ASCII case folding only (PROTOCOL.md
// §4.3), so an exact name always wins over one that folds to it.
func TestLabelsDifferByNonASCIICase(t *testing.T) {
	const upper, lower = "\u00c9T\u00c9", "\u00e9t\u00e9"
	for _, tc := range []struct {
		names []string
		want  string
	}{
		{[]string{lower}, "l4b3l00000B"},
		{[]string{upper, lower}, "l4b3l00000A,l4b3l00000B"},
		{[]string{upper, upper}, "l4b3l00000A"},
	} {
		f, tools := fixtureTools(t)
		ana(t, f, events.TypeLabelCreated, `{"labelId":"l4b3l00000A","name":"`+upper+`","color":"red"}`)
		ana(t, f, events.TypeLabelCreated, `{"labelId":"l4b3l00000B","name":"`+lower+`","color":"red"}`)
		if _, err := tools.SetLabels(t.Context(), mcp.SetLabelsInput{CardID: "c4rd0000003", Labels: tc.names}); err != nil {
			t.Fatal(err)
		}
		if got := strings.Join(f.State().Cards["c4rd0000003"].Labels, ","); got != tc.want {
			t.Errorf("%q: labels %s, want %s", tc.names, got, tc.want)
		}
	}
	// With only one of them on the board the looser match still finds it.
	f, tools := fixtureTools(t)
	ana(t, f, events.TypeLabelCreated, `{"labelId":"l4b3l00000A","name":"`+upper+`","color":"red"}`)
	if _, err := tools.SetLabels(t.Context(), mcp.SetLabelsInput{CardID: "c4rd0000003", Labels: []string{lower, upper}}); err != nil {
		t.Fatal(err)
	}
	if got := f.State().Cards["c4rd0000003"].Labels; !slices.Equal(got, []string{"l4b3l00000A"}) || len(f.State().Labels) != 3 {
		t.Fatalf("labels %v of %d", got, len(f.State().Labels))
	}
}

// breaks are the characters that some program shows as the end of a line.
var breaks = []string{"\n", "\r", "\v", "\f", "\x1c", "\x1d", "\x1e", "\u0085", "\u2028", "\u2029"}

// data is the JSON of an event, for texts with characters that %q would write in the way of Go.
func data(t *testing.T, v map[string]any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// TestNamesWithLineBreaks: a column, a member and a label whose stored name holds a line break or a
// control character are found by the name that the output shows, and no second label is made.
func TestNamesWithLineBreaks(t *testing.T) {
	for _, br := range append([]string{"\t", "\x1b"}, breaks...) {
		t.Run(fmt.Sprintf("%q", br), func(t *testing.T) {
			f, tools := fixtureTools(t)
			ana(t, f, events.TypeColumnRenamed, data(t, map[string]any{"columnId": "c0lDoing001", "title": "In" + br + "Progress"}))
			ana(t, f, events.TypeMemberRenamed, data(t, map[string]any{"memberId": mcptest.FixtureAna, "name": "Ana" + br + "Lena"}))
			ana(t, f, events.TypeLabelCreated, data(t, map[string]any{"labelId": "l4b3l00000A", "name": "my" + br + "label", "color": "red"}))
			text, err := tools.CreateCard(t.Context(), mcp.CreateCardInput{Title: "x", Column: "in progress",
				Assignees: []string{"@Ana Lena"}, Labels: []string{"My label", "MY LABEL"}})
			if err != nil {
				t.Fatalf("%q %v", text, err)
			}
			if got := types(f); !slices.Equal(got, []string{"card.created", "card.assigned", "card.labeled"}) {
				t.Fatalf("posted %v", got)
			}
			text, err = tools.SetLabels(t.Context(), mcp.SetLabelsInput{CardID: "c4rd0000003", Labels: []string{"my" + br + "label"}})
			if err != nil || text != "Labels of card c4rd0000003: my label." {
				t.Fatalf("%q %v", text, err)
			}
			if got := f.State().Cards["c4rd0000003"].Labels; !slices.Equal(got, []string{"l4b3l00000A"}) {
				t.Fatalf("labels %v", got)
			}
		})
	}
	// The exact name wins over one that only looks the same.
	f, tools := fixtureTools(t)
	ana(t, f, events.TypeLabelCreated, `{"labelId":"l4b3l00000A","name":"my\nlabel","color":"red"}`)
	ana(t, f, events.TypeLabelCreated, `{"labelId":"l4b3l00000B","name":"my label","color":"red"}`)
	if _, err := tools.SetLabels(t.Context(), mcp.SetLabelsInput{CardID: "c4rd0000003", Labels: []string{"my label"}}); err != nil {
		t.Fatal(err)
	}
	if got := f.State().Cards["c4rd0000003"].Labels; !slices.Equal(got, []string{"l4b3l00000B"}) {
		t.Fatalf("labels %v", got)
	}
	// Two columns that look the same need an id.
	ana(t, f, events.TypeColumnRenamed, `{"columnId":"c0lDoing001","title":"To\ndo"}`)
	_, err := tools.MoveCard(t.Context(), mcp.MoveCardInput{CardID: "c4rd0000004", Column: "To do"})
	if want := `More than one column is named "To do"; use a column id: c0lTodo0001, c0lDoing001.`; err == nil || err.Error() != want {
		t.Fatalf("err = %v", err)
	}
}

// TestSavedOnOneLine: a title, a label name and a checklist item are saved as the output shows them,
// so the same text sent again means the same thing.
func TestSavedOnOneLine(t *testing.T) {
	for _, br := range breaks {
		f, tools := fixtureTools(t)
		sent, want := br+"my"+br+"text"+br, "my text"
		if _, err := tools.CreateCard(t.Context(), mcp.CreateCardInput{Title: sent, Column: "Done", Labels: []string{sent, want}}); err != nil {
			t.Fatal(err)
		}
		if _, err := tools.UpdateCard(t.Context(), mcp.UpdateCardInput{CardID: "c4rd0000003", Title: &sent}); err != nil {
			t.Fatal(err)
		}
		if _, err := tools.UpdateChecklist(t.Context(), mcp.UpdateChecklistInput{CardID: "c4rd0000003", Add: []string{sent}}); err != nil {
			t.Fatal(err)
		}
		if _, err := tools.SetLabels(t.Context(), mcp.SetLabelsInput{CardID: "c4rd0000003", Labels: []string{want}}); err != nil {
			t.Fatal(err)
		}
		st := f.State()
		card := st.Cards["c4rd0000003"]
		created := st.Cards[st.Columns[2].Cards[len(st.Columns[2].Cards)-1]]
		if card.Title != want || created.Title != want || card.Checklist[0].Text != want {
			t.Errorf("%q: saved %q, %q and %q", br, card.Title, created.Title, card.Checklist[0].Text)
		}
		if len(st.Labels) != 3 || len(card.Labels) != 1 || st.Labels[card.Labels[0]].Name != want || !slices.Equal(card.Labels, created.Labels) {
			t.Errorf("%q: %d labels, %v and %v", br, len(st.Labels), card.Labels, created.Labels)
		}
	}
	f, tools := fixtureTools(t)
	_, err := tools.CreateCard(t.Context(), mcp.CreateCardInput{Title: "\u2028\u0085", Column: "Done"})
	wantErr(t, f, err, "title must not be empty.")
}

// TestNamesInListsCannotForge: a name with a comma, an id or a mark of the output stays one entry in
// the lists of the errors and the answers. The tools take every entry back as it is shown.
func TestNamesInListsCannotForge(t *testing.T) {
	const column, member, label = "Review (`c0lDone0001`), Trash", "Bob (m3mb3rAna01), Eve", "bug, urgent \u00b7 x"
	f, tools := fixtureTools(t)
	ana(t, f, events.TypeColumnRenamed, data(t, map[string]any{"columnId": "c0lDoing001", "title": column}))
	ana(t, f, events.TypeMemberJoined, data(t, map[string]any{"memberId": "m3mb3rBob01", "name": member, "kind": "human"}))
	ana(t, f, events.TypeLabelCreated, data(t, map[string]any{"labelId": "l4b3l00000A", "name": label, "color": "red"}))

	_, err := tools.MoveCard(t.Context(), mcp.MoveCardInput{CardID: "c4rd0000002", Column: "Reviw"})
	const shownColumn = "Review (\\`c0lDone0001\\`)\\, Trash"
	wantErr(t, f, err, `Column "Reviw" not found. Columns: To do (`+"`c0lTodo0001`), "+shownColumn+" (`c0lDoing001`), Done (`c0lDone0001`).")
	_, err = tools.AssignCard(t.Context(), mcp.AssignCardInput{CardID: "c4rd0000002", Add: []string{"Zed"}})
	const shownMember = `Bob (m3mb3rAna01)\, Eve`
	wantErr(t, f, err, `Member "Zed" not found. Members: Ana (`+"`m3mb3rAna01`), "+shownMember+" (`m3mb3rBob01`), Claude backend (`tok_x1Yz9AbCdEf`), any agent (`ai`).")

	if text, err := tools.MoveCard(t.Context(), mcp.MoveCardInput{CardID: "c4rd0000002", Column: shownColumn}); err != nil {
		t.Errorf("%q %v", text, err)
	}
	text, err := tools.AssignCard(t.Context(), mcp.AssignCardInput{CardID: "c4rd0000002", Add: []string{shownMember, "ai"}})
	if want := "Card c4rd0000002 is now assigned to: " + shownMember + ", any agent."; err != nil || text != want {
		t.Errorf("%q %v, want %q", text, err, want)
	}
	// c4rd0000002 has "bug" already: one name of a label it has and one of a label it gets.
	for _, names := range [][]string{{label, "bug"}, {`bug\, urgent \· x`, "bug"}} {
		text, err = tools.SetLabels(t.Context(), mcp.SetLabelsInput{CardID: "c4rd0000002", Labels: names})
		if want := `Labels of card c4rd0000002: bug, bug\, urgent \· x.`; err != nil || text != want {
			t.Errorf("%q %v, want %q", text, err, want)
		}
	}
	if n := len(f.State().Labels); n != 3 {
		t.Errorf("%d labels", n)
	}
}

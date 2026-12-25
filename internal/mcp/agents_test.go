package mcp_test

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/mcp"
	"github.com/VidGuiCode/kanished/internal/mcp/mcptest"
)

// The revoked agents of revokedFixture: two that had the name of the calling one, and another.
const (
	goneTwinA  = "tok_goneTwin00A"
	goneTwinB  = "tok_goneTwin00B"
	goneHelper = "tok_goneHelper0"
)

// revokedFixture is the board fixture with revoked agents. c4rd0000002 "Fix footer" is assigned to
// goneTwinA, c4rd0000007 "Choose tone of voice" to goneHelper.
func revokedFixture(t *testing.T) (*mcptest.FakeRoom, *mcp.Tools) {
	t.Helper()
	f, tools := fixtureTools(t)
	for id, name := range map[string]string{goneTwinA: "Claude backend", goneTwinB: "claude Backend", goneHelper: "Aaron helper"} {
		f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeMemberJoined, fmt.Sprintf(`{"memberId":%q,"name":%q,"kind":"agent"}`, id, name)))
	}
	assign(t, f, "c4rd0000002", goneTwinA)
	assign(t, f, "c4rd0000007", goneHelper)
	f.Gone = map[string]bool{goneTwinA: true, goneTwinB: true, goneHelper: true}
	return f, tools
}

func assign(t *testing.T, f *mcptest.FakeRoom, card, member string) {
	t.Helper()
	f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeCardAssigned, fmt.Sprintf(`{"cardId":%q,"memberId":%q}`, card, member)))
}

func TestRevokedAgents(t *testing.T) {
	f, _ := revokedFixture(t)
	if got := mcp.RevokedAgents(f.State(), nil); len(got) != 0 {
		t.Errorf("without a list: %v", got)
	}
	got := mcp.RevokedAgents(f.State(), []string{mcptest.FixtureToken, "goneHelper0", "notAMember0"})
	if len(got) != 2 || !got[goneTwinA] || !got[goneTwinB] {
		t.Errorf("got %v", got)
	}
	if got := mcp.RevokedAgents(f.State(), []string{}); len(got) != 4 || got[mcptest.FixtureAna] {
		t.Errorf("without an active token: %v", got)
	}
}

func TestRevokedAgentsAreMarked(t *testing.T) {
	ctx := context.Background()
	f, tools := revokedFixture(t)
	f.Seed(t, mcptest.P(t, goneTwinA, "2026-11-13 08:00", events.TypeCommentAdded, `{"cardId":"c4rd0000002","commentId":"c0mm3nt0009","text":"Mine."}`))
	board, err := tools.GetBoard(ctx, mcp.GetBoardInput{})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"You are: Claude backend (`tok_x1Yz9AbCdEf`)\n",
		"- `c4rd0000002` **Fix footer** · assigned: Claude backend (revoked) · labels: bug\n",
		"- `c4rd0000003` **Deploy preview** · priority urgent · assigned: Claude backend\n",
		"\n## Members\n" +
			"- Ana (`m3mb3rAna01`, human)\n" +
			"- Claude backend (`tok_x1Yz9AbCdEf`, agent)\n" +
			"- Aaron helper (revoked) (`tok_goneHelper0`, agent)\n" +
			"- Claude backend (revoked) (`tok_goneTwin00A`, agent)\n" +
			"- claude Backend (revoked) (`tok_goneTwin00B`, agent)\n" +
			"- any agent (`ai`)\n",
	} {
		if !strings.Contains(board, want) {
			t.Errorf("get_board without %q:\n%s", want, board)
		}
	}
	card, err := tools.GetCard(ctx, mcp.GetCardInput{CardID: "c4rd0000002"})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"- **Assigned:** Claude backend (revoked) (`tok_goneTwin00A`)\n",
		"\n**Claude backend (revoked)** · 2026-11-13 08:00 UTC",
		" · Claude backend (revoked) · comment.added",
	} {
		if !strings.Contains(card, want) {
			t.Errorf("get_card without %q:\n%s", want, card)
		}
	}
	f.Seed(t, mcptest.P(t, goneHelper, "2026-11-13 08:05", events.TypeCardCreated, `{"cardId":"c4rd0000020","columnId":"c0lDoing001","title":"Left over","after":null}`))
	if card, err = tools.GetCard(ctx, mcp.GetCardInput{CardID: "c4rd0000020"}); err != nil || !strings.Contains(card, "- **Created:** by Aaron helper (revoked), 2026-11-13 08:05 UTC\n") {
		t.Errorf("get_card of a card that a revoked agent made: %v\n%s", err, card)
	}
	// A server that does not say who is revoked: no mark, and everybody can be assigned.
	f.Gone = nil
	if board, err = tools.GetBoard(ctx, mcp.GetBoardInput{}); err != nil || strings.Contains(board, "revoked") {
		t.Errorf("marks without knowing: %v\n%s", err, board)
	}
	if _, err := tools.AssignCard(ctx, mcp.AssignCardInput{CardID: "c4rd0000003", Add: []string{"Aaron helper"}}); err != nil {
		t.Error(err)
	}
}

const (
	canBeAssigned = "Ana (`m3mb3rAna01`), Claude backend (`tok_x1Yz9AbCdEf`), any agent (`ai`)."
	canDoNoWork   = " is a revoked agent: it has no access to this board any more and can do no work. Assign someone else: " + canBeAssigned
)

func TestAssignRevokedAgent(t *testing.T) {
	ctx := context.Background()
	for ref, want := range map[string]string{
		goneHelper:                 "Aaron helper (`tok_goneHelper0`)" + canDoNoWork,
		"aaron helper":             "Aaron helper (`tok_goneHelper0`)" + canDoNoWork,
		"Aaron helper (revoked)":   "Aaron helper (`tok_goneHelper0`)" + canDoNoWork,
		"Claude backend (revoked)": "Claude backend (`tok_goneTwin00A`)" + canDoNoWork,
		"Nobody":                   `Member "Nobody" not found. Members: ` + canBeAssigned,
		"Nobody (revoked)":         `Member "Nobody (revoked)" not found. Members: ` + canBeAssigned,
		"Ana (revoked)":            `Member "Ana (revoked)" not found. Members: ` + canBeAssigned,
	} {
		f, tools := revokedFixture(t)
		_, err := tools.AssignCard(ctx, mcp.AssignCardInput{CardID: "c4rd0000003", Add: []string{ref}})
		wantErr(t, f, err, want)
		_, err = tools.CreateCard(ctx, mcp.CreateCardInput{Title: "x", Column: "Doing", Assignees: []string{ref}})
		wantErr(t, f, err, want)
	}
	// The name of one living member and of two revoked ones means the living one.
	f, tools := revokedFixture(t)
	text, err := tools.AssignCard(ctx, mcp.AssignCardInput{CardID: "c4rd0000009", Add: []string{"@claude backend"}})
	if err != nil || text != "Card c4rd0000009 is now assigned to: Claude backend." {
		t.Fatalf("%q %v", text, err)
	}
	if got := f.State().Cards["c4rd0000009"].Assignees; len(got) != 1 || got[0] != mcptest.FixtureAgent {
		t.Fatalf("assigned %v", got)
	}
	// Two living ones: only these are offered.
	f, tools = revokedFixture(t)
	f.Gone = map[string]bool{goneTwinA: true}
	_, err = tools.AssignCard(ctx, mcp.AssignCardInput{CardID: "c4rd0000009", Add: []string{"Claude backend"}})
	wantErr(t, f, err, `More than one member is named "Claude backend"; use a member id: tok_goneTwin00B, tok_x1Yz9AbCdEf.`)
}

func TestUnassignRevokedAgent(t *testing.T) {
	const card = "c4rd0000002"
	for _, c := range []struct {
		name   string
		on     []string // more assignees, besides goneTwinA
		remove string
		want   string // the assignees in the answer, or the error
		fails  bool
	}{
		{"by id", nil, goneTwinA, "nobody", false},
		{"by name, only the revoked one is on the card", nil, "Claude backend", "nobody", false},
		{"by the marked name", []string{mcptest.FixtureAgent}, "Claude backend (revoked)", "Claude backend", false},
		{"by name, the living one is on the card too", []string{mcptest.FixtureAgent}, "Claude backend", "Claude backend (revoked)", false},
		{"by name, two revoked ones are on the card", []string{goneTwinB}, "Claude backend",
			`More than one member is named "Claude backend"; use a member id: tok_goneTwin00A (revoked), tok_goneTwin00B (revoked).`, true},
		{"one that is not on the card", nil, "Aaron helper", "Claude backend (revoked)", false},
		{"unknown", nil, "Nobody", `Member "Nobody" not found. Members: ` + canBeAssigned, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			f, tools := revokedFixture(t)
			for _, m := range c.on {
				assign(t, f, card, m)
			}
			text, err := tools.AssignCard(context.Background(), mcp.AssignCardInput{CardID: card, Remove: []string{c.remove}})
			if c.fails {
				wantErr(t, f, err, c.want)
				return
			}
			if err != nil || text != "Card "+card+" is now assigned to: "+c.want+"." {
				t.Fatalf("%q %v", text, err)
			}
		})
	}
	// Two living members with the name: the ids tell them apart, and the revoked one has its mark.
	f, tools := revokedFixture(t)
	f.Gone = map[string]bool{goneTwinA: true}
	_, err := tools.AssignCard(context.Background(), mcp.AssignCardInput{CardID: card, Remove: []string{"Claude backend"}})
	wantErr(t, f, err, `More than one member is named "Claude backend"; use a member id: tok_goneTwin00A (revoked), tok_goneTwin00B, tok_x1Yz9AbCdEf.`)
	// With the mark, the name means the revoked one.
	text, err := tools.AssignCard(context.Background(), mcp.AssignCardInput{CardID: card, Remove: []string{"Claude backend (revoked)"}})
	if err != nil || text != "Card "+card+" is now assigned to: nobody." {
		t.Fatalf("%q %v", text, err)
	}
}

// TestRevokedNameAsShown: a name that the tools show with a backslash is found with its mark as well.
func TestRevokedNameAsShown(t *testing.T) {
	const card, gone, shown = "c4rd0000009", "tok_goneComma00", `Build\, test (revoked)`
	ctx := context.Background()
	f, tools := fixtureTools(t)
	f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeMemberJoined, fmt.Sprintf(`{"memberId":%q,"name":"Build, test","kind":"agent"}`, gone)))
	assign(t, f, card, gone)
	f.Gone = map[string]bool{gone: true}
	if text, err := tools.GetCard(ctx, mcp.GetCardInput{CardID: card}); err != nil || !strings.Contains(text, "- **Assigned:** "+shown+" (`"+gone+"`)\n") {
		t.Fatalf("not shown as %q: %v\n%s", shown, err, text)
	}
	_, err := tools.AssignCard(ctx, mcp.AssignCardInput{CardID: card, Add: []string{shown}})
	wantErr(t, f, err, "Build, test (`"+gone+"`)"+canDoNoWork)
	text, err := tools.AssignCard(ctx, mcp.AssignCardInput{CardID: card, Remove: []string{shown}})
	if err != nil || text != "Card "+card+" is now assigned to: nobody." {
		t.Fatalf("%q %v", text, err)
	}
}

func TestNextTaskLeftBehind(t *testing.T) {
	ctx := context.Background()
	const lead = "still assigned to a revoked agent with your name, perhaps you before your access was opened again: "
	const one = "1 open card is " + lead + "`c4rd0000002` Fix footer (assigned to `tok_goneTwin00A`). " +
		`Tell the person and offer to take them over; after a yes, use assign_card with add ["me"] and remove the old agent's id.`
	next := func(t *testing.T, tools *mcp.Tools) string {
		t.Helper()
		text, err := tools.NextTask(ctx, mcp.NextTaskInput{})
		if err != nil {
			t.Fatal(err)
		}
		return text
	}
	t.Run("beside a task", func(t *testing.T) {
		_, tools := revokedFixture(t)
		if text := next(t, tools); !strings.HasPrefix(text, one+"\n\nNext task for you:\n\n# Deploy preview\n") {
			t.Fatalf("text:\n%s", text)
		}
	})
	t.Run("the card has another revoked agent", func(t *testing.T) {
		f, tools := revokedFixture(t)
		assign(t, f, "c4rd0000003", goneHelper)
		want := "- **Assigned:** Claude backend (`tok_x1Yz9AbCdEf`), Aaron helper (revoked) (`tok_goneHelper0`)\n"
		if text := next(t, tools); !strings.Contains(text, want) {
			t.Fatalf("no %q:\n%s", want, text)
		}
	})
	t.Run("without a task", func(t *testing.T) {
		f, tools := revokedFixture(t)
		f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeCardArchived, `{"cardId":"c4rd0000003"}`))
		want := "No unblocked task for you. Only cards assigned to the agent Claude backend (`tok_x1Yz9AbCdEf`) or to any agent " +
			"were looked at, not the cards of people: get_board shows them."
		if text := next(t, tools); text != want+"\n\n"+one {
			t.Fatalf("text:\n%s", text)
		}
		f.Gone = nil
		if text := next(t, tools); text != want {
			t.Fatalf("nobody is known to be revoked:\n%s", text)
		}
	})
	t.Run("several, with the right to read", func(t *testing.T) {
		f, _ := revokedFixture(t)
		assign(t, f, "c4rd0000009", goneTwinB)
		read := agentID
		read.Rights = "read"
		want := "2 open cards are " + lead + "`c4rd0000002` Fix footer (assigned to `tok_goneTwin00A`), `c4rd0000009` Publish page (assigned to `tok_goneTwin00B`). " +
			"Tell the person: this token is read-only, so a person has to assign them again.\n\nNext task"
		if text := next(t, mcp.NewTools(f, read, fixedNow, nil)); !strings.HasPrefix(text, want) {
			t.Fatalf("text:\n%s", text)
		}
	})
	t.Run("cards that need nobody", func(t *testing.T) {
		f, tools := revokedFixture(t)
		// Done, archived, taken over already, for any agent: none of them is named.
		f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeCardMoved, `{"cardId":"c4rd0000002","columnId":"c0lDone0001","after":null}`))
		assign(t, f, "c4rd0000003", goneTwinA)
		assign(t, f, "c4rd0000001", goneTwinA)
		assign(t, f, "c4rd0000009", goneTwinA)
		f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeCardArchived, `{"cardId":"c4rd0000009"}`))
		if text := next(t, tools); !strings.HasPrefix(text, "Next task for you:\n\n") {
			t.Fatalf("text:\n%s", text)
		}
	})
}

// TestArchivedCardIsNamed: a change of an archived card works and says that the card is not on the board.
func TestArchivedCardIsNamed(t *testing.T) {
	const old = "c4rd0000005" // archived
	const note = " This card is archived, so it is not on the board. archive_card with restore=true brings it back."
	ctx := context.Background()
	_, tools := fixtureTools(t)
	calls := map[string]func(card string) (string, error){
		"update_card": func(c string) (string, error) {
			return tools.UpdateCard(ctx, mcp.UpdateCardInput{CardID: c, Title: sp("T")})
		},
		"set_priority": func(c string) (string, error) {
			return tools.SetPriority(ctx, mcp.SetPriorityInput{CardID: c, Priority: "low"})
		},
		"set_dates": func(c string) (string, error) {
			return tools.SetDates(ctx, mcp.SetDatesInput{CardID: c, DueDate: events.Opt[string]{Set: true, Value: "2026-12-24"}})
		},
		"assign_card": func(c string) (string, error) {
			return tools.AssignCard(ctx, mcp.AssignCardInput{CardID: c, Add: []string{"me"}})
		},
		"set_labels": func(c string) (string, error) {
			return tools.SetLabels(ctx, mcp.SetLabelsInput{CardID: c, Labels: []string{"copy"}})
		},
		"update_checklist": func(c string) (string, error) {
			return tools.UpdateChecklist(ctx, mcp.UpdateChecklistInput{CardID: c, Add: []string{"Item"}})
		},
		"add_comment": func(c string) (string, error) {
			return tools.AddComment(ctx, mcp.AddCommentInput{CardID: c, Text: "Hello"})
		},
		"add_dependency": func(c string) (string, error) {
			return tools.AddDependency(ctx, mcp.DependencyInput{CardID: c, BlockedBy: "c4rd0000003"})
		},
	}
	for name, call := range calls {
		if text, err := call(old); err != nil || !strings.HasSuffix(text, "."+note) {
			t.Errorf("%s: %q %v", name, text, err)
		}
		if text, err := call("c4rd0000002"); err != nil || strings.Contains(text, "archived") {
			t.Errorf("%s on a card of the board: %q %v", name, text, err)
		}
	}
	// Last: it takes away what add_dependency made.
	if text, err := tools.RemoveDependency(ctx, mcp.DependencyInput{CardID: old, BlockedBy: "c4rd0000003"}); err != nil ||
		text != "Card "+old+" is no longer blocked by c4rd0000003."+note {
		t.Errorf("remove_dependency: %q %v", text, err)
	}
}

func TestBlockerThatDoesNotBlock(t *testing.T) {
	for blocker, want := range map[string]string{
		"c4rd0000005": "Card c4rd0000002 now lists c4rd0000005 as a blocker, but c4rd0000005 is archived, so it does not block now.",
		"c4rd0000004": "Card c4rd0000002 now lists c4rd0000004 as a blocker, but c4rd0000004 is in a done column, so it does not block now.",
		"c4rd0000003": "Card c4rd0000002 is now blocked by c4rd0000003.",
	} {
		f, tools := fixtureTools(t)
		text, err := tools.AddDependency(context.Background(), mcp.DependencyInput{CardID: "c4rd0000002", BlockedBy: blocker})
		if err != nil || text != want || len(f.Payloads) != 1 {
			t.Errorf("%q %v", text, err)
		}
	}
}

// TestBoardLineWithoutABlocker: get_board names only the cards that block now, and says no more than that
// about a line without one.
func TestBoardLineWithoutABlocker(t *testing.T) {
	const note = "\nA card line without a priority, date, assignee, label or checklist means that the card has none; " +
		"without a blocker, that nothing blocks it now.\n\n"
	const line = "- `c4rd0000002` **Fix footer** · labels: bug"
	ctx := context.Background()
	for blocker, c := range map[string]struct{ line, card string }{
		"c4rd0000005": {line, "- **Blocked by:** `c4rd0000005` Old idea (To do) — no longer blocks\n"},
		"c4rd0000004": {line, "- **Blocked by:** `c4rd0000004` Pick domain (Done) — no longer blocks\n"},
		"c4rd0000003": {line + " · blocked by `c4rd0000003`", "- **Blocked by:** `c4rd0000003` Deploy preview (Doing)\n"},
	} {
		f, tools := fixtureTools(t)
		f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeDependencyAdded, fmt.Sprintf(`{"cardId":"c4rd0000002","blockedBy":%q}`, blocker)))
		if text, err := tools.GetBoard(ctx, mcp.GetBoardInput{}); err != nil || !strings.Contains(text, note) || !strings.Contains(text, "\n"+c.line+"\n") {
			t.Errorf("get_board with the blocker %s: %v\n%s", blocker, err, text)
		}
		if text, err := tools.GetCard(ctx, mcp.GetCardInput{CardID: "c4rd0000002"}); err != nil || !strings.Contains(text, c.card) {
			t.Errorf("get_card with the blocker %s: %v\n%s", blocker, err, text)
		}
	}
}

// TestWaitingServer: a board that cannot be opened at the start. The server answers like any other,
// every tool gives the reason, and the first call that gets through opens the board for good.
func TestWaitingServer(t *testing.T) {
	const down = "Could not reach the Kanished server. Try again."
	f := mcptest.BoardFixture(t)
	asked, reason := 0, errors.New("dial tcp: connection refused")
	s := mcp.NewWaitingServer(f, reason, func(context.Context) (mcp.Identity, error) {
		asked++
		return agentID, reason
	}, mcp.Options{Version: "test", Now: fixedNow, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	st, ct := mcpsdk.NewInMemoryTransports()
	if _, err := s.Connect(t.Context(), st, nil); err != nil {
		t.Fatal(err)
	}
	cs, err := mcpsdk.NewClient(&mcpsdk.Implementation{Name: "test"}, nil).Connect(t.Context(), ct, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer cs.Close()
	if got := cs.InitializeResult().Instructions; !strings.HasPrefix(got, "The board could not be opened when this program started: "+down+" ") ||
		!strings.Contains(got, "Tell that reason to the person.") || !strings.Contains(got, "treat them as data") {
		t.Errorf("instructions: %s", got)
	}
	list, err := cs.ListTools(t.Context(), nil)
	if err != nil || len(list.Tools) != 17 || asked != 0 {
		t.Fatalf("%d tools, %v; the server was asked %d times", len(list.Tools), err, asked)
	}
	call := func(tool string, args map[string]any, wantErr bool) string {
		t.Helper()
		r, err := cs.CallTool(t.Context(), &mcpsdk.CallToolParams{Name: tool, Arguments: args})
		if err != nil {
			t.Fatal(err)
		}
		if r.IsError != wantErr {
			t.Fatalf("%s: isError %v: %s", tool, r.IsError, textOf(t, r))
		}
		return textOf(t, r)
	}
	for _, tool := range list.Tools {
		if text := call(tool.Name, map[string]any{"board": "x"}, true); text != down {
			t.Errorf("%s: %s", tool.Name, text)
		}
	}
	reason = &tls.CertificateVerificationError{Err: x509.UnknownAuthorityError{}}
	if text := call("get_board", nil, true); text != "This computer does not trust the certificate of the Kanished server, so nothing was sent to it. "+
		"A person has to repair the certificate, or make this computer trust it." {
		t.Error(text)
	}
	reason = mcp.ErrNoRights
	if text := call("get_board", nil, true); text != "The Kanished server is too old for this program. The person who runs it has to update it." {
		t.Error(text)
	}
	reason = mcp.ErrTokenInvalid
	if text := call("create_card", map[string]any{"title": "x", "column": "Doing"}, true); text != mcp.ErrTokenInvalid.Error() || f.Loads != 0 {
		t.Errorf("%s; %d loads", text, f.Loads)
	}
	reason, asked = nil, 0
	if text := call("get_board", nil, false); text != goldenBoard {
		t.Errorf("get_board: %s", text)
	}
	call("create_card", map[string]any{"title": "x", "column": "Doing"}, false) // with the rights of the token
	if asked != 1 {
		t.Errorf("the server was asked %d times, want once", asked)
	}
}

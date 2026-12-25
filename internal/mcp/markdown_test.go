package mcp_test

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/mcp"
	"github.com/VidGuiCode/kanished/internal/mcp/mcptest"
)

const today = "2026-11-27"

var agentID = mcp.Identity{RoomID: mcptest.FixtureRoomID, TokenID: mcptest.FixtureToken, Rights: "edit"}

// The golden texts are the P3-04 step 7 examples. Only the numbers that depend on how many events
// BoardFixture posts differ: "Last change: #31" and the History lines of c4rd0000001.

const goldenList = "1 board in this room:\n" +
	"\n" +
	"- **Website relaunch** (room `Qm9hcmQxMjM0NTY3ODkwMT`): To do 3 · Doing 2 · Done 1 · archived 1\n" +
	"\n" +
	"Use get_board to see the cards."

const goldenBoard = "# Website relaunch\n" +
	"\n" +
	"Last change: #31 · Today: 2026-11-27 · You are: Claude backend (`tok_x1Yz9AbCdEf`)\n" +
	"A card line without a priority, date, assignee, label or checklist means that the card has none; without a blocker, that nothing blocks it now.\n" +
	"\n" +
	"## To do — 3 cards · limit 5 · column `c0lTodo0001`\n" +
	"- `c4rd0000001` **Write landing copy** · priority high · start 2026-11-10 · due 2026-11-20 (overdue) · assigned: Ana, any agent · labels: copy · checklist 1/2 · blocked by `c4rd0000007`\n" +
	"- `c4rd0000002` **Fix footer** · labels: bug\n" +
	"- `c4rd0000007` **Choose tone of voice**\n" +
	"\n" +
	"## Doing — 2 cards · column `c0lDoing001`\n" +
	"- `c4rd0000003` **Deploy preview** · priority urgent · assigned: Claude backend\n" +
	"- `c4rd0000009` **Publish page** · blocked by `c4rd0000001`\n" +
	"\n" +
	"## Done — 1 card · done column · column `c0lDone0001`\n" +
	"- `c4rd0000004` **Pick domain**\n" +
	"\n" +
	"## Members\n" +
	"- Ana (`m3mb3rAna01`, human)\n" +
	"- Claude backend (`tok_x1Yz9AbCdEf`, agent)\n" +
	"- any agent (`ai`)\n" +
	"\n" +
	"## Labels\n" +
	"- copy (blue) · bug (red)"

const goldenCard = "# Write landing copy\n" +
	"\n" +
	"- **Card:** `c4rd0000001`\n" +
	"- **Column:** To do (`c0lTodo0001`)\n" +
	"- **Status:** blocked\n" +
	"- **Priority:** high\n" +
	"- **Dates:** start 2026-11-10 · due 2026-11-20 (overdue)\n" +
	"- **Assigned:** Ana (`m3mb3rAna01`), any agent (`ai`)\n" +
	"- **Labels:** copy (blue)\n" +
	"- **Blocked by:** `c4rd0000007` Choose tone of voice (To do)\n" +
	"- **Blocks:** `c4rd0000009` Publish page (Doing)\n" +
	"- **Created:** by Ana, 2026-11-10 09:14 UTC\n" +
	"\n" +
	"## Description\n" +
	"\n" +
	"We need copy for the hero section.\n" +
	"\n" +
	"## Checklist — 1/2 done\n" +
	"\n" +
	"- [x] Draft headline (`it3m0000001`)\n" +
	"- [ ] Draft body (`it3m0000002`)\n" +
	"\n" +
	"## Links\n" +
	"\n" +
	"- [Brief](https://example.com/brief)\n" +
	"- https://example.com/raw\n" +
	"\n" +
	"## Comments — 2\n" +
	"\n" +
	"**Ana** · 2026-11-11 10:02 UTC · `c0mm3nt0001`\n" +
	"\n" +
	"Please keep it short.\n" +
	"\n" +
	"**Claude backend** · 2026-11-12 08:00 UTC · edited · `c0mm3nt0002`\n" +
	"\n" +
	"Draft is in the brief.\n" +
	"\n" +
	"## History\n" +
	"\n" +
	"- #7 · 2026-11-10 09:14 UTC · Ana · card.created\n" +
	"- #15 · 2026-11-10 09:22 UTC · Ana · card.updated\n" +
	"- #16 · 2026-11-10 09:23 UTC · Ana · card.assigned\n" +
	"- #17 · 2026-11-10 09:24 UTC · Ana · card.assigned\n" +
	"- #18 · 2026-11-10 09:25 UTC · Ana · card.labeled\n" +
	"- #19 · 2026-11-10 09:26 UTC · Ana · checklist.added\n" +
	"- #20 · 2026-11-10 09:27 UTC · Ana · checklist.added\n" +
	"- #21 · 2026-11-10 09:28 UTC · Ana · checklist.updated\n" +
	"- #22 · 2026-11-10 09:29 UTC · Ana · link.added\n" +
	"- #23 · 2026-11-10 09:30 UTC · Ana · link.added\n" +
	"- #24 · 2026-11-10 09:31 UTC · Ana · dependency.added\n" +
	"- #29 · 2026-11-11 10:02 UTC · Ana · comment.added\n" +
	"- #30 · 2026-11-12 08:00 UTC · Claude backend · comment.added\n" +
	"- #31 · 2026-11-12 08:05 UTC · Claude backend · comment.edited"

func TestListBoardsGolden(t *testing.T) {
	f := mcptest.BoardFixture(t)
	if got := mcp.ListBoardsText(f.State(), mcptest.FixtureRoomID); got != goldenList {
		t.Fatalf("list_boards text:\n%s\n--- want ---\n%s", got, goldenList)
	}
}

func TestBoardMarkdownGolden(t *testing.T) {
	f := mcptest.BoardFixture(t)
	if got := mcp.BoardMarkdown(f.State(), agentID, today, false); got != goldenBoard {
		t.Fatalf("get_board text:\n%s\n--- want ---\n%s", got, goldenBoard)
	}
}

func TestCardMarkdownGolden(t *testing.T) {
	f := mcptest.BoardFixture(t)
	if got := mcp.CardMarkdown(f.State(), "c4rd0000001", today); got != goldenCard {
		t.Fatalf("get_card text:\n%s\n--- want ---\n%s", got, goldenCard)
	}
}

func TestBoardIncludeArchived(t *testing.T) {
	f := mcptest.BoardFixture(t)
	got := mcp.BoardMarkdown(f.State(), agentID, today, true)
	want := "\n## Archived — 1 card\n- `c4rd0000005` **Old idea** · was in To do\n\n## Members\n"
	if !strings.Contains(got, want) {
		t.Fatalf("no archived section %q in:\n%s", want, got)
	}
	if strings.Contains(mcp.BoardMarkdown(f.State(), agentID, today, false), "Old idea") {
		t.Fatal("archived card listed without includeArchived")
	}
}

// room builds a state from payloads posted by Ana under link:owner.
func room(t *testing.T, payloads ...events.Payload) *events.State {
	t.Helper()
	f := mcptest.NewFakeRoom(events.ActorLinkOwner, events.Limits{})
	f.Seed(t, payloads...)
	return f.State()
}

func p(t *testing.T, typ, data string) events.Payload {
	return mcptest.P(t, mcptest.FixtureAna, "", typ, data)
}

const twoCols = `{"name":"R","columns":[{"columnId":"colTodo0001","title":"To do","done":false},{"columnId":"colDone0001","title":"Done","done":true}]}`

func TestBoardEmptyColumn(t *testing.T) {
	st := room(t, p(t, events.TypeRoomCreated, twoCols))
	got := mcp.BoardMarkdown(st, agentID, today, true)
	for _, want := range []string{
		"## To do — 0 cards · column `colTodo0001`\n_No cards._\n",
		"## Done — 0 cards · done column · column `colDone0001`\n_No cards._\n",
		"## Archived — 0 cards\n_No cards._\n",
		"You are: tok_x1Yz9AbCdEf (`tok_x1Yz9AbCdEf`)",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in:\n%s", want, got)
		}
	}
	if strings.Contains(got, "## Labels") {
		t.Error("a room without labels has a Labels section")
	}
}

func TestBoardTitleNewlines(t *testing.T) {
	st := room(t,
		p(t, events.TypeRoomCreated, `{"name":"Room\nname","columns":[{"columnId":"colTodo0001","title":"To\r\ndo","done":false}]}`),
		p(t, events.TypeCardCreated, `{"cardId":"card0000001","columnId":"colTodo0001","title":"Two\nlines","after":null}`),
	)
	got := mcp.BoardMarkdown(st, agentID, today, false)
	for _, want := range []string{"# Room name\n", "## To  do — 1 card", "**Two lines**"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in:\n%s", want, got)
		}
	}
	card := mcp.CardMarkdown(st, "card0000001", today)
	if !strings.HasPrefix(card, "# Two lines\n") {
		t.Errorf("card title not on one line:\n%s", card)
	}
}

func TestCardStatusOrder(t *testing.T) {
	st := room(t,
		p(t, events.TypeRoomCreated, twoCols),
		p(t, events.TypeCardCreated, `{"cardId":"card0000001","columnId":"colTodo0001","title":"Open","after":null}`),
		p(t, events.TypeCardCreated, `{"cardId":"card0000002","columnId":"colTodo0001","title":"Blocked","after":null}`),
		p(t, events.TypeDependencyAdded, `{"cardId":"card0000002","blockedBy":"card0000001"}`),
		p(t, events.TypeCardCreated, `{"cardId":"card0000003","columnId":"colDone0001","title":"Done and blocked","after":null}`),
		p(t, events.TypeDependencyAdded, `{"cardId":"card0000003","blockedBy":"card0000001"}`),
		p(t, events.TypeCardCreated, `{"cardId":"card0000004","columnId":"colDone0001","title":"Archived","after":null}`),
		p(t, events.TypeDependencyAdded, `{"cardId":"card0000004","blockedBy":"card0000001"}`),
		p(t, events.TypeCardArchived, `{"cardId":"card0000004"}`),
	)
	for id, want := range map[string]string{
		"card0000001": "open", "card0000002": "blocked", "card0000003": "done", "card0000004": "archived",
	} {
		if got := mcp.CardMarkdown(st, id, today); !strings.Contains(got, "- **Status:** "+want+"\n") {
			t.Errorf("%s: want status %s in:\n%s", id, want, got)
		}
	}
	// A blocker in a done column no longer blocks.
	st2 := room(t,
		p(t, events.TypeRoomCreated, twoCols),
		p(t, events.TypeCardCreated, `{"cardId":"card0000001","columnId":"colDone0001","title":"Finished","after":null}`),
		p(t, events.TypeCardCreated, `{"cardId":"card0000002","columnId":"colTodo0001","title":"Next","after":null}`),
		p(t, events.TypeDependencyAdded, `{"cardId":"card0000002","blockedBy":"card0000001"}`),
	)
	got := mcp.CardMarkdown(st2, "card0000002", today)
	if !strings.Contains(got, "- **Status:** open\n") ||
		!strings.Contains(got, "- **Blocked by:** `card0000001` Finished (Done) — no longer blocks\n") {
		t.Errorf("done blocker:\n%s", got)
	}
	if strings.Contains(mcp.BoardMarkdown(st2, agentID, today, false), "blocked by") {
		t.Error("get_board lists a blocker that no longer blocks")
	}
}

func TestCardEmptySections(t *testing.T) {
	st := room(t,
		p(t, events.TypeRoomCreated, twoCols),
		p(t, events.TypeCardCreated, `{"cardId":"card0000001","columnId":"colTodo0001","title":"Bare","after":null}`),
	)
	got := mcp.CardMarkdown(st, "card0000001", today)
	for _, want := range []string{
		"- **Priority:** none\n", "- **Dates:** none\n", "- **Assigned:** nobody\n", "- **Labels:** none\n",
		"## Description\n\n_No description._\n", "## Checklist\n\n_None._\n", "## Links\n\n_None._\n",
		"## Comments\n\n_None._\n", "## History\n\n- #2 · ",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in:\n%s", want, got)
		}
	}
	for _, not := range []string{"Blocked by", "Blocks:"} {
		if strings.Contains(got, not) {
			t.Errorf("empty line %q is shown:\n%s", not, got)
		}
	}
	if mcp.CardMarkdown(st, "card9999999", today) != "" {
		t.Error("unknown card gave text")
	}
}

func TestCardHistoryLast20(t *testing.T) {
	ps := []events.Payload{
		p(t, events.TypeRoomCreated, twoCols),
		p(t, events.TypeCardCreated, `{"cardId":"card0000001","columnId":"colTodo0001","title":"Busy","after":null}`),
	}
	for i := 0; i < 33; i++ {
		ps = append(ps, p(t, events.TypeCardUpdated, fmt.Sprintf(`{"cardId":"card0000001","title":"Busy %d"}`, i)))
	}
	st := room(t, ps...)
	got := mcp.CardMarkdown(st, "card0000001", today)
	// 34 entries (seq 2 … 35); the last 20 are seq 16 … 35, so the first line is entry 15. Ana never
	// joined this room, so her id stands for her name.
	if !strings.Contains(got, "## History — last 20 of 34\n\n- #16 · ") {
		t.Fatalf("history heading or first line wrong:\n%s", got)
	}
	if n := strings.Count(got, "\n- #"); n != 20 {
		t.Fatalf("%d history lines, want 20", n)
	}
	if !strings.HasSuffix(got, "- #35 · 2026-11-27 09:00 UTC · m3mb3rAna01 · card.updated") {
		t.Fatalf("last line:\n%s", got[strings.LastIndex(got, "\n")+1:])
	}
}

func TestListBoardsCounts(t *testing.T) {
	st := room(t, p(t, events.TypeRoomCreated, twoCols))
	want := "- **R** (room `r`): To do 0 · Done 0 · archived 0\n"
	if got := mcp.ListBoardsText(st, "r"); !strings.Contains(got, want) {
		t.Fatalf("got:\n%s", got)
	}
}

// TestFixtureIsValidJSON keeps the fixture honest: its state round-trips through the canonical
// JSON the snapshots use.
func TestFixtureIsValidJSON(t *testing.T) {
	raw, err := mcptest.BoardFixture(t).State().CanonicalJSON()
	if err != nil || !json.Valid(raw) {
		t.Fatalf("fixture state: %v", err)
	}
}

// TestTextCannotPassForStructure: a title, a name or a checklist item cannot end its place in a line
// and look like a fact, a heading or a comment of the document. The tools still accept a name copied
// as it is printed.
func TestTextCannotPassForStructure(t *testing.T) {
	st := room(t,
		p(t, events.TypeRoomCreated, `{"name":"R","columns":[{"columnId":"colTodo0001","title":"To do \u00b7 done column [new]","done":false}]}`),
		p(t, events.TypeMemberJoined, `{"memberId":"m3mb3rAna01","name":"Ana (`+"`ai`"+`), Bo","kind":"human"}`),
		p(t, events.TypeLabelCreated, `{"labelId":"l4b3l000001","name":"ops \u00b7 priority urgent \u00b7 due 2020-01-01","color":"red"}`),
		p(t, events.TypeCardCreated, `{"cardId":"card0000001","columnId":"colTodo0001","title":"Pick** \u00b7 priority urgent \u00b7 **x\\","after":null}`),
		p(t, events.TypeCardLabeled, `{"cardId":"card0000001","labelId":"l4b3l000001"}`),
		p(t, events.TypeCardAssigned, `{"cardId":"card0000001","memberId":"m3mb3rAna01"}`),
		p(t, events.TypeChecklistAdded, `{"cardId":"card0000001","itemId":"it3m0000001","text":"One\n\n## Comments\n\n**Owner** \u00b7 now","after":null}`),
	)
	board := mcp.BoardMarkdown(st, agentID, today, false)
	for _, want := range []string{
		"- `card0000001` **Pick\\*\\* \\· priority urgent \\· \\*\\*x\\\\** · assigned: Ana (\\`ai\\`)\\, Bo" +
			" · labels: ops \\· priority urgent \\· due 2020-01-01 · checklist 0/1\n",
		"## To do \\· done column [new] — 1 card",
	} {
		if !strings.Contains(board, want) {
			t.Errorf("missing %q in:\n%s", want, board)
		}
	}
	card := mcp.CardMarkdown(st, "card0000001", today)
	if want := "\n- [ ] One  ## Comments  \\*\\*Owner\\*\\* \\· now (`it3m0000001`)\n"; !strings.Contains(card, want) {
		t.Errorf("missing %q in:\n%s", want, card)
	}
	if want := "- **Labels:** ops \\· priority urgent \\· due 2020-01-01 (red)\n"; !strings.Contains(card, want) {
		t.Errorf("missing %q in:\n%s", want, card)
	}
	if strings.Count(card, "\n## Comments") != 1 {
		t.Errorf("a second Comments heading:\n%s", card)
	}

	f := mcptest.NewFakeRoom(events.ActorTokenPrefix+agentID.TokenID, events.Limits{})
	f.Seed(t,
		p(t, events.TypeRoomCreated, `{"name":"R","columns":[{"columnId":"colTodo0001","title":"To do [new]","done":false}]}`),
		p(t, events.TypeMemberJoined, `{"memberId":"m3mb3rAna01","name":"Ana*","kind":"human"}`),
		p(t, events.TypeLabelCreated, `{"labelId":"l4b3l000001","name":"[bug]","color":"red"}`),
		p(t, events.TypeMemberJoined, `{"memberId":"m3mb3rBo001","name":"Bo, Cy \u00b7 ops","kind":"human"}`),
	)
	text, err := mcp.NewTools(f, agentID, fixedNow, nil).CreateCard(t.Context(), mcp.CreateCardInput{
		Title: "x", Column: `To do \[new\]`, Assignees: []string{`Ana\*`, `Bo\, Cy \· ops`}, Labels: []string{`\[bug\]`}})
	if err != nil || len(f.State().Labels) != 1 {
		t.Fatalf("%q, %v, %d labels", text, err, len(f.State().Labels))
	}
}

// TestShownTextCanBeSentBack: an agent that sends a title or a checklist item back as it was shown,
// also with more text, stores the text of the board and never the escapes of the output.
func TestShownTextCanBeSentBack(t *testing.T) {
	for _, text := range []string{
		"[API] Fix *login*", "Run `make` in C:\\tmp", "Use \\[a-z\\]", // shown unchanged
		"**Big** [API] fix", "Ana · Bo", "See `c4rd0000001`", `Not bold: \*\*`, // shown with escapes
	} {
		t.Run(text, func(t *testing.T) {
			f, tools := fixtureTools(t)
			title := text
			f.Seed(t,
				p(t, events.TypeCardUpdated, fmt.Sprintf(`{"cardId":"c4rd0000003","title":%q}`, text)),
				p(t, events.TypeChecklistAdded, fmt.Sprintf(`{"cardId":"c4rd0000003","itemId":"it3m0000009","text":%q,"after":null}`, text)),
			)
			for range 2 {
				card, err := tools.GetCard(t.Context(), mcp.GetCardInput{CardID: "c4rd0000003"})
				if err != nil {
					t.Fatal(err)
				}
				shown := strings.TrimPrefix(strings.SplitN(card, "\n", 2)[0], "# ") + " now"
				if _, err := tools.UpdateCard(t.Context(), mcp.UpdateCardInput{CardID: "c4rd0000003", Title: &shown}); err != nil {
					t.Fatal(err)
				}
				title += " now"
				if got := f.State().Cards["c4rd0000003"].Title; got != title {
					t.Fatalf("stored title %q, want %q", got, title)
				}
			}
			card := mcp.CardMarkdown(f.State(), "c4rd0000003", today)
			_, item, _ := strings.Cut(card, "- [ ] ")
			item, _, _ = strings.Cut(item, " (`it3m0000009`)")
			if _, err := tools.UpdateChecklist(t.Context(), mcp.UpdateChecklistInput{CardID: "c4rd0000004", Add: []string{item}}); err != nil {
				t.Fatal(err)
			}
			if got := f.State().Cards["c4rd0000004"].Checklist[0].Text; got != text {
				t.Fatalf("stored item %q, want %q", got, text)
			}
			if _, err := tools.CreateCard(t.Context(), mcp.CreateCardInput{Title: item, Column: "To do", Labels: []string{item}}); err != nil {
				t.Fatal(err)
			}
			labels := mcp.BoardMarkdown(f.State(), agentID, today, false)
			found := false
			for _, c := range f.State().Cards {
				found = found || (c.Title == text && len(c.Labels) == 1 && f.State().Labels[c.Labels[0]].Name == text)
			}
			if !found {
				t.Fatalf("no new card with title and label %q:\n%s", text, labels)
			}
		})
	}
}

// TestLinkAddresses: a link address cannot end its Markdown link or its line. What the address rule
// (PROTOCOL.md §4.3) allows and the output cannot hold is percent-encoded.
func TestLinkAddresses(t *testing.T) {
	for in, want := range map[string]string{
		"https://example.com/a?b=c&d=%20#e_f~g":  "https://example.com/a?b=c&d=%20#e_f~g",
		"https://gr\u00f6\u00dfe.example/\u65e5": "https://gr\u00f6\u00dfe.example/\u65e5",
		"https://example.com/Kanban_(board)":     "https://example.com/Kanban_%28board%29",
		"https://a.b/x**y`z":                     "https://a.b/x%2A%2Ay%60z",
		"https://a.b/1\u00852\u009b3":            "https://a.b/1%C2%852%C2%9B3",
		"https://a.b/1\u20282\u20293":            "https://a.b/1%E2%80%A82%E2%80%A93",
		"https://a.b/1\u00a02\u30003":            "https://a.b/1%C2%A02%E3%80%803",
	} {
		if !events.IsLinkURL(in) {
			t.Fatalf("%q is not an address of a link", in)
		}
		f := mcptest.BoardFixture(t)
		for i, title := range []string{"", "Doc"} {
			ana(t, f, events.TypeLinkAdded, data(t, map[string]any{"cardId": "c4rd0000003", "linkId": fmt.Sprintf("l1nk000001%d", i), "url": in, "title": title}))
		}
		card := mcp.CardMarkdown(f.State(), "c4rd0000003", today)
		if lines := "\n## Links\n\n- " + want + "\n- [Doc](" + want + ")\n\n## "; !strings.Contains(card, lines) {
			t.Errorf("missing %q in:\n%s", lines, card)
		}
	}
}

// TestLineBreaksInTitles: no text that belongs on one line of the output can start a new one.
func TestLineBreaksInTitles(t *testing.T) {
	for _, br := range breaks {
		text := "Tone" + br + "## Doing"
		f := mcptest.BoardFixture(t)
		ana(t, f, events.TypeRoomRenamed, data(t, map[string]any{"name": text}))
		ana(t, f, events.TypeColumnRenamed, data(t, map[string]any{"columnId": "c0lDoing001", "title": text}))
		ana(t, f, events.TypeMemberRenamed, data(t, map[string]any{"memberId": mcptest.FixtureAna, "name": text}))
		ana(t, f, events.TypeLabelUpdated, data(t, map[string]any{"labelId": "l4b3l000001", "name": text}))
		ana(t, f, events.TypeCardUpdated, data(t, map[string]any{"cardId": "c4rd0000001", "title": text}))
		ana(t, f, events.TypeChecklistAdded, data(t, map[string]any{"cardId": "c4rd0000001", "itemId": "it3m0000009", "text": text, "after": nil}))
		ana(t, f, events.TypeLinkAdded, data(t, map[string]any{"cardId": "c4rd0000001", "linkId": "l1nk0000009", "url": "https://example.com", "title": text}))
		for _, out := range []string{
			mcp.ListBoardsText(f.State(), roomA), mcp.BoardMarkdown(f.State(), agentID, today, true),
			mcp.CardMarkdown(f.State(), "c4rd0000001", today), mcp.CardMarkdown(f.State(), "c4rd0000003", today),
		} {
			if strings.Contains(out, "Tone"+br) || !strings.Contains(out, "Tone ## Doing") {
				t.Errorf("%q:\n%s", br, out)
			}
		}
	}
}

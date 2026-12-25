package mcp_test

import (
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/mcp"
	"github.com/VidGuiCode/kanished/internal/mcp/mcptest"
)

// mostText is what an answer of a server for several boards may hold after its board line.
const mostText = 256 << 10

// seedEach posts n events of one type; data gets the number of the event.
func seedEach(t *testing.T, f *mcptest.FakeRoom, typ string, n int, data func(i int) string) {
	t.Helper()
	ps := make([]events.Payload, 0, n)
	for i := range n {
		ps = append(ps, mcptest.P(t, mcptest.FixtureAna, "", typ, data(i)))
	}
	f.Seed(t, ps...)
}

// bothServers calls a tool on the same room through a server for several boards and through the bridge.
func bothServers(t *testing.T, f *mcptest.FakeRoom, tool string, args map[string]any) (web, bridge string) {
	t.Helper()
	c := newConnection(mcp.BoardEntry{ID: roomA, Name: "Big", Rights: "edit"})
	c.add(f, roomA, mcptest.FixtureToken, "edit")
	web, failed := callOn(t, connectBoards(t, c.list, nil), tool, "", args)
	if failed {
		t.Fatalf("%s: %q", tool, web[:min(200, len(web))])
	}
	id := agentID
	id.Rights = "edit"
	bridge, _ = callOn(t, connectTo(t, mcp.NewServer(f, id, mcp.Options{Version: "test", Now: fixedNow})), tool, "", args)
	return web, bridge
}

// wantCut checks the size of a cut answer.
func wantCut(t *testing.T, text string) {
	t.Helper()
	_, rest, _ := strings.Cut(text, "\n\n") // the board line
	if len(rest) > mostText || len(rest) < mostText/4 {
		t.Errorf("the answer has %d bytes, want at most %d", len(rest), mostText)
	}
	if !utf8.ValidString(text) {
		t.Error("the answer ends in the middle of a character")
	}
}

func TestLargeCardIsCut(t *testing.T) {
	const comments = 40
	f := board(t, "Big")
	f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeCardUpdated,
		fmt.Sprintf(`{"cardId":"n0teCard001","description":%q}`, strings.Repeat("𝄞", 10_000)+"END OF DESCRIPTION")))
	seedEach(t, f, events.TypeChecklistAdded, 1000, func(i int) string {
		return fmt.Sprintf(`{"cardId":"n0teCard001","itemId":"item%07d","text":%q,"after":null}`, i, strings.Repeat("€", 300))
	})
	seedEach(t, f, events.TypeCommentAdded, comments, func(i int) string {
		return fmt.Sprintf(`{"cardId":"n0teCard001","commentId":"comm%07d","text":%q}`, i, fmt.Sprintf("(comment %d) ", i)+strings.Repeat("€", 4900)+"END OF COMMENT")
	})
	web, bridge := bothServers(t, f, "get_card", map[string]any{"cardId": "n0teCard001"})
	wantCut(t, web)
	shown := strings.Count(web, "END OF COMMENT")
	if shown == 0 || shown == comments {
		t.Fatalf("%d comments are shown", shown)
	}
	for _, want := range []string{
		"END OF DESCRIPTION", " more items._\n", fmt.Sprintf("## Comments — %d\n", comments), "\n## History — last 20 of ",
		fmt.Sprintf("_Not shown, because the answer would be too long: %d older comments._\n", comments-shown),
		fmt.Sprintf("(comment %d) ", comments-1), fmt.Sprintf("(comment %d) ", comments-shown),
	} {
		if !strings.Contains(web, want) {
			t.Errorf("the answer has no %q", want)
		}
	}
	if strings.Index(web, fmt.Sprintf("(comment %d) ", comments-2)) > strings.Index(web, fmt.Sprintf("(comment %d) ", comments-1)) {
		t.Error("the comments are not in their order")
	}
	if strings.Count(bridge, "END OF COMMENT") != comments || strings.Contains(bridge, "Not shown") {
		t.Error("the bridge cuts the card")
	}
}

// TestLargeNextTaskIsCut: the note about the cards of a revoked agent counts as a part of the answer, so
// the card after it is cut earlier and its history keeps its room.
func TestLargeNextTaskIsCut(t *testing.T) {
	const comments, left = 400, 60
	f := board(t, "Big")
	for _, id := range []string{mcptest.FixtureAgent, goneTwinA} {
		f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeMemberJoined, fmt.Sprintf(`{"memberId":%q,"name":"Claude","kind":"agent"}`, id)))
	}
	assign(t, f, "n0teCard001", mcptest.FixtureAgent)
	seedEach(t, f, events.TypeCommentAdded, comments, func(i int) string {
		return fmt.Sprintf(`{"cardId":"n0teCard001","commentId":"comm%07d","text":%q}`, i, strings.Repeat("€", 300))
	})
	seedEach(t, f, events.TypeCardCreated, left, func(i int) string {
		return fmt.Sprintf(`{"cardId":"card%07d","columnId":"c0lNotes001","title":%q,"after":null}`, i, strings.Repeat("𝄞", 190))
	})
	seedEach(t, f, events.TypeCardAssigned, left, func(i int) string {
		return fmt.Sprintf(`{"cardId":"card%07d","memberId":%q}`, i, goneTwinA)
	})
	f.Gone = map[string]bool{goneTwinA: true}
	web, bridge := bothServers(t, f, "next_task", nil)
	wantCut(t, web)
	_, rest, _ := strings.Cut(web, "\n\n") // the board line
	note, card, found := strings.Cut(rest, "\n\nNext task for you:\n\n# Buy milk\n")
	if !found || !strings.HasPrefix(note, "60 open cards are still assigned") || len(note) < 7<<10 {
		t.Fatalf("no long note before the card: %d bytes", len(note))
	}
	if !strings.Contains(card, " older comments._\n") {
		t.Error("the comments are not cut")
	}
	if room := mostText - strings.Index(rest, "\n## History"); room < 15<<10 || room > mostText {
		t.Errorf("%d bytes are left for the history", room)
	}
	if strings.Count(bridge, strings.Repeat("€", 300)) != comments || strings.Contains(bridge, "Not shown") {
		t.Error("the bridge cuts the card")
	}
}

func TestLargeBoardIsCut(t *testing.T) {
	const cards = 900
	f := board(t, "Big")
	f.Seed(t, mcptest.P(t, mcptest.FixtureAna, "", events.TypeColumnCreated, `{"columnId":"c0lNotes002","title":"Second","done":false,"after":null}`))
	seedEach(t, f, events.TypeCardCreated, cards, func(i int) string {
		return fmt.Sprintf(`{"cardId":"card%07d","columnId":"c0lNotes001","title":%q,"after":null}`, i, strings.Repeat("𝄞", 190))
	})
	seedEach(t, f, events.TypeLabelCreated, 600, func(i int) string {
		return fmt.Sprintf(`{"labelId":"labl%07d","name":"%s %d","color":"red"}`, i, strings.Repeat("𝄞", 30), i)
	})
	seedEach(t, f, events.TypeCardLabeled, 600, func(i int) string {
		return fmt.Sprintf(`{"cardId":"card%07d","labelId":"labl%07d"}`, cards-1, i)
	})
	seedEach(t, f, events.TypeMemberJoined, 900, func(i int) string {
		return fmt.Sprintf(`{"memberId":"memb%07d","name":"%s","kind":"human"}`, i, strings.Repeat("𝄞", 30))
	})
	web, bridge := bothServers(t, f, "get_board", map[string]any{"includeArchived": true})
	wantCut(t, web)
	shown := strings.Count(web, "\n- `")
	for _, want := range []string{
		fmt.Sprintf("too long: %d more cards._\n", cards+1-shown), // with the card of board
		"\n## Archived — 0 cards\n", "\n## Members\n", " more members._\n", "- any agent (`ai`)", "\n## Labels\n- ",
	} {
		if !strings.Contains(web, want) {
			t.Errorf("the answer has no %q", want)
		}
	}
	first, _, _ := strings.Cut(web[strings.Index(web, "- `card"):], "\n")
	if !strings.Contains(first, " and ") || !strings.HasSuffix(first, " more") || len(first) > 10<<10 {
		t.Errorf("the labels of a card are not cut: %d bytes", len(first))
	}
	if strings.Count(bridge, "\n- `card") != cards || strings.Contains(bridge, "Not shown") {
		t.Error("the bridge cuts the board")
	}
}

// TestLargeErrorIsCut: an error that lists the members or the columns stays short.
func TestLargeErrorIsCut(t *testing.T) {
	f := board(t, "Big")
	seedEach(t, f, events.TypeMemberJoined, 1000, func(i int) string {
		return fmt.Sprintf(`{"memberId":"memb%07d","name":"Person %d","kind":"human"}`, i, i)
	})
	c := newConnection(mcp.BoardEntry{ID: roomA, Name: "Big", Rights: "edit"})
	c.add(f, roomA, mcptest.FixtureToken, "edit")
	text, failed := callOn(t, connectBoards(t, c.list, nil), "assign_card", "", map[string]any{"cardId": "n0teCard001", "add": []string{"Zoe"}})
	if !failed || len(text) > 9<<10 || !strings.Contains(text, " more, any agent (`ai`).") {
		t.Errorf("%v, %d bytes: ...%s", failed, len(text), text[max(0, len(text)-100):])
	}
}

// TestChangesPerCall: a call for a web AI app names at most 50 things, and a larger one saves nothing.
// The bridge has no such limit.
func TestChangesPerCall(t *testing.T) {
	names := func(n int, format string) []string {
		out := make([]string, n)
		for i := range out {
			out[i] = fmt.Sprintf(format, i)
		}
		return out
	}
	for _, c := range []struct {
		tool, what string
		args       func(n int) map[string]any
		ok         bool // a call with 50 is a valid one
	}{
		{"update_checklist", "checklist changes", func(n int) map[string]any {
			return map[string]any{"cardId": "n0teCard001", "add": names(n, "item %d")}
		}, true},
		{"update_checklist", "checklist changes", func(n int) map[string]any {
			return map[string]any{"cardId": "n0teCard001", "check": names(n-1, "%d"), "remove": names(1, "%d")}
		}, false},
		{"set_labels", "labels", func(n int) map[string]any {
			return map[string]any{"cardId": "n0teCard001", "labels": names(n, "label %d")}
		}, true},
		{"assign_card", "members", func(n int) map[string]any {
			return map[string]any{"cardId": "n0teCard001", "add": names(n-1, "nobody %d"), "remove": names(1, "nobody %d")}
		}, false},
		{"create_card", "labels", func(n int) map[string]any {
			return map[string]any{"title": "x", "column": "To do", "labels": names(n, "label %d")}
		}, true},
		{"create_card", "assignees", func(n int) map[string]any {
			return map[string]any{"title": "x", "column": "To do", "assignees": names(n, "nobody %d")}
		}, false},
	} {
		f := board(t, "Big")
		con := newConnection(mcp.BoardEntry{ID: roomA, Name: "Big", Rights: "edit"})
		con.add(f, roomA, mcptest.FixtureToken, "edit")
		cs := connectBoards(t, con.list, nil)
		want := "Send at most 50 " + c.what + " at once."
		if text, failed := callOn(t, cs, c.tool, "", c.args(51)); !failed || !strings.HasSuffix(text, want) || len(f.Payloads) != 0 {
			t.Errorf("%s with 51: %v %q, %d events", c.tool, failed, text, len(f.Payloads))
		}
		if text, failed := callOn(t, cs, c.tool, "", c.args(50)); failed == c.ok || strings.Contains(text, "at once") {
			t.Errorf("%s with 50: %v %q", c.tool, failed, text)
		}
		id := agentID
		id.Rights = "edit"
		if text, failed := callOn(t, connectTo(t, mcp.NewServer(f, id, mcp.Options{Now: fixedNow})), c.tool, "", c.args(51)); failed == c.ok || strings.Contains(text, "at once") {
			t.Errorf("%s with 51 on the bridge: %v %q", c.tool, failed, text)
		}
	}
}

// TestManyLabelsToRemove: set_labels is told the labels that stay, so what it removes has a limit too.
func TestManyLabelsToRemove(t *testing.T) {
	for n, refused := range map[int]bool{200: false, 201: true} {
		f := board(t, "Big")
		seedEach(t, f, events.TypeLabelCreated, n, func(i int) string {
			return fmt.Sprintf(`{"labelId":"labl%07d","name":"%d","color":"red"}`, i, i)
		})
		seedEach(t, f, events.TypeCardLabeled, n, func(i int) string {
			return fmt.Sprintf(`{"cardId":"n0teCard001","labelId":"labl%07d"}`, i)
		})
		c := newConnection(mcp.BoardEntry{ID: roomA, Name: "Big", Rights: "edit"})
		c.add(f, roomA, mcptest.FixtureToken, "edit")
		text, failed := callOn(t, connectBoards(t, c.list, nil), "set_labels", "", map[string]any{"cardId": "n0teCard001", "labels": []string{}})
		if failed != refused || refused && (!strings.Contains(text, "at most 200") || len(f.Payloads) != 0) {
			t.Errorf("%d labels: %v %q, %d events", n, failed, text, len(f.Payloads))
		}
	}
}

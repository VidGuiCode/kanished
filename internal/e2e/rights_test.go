package e2e

import (
	"fmt"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
)

// TestMCPRights holds what a token may do and when it ends, over every transport that it concerns.
func TestMCPRights(t *testing.T) {
	t.Parallel()
	for name, test := range map[string]func(*testing.T){
		"ReadTokenRefusesWrites": readTokenRefusesWrites,
		"RevokeStopsAccess":      revokeStopsAccess,
		"BurnStopsAccess":        burnStopsAccess,
		"RevokedAgentIsMarked":   revokedAgentIsMarked,
		"BridgeFlagToken":        bridgeFlagToken,
		"OAuthCodeSingleUse":     oauthCodeSingleUse,
		"SnapshotFromAgent":      snapshotFromAgent,
		"RateLimitStillOn":       rateLimitStillOn,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			test(t)
		})
	}
}

// What a tool answers to a token with the right to read, by whether it is one of a web AI app.
var readOnly = map[bool]string{
	false: "This token is read-only. Its rights cannot be changed: a person who can edit this board can create a new token with Read and edit in Kanished, under Room > API tokens.",
	true:  "This token is read-only. The owner of this board can give this AI app the right to edit in Kanished, under Room > API tokens.",
}

// readTokenRefusesWrites: a token with the right to read reads everything and changes nothing.
func readTokenRefusesWrites(t *testing.T) {
	everyTransport(t, func(t *testing.T, b *board, open func(string) (*agent, crypto.Token)) {
		a, tok := open("read")
		const one, two = "cardNumber1", "cardNumber2"
		for _, id := range []string{one, two} {
			b.post(t, events.TypeCardCreated, ana, fields{"cardId": id, "columnId": "columnTodo1", "title": "Card of Ana", "after": nil})
		}
		b.post(t, events.TypeCardAssigned, ana, fields{"cardId": one, "memberId": "ai"})
		before := len(b.log(t))

		wantIn(t, "get_board", a.ok(t, b, "get_board", nil), "**Card of Ana**")
		wantIn(t, "get_card", a.ok(t, b, "get_card", fields{"cardId": two}), "# Card of Ana")
		wantIn(t, "next_task", a.ok(t, b, "next_task", nil), one)
		if text, isErr := a.call(t, "list_boards", nil); isErr {
			t.Errorf("list_boards: %s", text)
		}
		writes := map[string]fields{
			"create_card":       {"title": "New", "column": "To do"},
			"move_card":         {"cardId": one, "column": "Done"},
			"update_card":       {"cardId": one, "title": "Other"},
			"set_priority":      {"cardId": one, "priority": "low"},
			"set_dates":         {"cardId": one, "dueDate": "2099-01-15"},
			"assign_card":       {"cardId": one, "add": []string{"me"}},
			"set_labels":        {"cardId": one, "labels": []string{"new"}},
			"update_checklist":  {"cardId": one, "add": []string{"new"}},
			"add_comment":       {"cardId": one, "text": "new"},
			"add_dependency":    {"cardId": one, "blockedBy": two},
			"remove_dependency": {"cardId": one, "blockedBy": two},
			"archive_card":      {"cardId": one},
			"delete_card":       {"cardId": one},
		}
		for tool, args := range writes {
			if text := a.refused(t, b, tool, args); text != readOnly[a.web] {
				t.Errorf("%s: %s", tool, text)
			}
		}
		if len(a.called) != len(toolNames) {
			t.Errorf("%d tools called, want all %d", len(a.called), len(toolNames))
		}
		// The bridge runs on the agent's computer, where somebody can change it. So the server refuses as well.
		snapshot, err := crypto.Seal(b.key, b.id, crypto.PurposeSnapshot, []byte(canonical(t, state(b.log(t)))))
		if err != nil {
			t.Fatal(err)
		}
		event := b.event(t, events.TypeCardArchived, "tok_"+tok.TokenID, fields{"cardId": one})
		secret := crypto.B64U(tok.Secret)
		wantError(t, b.in.send(t, "POST", b.path("/events"), secret, event), 403, "forbidden")
		wantError(t, b.in.send(t, "PUT", b.path("/snapshot"), secret, fields{"upToSeq": before, "blob": snapshot, "formatVersion": events.FormatVersion}), 403, "forbidden")
		if after := len(b.log(t)); after != before {
			t.Errorf("%d events, want %d", after, before)
		}
	})
}

// revokeStopsAccess: a token that anybody with an edit link revokes stops an agent that is connected.
func revokeStopsAccess(t *testing.T) {
	everyTransport(t, func(t *testing.T, b *board, open func(string) (*agent, crypto.Token)) {
		a, tok := open("edit")
		a.create(t, b, fields{"title": "Before the end", "column": "To do"})
		before := len(b.log(t))
		if list := b.tokens(t); len(list) != 1 || list[0].TokenID != tok.TokenID || list[0].Kind != tok.Kind || list[0].Rights != "edit" ||
			list[0].CreatedAt <= 0 || list[0].LastUsedAt == nil || *list[0].LastUsedAt < list[0].CreatedAt {
			t.Errorf("the token list: %+v", list)
		} else if name, err := crypto.Open(b.key, b.id, crypto.PurposeTokenName, list[0].NameBlob); err != nil || string(name) != `{"name":"`+agentName+`"}` {
			t.Errorf("the name in the token list: %v", err)
		}
		b.revoke(t, tok)
		if list := b.tokens(t); len(list) != 0 {
			t.Errorf("the token list after the revoke: %+v", list)
		}
		for tool, args := range map[string]fields{"get_board": nil, "create_card": {"title": "Too late", "column": "To do"}} {
			text, isErr := a.call(t, tool, args)
			if !isErr {
				t.Errorf("%s works after the token was revoked: %s", tool, text)
			}
			if a.web {
				wantClosed(t, tool, text, b)
			} else {
				wantIn(t, tool, text, "This token is not valid anymore")
			}
		}
		if a.web { // the AI app itself is still connected
			text, isErr := a.call(t, "list_boards", nil)
			if isErr {
				t.Errorf("list_boards: %s", text)
			}
			wantIn(t, "list_boards", text, b.id, "closed")
		}
		if after := len(b.log(t)); after != before {
			t.Errorf("%d events, want %d", after, before)
		}
	})
}

// burnStopsAccess: an agent that is connected, by the bridge or as a web AI app, opens nothing any more after
// the owner burned the room, and is told so.
func burnStopsAccess(t *testing.T) {
	everyTransport(t, func(t *testing.T, b *board, open func(string) (*agent, crypto.Token)) {
		a, tok := open("edit")
		a.create(t, b, fields{"title": "Before the end", "column": "To do"})
		wantError(t, b.in.send(t, "DELETE", b.path(""), crypto.B64U(tok.Secret), nil), 403, "forbidden")
		b.in.send(t, "DELETE", b.path(""), b.as("owner"), nil).into(t, 204, nil)
		if left, err := filepath.Glob(filepath.Join(b.in.data(), "rooms", b.id+"*")); err != nil || len(left) != 0 {
			t.Errorf("files left: %v %v", left, err)
		}
		for tool, args := range map[string]fields{"get_board": nil, "create_card": {"title": "Too late", "column": "To do"}} {
			text, isErr := a.call(t, tool, args)
			if !isErr {
				t.Errorf("%s works after the burn: %s", tool, text)
			}
			if a.web {
				wantClosed(t, tool, text, b)
			} else {
				wantIn(t, tool, text, "This room was burned or has expired.")
			}
		}
	})
}

// revokedAgentIsMarked: an agent whose token was revoked, while another one with its name is connected, is
// marked for that one from the next call on, cannot be assigned any more and can be taken off a card.
func revokedAgentIsMarked(t *testing.T) {
	everyTransport(t, func(t *testing.T, b *board, open func(string) (*agent, crypto.Token)) {
		a, tok := open("edit")
		old := b.token(t, tok.Kind, "edit", agentName)
		me, gone := "tok_"+tok.TokenID, "tok_"+old.TokenID
		card := a.create(t, b, fields{"title": "Left behind", "column": "To do", "assignees": []string{gone}})
		wantIn(t, "both are alive", a.ok(t, b, "get_board", nil), "- "+agentName+" (`"+gone+"`, agent)\n", "assigned: "+agentName+"\n")
		wantIn(t, "both are alive", a.refused(t, b, "assign_card", fields{"cardId": card, "add": []string{agentName}}), "More than one member", me, gone)

		b.revoke(t, old)
		text := a.ok(t, b, "get_board", nil)
		wantIn(t, "get_board", text, "- "+agentName+" (revoked) (`"+gone+"`, agent)\n", "- "+agentName+" (`"+me+"`, agent)\n", "assigned: "+agentName+" (revoked)\n")
		if strings.Index(text, me+"`, agent)") > strings.Index(text, gone+"`, agent)") {
			t.Errorf("the revoked agent stands before the living one: %s", text)
		}
		wantIn(t, "next_task", a.ok(t, b, "next_task", nil), "No unblocked task for you.", "1 open card is still assigned to a revoked agent with your name", card, gone)
		wantIn(t, "assign_card", a.refused(t, b, "assign_card", fields{"cardId": card, "add": []string{gone}}), "is a revoked agent")
		wantIn(t, "assign_card", a.ok(t, b, "assign_card", fields{"cardId": card, "add": []string{agentName}, "remove": []string{gone}}), "is now assigned to: "+agentName+".")
		wantIn(t, "next_task", a.ok(t, b, "next_task", nil), "Next task for you:", "# Left behind")
	})
}

func wantClosed(t *testing.T, what, text string, b *board) {
	t.Helper()
	if text != "The board "+b.name+" is not open to this AI app any more." {
		t.Errorf("%s: %s", what, text)
	}
}

// bridgeFlagToken: the token as an argument works, and it wins over the one in the environment.
func bridgeFlagToken(t *testing.T) {
	in := newInstance(t, highLimits...)
	asked, other := newBoard(t, in, boardName), newBoard(t, in, "E2E board Heron")
	a := in.bridge(t, other.token(t, "local", "edit", agentName), "--token", asked.token(t, "local", "edit", agentName).String())
	list, err := a.session.ListTools(t.Context(), nil)
	if err != nil || len(list.Tools) != len(toolNames) {
		t.Fatalf("tools: %v %v", list, err)
	}
	a.create(t, asked, fields{"title": "By argument", "column": "Doing"})
	if got, untouched := len(asked.view(t).Cards), len(other.view(t).Cards); got != 1 || untouched != 0 {
		t.Errorf("%d and %d cards, want 1 and 0", got, untouched)
	}
}

// oauthCodeSingleUse: the second use of a code gives nothing and does not end the tokens of the first
// (PROTOCOL.md §12).
func oauthCodeSingleUse(t *testing.T) {
	b := newBoard(t, newInstance(t, highLimits...), boardName)
	s := signInApp(t, connect(t, b.in, b, b.entry(b.token(t, "web", "read", agentName))))
	for range 2 {
		wantOAuthError(t, s.exchange(t), 400, "invalid_grant")
	}
	b.in.bearer(t, s.pair.AccessToken).ok(t, b, "get_board", nil)
}

// snapshotFromAgent: the change that makes 500 events since the last snapshot stores one
// (PROTOCOL.md §6.3), and it holds the board that all events give.
func snapshotFromAgent(t *testing.T) {
	everyTransport(t, func(t *testing.T, b *board, open func(string) (*agent, crypto.Token)) {
		a, _ := open("edit")
		stored := func() (upToSeq int64, blob string) {
			t.Helper()
			var snap struct {
				UpToSeq       int64
				Blob          *string
				FormatVersion int
			}
			b.in.send(t, "GET", b.path("/snapshot"), b.as("view"), nil).into(t, 200, &snap)
			if snap.Blob == nil {
				return snap.UpToSeq, ""
			}
			if snap.FormatVersion != events.FormatVersion {
				t.Errorf("format version %d", snap.FormatVersion)
			}
			return snap.UpToSeq, *snap.Blob
		}
		b.fill(t)
		if ignored := state(b.log(t)).Ignored; ignored != 0 {
			t.Fatalf("%d events of the board do not count", ignored)
		}
		for n := len(b.log(t)); n < 498; n++ {
			b.post(t, events.TypeCardCreated, ana, fields{"cardId": fmt.Sprintf("card%07d", n), "columnId": "columnTodo1", "title": "Seeded " + strconv.Itoa(n), "after": nil})
		}
		a.create(t, b, fields{"title": "Event 499", "column": "Doing"})
		if seq, blob := stored(); seq != 0 || blob != "" {
			t.Fatalf("a snapshot at %d after 499 events", seq)
		}
		a.create(t, b, fields{"title": "Event 500", "column": "Doing"})
		seq, blob := stored()
		if seq != 500 {
			t.Fatalf("a snapshot at %d, want 500", seq)
		}
		text, err := crypto.Open(b.key, b.id, crypto.PurposeSnapshot, blob)
		if err != nil {
			t.Fatal(err)
		}
		loaded, err := events.LoadState(text, events.Limits{MaxCardsPerRoom: 1000, MaxColumnsPerBoard: 20})
		if err != nil {
			t.Fatal(err)
		}
		if got, want := canonical(t, loaded), canonical(t, state(b.log(t))); got != want {
			t.Errorf("the snapshot is not the board of the events:\n%s\nwant\n%s", got, want)
		}
		// The board goes on after the snapshot.
		id := a.create(t, b, fields{"title": "Event 501", "column": "Doing"})
		wantIn(t, "get_board", a.ok(t, b, "get_board", nil), "**Seeded 497**", "**Event 499**", "**Event 500**", "`"+id+"` **Event 501**")
	})
}

// fill gives the board everything that a snapshot has to keep.
func (b *board) fill(t *testing.T) {
	t.Helper()
	const full, blocker, archived = "cardFull001", "cardBlock01", "cardAway001"
	for _, id := range []string{full, blocker, archived} {
		b.post(t, events.TypeCardCreated, ana, fields{"cardId": id, "columnId": "columnTodo1", "title": "Card of Ana", "after": nil})
	}
	for _, e := range []struct {
		typ  string
		data fields
	}{
		{events.TypeColumnUpdated, fields{"columnId": "columnDoing", "limit": 50}},
		{events.TypeCardUpdated, fields{"cardId": full, "description": "What to do", "priority": "high", "startDate": "2099-01-10", "dueDate": "2099-01-15"}},
		{events.TypeCardAssigned, fields{"cardId": full, "memberId": ana}},
		{events.TypeLabelCreated, fields{"labelId": "labelRed001", "name": "bug", "color": "red"}},
		{events.TypeCardLabeled, fields{"cardId": full, "labelId": "labelRed001"}},
		{events.TypeChecklistAdded, fields{"cardId": full, "itemId": "itemFirst01", "text": "A step", "after": nil}},
		{events.TypeChecklistUpdated, fields{"cardId": full, "itemId": "itemFirst01", "done": true}},
		{events.TypeCommentAdded, fields{"cardId": full, "commentId": "comment0001", "text": "A comment"}},
		{events.TypeLinkAdded, fields{"cardId": full, "linkId": "linkFirst01", "url": "https://example.com/plan", "title": "Plan"}},
		{events.TypeDependencyAdded, fields{"cardId": full, "blockedBy": blocker}},
		{events.TypeCardArchived, fields{"cardId": archived}},
	} {
		b.post(t, e.typ, ana, e.data)
	}
}

func canonical(t *testing.T, st *events.State) string {
	t.Helper()
	text, err := st.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	return string(text)
}

// rateLimitStillOn: with the settings of a new server an address may send 60 wrong tokens to
// /mcp in a minute. A good token from the same address still works then.
func rateLimitStillOn(t *testing.T) {
	in := newInstance(t)
	b := newBoard(t, in, boardName)
	good := connect(t, in, b, b.entry(b.token(t, "web", "read", agentName)))
	wrong, err := crypto.NewAIToken()
	if err != nil {
		t.Fatal(err)
	}
	began := time.Now()
	for n := 1; ; n++ {
		a := in.send(t, "POST", "/mcp", wrong.String(), fields{})
		if a.status == 429 {
			wantError(t, a, 429, "rate_limited")
			if wait, err := strconv.Atoi(a.header.Get("Retry-After")); err != nil || wait < 1 {
				t.Errorf("Retry-After = %q", a.header.Get("Retry-After"))
			}
			if n <= 60 {
				t.Errorf("wrong token %d was refused with 429, want 60 with 401", n)
			}
			break
		}
		wantError(t, a, 401, "unauthorized")
		// One more is allowed for every second that passes, which counts on a slow machine.
		if took := time.Since(began); n > 61+int(took/time.Second) || took > patience {
			t.Fatalf("%d wrong tokens in %v were not limited", n, took)
		}
	}
	wantIn(t, "get_board", in.bearer(t, good.token.String()).ok(t, b, "get_board", nil), "# "+boardName, "You are: "+agentName)
}

// sortedCards are the titles of all cards of a board.
func (b *board) sortedCards(t *testing.T) []string {
	t.Helper()
	titles := []string{}
	for _, c := range b.view(t).Cards {
		titles = append(titles, c.Title)
	}
	slices.Sort(titles)
	return titles
}

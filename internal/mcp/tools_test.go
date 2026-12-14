package mcp_test

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/logging"
	"github.com/VidGuiCode/kanished/internal/mcp"
	"github.com/VidGuiCode/kanished/internal/mcp/mcptest"
)

// fixedNow is 2026-11-27 12:00 in the local zone, so today() is the golden "2026-11-27".
func fixedNow() time.Time { return time.Date(2026, 11, 27, 12, 0, 0, 0, time.Local) }

func TestReadToolsWithReadToken(t *testing.T) {
	f := mcptest.BoardFixture(t)
	id := agentID
	id.Rights = "read"
	var buf bytes.Buffer
	tools := mcp.NewTools(f, id, fixedNow, logging.New(&buf, "debug"))
	ctx := context.Background()
	list, err := tools.ListBoards(ctx, mcp.ListBoardsInput{})
	if err != nil || list != goldenList {
		t.Fatalf("list_boards: %v\n%s", err, list)
	}
	board, err := tools.GetBoard(ctx, mcp.GetBoardInput{})
	if err != nil || board != goldenBoard {
		t.Fatalf("get_board: %v\n%s", err, board)
	}
	card, err := tools.GetCard(ctx, mcp.GetCardInput{CardID: " `c4rd0000001` "})
	if err != nil || card != goldenCard {
		t.Fatalf("get_card: %v\n%s", err, card)
	}
	archived, err := tools.GetBoard(ctx, mcp.GetBoardInput{IncludeArchived: true})
	if err != nil || !strings.Contains(archived, "## Archived — 1 card") {
		t.Fatalf("get_board includeArchived: %v\n%s", err, archived)
	}
	if f.Loads != 4 || len(f.Payloads) != 0 {
		t.Fatalf("loads %d payloads %d", f.Loads, len(f.Payloads))
	}
	if buf.Len() != 0 {
		t.Fatalf("read tools logged: %s", buf.String())
	}
}

func TestGetCardMissingID(t *testing.T) {
	f := mcptest.BoardFixture(t)
	tools := mcp.NewTools(f, agentID, fixedNow, nil)
	for _, in := range []string{"", "  ", "``", "#"} {
		_, err := tools.GetCard(context.Background(), mcp.GetCardInput{CardID: in})
		if err == nil || err.Error() != "cardId is required." {
			t.Errorf("cardId %q: %v", in, err)
		}
	}
	if f.Loads != 0 {
		t.Errorf("a missing id loaded the room %d times", f.Loads)
	}
	_, err := tools.GetCard(context.Background(), mcp.GetCardInput{CardID: "zzz"})
	if err == nil || err.Error() != "Card zzz not found. Use get_board to see card ids." {
		t.Errorf("unknown card: %v", err)
	}
}

func TestToolsLoadError(t *testing.T) {
	f := mcptest.BoardFixture(t)
	f.Err = mcp.ErrTokenInvalid
	tools := mcp.NewTools(f, agentID, nil, nil)
	ctx := context.Background()
	want := "This token is not valid anymore: it was revoked, or the room was burned or has expired."
	if _, err := tools.ListBoards(ctx, mcp.ListBoardsInput{}); err == nil || err.Error() != want {
		t.Errorf("list_boards: %v", err)
	}
	if _, err := tools.GetBoard(ctx, mcp.GetBoardInput{}); err == nil || err.Error() != want {
		t.Errorf("get_board: %v", err)
	}
	if _, err := tools.GetCard(ctx, mcp.GetCardInput{CardID: "c4rd0000001"}); err == nil || err.Error() != want {
		t.Errorf("get_card: %v", err)
	}
}

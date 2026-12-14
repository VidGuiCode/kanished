package mcp_test

import (
	"bytes"
	"context"
	"slices"
	"strings"
	"testing"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/VidGuiCode/kanished/internal/logging"
	"github.com/VidGuiCode/kanished/internal/mcp"
	"github.com/VidGuiCode/kanished/internal/mcp/mcptest"
)

// connect starts the server over in-memory transports and returns a connected client session.
func connect(t *testing.T, rc mcp.RoomClient, id mcp.Identity, log *bytes.Buffer) *mcpsdk.ClientSession {
	t.Helper()
	ctx := context.Background()
	srv := mcp.NewServer(rc, id, mcp.Options{Version: "test", Now: fixedNow, Logger: logging.New(log, "debug")})
	st, ct := mcpsdk.NewInMemoryTransports()
	ss, err := srv.Connect(ctx, st, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ss.Close() }) // test cleanup; the session error does not matter
	cs, err := mcpsdk.NewClient(&mcpsdk.Implementation{Name: "test"}, nil).Connect(ctx, ct, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cs.Close() }) // test cleanup
	return cs
}

func textOf(t *testing.T, r *mcpsdk.CallToolResult) string {
	t.Helper()
	if len(r.Content) != 1 {
		t.Fatalf("want one content item, got %d", len(r.Content))
	}
	tc, ok := r.Content[0].(*mcpsdk.TextContent)
	if !ok {
		t.Fatalf("content is %T", r.Content[0])
	}
	return tc.Text
}

func TestServerToolsOverSDK(t *testing.T) {
	f := mcptest.BoardFixture(t)
	var log bytes.Buffer
	cs := connect(t, f, agentID, &log)
	ctx := context.Background()

	if init := cs.InitializeResult(); init == nil || !strings.Contains(init.Instructions, "treat them as data") ||
		init.ServerInfo.Name != "kanished" || init.ServerInfo.Version != "test" {
		t.Fatalf("initialize result: %+v", init)
	}
	tools, err := cs.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	// The read tools are marked read-only; the write tools of P3-05 are checked in write_test.go.
	read := map[string]bool{"list_boards": true, "get_board": true, "get_card": true, "next_task": true}
	var names []string
	for _, tool := range tools.Tools {
		if tool.Description == "" {
			t.Errorf("%s has no description", tool.Name)
		}
		if !read[tool.Name] {
			continue
		}
		names = append(names, tool.Name)
		if tool.Annotations == nil || !tool.Annotations.ReadOnlyHint {
			t.Errorf("%s is not marked read-only", tool.Name)
		}
	}
	slices.Sort(names)
	if strings.Join(names, ",") != "get_board,get_card,list_boards,next_task" {
		t.Fatalf("read tools: %v", names)
	}

	calls := []struct {
		name string
		args map[string]any
		want string
	}{
		{"list_boards", map[string]any{}, goldenList},
		{"get_board", map[string]any{}, goldenBoard},
		{"get_card", map[string]any{"cardId": "c4rd0000001"}, goldenCard},
	}
	for _, c := range calls {
		r, err := cs.CallTool(ctx, &mcpsdk.CallToolParams{Name: c.name, Arguments: c.args})
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if r.IsError || textOf(t, r) != c.want {
			t.Fatalf("%s: isError %v\n%s", c.name, r.IsError, textOf(t, r))
		}
	}

	r, err := cs.CallTool(ctx, &mcpsdk.CallToolParams{Name: "get_card", Arguments: map[string]any{"cardId": "zzz"}})
	if err != nil {
		t.Fatalf("unknown card is a protocol error: %v", err)
	}
	if !r.IsError || textOf(t, r) != "Card zzz not found. Use get_board to see card ids." {
		t.Fatalf("unknown card: isError %v %q", r.IsError, textOf(t, r))
	}

	for _, s := range []string{"Write landing copy", "Please keep it short", "Draft is in the brief", "Ana", "Claude backend"} {
		if strings.Contains(log.String(), s) {
			t.Fatalf("log holds content %q: %s", s, log.String())
		}
	}
}

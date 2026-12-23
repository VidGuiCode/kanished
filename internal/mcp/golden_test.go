package mcp_test

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"testing"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/VidGuiCode/kanished/internal/mcp"
	"github.com/VidGuiCode/kanished/internal/mcp/mcptest"
)

// oneBoardRequests are the params of the requests of the golden transcript: first with an edit token,
// then with a read token.
var oneBoardRequests = []struct{ method, params string }{
	{"initialize", `{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"golden","version":"1"}}`},
	{"notifications/initialized", ""},
	{"tools/list", `{}`},
	{"tools/call", `{"name":"list_boards","arguments":{}}`},
	{"tools/call", `{"name":"list_boards"}`},
	{"tools/call", `{"name":"list_boards","arguments":null}`},
	{"tools/call", `{"name":"get_board","arguments":{}}`},
	{"tools/call", `{"name":"get_board","arguments":{"includeArchived":true}}`},
	{"tools/call", `{"name":"get_card","arguments":{"cardId":"c4rd0000001"}}`},
	{"tools/call", `{"name":"next_task","arguments":{}}`},
	{"tools/call", `{"name":"get_card","arguments":{"cardId":"zzz"}}`},
	{"tools/call", `{"name":"get_card","arguments":{}}`},
	{"tools/call", `{"name":"get_card","arguments":{"cardId":7}}`},
	{"tools/call", `{"name":"get_card","arguments":{"cardId":"c4rd0000001","room":"x"}}`},
	{"tools/call", `{"name":"no_such_tool","arguments":{}}`},
	{"tools/call", `{"name":"create_card","arguments":{"title":"Ship <it> & rest","column":"Doing","description":"Text","priority":"low","assignees":["me","ai"],"labels":["copy","new one"],"startDate":"2026-12-01","dueDate":"2026-12-24"}}`},
	{"tools/call", `{"name":"create_card","arguments":{"title":"x","column":"Nowhere"}}`},
	{"tools/call", `{"name":"create_card","arguments":{"title":"x","column":"Doing","priority":"huge"}}`},
	{"tools/call", `{"name":"move_card","arguments":{"cardId":"c4rd0000002","column":"Doing","position":"top"}}`},
	{"tools/call", `{"name":"update_card","arguments":{"cardId":"c4rd0000002","title":"Fix the footer"}}`},
	{"tools/call", `{"name":"set_priority","arguments":{"cardId":"c4rd0000002","priority":"urgent"}}`},
	{"tools/call", `{"name":"set_dates","arguments":{"cardId":"c4rd0000001","startDate":null,"dueDate":"2026-12-01"}}`},
	{"tools/call", `{"name":"assign_card","arguments":{"cardId":"c4rd0000002","add":["me"],"remove":["Ana"]}}`},
	{"tools/call", `{"name":"set_labels","arguments":{"cardId":"c4rd0000002","labels":["bug"]}}`},
	{"tools/call", `{"name":"update_checklist","arguments":{"cardId":"c4rd0000001","add":["Proofread"],"check":["it3m0000002"],"uncheck":["it3m0000001"]}}`},
	{"tools/call", `{"name":"add_comment","arguments":{"cardId":"c4rd0000002","text":"Done soon"}}`},
	{"tools/call", `{"name":"add_dependency","arguments":{"cardId":"c4rd0000002","blockedBy":"c4rd0000003"}}`},
	{"tools/call", `{"name":"remove_dependency","arguments":{"cardId":"c4rd0000002","blockedBy":"c4rd0000003"}}`},
	{"tools/call", `{"name":"archive_card","arguments":{"cardId":"c4rd0000005","restore":true}}`},
	{"tools/call", `{"name":"delete_card","arguments":{"cardId":"c4rd0000004"}}`},
	{"tools/call", `{"name":"next_task","arguments":{}}`},
}

// freshID finds the random ids in the answers of the write tools; transcript replaces them everywhere.
var freshID = regexp.MustCompile(`(?:Created card |Added comment |added \d+ \()([A-Za-z0-9_-]{11})`)

// transcript sends the requests to s line by line, as the bridge gets them on stdin, and returns every
// answer as it was written to stdout.
func transcript(t *testing.T, s *mcpsdk.Server) string {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan error, 1)
	go func() { done <- s.Run(t.Context(), &mcpsdk.IOTransport{Reader: inR, Writer: outW}) }()
	answers := bufio.NewReader(outR)
	var b strings.Builder
	var fresh []string
	for i, r := range oneBoardRequests {
		if r.params == "" {
			fmt.Fprintf(inW, `{"jsonrpc":"2.0","method":%q}`+"\n", r.method)
			continue
		}
		fmt.Fprintf(inW, `{"jsonrpc":"2.0","id":%d,"method":%q,"params":%s}`+"\n", i, r.method, r.params)
		line, err := answers.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range freshID.FindAllStringSubmatch(line, -1) {
			fresh = append(fresh, m[1])
		}
		for _, id := range fresh {
			line = strings.ReplaceAll(line, id, "<new id>")
		}
		fmt.Fprintf(&b, "> %s %s\n%s", r.method, r.params, line)
	}
	_ = inW.Close() // ends the session; Run returns its error below
	<-done
	return b.String()
}

// TestOneBoardUnchanged: the bridge with its one board answers byte for byte as before the tools
// learned to serve several boards. The files were recorded with the code of that time: a difference
// is a change every connected agent sees, so they are never written again just to pass.
func TestOneBoardUnchanged(t *testing.T) {
	for _, rights := range []string{"edit", "read"} {
		t.Run(rights, func(t *testing.T) {
			id := agentID
			id.Rights = rights
			got := transcript(t, mcp.NewServer(mcptest.BoardFixture(t), id, mcp.Options{Version: "test", Now: fixedNow}))
			file := "testdata/one_board_" + rights + ".golden"
			want, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			gotLines, wantLines := strings.Split(got, "\n"), strings.Split(string(want), "\n")
			for i := range wantLines {
				if i >= len(gotLines) || gotLines[i] != wantLines[i] {
					t.Fatalf("line %d differs\n got %s\nwant %s", i+1, strings.Join(gotLines[min(i, len(gotLines)):min(i+1, len(gotLines))], ""), wantLines[i])
				}
			}
			if got != string(want) {
				t.Fatalf("%d lines, want %d", len(gotLines), len(wantLines))
			}
		})
	}
}

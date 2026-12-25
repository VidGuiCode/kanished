package e2e

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// patience is how long one request, or the start or end of a process, may take. It only ends a test
// that hangs.
const patience = 60 * time.Second

// program is the path of the kanished binary that TestMain built.
var program string

func TestMain(m *testing.M) { os.Exit(buildAndRun(m)) }

func buildAndRun(m *testing.M) int {
	dir, err := os.MkdirTemp("", "kanished-mcp-e2e-")
	if err != nil {
		fmt.Fprintln(os.Stderr, "e2e:", err)
		return 1
	}
	defer func() {
		if err := os.RemoveAll(dir); err != nil {
			fmt.Fprintln(os.Stderr, "e2e:", err)
		}
	}()
	program = filepath.Join(dir, "kanished")
	if runtime.GOOS == "windows" {
		program += ".exe"
	}
	build := exec.Command("go", "build", "-o", program, "github.com/VidGuiCode/kanished/cmd/kanished")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		fmt.Fprintf(os.Stderr, "e2e: go build: %v\n%s", err, out)
		return 1
	}
	return m.Run()
}

// TestSourcesAreAnInput looks at every file that the program is built from. `go test` repeats a stored
// result while the files that the tests themselves read are the same. It does not see what `go build` in
// TestMain reads, so without this test a changed server or bridge would pass untested.
func TestSourcesAreAnInput(t *testing.T) {
	files, err := filepath.Glob("../../web/*.go")
	if err != nil {
		t.Fatal(err)
	}
	files = append(files, "../../go.mod", "../../go.sum")
	for _, dir := range []string{"../../cmd", "../../internal", "../../web/dist"} {
		err := filepath.WalkDir(dir, func(path string, _ fs.DirEntry, err error) error {
			files = append(files, path)
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	for _, file := range files {
		if _, err := os.Stat(file); err != nil {
			t.Error(err)
		}
	}
}

// output collects what a process writes while the test reads it.
type output struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (o *output) Write(p []byte) (int, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.buf.Write(p)
}

func (o *output) String() string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.buf.String()
}

// highLimits are the settings of most servers here: all requests come from one address. AI connections
// have a limit without a setting, 10 a day for each address, so every test has a server of its own.
var highLimits = []string{
	"KANISHED_ROOMS_PER_IP_PER_DAY=1000",
	"KANISHED_RATE_LIMIT=100000/min",
	"KANISHED_RATE_LIMIT_ADDRESS=100000/min",
	"KANISHED_RATE_LIMIT_LINK=100000/min",
	"KANISHED_RATE_LIMIT_TOKEN=100000/min",
}

// instance is one Kanished server: a process of the built program and its data folder.
type instance struct {
	url      string
	root     string // everything the processes of this test can write: data, temporary files, home
	settings []string
	client   *http.Client
	log      output   // of the server, over all its starts
	bridges  output   // stderr of all bridges
	proxyURL string   // where the bridges find the server
	sent     output   // by all bridges to the server
	bearers  sync.Map // the Authorization values that a bridge may send
	cmd      *exec.Cmd
	exited   chan struct{}
	exit     error // of cmd, after exited
	hidden   hidden
}

// newInstance starts a server with an empty data folder. When the test is over the server is stopped,
// and nothing that the test made may be readable in what it leaves behind.
func newInstance(t *testing.T, settings ...string) *instance {
	t.Helper()
	in := &instance{root: t.TempDir(), settings: settings, client: &http.Client{Transport: &http.Transport{}}}
	for _, dir := range []string{"data", "tmp", "home"} {
		if err := os.Mkdir(filepath.Join(in.root, dir), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		in.stop(t)
		in.wantNoTrace(t, "after the test")
	})
	in.start(t)
	in.startProxy(t)
	return in
}

// startProxy puts a proxy between the bridges and the server. It keeps every request as it was sent,
// because the log of the server has only the paths, and the server may never see a room key or a text
// of the board (FR-TOKEN-03). It knows the server only until a restart, which gives it another port.
func (in *instance) startProxy(t *testing.T) {
	t.Helper()
	server, err := url.Parse(in.url)
	if err != nil {
		t.Fatal(err)
	}
	forward := &httputil.ReverseProxy{Transport: in.client.Transport, Rewrite: func(r *httputil.ProxyRequest) { r.SetURL(server) }}
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		kept := r.Clone(r.Context())
		if auth := kept.Header["Authorization"]; len(auth) == 1 {
			if _, ok := in.bearers.Load(auth[0]); ok { // the secret of a token belongs here, and nowhere else
				kept.Header.Del("Authorization")
			}
		}
		text, err := httputil.DumpRequest(kept, true)
		if err != nil {
			t.Errorf("a request of a bridge: %v", err)
		}
		_, _ = in.sent.Write(text) // never fails
		r.Body = kept.Body         // DumpRequest read the first one
		forward.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)
	in.proxyURL = proxy.URL
}

func (in *instance) data() string { return filepath.Join(in.root, "data") }

// environ is the environment of a process: nothing of Kanished from outside, and the folders of the
// test for everything a program may write.
func (in *instance) environ(more ...string) []string {
	var env []string
	for _, v := range os.Environ() {
		if !strings.HasPrefix(strings.ToUpper(v), "KANISHED_") {
			env = append(env, v)
		}
	}
	tmp, home := filepath.Join(in.root, "tmp"), filepath.Join(in.root, "home")
	env = append(env, "TMPDIR="+tmp, "TMP="+tmp, "TEMP="+tmp, "HOME="+home, "USERPROFILE="+home, "KANISHED_LOG_LEVEL=debug")
	return append(env, more...)
}

// start starts the server on a free port. The program does not tell which port it got for port 0, so the
// test picks one; when another program was faster, the server ends and the next port is tried.
func (in *instance) start(t *testing.T) {
	t.Helper()
	for range 20 {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		addr := l.Addr().String()
		if err := l.Close(); err != nil {
			t.Fatal(err)
		}
		cmd, exited := exec.Command(program, "serve"), make(chan struct{})
		cmd.Env = in.environ(append([]string{"KANISHED_ADDR=" + addr, "KANISHED_DATA_DIR=" + in.data()}, in.settings...)...)
		cmd.Dir = in.root
		cmd.Stdout, cmd.Stderr = &in.log, &in.log
		if err := start(cmd); err != nil {
			t.Fatal(err)
		}
		in.cmd, in.exited = cmd, exited
		go func() {
			in.exit = cmd.Wait()
			close(exited)
		}()
		if in.url = "http://" + addr; in.answers(t) {
			return
		}
	}
	t.Fatalf("the server did not start:\n%s", in.log.String())
}

// answers waits until this server answers, and returns false when it ended instead. Another program can
// have the port, so an answer counts only when this server logged the request.
func (in *instance) answers(t *testing.T) bool {
	t.Helper()
	mark := "/ready-" + newID(t, 8)
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	exited := in.exited // the goroutine can outlive this call, and a restart sets the field
	go func() {
		select {
		case <-exited:
			cancel() // the other program may never answer
		case <-ctx.Done():
		}
	}()
	for ctx.Err() == nil {
		req, err := http.NewRequestWithContext(ctx, "GET", in.url+mark, nil)
		if err != nil {
			t.Fatal(err)
		}
		if res, err := in.client.Do(req); err == nil {
			_ = res.Body.Close() // only the log line counts
		}
		if strings.Contains(in.log.String(), mark) {
			return true
		}
		select {
		case <-ctx.Done():
		case <-time.After(5 * time.Millisecond): // ask again
		}
	}
	select {
	case <-exited:
		in.cmd = nil
		return false
	default:
		in.stop(t)
		t.Fatalf("the server does not answer:\n%s", in.log.String())
		return false
	}
}

// stop ends the server as an operator does and waits until it is gone.
func (in *instance) stop(t *testing.T) {
	t.Helper()
	if in.cmd == nil {
		return
	}
	in.client.CloseIdleConnections()
	if err := in.cmd.Process.Signal(os.Interrupt); err != nil {
		_ = in.cmd.Process.Kill() // no signals on Windows, or it is gone
	}
	select {
	case <-in.exited:
	case <-time.After(patience):
		_ = in.cmd.Process.Kill() // the test fails already
		<-in.exited
		t.Errorf("the server did not stop:\n%s", in.log.String())
	}
	if in.exit != nil && runtime.GOOS != "windows" {
		t.Errorf("the server ended with %v:\n%s", in.exit, in.log.String())
	}
	in.cmd = nil
}

// restart stops the server and starts it again with the same data folder.
func (in *instance) restart(t *testing.T) {
	t.Helper()
	in.stop(t)
	in.start(t)
}

// answer is a whole HTTP answer.
type answer struct {
	status int
	header http.Header
	body   []byte
}

// into reads the JSON of an answer that has to have this status.
func (a answer) into(t *testing.T, status int, out any) {
	t.Helper()
	if a.status != status {
		if a.status < 400 {
			t.Fatalf("status %d, want %d", a.status, status) // the body can hold tokens
		}
		t.Fatalf("status %d, want %d: %s", a.status, status, a.body)
	}
	if out == nil {
		return
	}
	if err := json.Unmarshal(a.body, out); err != nil {
		t.Fatalf("an answer that is not the expected JSON: %v", err)
	}
}

// send sends one request. body is nil, an io.Reader that is sent as it is, or a value to send as JSON.
func (in *instance) send(t *testing.T, method, target, bearer string, body any, headers ...string) answer {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	r, raw := body.(io.Reader)
	if body != nil && !raw {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		r = bytes.NewReader(b)
	}
	if strings.HasPrefix(target, "/") {
		target = in.url + target
	}
	req, err := http.NewRequestWithContext(ctx, method, target, r)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil && !raw {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	for _, h := range headers {
		k, v, _ := strings.Cut(h, ": ")
		req.Header.Set(k, v)
	}
	res, err := in.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	b, err := io.ReadAll(res.Body)
	if err := errors.Join(err, res.Body.Close()); err != nil {
		t.Fatal(err)
	}
	return answer{res.StatusCode, res.Header, b}
}

// wantError checks an error in the form of PROTOCOL.md §10.
func wantError(t *testing.T, a answer, status int, code string) {
	t.Helper()
	var e struct {
		Error struct{ Code, Message string }
	}
	if a.into(t, status, &e); e.Error.Code != code || e.Error.Message == "" {
		t.Errorf("error %q with the message %q, want %q", e.Error.Code, e.Error.Message, code)
	}
}

func newID(t *testing.T, size int) string {
	t.Helper()
	id, err := crypto.NewID(size)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

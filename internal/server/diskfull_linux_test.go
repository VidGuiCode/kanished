package server

import (
	"database/sql"
	"errors"
	"io"
	"log/slog"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/limits"
	"github.com/VidGuiCode/kanished/internal/store"
)

// fullDiskEnv marks the child process of TestSignInWithoutUpgrade.
const fullDiskEnv = "KANISHED_TEST_FULL_DISK"

// TestSignInWithoutUpgrade: when a full disk stopped the upgrade of instance.db, everything about signing in
// is a problem of the server: no app loses its tokens, none gets a code that it can never exchange, and no
// address pays. Like the tests of the store it needs a disk that is really full, so it runs again in a user
// namespace with a tmpfs.
func TestSignInWithoutUpgrade(t *testing.T) {
	if os.Getenv(fullDiskEnv) != "" {
		signInWithoutUpgrade(t)
		return
	}
	if err := exec.Command("unshare", "-Urm", "mount", "-t", "tmpfs", "tmpfs", t.TempDir()).Run(); err != nil {
		t.Skipf("no user namespace with a mount here: %v", err)
	}
	cmd := exec.Command("unshare", "-Urm", os.Args[0], "-test.run=^"+t.Name()+"$", "-test.v")
	cmd.Env = append(os.Environ(), fullDiskEnv+"=1")
	if out, err := cmd.CombinedOutput(); err != nil || !strings.Contains(string(out), "--- PASS: "+t.Name()) {
		t.Fatalf("on the full disk: %v\n%s", err, out)
	}
}

func signInWithoutUpgrade(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app := newSignedInApp(t, s, newWebBoard(t, s, "read"))
	p := app.signIn(t)
	useOldInstance(t, s)
	s.rl.mcp = limits.NewLimiter(config.RateLimit{N: 1, Per: 24 * time.Hour}, limits.DefaultMaxKeys, s.now)

	query := authQuery(app.clientID, claudeReturn).Encode()
	for range 3 {
		if msg := wantError(t, "allow", consent(t, s, query, "allow", app.token.String()), 503, "storage_unavailable"); msg != signInUnavailableMessage {
			t.Errorf("allow: %q", msg)
		}
		wantOAuthError(t, app.refresh(p), 503, "temporarily_unavailable")
		wantOAuthError(t, app.exchange(testVerifier), 503, "temporarily_unavailable")
		if msg := wantError(t, "a call", app.call(p, toolsList), 503, "storage_unavailable"); msg != signInUnavailableMessage {
			t.Errorf("a call: %q", msg)
		}
	}
	if len(s.codes.held) != 0 {
		t.Error("there is a code that nobody can exchange")
	}
	wantOAuthError(t, postForm(s, url.Values{}), 400, "unsupported_grant_type") // the address had paid nothing
	wantOAuthError(t, postForm(s, url.Values{}), 429, "temporarily_unavailable")
	answered(t, consent(t, s, query, "deny", "")) // which needs no file
	if rec := app.send(toolsList); rec.Code != 200 {
		t.Errorf("the token of the connection itself: %d", rec.Code)
	}
}

// useOldInstance makes the instance.db of the server one of version 1, as the version before sign-ins left
// it, and opens it on a full disk.
func useOldInstance(t *testing.T, s *Server) {
	t.Helper()
	if err := s.instance.Close(); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(s.cfg.DataDir, "instance.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`ALTER TABLE ai_connections DROP COLUMN signin_key; ALTER TABLE ai_connections DROP COLUMN signin_step;
		PRAGMA user_version = 1`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	dir := t.TempDir()
	if err := syscall.Mount("tmpfs", dir, "tmpfs", 0, "size=1m"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := syscall.Unmount(dir, 0); err != nil {
			t.Error(err)
		}
	})
	if err := os.WriteFile(filepath.Join(dir, "instance.db"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	filler, err := os.Create(filepath.Join(dir, "filler"))
	if err != nil {
		t.Fatal(err)
	}
	for err == nil {
		_, err = filler.Write(make([]byte, 4096))
	}
	if !errors.Is(err, syscall.ENOSPC) {
		t.Fatalf("filling the disk: %v", err)
	}
	if err := filler.Close(); err != nil {
		t.Fatal(err)
	}
	in, err := store.OpenInstance(t.Context(), dir, s.cfg.MaxRecords, s.nowMillis(), slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = in.Close() })
	if err := in.SignInReady(); !errors.Is(err, store.ErrInstanceOld) {
		t.Fatalf("the file was upgraded: %v", err)
	}
	s.SetInstance(in)
}

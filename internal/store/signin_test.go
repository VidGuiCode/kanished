package store

import (
	"bytes"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

func randomKey(t *testing.T) crypto.Key {
	t.Helper()
	k, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	return k
}

// setSignIn stores a sign-in, whatever was there.
func setSignIn(t *testing.T, in *Instance, connectionID string, at SignIn) {
	t.Helper()
	if err := in.ChangeSignIn(t.Context(), connectionID, day0, func(SignInState) (SignIn, error) { return at, nil }); err != nil {
		t.Fatalf("ChangeSignIn: %v", err)
	}
}

func wantSignIn(t *testing.T, in *Instance, connectionID string, want SignIn) {
	t.Helper()
	rec, at, err := in.SignedInConnection(t.Context(), connectionID, day0)
	if want == (SignIn{}) {
		if !errors.Is(err, ErrRecordNotFound) {
			t.Errorf("SignedInConnection: %v, want ErrRecordNotFound", err)
		}
		return
	}
	if err != nil || at != want || rec.ConnectionID != connectionID {
		t.Errorf("sign-in with step %d, %v; want step %d", at.Step, err, want.Step)
	}
}

func TestSignInLife(t *testing.T) {
	ctx := t.Context()
	in := openTestInstance(t, t.TempDir())
	hash, rec := addRecord(t, in, AIConnections, day0)
	_, other := addRecord(t, in, AIConnections, day0)
	id := rec.ConnectionID
	wantSignIn(t, in, id, SignIn{})

	first := SignIn{Key: randomKey(t), Step: 1 << 39}
	setSignIn(t, in, id, first)
	wantSignIn(t, in, id, first)
	wantSignIn(t, in, other.ConnectionID, SignIn{})
	got, _, err := in.SignedInConnection(ctx, id, day0)
	if err != nil || got != stored(rec) {
		t.Errorf("the connection: version %d, used %q, %v", got.Version, got.LastUsedDay, err)
	}

	// decide sees what is stored, and its error changes nothing.
	refused := errors.New("refused")
	err = in.ChangeSignIn(ctx, id, day0, func(at SignInState) (SignIn, error) {
		if at.SignIn != first || at.Wrapped != rec.Wrapped || at.Expired {
			t.Errorf("state: step %d, expired %v", at.Step, at.Expired)
		}
		return SignIn{Key: randomKey(t)}, refused
	})
	if !errors.Is(err, refused) {
		t.Errorf("ChangeSignIn: %v, want the error of decide", err)
	}
	wantSignIn(t, in, id, first)

	// A use notes day and step; both only go forward, and only for the same sign-in.
	if !in.NoteSignInUse(ctx, got, first, first.Step+1, days(3)) {
		t.Error("the use was not noted")
	}
	in.NoteSignInUse(ctx, got, first, first.Step, days(2))
	in.NoteSignInUse(ctx, got, SignIn{Key: randomKey(t)}, first.Step+9, days(9))
	used, at, err := in.SignedInConnection(ctx, id, days(3))
	if err != nil || at != (SignIn{first.Key, first.Step + 1}) || used.LastUsedDay != "2026-12-26" {
		t.Errorf("after the use: step %d, day %q, %v", at.Step, used.LastUsedDay, err)
	}

	// Its person sees that somebody is signed in, but nothing of the sign-in. A new secret for the person changes
	// nothing for the app. A new call token ends the sign-in, whose tokens open nothing after it.
	signedIn := func(hash string) bool {
		t.Helper()
		rec, err := in.Record(ctx, AIConnections, hash, day0)
		if err != nil {
			t.Fatal(err)
		}
		return rec.SignedIn
	}
	next := randomRecord(t, AIConnections, 5500)
	newHash := randomHash(t)
	if _, err := in.ReplaceSecret(ctx, hash, 1, newHash, next.Mine, day0); err != nil {
		t.Fatal(err)
	}
	wantSignIn(t, in, id, at)
	if !signedIn(newHash) {
		t.Error("nobody is signed in after a new secret for the person")
	}
	if _, err := in.ReplaceToken(ctx, newHash, 2, next.TokenHash, next.Wrapped, next.Mine, next.List, day0); err != nil {
		t.Fatal(err)
	}
	wantSignIn(t, in, id, SignIn{})
	if signedIn(newHash) {
		t.Error("still signed in after a new call token")
	}

	setSignIn(t, in, id, first)
	setSignIn(t, in, id, SignIn{})
	wantSignIn(t, in, id, SignIn{})
	if signedIn(newHash) {
		t.Error("still signed in after the end of the sign-in")
	}
	setSignIn(t, in, id, first)
	if err := in.DeleteRecord(ctx, AIConnections, newHash, 0, day0); err != nil {
		t.Fatal(err)
	}
	wantSignIn(t, in, id, SignIn{})
	err = in.ChangeSignIn(ctx, id, day0, func(SignInState) (SignIn, error) {
		t.Error("asked about a connection that is gone")
		return SignIn{}, nil
	})
	if !errors.Is(err, ErrRecordNotFound) {
		t.Errorf("ChangeSignIn of a deleted connection: %v", err)
	}
}

// TestSignInExpiry: an expired connection opens for nobody, but a change of its sign-in is told that it is
// still there. A change is no use, so it does not prolong anything.
func TestSignInExpiry(t *testing.T) {
	ctx := t.Context()
	in := openTestInstance(t, t.TempDir())
	_, rec := addRecord(t, in, AIConnections, day0)
	at := SignIn{Key: randomKey(t), Step: 5}
	setSignIn(t, in, rec.ConnectionID, at)
	expired := func(now int64) (e bool) {
		t.Helper()
		if err := in.ChangeSignIn(ctx, rec.ConnectionID, now, func(s SignInState) (SignIn, error) {
			e = s.Expired
			return SignIn{s.Key, s.Step + 1}, nil
		}); err != nil {
			t.Fatal(err)
		}
		return e
	}
	if expired(days(connectionDays - 1)) {
		t.Error("expired a day too early")
	}
	if !expired(days(connectionDays)) {
		t.Error("not expired after 90 days")
	}
	if _, _, err := in.SignedInConnection(ctx, rec.ConnectionID, days(connectionDays)); !errors.Is(err, ErrRecordNotFound) {
		t.Errorf("SignedInConnection after 90 days: %v", err)
	}
	wantSignIn(t, in, rec.ConnectionID, SignIn{at.Key, 7})
	if _, err := in.DeleteExpired(ctx, days(connectionDays)); err != nil {
		t.Fatal(err)
	}
	wantSignIn(t, in, rec.ConnectionID, SignIn{})
}

// TestSignInKeyIsGone: the key of a sign-in that ended or was replaced is in none of the files.
func TestSignInKeyIsGone(t *testing.T) {
	dir := t.TempDir()
	in := openTestInstance(t, dir)
	hash, rec := addRecord(t, in, AIConnections, day0)
	var keys []crypto.Key
	for i := range 3 {
		keys = append(keys, randomKey(t))
		setSignIn(t, in, rec.ConnectionID, SignIn{Key: keys[i], Step: int64(i)})
		in.NoteSignInUse(t.Context(), rec, SignIn{Key: keys[i], Step: int64(i)}, 100, day0) // another copy in the WAL
	}
	present := func(k crypto.Key) bool { return bytes.Contains(instanceBytes(t, dir), k[:8]) }
	if present(keys[0]) || present(keys[1]) || !present(keys[2]) {
		t.Errorf("keys in the file: %v %v %v, want only the last", present(keys[0]), present(keys[1]), present(keys[2]))
	}
	setSignIn(t, in, rec.ConnectionID, SignIn{})
	if present(keys[2]) {
		t.Error("the key is in the file after the end of the sign-in")
	}
	setSignIn(t, in, rec.ConnectionID, SignIn{Key: keys[0]})
	if err := in.DeleteRecord(t.Context(), AIConnections, hash, 0, day0); err != nil {
		t.Fatal(err)
	}
	if present(keys[0]) {
		t.Error("the key is in the file after the connection was deleted")
	}
}

func TestSignInLogValue(t *testing.T) {
	var logged bytes.Buffer
	k := randomKey(t)
	slog.New(slog.NewTextHandler(&logged, nil)).Info("x", "at", SignIn{Key: k}, "state", SignInState{SignIn: SignIn{Key: k}, Wrapped: "wrapped"})
	if strings.Count(logged.String(), "[redacted]") != 2 || strings.Contains(logged.String(), "wrapped") {
		t.Errorf("logged: %s", &logged)
	}
}

// versionOne is what the program wrote before there were sign-ins. It stays as it is.
const versionOne = `
PRAGMA page_size = 4096;
PRAGMA auto_vacuum = INCREMENTAL;
CREATE TABLE ai_connections (
  auth_hash TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL,
  changed_day INTEGER NOT NULL,
  last_used_day INTEGER,
  pad BLOB NOT NULL DEFAULT (zeroblob(1002)),
  wrapped TEXT NOT NULL,
  mine TEXT NOT NULL,
  list TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE my_boards (
  auth_hash TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  seen_day INTEGER NOT NULL,
  pad BLOB NOT NULL DEFAULT (zeroblob(1002)),
  list TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE retired_codes (
  auth_hash TEXT PRIMARY KEY,
  day INTEGER NOT NULL
) WITHOUT ROWID;
PRAGMA user_version = 1;
PRAGMA journal_mode = WAL;
`

// oldInstance writes an instance.db of version 1 with some records of both kinds, and returns the hash and
// the content of each.
func oldInstance(t *testing.T, dir string) map[RecordKind]map[string]Record {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(dir, "instance.db"))
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	defer func() {
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
	}()
	if _, err := db.Exec(versionOne); err != nil {
		t.Fatal(err)
	}
	day := int64(day0 / dayMillis)
	recs := map[RecordKind]map[string]Record{AIConnections: {}, MyBoards: {}}
	for range 5 {
		hash, rec := randomHash(t), randomRecord(t, AIConnections, 5500)
		if _, err := db.Exec(`INSERT INTO ai_connections (auth_hash, connection_id, token_hash, version, changed_day, wrapped, mine, list)
			VALUES (?, ?, ?, 1, ?, ?, ?, ?)`, hash, rec.ConnectionID, rec.TokenHash, day, rec.Wrapped, rec.Mine, rec.List); err != nil {
			t.Fatal(err)
		}
		recs[AIConnections][hash] = rec
		hash, rec = randomHash(t), randomRecord(t, MyBoards, 5500)
		if _, err := db.Exec(`INSERT INTO my_boards (auth_hash, version, seen_day, list) VALUES (?, 1, ?, ?)`, hash, day, rec.List); err != nil {
			t.Fatal(err)
		}
		recs[MyBoards][hash] = rec
	}
	return recs
}

func wantOldRecords(t *testing.T, in *Instance, recs map[RecordKind]map[string]Record, signedIn bool) {
	t.Helper()
	for kind, byHash := range recs {
		for hash, rec := range byHash {
			want := stored(rec)
			want.SignedIn = signedIn && kind == AIConnections
			wantRecord(t, in, kind, hash, day0, want)
		}
	}
}

func fileVersion(t *testing.T, in *Instance) (v int) {
	t.Helper()
	if err := in.db.QueryRowContext(t.Context(), `PRAGMA user_version`).Scan(&v); err != nil {
		t.Fatal(err)
	}
	return v
}

// TestInstanceUpgrade: a file of version 1 keeps its records and can hold sign-ins afterwards.
func TestInstanceUpgrade(t *testing.T) {
	dir := t.TempDir()
	recs := oldInstance(t, dir)
	for start := range 2 {
		in := openTestInstance(t, dir)
		if v := fileVersion(t, in); v != 2 || in.old {
			t.Errorf("start %d: version %d, old %v", start+1, v, in.old)
		}
		wantOldRecords(t, in, recs, start > 0)
		for _, rec := range recs[AIConnections] {
			if start == 0 {
				wantSignIn(t, in, rec.ConnectionID, SignIn{})
			}
			at := SignIn{Key: randomKey(t), Step: 3}
			setSignIn(t, in, rec.ConnectionID, at)
			wantSignIn(t, in, rec.ConnectionID, at)
		}
		wantOldRecords(t, in, recs, true)
		var check string
		if err := in.db.QueryRowContext(t.Context(), `PRAGMA integrity_check`).Scan(&check); err != nil || check != "ok" {
			t.Errorf("integrity_check: %q, %v", check, err)
		}
		if err := in.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

// TestInstanceUpgradeFails: a file that cannot be upgraded for another reason than a full disk is not opened.
func TestInstanceUpgradeFails(t *testing.T) {
	dir := t.TempDir()
	oldInstance(t, dir)
	db, err := sql.Open("sqlite", filepath.Join(dir, "instance.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`ALTER TABLE ai_connections ADD COLUMN signin_step INTEGER`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	in, err := OpenInstance(t.Context(), dir, 100, day0, slog.New(slog.DiscardHandler))
	if err == nil {
		_ = in.Close()
		t.Fatal("opened a file that cannot be upgraded")
	}
	if errors.Is(err, ErrStorageFull) || !strings.Contains(fmt.Sprint(err), "signin_step") {
		t.Errorf("error %v", err)
	}
}

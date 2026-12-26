package store

import (
	"database/sql"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

const lifeMillis = int64(webTokenLife / time.Millisecond)

// setTime sets the store's clock.
func setTime(st *Store, ms int64) { st.SetClock(func() time.Time { return time.UnixMilli(ms) }) }

// tokenIDs returns the ids of the active tokens.
func tokenIDs(t *testing.T, st *Store) string {
	t.Helper()
	list, err := st.Tokens(t.Context(), testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	ids := ""
	for _, m := range list {
		ids += m.ID + " "
	}
	return ids
}

// TestWebTokenEnds: a web token works until 90 days after its last use, or after its creation when
// it was never used. Then it counts as revoked in every method; a local token never ends.
func TestWebTokenEnds(t *testing.T) {
	const day = int64(dayMillis)
	for _, c := range []struct {
		name string
		used int64 // 0: never
		end  int64
	}{
		{"never used", 0, 1000 + lifeMillis},
		{"used", 30 * day, 30*day + lifeMillis},
	} {
		t.Run(c.name, func(t *testing.T) {
			ctx := t.Context()
			st := newTestStore(t)
			createTestRoom(t, st, testRoomID)
			owner := linkCred(st, testRoomID, RoleOwner)
			web, webHash := tokenFor(t, "web", "edit", "owner", 0)
			local, localHash := tokenFor(t, "local", "edit", "owner", 0)
			setTime(st, 1000)
			webID, localID := mustCreateToken(t, st, web, 1000), mustCreateToken(t, st, local, 1001)
			if c.used != 0 {
				setTime(st, c.used)
				if err := st.TouchToken(ctx, testRoomID, webID, c.used); err != nil {
					t.Fatal(err)
				}
			}

			setTime(st, c.end-1)
			cred, err := st.Authenticate(ctx, testRoomID, webHash)
			if err != nil || cred.TokenID != webID {
				t.Fatalf("1 ms before the end: %v", err)
			}
			if got := tokenIDs(t, st); got != webID+" "+localID+" " {
				t.Errorf("token list before the end: %q", got)
			}
			if m, err := st.Room(ctx, testRoomID); err != nil || !m.WebConnectorActive {
				t.Errorf("webConnectorActive before the end: %v, %v", m.WebConnectorActive, err)
			}
			if _, _, _, err := st.AppendEvent(ctx, testRoomID, "EEEEEEEEEEEEEEEEEEEEEA", cred, "b", c.end-1); err != nil {
				t.Errorf("AppendEvent before the end: %v", err)
			}
			next, _ := tokenFor(t, "local", "read", "edit", 0)
			if _, err := st.CreateToken(ctx, testRoomID, owner, next, 2, c.end-1); !errors.Is(err, ErrTokenLimit) {
				t.Errorf("a third token before the end: %v, want ErrTokenLimit", err)
			}

			setTime(st, c.end)
			if _, err := st.Authenticate(ctx, testRoomID, webHash); !errors.Is(err, ErrUnauthorized) {
				t.Errorf("Authenticate at the end: %v, want ErrUnauthorized", err)
			}
			// A request that was authenticated just before.
			if _, _, _, err := st.AppendEvent(ctx, testRoomID, "EEEEEEEEEEEEEEEEEEEEEQ", cred, "b", c.end); !errors.Is(err, ErrUnauthorized) {
				t.Errorf("AppendEvent at the end: %v, want ErrUnauthorized", err)
			}
			if got := tokenIDs(t, st); got != localID+" " {
				t.Errorf("token list at the end: %q", got)
			}
			if m, err := st.Room(ctx, testRoomID); err != nil || m.WebConnectorActive || m.WebConnectorSince != 1000 {
				t.Errorf("web connector at the end: %v since %d, %v; want false since 1000", m.WebConnectorActive, m.WebConnectorSince, err)
			}
			if err := st.RevokeToken(ctx, testRoomID, owner, webID, c.end); !errors.Is(err, ErrTokenNotFound) {
				t.Errorf("RevokeToken at the end: %v, want ErrTokenNotFound", err)
			}
			if err := st.SetTokenRights(ctx, testRoomID, owner, webID, "read", 1); !errors.Is(err, ErrTokenNotFound) {
				t.Errorf("SetTokenRights at the end: %v, want ErrTokenNotFound", err)
			}
			// A use that was on its way does not bring it back.
			if err := st.TouchToken(ctx, testRoomID, webID, c.end); err != nil {
				t.Error(err)
			}
			if _, err := st.Authenticate(ctx, testRoomID, webHash); !errors.Is(err, ErrUnauthorized) {
				t.Errorf("Authenticate after a late use: %v, want ErrUnauthorized", err)
			}
			if _, err := st.Authenticate(ctx, testRoomID, localHash); err != nil {
				t.Errorf("the local token: %v", err)
			}

			// It gives its place back, and the next creation removes its name but keeps its hash.
			if _, err := st.CreateToken(ctx, testRoomID, owner, web, 2, c.end); !errors.Is(err, ErrConflict) {
				t.Errorf("a token with its hash: %v, want ErrConflict", err)
			}
			if _, err := st.CreateToken(ctx, testRoomID, owner, next, 2, c.end); err != nil {
				t.Errorf("a third token at the end: %v", err)
			}
			r, err := st.acquire(ctx, testRoomID)
			if err != nil {
				t.Fatal(err)
			}
			defer st.release(r)
			var revoked int
			var name sql.NullString
			if err := r.db.QueryRowContext(ctx, `SELECT revoked, name_blob FROM credentials WHERE token_id = ?`, webID).
				Scan(&revoked, &name); err != nil || revoked != 1 || name.Valid {
				t.Errorf("the ended token's row: revoked %d, name %v, %v; want 1 and no name", revoked, name.Valid, err)
			}
		})
	}
}

func TestSetTokenRights(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	owner := linkCred(st, testRoomID, RoleOwner)
	web, webHash := tokenFor(t, "web", "read", "owner", 0)
	other, otherHash := tokenFor(t, "web", "read", "owner", 0)
	local, _ := tokenFor(t, "local", "read", "edit", 0)
	webID := mustCreateToken(t, st, web, 1)
	mustCreateToken(t, st, other, 2)
	localID := mustCreateToken(t, st, local, 3)
	for _, c := range []struct {
		rights string
		role   Role
	}{{"edit", RoleEdit}, {"edit", RoleEdit}, {"read", RoleView}} {
		if err := st.SetTokenRights(ctx, testRoomID, owner, webID, c.rights, 1); err != nil {
			t.Fatalf("to %s: %v", c.rights, err)
		}
		cred, err := st.Authenticate(ctx, testRoomID, webHash)
		if err != nil || cred.Rights != c.rights || cred.Role != c.role || cred.Kind != "web" {
			t.Errorf("after the change to %s: rights %q, role %q, %v", c.rights, cred.Rights, cred.Role, err)
		}
		if list, err := st.Tokens(ctx, testRoomID); err != nil || len(list) != 3 || list[0].Rights != c.rights || list[1].Rights != "read" || list[2].Rights != "read" {
			t.Errorf("token list after the change to %s: %+v, %v", c.rights, list, err)
		}
	}
	revoked, _ := tokenFor(t, "web", "read", "owner", 0)
	revokedID := mustCreateToken(t, st, revoked, 4)
	if err := st.RevokeToken(ctx, testRoomID, owner, revokedID, 5); err != nil {
		t.Fatal(err)
	}
	otherCred, err := st.Authenticate(ctx, testRoomID, otherHash)
	if err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]struct {
		room       string
		by         Credential
		id, rights string
		want       error
	}{
		"owner as rights": {testRoomID, owner, webID, "owner", ErrBadInput},
		"no rights":       {testRoomID, owner, webID, "", ErrBadInput},
		"unknown token":   {testRoomID, owner, "AAAAAAAAAAA", "edit", ErrTokenNotFound},
		"revoked token":   {testRoomID, owner, revokedID, "edit", ErrTokenNotFound},
		"local token":     {testRoomID, owner, localID, "edit", ErrTokenKind},
		"edit link":       {testRoomID, linkCred(st, testRoomID, RoleEdit), webID, "edit", ErrForbidden},
		"web token":       {testRoomID, otherCred, webID, "edit", ErrForbidden},
		"stale owner":     {testRoomID, Credential{ID: "link:owner", Role: RoleOwner}, webID, "edit", ErrUnauthorized},
		"unknown room":    {"BBBBBBBBBBBBBBBBBBBBBA", owner, webID, "edit", ErrRoomNotFound},
	} {
		if err := st.SetTokenRights(ctx, c.room, c.by, c.id, c.rights, 1); !errors.Is(err, c.want) {
			t.Errorf("%s: %v, want %v", name, err, c.want)
		}
	}
	if cred, err := st.Authenticate(ctx, testRoomID, webHash); err != nil || cred.Role != RoleView {
		t.Errorf("a refused change was made: role %q, %v", cred.Role, err)
	}
}

// TestStoredRoleCounts: every write asks for the role that is stored now. A web token that lost its
// edit right after it was authenticated changes nothing, and gets ErrForbidden, not ErrUnauthorized.
func TestStoredRoleCounts(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	hashes := createTestRoom(t, st, testRoomID)
	owner, edit, view := linkCred(st, testRoomID, RoleOwner), linkCred(st, testRoomID, RoleEdit), linkCred(st, testRoomID, RoleView)
	const eventID = "EEEEEEEEEEEEEEEEEEEEEA"
	if _, _, _, err := st.AppendEvent(ctx, testRoomID, eventID, edit, "b", 1); err != nil {
		t.Fatal(err)
	}
	web, webHash := tokenFor(t, "web", "edit", "owner", 0)
	webID := mustCreateToken(t, st, web, 1)
	lowered, err := st.Authenticate(ctx, testRoomID, webHash)
	if err != nil || lowered.Role != RoleEdit {
		t.Fatalf("Authenticate: %+v, %v", lowered.Role, err)
	}
	if err := st.SetTokenRights(ctx, testRoomID, owner, webID, "read", 1); err != nil {
		t.Fatal(err)
	}
	// The role in the credential is not believed.
	claimed := view
	claimed.Role = RoleOwner
	nt, _ := tokenFor(t, "local", "read", "edit", 0)
	webNT, _ := tokenFor(t, "web", "read", "owner", 0)
	writes := map[string]func(by Credential) error{
		"AppendEvent": func(by Credential) error {
			_, _, _, err := st.AppendEvent(ctx, testRoomID, "EEEEEEEEEEEEEEEEEEEEEQ", by, "b", 2)
			return err
		},
		"AppendEvent retry": func(by Credential) error {
			_, _, _, err := st.AppendEvent(ctx, testRoomID, eventID, by, "b", 2)
			return err
		},
		"EventByID": func(by Credential) error {
			_, _, _, err := st.EventByID(ctx, testRoomID, by, eventID, 1)
			return err
		},
		"PutSnapshot": func(by Credential) error {
			_, err := st.PutSnapshot(ctx, testRoomID, by, 1, "s", 1, 2)
			return err
		},
		"CreateToken": func(by Credential) error {
			_, err := st.CreateToken(ctx, testRoomID, by, nt, 20, 2)
			return err
		},
		"CreateToken web": func(by Credential) error {
			_, err := st.CreateToken(ctx, testRoomID, by, webNT, 20, 2)
			return err
		},
		"RevokeToken": func(by Credential) error { return st.RevokeToken(ctx, testRoomID, by, webID, 2) },
		"ReplaceLink": func(by Credential) error {
			return st.ReplaceLink(ctx, testRoomID, by, RoleView, crypto.HashSecret([]byte("next")), 1)
		},
		"SetTokenRights": func(by Credential) error { return st.SetTokenRights(ctx, testRoomID, by, webID, "edit", 1) },
	}
	for name, write := range writes {
		for who, by := range map[string]Credential{"lowered token": lowered, "view link": view, "view link that claims more": claimed} {
			if err := write(by); !errors.Is(err, ErrForbidden) {
				t.Errorf("%s by the %s: %v, want ErrForbidden", name, who, err)
			}
		}
	}
	// What needs the owner is refused to the edit link as well.
	for _, name := range []string{"CreateToken web", "ReplaceLink", "SetTokenRights"} {
		if err := writes[name](edit); !errors.Is(err, ErrForbidden) {
			t.Errorf("%s by the edit link: %v, want ErrForbidden", name, err)
		}
	}
	m, err := st.Room(ctx, testRoomID)
	if err != nil || m.LastSeq != 1 || m.LinkVersions.View != 0 || tokenIDs(t, st) != webID+" " {
		t.Errorf("the room changed: %+v, tokens %q, %v", m, tokenIDs(t, st), err)
	}
	if _, err := st.Snapshot(ctx, testRoomID, 0); !errors.Is(err, ErrNoSnapshot) {
		t.Errorf("Snapshot: %v, want ErrNoSnapshot", err)
	}
	if _, err := st.Authenticate(ctx, testRoomID, hashes[RoleView]); err != nil {
		t.Errorf("the view link: %v", err)
	}
	// With the right back, the credential from before works again.
	if err := st.SetTokenRights(ctx, testRoomID, owner, webID, "edit", 1); err != nil {
		t.Fatal(err)
	}
	if err := writes["AppendEvent"](lowered); err != nil {
		t.Errorf("AppendEvent with the right back: %v", err)
	}
}

// TestRightsRace: while the rights of a web token change, its events are stored or refused, and once
// the change is answered none is stored any more.
func TestRightsRace(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	owner := linkCred(st, testRoomID, RoleOwner)
	web, webHash := tokenFor(t, "web", "edit", "owner", 0)
	webID := mustCreateToken(t, st, web, 1)
	cred, err := st.Authenticate(ctx, testRoomID, webHash)
	if err != nil {
		t.Fatal(err)
	}
	first := make(chan struct{})
	var wg sync.WaitGroup
	for g := range 4 {
		wg.Go(func() {
			for i := 0; ; i++ {
				_, _, _, err := st.AppendEvent(ctx, testRoomID, crypto.B64U(fmt.Appendf(nil, "%08d%08d", g, i)), cred, "b", 2)
				if g == 0 && i == 0 {
					close(first)
				}
				if err != nil {
					if !errors.Is(err, ErrForbidden) {
						t.Errorf("AppendEvent: %v, want ErrForbidden", err)
					}
					return
				}
			}
		})
	}
	<-first
	if err := st.SetTokenRights(ctx, testRoomID, owner, webID, "read", 1); err != nil {
		t.Error(err)
	}
	before, err := st.Room(ctx, testRoomID)
	if err != nil {
		t.Error(err)
	}
	wg.Wait()
	if after, err := st.Room(ctx, testRoomID); err != nil || after.LastSeq != before.LastSeq {
		t.Errorf("events went on after the change: %d, then %d (%v)", before.LastSeq, after.LastSeq, err)
	}
}

// oldDDLV4 is the schema v4 DDL (P3-01), a copy that stays as it is. Such rooms need no migration:
// the end of web tokens and the change of their rights need no new column.
const oldDDLV4 = `
CREATE TABLE room (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  room_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  inactivity_days INTEGER NOT NULL DEFAULT 30,
  last_seq INTEGER NOT NULL DEFAULT 0,
  web_connector_since INTEGER
);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  actor TEXT NOT NULL,
  ts INTEGER NOT NULL,
  blob TEXT NOT NULL
);
CREATE TABLE snapshots (
  up_to_seq INTEGER PRIMARY KEY,
  blob TEXT NOT NULL,
  ts INTEGER NOT NULL,
  format_version INTEGER NOT NULL
);
CREATE TABLE credentials (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL,
  link_version INTEGER NOT NULL DEFAULT 0,
  token_id TEXT, kind TEXT, rights TEXT, burn INTEGER NOT NULL DEFAULT 0, name_blob TEXT,
  created_at INTEGER NOT NULL, last_used_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0,
  created_by_role TEXT, created_by_link_version INTEGER
);
`

// TestRoomOfEarlierVersion opens a room as the version before this change left it, with web tokens
// that were made before they could end.
func TestRoomOfEarlierVersion(t *testing.T) {
	const now = int64(1_798_027_200_000)
	ctx := t.Context()
	st := newTestStore(t)
	setTime(st, now)
	db, err := sql.Open("sqlite", dsn(st.roomPath(testRoomID), true))
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	exec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(ctx, stmt, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`PRAGMA auto_vacuum = INCREMENTAL`)
	exec(oldDDLV4)
	exec(`PRAGMA user_version = 4`)
	exec(`PRAGMA journal_mode = WAL`)
	exec(`INSERT INTO room VALUES (1, ?, 5, 5, 30, 1, 77)`, testRoomID)
	exec(`INSERT INTO events VALUES (1, 'EEEEEEEEEEEEEEEEEEEEEA', 'link:edit', 5, 'b')`)
	hash := func(s string) string { return crypto.HashSecret([]byte(s)) }
	for _, role := range []Role{RoleView, RoleEdit, RoleOwner} {
		exec(`INSERT INTO credentials (id, hash, role, created_at) VALUES (?, ?, ?, 5)`, linkActors[role], hash(string(role)), string(role))
	}
	token := func(id, kind string, created int64, used any, revoked int) {
		t.Helper()
		exec(`INSERT INTO credentials VALUES (?, ?, 'edit', 0, ?, ?, 'edit', 0, 'bmFtZQ', ?, ?, ?, 'owner', 0)`,
			"token:"+id, hash(id), id, kind, created, used, revoked)
	}
	long := now - 10*lifeMillis
	token("web_neverAA", "web", long, nil, 0)
	token("web_long_AA", "web", long, now-lifeMillis, 0)
	token("web_usedAAA", "web", long, now-lifeMillis+1, 0)
	token("web_new_AAA", "web", now-1000, nil, 0)
	token("web_revoked", "web", now-1000, nil, 1)
	token("local_AAAAA", "local", long, nil, 0)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	for id, want := range map[string]error{
		"web_neverAA": ErrUnauthorized, "web_long_AA": ErrUnauthorized, "web_revoked": ErrUnauthorized,
		"web_usedAAA": nil, "web_new_AAA": nil, "local_AAAAA": nil,
	} {
		if _, err := st.Authenticate(ctx, testRoomID, hash(id)); !errors.Is(err, want) {
			t.Errorf("%s: %v, want %v", id, err, want)
		}
	}
	if got, want := tokenIDs(t, st), "local_AAAAA web_usedAAA web_new_AAA "; got != want {
		t.Errorf("tokens %q, want %q", got, want)
	}
	m, err := st.Room(ctx, testRoomID)
	if err != nil || !m.WebConnectorActive || m.WebConnectorSince != 77 || m.LastSeq != 1 {
		t.Errorf("room %+v, %v", m, err)
	}
	owner, err := st.Authenticate(ctx, testRoomID, hash("owner"))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetTokenRights(ctx, testRoomID, owner, "web_usedAAA", "read", 1); err != nil {
		t.Errorf("SetTokenRights: %v", err)
	}
	if cred, err := st.Authenticate(ctx, testRoomID, hash("web_usedAAA")); err != nil || cred.Role != RoleView {
		t.Errorf("after SetTokenRights: role %q, %v", cred.Role, err)
	}
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	if v := userVersion(t, r.db); v != 4 {
		t.Errorf("user_version %d, want 4: the file still opens in the version before", v)
	}
}

// TestClockInDoubt: while the clock may be wrong, a new token ends no other one for its age. A web token
// that is too old by that clock does not work and does not count, and it is as before when the clock is
// right. Without a doubt the next new token ends it for good.
func TestClockInDoubt(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	web, webHash := tokenFor(t, "web", "edit", "owner", 0)
	setTime(st, 1000)
	webID := mustCreateToken(t, st, web, 1000)
	ahead := 1000 + 4*lifeMillis
	create := func(max int) string {
		t.Helper()
		tok, _ := tokenFor(t, "local", "read", "owner", 0)
		id, err := st.CreateToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), tok, max, ahead)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}

	st.DoubtClock(true)
	setTime(st, ahead)
	localID := create(1) // the only place: the old token does not count
	if _, err := st.Authenticate(ctx, testRoomID, webHash); !errors.Is(err, ErrUnauthorized) {
		t.Errorf("the old token while the clock is ahead: %v, want ErrUnauthorized", err)
	}
	setTime(st, 2000)
	if _, err := st.Authenticate(ctx, testRoomID, webHash); err != nil {
		t.Errorf("the token when the clock is right again: %v", err)
	}
	list, err := st.Tokens(ctx, testRoomID)
	if err != nil || len(list) != 2 || list[0].ID != webID || list[0].NameBlob != web.NameBlob || list[1].ID != localID {
		t.Errorf("tokens = %+v, %v", list, err)
	}

	st.DoubtClock(false)
	setTime(st, ahead)
	create(2)
	setTime(st, 2000)
	if _, err := st.Authenticate(ctx, testRoomID, webHash); !errors.Is(err, ErrUnauthorized) {
		t.Errorf("without a doubt: %v, want ErrUnauthorized", err)
	}
}

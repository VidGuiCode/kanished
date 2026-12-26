package store

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// tokenFor returns a NewToken with a fresh secret, and the secret's hash.
func tokenFor(t *testing.T, kind, rights, byRole string, byVersion int) (NewToken, string) {
	t.Helper()
	s, err := crypto.NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	h := crypto.HashSecret(s)
	return NewToken{SecretHash: h, Kind: kind, Rights: rights, NameBlob: "bmFtZQ", CreatedByRole: byRole, CreatedByLinkVersion: byVersion}, h
}

func mustCreateToken(t *testing.T, st *Store, nt NewToken, now int64) string {
	t.Helper()
	id, err := st.CreateToken(context.Background(), testRoomID, linkCred(st, testRoomID, RoleOwner), nt, 20, now)
	if err != nil {
		t.Fatalf("CreateToken: %v", err)
	}
	if len(id) != 11 || crypto.B64U(mustDecode(t, id)) != id {
		t.Fatalf("token id %q is not 11 base64url characters", id)
	}
	return id
}

func mustDecode(t *testing.T, s string) []byte {
	t.Helper()
	b, err := crypto.DecodeB64U(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestCreateTokenAndList(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	list, err := st.Tokens(ctx, testRoomID)
	if err != nil || list == nil || len(list) != 0 {
		t.Fatalf("no tokens: %#v, %v; want an empty non-nil slice", list, err)
	}
	local, _ := tokenFor(t, "local", "read", "edit", 1)
	web, _ := tokenFor(t, "web", "edit", "owner", 0)
	web.NameBlob = "d2Vi"
	id1 := mustCreateToken(t, st, local, 100)
	id2 := mustCreateToken(t, st, web, 200)
	list, err = st.Tokens(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	want := []TokenMeta{
		{ID: id1, Kind: "local", Rights: "read", NameBlob: "bmFtZQ", CreatedAt: 100, LastUsedAt: 0, CreatedByRole: "edit", CreatedByLinkVersion: 1},
		{ID: id2, Kind: "web", Rights: "edit", NameBlob: "d2Vi", CreatedAt: 200, LastUsedAt: 0, CreatedByRole: "owner", CreatedByLinkVersion: 0},
	}
	if len(list) != 2 || list[0] != want[0] || list[1] != want[1] {
		t.Errorf("Tokens = %+v\nwant %+v", list, want)
	}
	// Invalid input → ErrBadInput.
	for name, mut := range map[string]func(*NewToken){
		"hash":   func(n *NewToken) { n.SecretHash = strings.Repeat("A", 64) },
		"kind":   func(n *NewToken) { n.Kind = "cloud" },
		"rights": func(n *NewToken) { n.Rights = "owner" },
		"name":   func(n *NewToken) { n.NameBlob = "" },
		"by":     func(n *NewToken) { n.CreatedByRole = "view" },
	} {
		nt, _ := tokenFor(t, "local", "read", "edit", 0)
		mut(&nt)
		if _, err := st.CreateToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), nt, 20, 1); !errors.Is(err, ErrBadInput) {
			t.Errorf("%s: %v, want ErrBadInput", name, err)
		}
	}
}

func TestCreateTokenLimit(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	var first string
	for i := 0; i < 3; i++ {
		nt, _ := tokenFor(t, "local", "read", "edit", 0)
		id, err := st.CreateToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), nt, 3, int64(i))
		if err != nil {
			t.Fatalf("token %d: %v", i, err)
		}
		if i == 0 {
			first = id
		}
	}
	nt, _ := tokenFor(t, "local", "read", "edit", 0)
	if _, err := st.CreateToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), nt, 3, 9); !errors.Is(err, ErrTokenLimit) {
		t.Fatalf("4th token: %v, want ErrTokenLimit", err)
	}
	if err := st.RevokeToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), first, 10); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), nt, 3, 11); err != nil {
		t.Errorf("after a revoke: %v, want success", err)
	}
}

func TestCreateTokenDuplicateHash(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	hashes := createTestRoom(t, st, testRoomID)
	// Same hash as a link.
	nt, _ := tokenFor(t, "local", "read", "edit", 0)
	nt.SecretHash = hashes[RoleEdit]
	if _, err := st.CreateToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), nt, 20, 1); !errors.Is(err, ErrConflict) {
		t.Errorf("hash of a link: %v, want ErrConflict", err)
	}
	// Same hash as a token, and as a revoked token.
	nt2, _ := tokenFor(t, "local", "read", "edit", 0)
	id := mustCreateToken(t, st, nt2, 2)
	if _, err := st.CreateToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), nt2, 20, 3); !errors.Is(err, ErrConflict) {
		t.Errorf("hash of a token: %v, want ErrConflict", err)
	}
	if err := st.RevokeToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), id, 4); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), nt2, 20, 5); !errors.Is(err, ErrConflict) {
		t.Errorf("hash of a revoked token: %v, want ErrConflict", err)
	}
}

func TestCreateTokenUnknownRoom(t *testing.T) {
	st := newTestStore(t)
	nt, _ := tokenFor(t, "local", "read", "edit", 0)
	if _, err := st.CreateToken(context.Background(), testRoomID, linkCred(st, testRoomID, RoleOwner), nt, 20, 1); !errors.Is(err, ErrRoomNotFound) {
		t.Errorf("unknown room: %v, want ErrRoomNotFound", err)
	}
	if _, err := st.Tokens(context.Background(), testRoomID); !errors.Is(err, ErrRoomNotFound) {
		t.Errorf("Tokens unknown room: %v, want ErrRoomNotFound", err)
	}
}

func TestAuthenticateToken(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	hashes := createTestRoomVersion(t, st, testRoomID, 1)
	read, readHash := tokenFor(t, "local", "read", "edit", 1)
	edit, editHash := tokenFor(t, "web", "edit", "owner", 0)
	readID := mustCreateToken(t, st, read, 1)
	editID := mustCreateToken(t, st, edit, 2)

	cred, err := st.Authenticate(ctx, testRoomID, readHash)
	want := Credential{ID: "token:" + readID, Role: RoleView, TokenID: readID, Rights: "read", Kind: "local", hash: readHash}
	if err != nil || cred != want {
		t.Errorf("read token = %+v, %v; want %+v", cred, err, want)
	}
	cred, err = st.Authenticate(ctx, testRoomID, editHash)
	want = Credential{ID: "token:" + editID, Role: RoleEdit, TokenID: editID, Rights: "edit", Kind: "web", hash: editHash}
	if err != nil || cred != want {
		t.Errorf("edit token = %+v, %v; want %+v", cred, err, want)
	}
	// Links: Kind "", LinkVersion the stored value (owner row keeps 0).
	for role, lv := range map[Role]int{RoleView: 1, RoleEdit: 1, RoleOwner: 0} {
		cred, err := st.Authenticate(ctx, testRoomID, hashes[role])
		if err != nil || cred.Kind != "" || cred.LinkVersion != lv || cred.Role != role || cred.Burn {
			t.Errorf("%s link = %+v, %v; want kind \"\" and link version %d", role, cred, err, lv)
		}
	}
	if err := st.RevokeToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), readID, 3); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Authenticate(ctx, testRoomID, readHash); !errors.Is(err, ErrUnauthorized) {
		t.Errorf("revoked token: %v, want ErrUnauthorized", err)
	}
}

// createTestRoomVersion is createTestRoom with a link version.
func createTestRoomVersion(t *testing.T, st *Store, roomID string, linkVersion int) map[Role]string {
	t.Helper()
	hashes := map[Role]string{}
	for _, role := range []Role{RoleView, RoleEdit, RoleOwner} {
		s, err := crypto.NewSecret()
		if err != nil {
			t.Fatal(err)
		}
		hashes[role] = crypto.HashSecret(s)
	}
	if err := st.CreateRoom(context.Background(), roomID, hashes, linkVersion, 1); err != nil {
		t.Fatal(err)
	}
	return hashes
}

func TestRevokeToken(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	nt, _ := tokenFor(t, "local", "edit", "edit", 0)
	id := mustCreateToken(t, st, nt, 1)
	if err := st.RevokeToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), id, 2); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	if list, _ := st.Tokens(ctx, testRoomID); len(list) != 0 {
		t.Errorf("list after revoke = %+v", list)
	}
	if err := st.RevokeToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), id, 3); !errors.Is(err, ErrTokenNotFound) {
		t.Errorf("second revoke: %v, want ErrTokenNotFound", err)
	}
	if err := st.RevokeToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), "AAAAAAAAAAA", 3); !errors.Is(err, ErrTokenNotFound) {
		t.Errorf("unknown token: %v, want ErrTokenNotFound", err)
	}
}

func TestTouchTokenThrottle(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	nt, _ := tokenFor(t, "local", "read", "edit", 0)
	id := mustCreateToken(t, st, nt, 1)
	lastUsed := func() int64 {
		t.Helper()
		list, err := st.Tokens(ctx, testRoomID)
		if err != nil || len(list) != 1 {
			t.Fatalf("Tokens = %+v, %v", list, err)
		}
		return list[0].LastUsedAt
	}
	steps := []struct {
		now, want int64
	}{
		{1000, 1000},   // first use sets it
		{30000, 1000},  // within a minute: no write
		{61000, 61000}, // exactly 60 s later: written
		{61001, 61000},
		{121001, 121001},
	}
	for _, s := range steps {
		if err := st.TouchToken(ctx, testRoomID, id, s.now); err != nil {
			t.Fatal(err)
		}
		if got := lastUsed(); got != s.want {
			t.Errorf("after touch at %d: lastUsedAt = %d, want %d", s.now, got, s.want)
		}
	}
	// A revoked token is not touched.
	nt2, _ := tokenFor(t, "local", "read", "edit", 0)
	id2 := mustCreateToken(t, st, nt2, 2)
	if err := st.RevokeToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), id2, 3); err != nil {
		t.Fatal(err)
	}
	if err := st.TouchToken(ctx, testRoomID, id2, 500000); err != nil {
		t.Fatal(err)
	}
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	var n int
	if err := r.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM credentials WHERE token_id = ? AND last_used_at IS NOT NULL`, id2).Scan(&n); err != nil || n != 0 {
		t.Errorf("revoked token touched: %d rows, %v", n, err)
	}
}

func TestWebConnectorState(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	state := func() (bool, int64) {
		t.Helper()
		m, err := st.Room(ctx, testRoomID)
		if err != nil {
			t.Fatal(err)
		}
		return m.WebConnectorActive, m.WebConnectorSince
	}
	if a, s := state(); a || s != 0 {
		t.Errorf("never: %v %d", a, s)
	}
	local, _ := tokenFor(t, "local", "edit", "edit", 0)
	mustCreateToken(t, st, local, 50)
	if a, s := state(); a || s != 0 {
		t.Errorf("local token only: %v %d, want false 0", a, s)
	}
	w1, _ := tokenFor(t, "web", "read", "owner", 0)
	w2, _ := tokenFor(t, "web", "edit", "owner", 0)
	id1 := mustCreateToken(t, st, w1, 100)
	if a, s := state(); !a || s != 100 {
		t.Errorf("web token at 100: %v %d", a, s)
	}
	id2 := mustCreateToken(t, st, w2, 200)
	if a, s := state(); !a || s != 100 {
		t.Errorf("second web token at 200: %v %d, want true 100", a, s)
	}
	for _, id := range []string{id1, id2} {
		if err := st.RevokeToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), id, 300); err != nil {
			t.Fatal(err)
		}
	}
	if a, s := state(); a || s != 100 {
		t.Errorf("after revoking both: %v %d, want false 100", a, s)
	}
}

func TestRoomLinkVersionsIgnoreTokens(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	createTestRoomVersion(t, st, testRoomID, 1)
	read, _ := tokenFor(t, "local", "read", "edit", 1)
	edit, _ := tokenFor(t, "local", "edit", "owner", 0)
	mustCreateToken(t, st, read, 1)
	mustCreateToken(t, st, edit, 2)
	m, err := st.Room(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	if m.LinkVersions != (LinkVersions{View: 1, Edit: 1}) {
		t.Errorf("LinkVersions = %+v, want {1 1}", m.LinkVersions)
	}
}

// TestWritesNeedCurrentCredential: a credential that was authenticated and then replaced or
// revoked changes nothing any more, whichever write it calls.
func TestWritesNeedCurrentCredential(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	hashes := createTestRoom(t, st, testRoomID)
	keep, _ := tokenFor(t, "local", "read", "edit", 0)
	keepID := mustCreateToken(t, st, keep, 1)
	tok, tokHash := tokenFor(t, "local", "edit", "edit", 0)
	tokID := mustCreateToken(t, st, tok, 1)
	owner := linkCred(st, testRoomID, RoleOwner)
	const eventID = "EEEEEEEEEEEEEEEEEEEEEA"
	if _, _, _, err := st.AppendEvent(ctx, testRoomID, eventID, owner, "b", 1); err != nil {
		t.Fatal(err)
	}

	stale := map[string]Credential{"no hash": {ID: "link:owner", Role: RoleOwner}, "unknown id": {ID: "link:x", hash: hashes[RoleOwner]}}
	var err error
	if stale["replaced link"], err = st.Authenticate(ctx, testRoomID, hashes[RoleEdit]); err != nil {
		t.Fatal(err)
	}
	if stale["revoked token"], err = st.Authenticate(ctx, testRoomID, tokHash); err != nil {
		t.Fatal(err)
	}
	if err := st.ReplaceLink(ctx, testRoomID, owner, RoleEdit, newHash(t), 1); err != nil {
		t.Fatal(err)
	}
	if err := st.RevokeToken(ctx, testRoomID, owner, tokID, 2); err != nil {
		t.Fatal(err)
	}

	for name, by := range stale {
		nt, _ := tokenFor(t, "local", "edit", "edit", 0)
		_, createErr := st.CreateToken(ctx, testRoomID, by, nt, 20, 3)
		_, _, _, appendErr := st.AppendEvent(ctx, testRoomID, "FFFFFFFFFFFFFFFFFFFFFA", by, "b", 3)
		_, _, _, retryErr := st.AppendEvent(ctx, testRoomID, eventID, by, "b", 3)
		_, _, _, byIDErr := st.EventByID(ctx, testRoomID, by, eventID, 1)
		_, snapshotErr := st.PutSnapshot(ctx, testRoomID, by, 1, "s", 1, 3)
		for call, err := range map[string]error{
			"CreateToken": createErr, "AppendEvent": appendErr, "AppendEvent again": retryErr, "EventByID": byIDErr,
			"PutSnapshot": snapshotErr,
			"RevokeToken": st.RevokeToken(ctx, testRoomID, by, keepID, 3),
			"ReplaceLink": st.ReplaceLink(ctx, testRoomID, by, RoleView, newHash(t), 1),
		} {
			if !errors.Is(err, ErrUnauthorized) {
				t.Errorf("%s with %s: %v, want ErrUnauthorized", call, name, err)
			}
		}
	}
	m, err := st.Room(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	list, err := st.Tokens(ctx, testRoomID)
	if err != nil || len(list) != 1 || list[0].ID != keepID || m.LastSeq != 1 || m.LinkVersions.View != 0 {
		t.Errorf("room changed: tokens %+v, lastSeq %d, link versions %+v, err %v", list, m.LastSeq, m.LinkVersions, err)
	}
}

// TestTokenChurnStaysSmall: creating and revoking tokens again and again keeps the room small, the
// names of revoked tokens are gone, and the hash of a recent one is still refused.
func TestTokenChurnStaysSmall(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	owner := linkCred(st, testRoomID, RoleOwner)
	first, firstHash := tokenFor(t, "local", "edit", "edit", 0)
	mustCreateToken(t, st, first, 1) // stays active
	used := func() int64 {
		return checkedRoomSize(t, st) - sumFiles(t, filepath.Join(st.dataDir, "rooms"), testRoomID+".db-wal")
	}
	before := used()
	var last NewToken
	for i := 0; i < revokedKept+100; i++ {
		last, _ = tokenFor(t, "local", "edit", "edit", 0)
		last.NameBlob = strings.Repeat("n", 1024)
		id, err := st.CreateToken(ctx, testRoomID, owner, last, 20, 2)
		if err != nil {
			t.Fatalf("token %d: %v", i, err)
		}
		if err := st.RevokeToken(ctx, testRoomID, owner, id, 3); err != nil {
			t.Fatalf("revoke %d: %v", i, err)
		}
	}
	if grown := used() - before; grown > 200<<10 {
		t.Errorf("the room grew by %d bytes, want at most 200 KiB", grown)
	}
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	var rows, named int
	if err := r.db.QueryRowContext(ctx, `SELECT COUNT(*), COUNT(name_blob) FROM credentials WHERE revoked > 0`).Scan(&rows, &named); err != nil {
		t.Fatal(err)
	}
	if rows != revokedKept || named != 0 {
		t.Errorf("revoked rows = %d, of them with a name %d; want %d and 0", rows, named, revokedKept)
	}
	if _, err := st.CreateToken(ctx, testRoomID, owner, last, 20, 4); !errors.Is(err, ErrConflict) {
		t.Errorf("hash of the last revoked token: %v, want ErrConflict", err)
	}
	if _, err := st.Authenticate(ctx, testRoomID, firstHash); err != nil {
		t.Errorf("the active token: %v", err)
	}
}

// TestRevokedHashOfOldToken: the server keeps the hashes of the last revoked tokens, not of the last
// created ones. A token older than revokedKept revoked ones is refused after its own revocation, also
// when the others were revoked by a version that stored revoked = 1 for all of them.
func TestRevokedHashOfOldToken(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		t.Run(fmt.Sprintf("legacy=%v", legacy), func(t *testing.T) {
			ctx := t.Context()
			st := newTestStore(t)
			createTestRoom(t, st, testRoomID)
			owner := linkCred(st, testRoomID, RoleOwner)
			revoke := func(id string) {
				t.Helper()
				if err := st.RevokeToken(ctx, testRoomID, owner, id, 3); err != nil {
					t.Fatal(err)
				}
			}
			churn := func(n int) {
				t.Helper()
				for i := 0; i < n; i++ {
					nt, _ := tokenFor(t, "local", "edit", "edit", 0)
					revoke(mustCreateToken(t, st, nt, 2))
				}
			}
			old, _ := tokenFor(t, "local", "edit", "edit", 0)
			oldID := mustCreateToken(t, st, old, 1)
			churn(revokedKept)
			if legacy {
				r, err := st.acquire(ctx, testRoomID)
				if err != nil {
					t.Fatal(err)
				}
				_, err = r.db.ExecContext(ctx, `UPDATE credentials SET revoked = 1 WHERE revoked > 0`)
				st.release(r)
				if err != nil {
					t.Fatal(err)
				}
			}
			revoke(oldID)
			churn(revokedKept - 1)
			if _, err := st.CreateToken(ctx, testRoomID, owner, old, 20, 4); !errors.Is(err, ErrConflict) {
				t.Errorf("hash with %d revocations after its own: %v, want ErrConflict", revokedKept-1, err)
			}
			churn(1)
			if _, err := st.CreateToken(ctx, testRoomID, owner, old, 20, 4); err != nil {
				t.Errorf("hash with %d revocations after its own: %v, want nil", revokedKept, err)
			}
		})
	}
}

// TestCreateTokenRoomFull: a new token needs space in the room like an event; revoking always works.
func TestCreateTokenRoomFull(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	owner := linkCred(st, testRoomID, RoleOwner)
	nt, _ := tokenFor(t, "local", "edit", "edit", 0)
	id := mustCreateToken(t, st, nt, 1)
	st.SetLimits(1)
	next, _ := tokenFor(t, "local", "edit", "edit", 0)
	if _, err := st.CreateToken(ctx, testRoomID, owner, next, 20, 2); !errors.Is(err, ErrRoomFull) {
		t.Errorf("token in a full room: %v, want ErrRoomFull", err)
	}
	if err := st.RevokeToken(ctx, testRoomID, owner, id, 3); err != nil {
		t.Errorf("revoke in a full room: %v", err)
	}
}

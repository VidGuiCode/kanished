package store

import (
	"context"
	"errors"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// newHash returns a fresh secret hash.
func newHash(t *testing.T) string {
	t.Helper()
	s, err := crypto.NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	return crypto.HashSecret(s)
}

func TestReplaceLink(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID) // link version 0

	// A room created before link versions (v0) gets a derivable link by its first reset.
	hash := newHash(t)
	if err := st.ReplaceLink(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), RoleEdit, hash, 1); err != nil {
		t.Fatalf("ReplaceLink(edit, v1): %v", err)
	}
	if _, err := st.Authenticate(ctx, testRoomID, hash); err != nil {
		t.Errorf("Authenticate with the new hash: %v", err)
	}
	m, err := st.Room(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	if m.LinkVersions.Edit != 1 {
		t.Errorf("linkVersions.edit = %d, want 1", m.LinkVersions.Edit)
	}
	if m.LinkVersions.View != 0 {
		t.Errorf("linkVersions.view = %d, want 0 (only the edit link was reset)", m.LinkVersions.View)
	}

	// The next reset must claim exactly the stored version + 1.
	if err := st.ReplaceLink(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), RoleEdit, newHash(t), 3); !errors.Is(err, ErrConflict) {
		t.Errorf("ReplaceLink(version 3) = %v, want ErrConflict", err)
	}
	if err := st.ReplaceLink(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), RoleEdit, newHash(t), 1); !errors.Is(err, ErrConflict) {
		t.Errorf("ReplaceLink(version 1 again) = %v, want ErrConflict", err)
	}
	// Another owner page derives the same secret for version 1: its reset changes nothing and says so.
	if err := st.ReplaceLink(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), RoleEdit, hash, 1); !errors.Is(err, ErrConflict) {
		t.Errorf("ReplaceLink(the same reset from another page) = %v, want ErrConflict", err)
	}
	if m, err := st.Room(ctx, testRoomID); err != nil || m.LinkVersions.Edit != 1 {
		t.Errorf("after the refused reset: version %d, %v; want 1", m.LinkVersions.Edit, err)
	}
	second := newHash(t)
	if err := st.ReplaceLink(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), RoleEdit, second, 2); err != nil {
		t.Fatalf("ReplaceLink(edit, v2): %v", err)
	}
	if _, err := st.Authenticate(ctx, testRoomID, hash); !errors.Is(err, ErrUnauthorized) {
		t.Errorf("old hash after the reset = %v, want ErrUnauthorized", err)
	}
	if _, err := st.Authenticate(ctx, testRoomID, second); err != nil {
		t.Errorf("new hash: %v", err)
	}

	// A hash another credential uses is refused (the roles must stay unambiguous).
	ownerHash := createTestRoomHash(t, st)
	if err := st.ReplaceLink(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), RoleView, ownerHash, 1); !errors.Is(err, ErrConflict) {
		t.Errorf("ReplaceLink with a taken hash = %v, want ErrConflict", err)
	}
}

// createTestRoomHash returns the owner hash of the room created by createTestRoom.
func createTestRoomHash(t *testing.T, st *Store) string {
	t.Helper()
	r, err := st.acquire(context.Background(), testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	var h string
	if err := r.db.QueryRow(`SELECT hash FROM credentials WHERE role = 'owner'`).Scan(&h); err != nil {
		t.Fatal(err)
	}
	return h
}

func TestReplaceLinkErrors(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)

	bad := []struct {
		name    string
		room    string
		role    Role
		hash    string
		version int
	}{
		{"the owner link", testRoomID, RoleOwner, newHash(t), 1},
		{"an unknown role", testRoomID, Role("x"), newHash(t), 1},
		{"a short hash", testRoomID, RoleView, "abc", 1},
		{"an upper-case hash", testRoomID, RoleView, "ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789", 1},
		{"a non-hex hash", testRoomID, RoleView, "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", 1},
		{"version 0", testRoomID, RoleView, newHash(t), 0},
		{"a negative version", testRoomID, RoleView, newHash(t), -1},
	}
	for _, c := range bad {
		if err := st.ReplaceLink(ctx, c.room, linkCred(st, c.room, RoleOwner), c.role, c.hash, c.version); !errors.Is(err, ErrBadInput) {
			t.Errorf("ReplaceLink(%s) = %v, want ErrBadInput", c.name, err)
		}
	}
	if err := st.ReplaceLink(ctx, "AQIDBAUGBwgJCgsMDQ4PEA", linkCred(st, "AQIDBAUGBwgJCgsMDQ4PEA", RoleOwner), RoleView, newHash(t), 1); !errors.Is(err, ErrRoomNotFound) {
		t.Errorf("ReplaceLink on an unknown room = %v, want ErrRoomNotFound", err)
	}
	// Nothing changed.
	m, err := st.Room(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	if m.LinkVersions != (LinkVersions{}) {
		t.Errorf("linkVersions = %+v, want zero after the refused calls", m.LinkVersions)
	}
}

// TestReplaceLinkKeepsTokenCredentials proves that a reset touches the link credential only. A
// token credential (P3-01) carries the same role as the link it belongs to and differs only in its
// actor id, so its row must keep its hash and version while the link row is reset as before.
func TestReplaceLinkKeepsTokenCredentials(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	hashes := createTestRoom(t, st, testRoomID)

	// A local token of the edit role, as P3-01 stores it: same role, actor id token:<tokenId>.
	const tokenID = "abcdefghijk"
	tokenHash := newHash(t)
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	if _, err := r.db.ExecContext(ctx,
		`INSERT INTO credentials (id, hash, role, token_id, kind, rights, burn, created_at)
		 VALUES (?, ?, 'edit', ?, 'local', 'edit', 0, 1795770000000)`,
		"token:"+tokenID, tokenHash, tokenID); err != nil {
		t.Fatal(err)
	}

	editHash := newHash(t)
	if err := st.ReplaceLink(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), RoleEdit, editHash, 1); err != nil {
		t.Fatalf("ReplaceLink(edit, v1) with a token credential: %v", err)
	}

	// The token row survived the reset unchanged.
	var gotHash, gotRole string
	var gotVersion int
	if err := r.db.QueryRowContext(ctx,
		`SELECT hash, role, link_version FROM credentials WHERE id = ?`, "token:"+tokenID).
		Scan(&gotHash, &gotRole, &gotVersion); err != nil {
		t.Fatalf("read the token row: %v", err)
	}
	if gotHash != tokenHash || gotRole != "edit" || gotVersion != 0 {
		t.Errorf("token row after the reset = hash %q role %q version %d, want hash %q role %q version 0",
			gotHash, gotRole, gotVersion, tokenHash, "edit")
	}
	// The link row is reset as before: the new hash, version 1, and the old secret is gone.
	var linkHash string
	var linkVersion int
	if err := r.db.QueryRowContext(ctx,
		`SELECT hash, link_version FROM credentials WHERE id = 'link:edit'`).Scan(&linkHash, &linkVersion); err != nil {
		t.Fatalf("read the edit link row: %v", err)
	}
	if linkHash != editHash || linkVersion != 1 {
		t.Errorf("edit link row after the reset = hash %q version %d, want the new hash and version 1",
			linkHash, linkVersion)
	}
	// Room reports the link versions for the owner: the token row's link_version 0 must not
	// overwrite the reset link's version 1.
	m, err := st.Room(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	if m.LinkVersions != (LinkVersions{Edit: 1}) {
		t.Errorf("Room linkVersions = %+v, want view 0 and edit 1", m.LinkVersions)
	}
	if cred, err := st.Authenticate(ctx, testRoomID, editHash); err != nil || cred.ID != "link:edit" || cred.Role != RoleEdit {
		t.Errorf("Authenticate with the new edit hash = %+v, %v, want the edit link", cred, err)
	}
	if _, err := st.Authenticate(ctx, testRoomID, hashes[RoleEdit]); !errors.Is(err, ErrUnauthorized) {
		t.Errorf("Authenticate with the old edit hash = %v, want ErrUnauthorized", err)
	}
}

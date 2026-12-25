package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

// ReplaceLink swaps the secret hash of the view or edit link and stores its new link version, in
// one transaction (PROTOCOL.md §2, §6.1). by is the caller's credential; no longer valid →
// ErrUnauthorized. The browser derives the next secret from the owner
// secret, so only its hash arrives here. version must be exactly the stored version + 1: two owner
// devices resetting at the same time then fail cleanly instead of overwriting silently. The stored
// version with the stored hash is refused as well: every owner page derives the same secret for a
// version, so a reset from a page that still has the version before it looks like a repeat, and a
// success would hide that nothing was reset. A hash that
// another credential of the room already uses is refused too (ErrConflict). The owner link cannot
// be reset (ErrBadInput); an unknown room is ErrRoomNotFound; a full disk is ErrStorageFull, and the
// old link stays valid. Only the link credential is read and written: the API tokens of P3-01 carry
// the same role as the link they belong to, and their rows keep their hash and version.
func (st *Store) ReplaceLink(ctx context.Context, roomID string, by Credential, role Role, secretHash string, version int) (err error) {
	defer func() { err = mapDiskFull(err) }()
	if (role != RoleView && role != RoleEdit) || !validHash(secretHash) || version < 1 {
		return ErrBadInput
	}
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return err
	}
	defer st.release(r)

	r.mu.Lock()
	defer r.mu.Unlock()

	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if err := st.checkCredential(ctx, tx, by, RoleOwner); err != nil {
		return err
	}

	// A credential's id is its envelope actor (PROTOCOL.md §4.1), so the link is selected by that
	// id: P3-01's token rows share the role view or edit, and selecting by role alone would read
	// their version and update their hash too (the UNIQUE hash then turns a reset into a 500).
	linkID := linkActors[role]
	var storedVersion int
	err = tx.QueryRowContext(ctx,
		`SELECT link_version FROM credentials WHERE id = ? AND revoked = 0`, linkID).Scan(&storedVersion)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrUnauthorized
	}
	if err != nil {
		return fmt.Errorf("read link version: %w", err)
	}
	if version != storedVersion+1 {
		return ErrConflict
	}
	// The same hash on two credentials would make the roles ambiguous (PROTOCOL.md §2).
	var taken int
	if err := tx.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM credentials WHERE hash = ?`, secretHash).Scan(&taken); err != nil {
		return fmt.Errorf("read secret hash: %w", err)
	}
	if taken != 0 {
		return ErrConflict
	}
	res, err := tx.ExecContext(ctx,
		`UPDATE credentials SET hash = ?, link_version = ? WHERE id = ? AND revoked = 0`,
		secretHash, version, linkID)
	if err != nil {
		return fmt.Errorf("replace link: %w", err)
	}
	if n, err := res.RowsAffected(); err != nil {
		return fmt.Errorf("replace link rows: %w", err)
	} else if n != 1 {
		return ErrUnauthorized
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	st.refreshSize(ctx, r, roomID)
	return nil
}

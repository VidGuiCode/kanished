package store

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"errors"
	"fmt"
)

// Authenticate finds the active credential whose hash equals secretHash (PROTOCOL.md §2,
// §6.2). secretHash must be 64 lowercase hex. All rows are read and compared in constant time
// without stopping at the first match; a SELECT by hash would leak the value through index
// timing. No match → ErrUnauthorized.
func (st *Store) Authenticate(ctx context.Context, roomID, secretHash string) (Credential, error) {
	if !validHash(secretHash) {
		return Credential{}, ErrUnauthorized
	}
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return Credential{}, err
	}
	defer st.release(r)

	rows, err := r.db.QueryContext(ctx,
		`SELECT id, hash, role, link_version, token_id, kind, rights, burn FROM credentials WHERE `+activeCredential,
		st.webTokensEndedAt())
	if err != nil {
		return Credential{}, fmt.Errorf("read credentials: %w", err)
	}
	defer func() { _ = rows.Close() }()

	found := false
	var cred Credential
	for rows.Next() {
		var id, hash, role string
		var linkVersion, burn int
		var tokenID, kind, rights sql.NullString
		if err := rows.Scan(&id, &hash, &role, &linkVersion, &tokenID, &kind, &rights, &burn); err != nil {
			return Credential{}, fmt.Errorf("scan credential: %w", err)
		}
		if subtle.ConstantTimeCompare([]byte(hash), []byte(secretHash)) == 1 {
			cred = Credential{
				ID:          id,
				Role:        Role(role),
				TokenID:     tokenID.String,
				Rights:      rights.String,
				Burn:        burn == 1,
				Kind:        kind.String,
				LinkVersion: linkVersion,
				hash:        hash,
			}
			found = true
		}
	}
	if err := rows.Err(); err != nil {
		return Credential{}, fmt.Errorf("iterate credentials: %w", err)
	}
	if !found {
		return Credential{}, ErrUnauthorized
	}
	return cred, nil
}

// checkCredential reports whether by, as Authenticate returned it, is still valid: its row exists,
// is active and holds the same hash. Every method that changes a room for a caller runs it
// first, inside its own transaction, so a link reset or a token revocation that was committed
// before always wins over a request that started earlier. No longer valid → ErrUnauthorized. The
// stored role counts, not the one in by: when it does not allow need (any more) → ErrForbidden.
func (st *Store) checkCredential(ctx context.Context, tx *sql.Tx, by Credential, need Role) error {
	var hash, role string
	err := tx.QueryRowContext(ctx, `SELECT hash, role FROM credentials WHERE id = ? AND `+activeCredential,
		by.ID, st.webTokensEndedAt()).Scan(&hash, &role)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrUnauthorized
	}
	if err != nil {
		return fmt.Errorf("check credential: %w", err)
	}
	if subtle.ConstantTimeCompare([]byte(hash), []byte(by.hash)) != 1 {
		return ErrUnauthorized
	}
	if !Role(role).Allows(need) {
		return ErrForbidden
	}
	return nil
}

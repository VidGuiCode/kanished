package store

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"fmt"
)

// Authenticate finds the non-revoked credential whose hash equals secretHash (PROTOCOL.md §2,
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
		`SELECT id, hash, role, link_version, token_id, kind, rights, burn FROM credentials WHERE revoked = 0`)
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

package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// API tokens are rows of the credentials table (PROTOCOL.md §6.1, §9): id "token:<tokenId>",
// hash = secretHash, role view (rights read) or edit (rights edit), link_version 0, kind, rights,
// burn always 0 (tokens have no burn right, OQ-10), name_blob, created_at, last_used_at, revoked,
// and the creating link's role and link version (OQ-19). revoked is 0 for an active token; for a
// revoked one it is its place in the order of revocations (1, 2, 3 …). Rows that an older
// version revoked all have 1, the oldest place. A web token whose 90 days are over keeps 0 until the
// next token is created while the clock is not in doubt; activeCredential treats it as revoked before that.

// TokenMeta is one API token row as the API lists it. It never holds the secret hash.
type TokenMeta struct {
	ID                   string // tokenId
	Kind                 string // "local" | "web"
	Rights               string // "read" | "edit"
	NameBlob             string
	CreatedAt            int64
	LastUsedAt           int64  // 0 = never
	CreatedByRole        string // "edit" | "owner"
	CreatedByLinkVersion int    // link_version of the creating link
}

// NewToken is the input of CreateToken.
type NewToken struct {
	SecretHash, Kind, Rights, NameBlob string
	CreatedByRole                      string // role of the creating credential
	CreatedByLinkVersion               int    // its link_version
}

var (
	// ErrTokenNotFound is returned by RevokeToken and SetTokenRights for an unknown, revoked or ended
	// token.
	ErrTokenNotFound = errors.New("token not found")
	// ErrTokenKind is returned by SetTokenRights for a token that is no web token.
	ErrTokenKind = errors.New("not a web token")
	// ErrTokenLimit is returned by CreateToken when the room holds maxTokens active tokens.
	ErrTokenLimit = errors.New("token limit reached")
)

// tokenRoles maps a token's rights to the role stored on its row.
var tokenRoles = map[string]Role{"read": RoleView, "edit": RoleEdit}

// revokedKept is how many revoked token rows a room keeps, the last revoked ones: their hashes stay
// refused, and creating and revoking tokens cannot grow the room or slow Authenticate down without
// end (PROTOCOL.md §6.1).
const revokedKept = 200

// tokenRowBytes is what a token row takes beside its name blob, indexes included, rounded up.
const tokenRowBytes = 512

// touchTokenEvery is the shortest time between two last_used_at writes of one token.
const touchTokenEvery = 60_000

// validToken reports whether t has a valid hash, kind, rights, name blob and creator role.
func validToken(t NewToken) bool {
	if !validHash(t.SecretHash) || (t.Kind != "local" && t.Kind != "web") || tokenRoles[t.Rights] == "" {
		return false
	}
	if t.NameBlob == "" || (t.CreatedByRole != string(RoleEdit) && t.CreatedByRole != string(RoleOwner)) {
		return false
	}
	return true
}

// tokenBytes is the room size a new token needs.
func tokenBytes(t NewToken) int64 { return int64(len(t.NameBlob)) + tokenRowBytes }

// newTokenID returns 8 random bytes in base64url (11 characters).
func newTokenID() (string, error) {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("token id: %w", err)
	}
	return crypto.B64U(b), nil
}

// CreateToken stores a new API token in one transaction and returns its id. by is the credential of
// the link that creates it: the edit or the owner link, for a web token the owner link. It counts the
// active tokens first: maxTokens or more → ErrTokenLimit; a room at its size limit → ErrRoomFull. A
// web token also sets the room's web_connector_since when it is not set yet (the first web token;
// never cleared, OQ-09). A hash already used by any credential, also a revoked one the room still
// keeps → ErrConflict. A full disk → ErrStorageFull.
func (st *Store) CreateToken(ctx context.Context, roomID string, by Credential, t NewToken, maxTokens int, now int64) (tokenID string, err error) {
	defer func() { err = mapDiskFull(err) }()
	if !validToken(t) {
		return "", ErrBadInput
	}
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return "", err
	}
	defer st.release(r)
	r.mu.Lock()
	defer r.mu.Unlock()
	st.reclaimWAL(ctx, r, roomID, tokenBytes(t))

	for attempt := 0; ; attempt++ {
		tokenID, err = st.insertToken(ctx, r, roomID, by, t, maxTokens, now)
		if errors.Is(err, errTokenIDTaken) && attempt == 0 {
			continue // a random id clash: one more try with a fresh id
		}
		if err == nil {
			r.noteActivity(now)
			st.refreshSize(ctx, r, roomID)
		}
		return tokenID, err
	}
}

// errTokenIDTaken is the internal "id already exists" result of insertToken.
var errTokenIDTaken = errors.New("token id taken")

// insertToken runs one CreateToken transaction with a fresh id. The caller holds r.mu.
func (st *Store) insertToken(ctx context.Context, r *roomDB, roomID string, by Credential, t NewToken, maxTokens int, now int64) (string, error) {
	id, err := newTokenID()
	if err != nil {
		return "", err
	}
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return "", fmt.Errorf("begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	need := RoleEdit
	if t.Kind == "web" {
		need = RoleOwner
	}
	if err := st.checkCredential(ctx, tx, by, need); err != nil {
		return "", err
	}
	if !st.doubt.Load() {
		if err := st.revokeEnded(ctx, tx); err != nil {
			return "", err
		}
	}
	var active int
	if err := tx.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM credentials WHERE token_id IS NOT NULL AND `+activeCredential, st.webTokensEndedAt()).Scan(&active); err != nil {
		return "", fmt.Errorf("count tokens: %w", err)
	}
	if active >= maxTokens {
		return "", ErrTokenLimit
	}
	if err := st.checkRoomSize(ctx, r, roomID, tx, tokenBytes(t)); err != nil {
		return "", err
	}
	_, err = tx.ExecContext(ctx,
		`INSERT INTO credentials (id, hash, role, link_version, token_id, kind, rights, burn, name_blob, created_at,
		  last_used_at, revoked, created_by_role, created_by_link_version)
		 VALUES (?, ?, ?, 0, ?, ?, ?, 0, ?, ?, NULL, 0, ?, ?)`,
		"token:"+id, t.SecretHash, string(tokenRoles[t.Rights]), id, t.Kind, t.Rights, t.NameBlob, now,
		t.CreatedByRole, t.CreatedByLinkVersion)
	if err != nil {
		// The messages name the column, never the value.
		switch {
		case strings.Contains(err.Error(), "credentials.hash"):
			return "", ErrConflict
		case strings.Contains(err.Error(), "credentials.id"), strings.Contains(err.Error(), "credentials.token_id"):
			return "", errTokenIDTaken
		}
		return "", fmt.Errorf("insert token: %w", err)
	}
	if t.Kind == "web" {
		if _, err := tx.ExecContext(ctx,
			`UPDATE room SET web_connector_since = ? WHERE id = 1 AND web_connector_since IS NULL`, now); err != nil {
			return "", fmt.Errorf("set web_connector_since: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return "", fmt.Errorf("commit: %w", err)
	}
	return id, nil
}

// revokeEnded marks the web tokens whose 90 days are over as revoked, so that their names go and
// their rows do not add up.
func (st *Store) revokeEnded(ctx context.Context, tx *sql.Tx) error {
	res, err := tx.ExecContext(ctx,
		`UPDATE credentials SET revoked = 1 + (SELECT MAX(revoked) FROM credentials) WHERE revoked = 0 AND NOT `+activeCredential,
		st.webTokensEndedAt())
	if err != nil {
		return fmt.Errorf("revoke ended web tokens: %w", err)
	}
	if n, err := res.RowsAffected(); err != nil {
		return fmt.Errorf("revoke ended web tokens: %w", err)
	} else if n == 0 {
		return nil
	}
	return trimRevoked(ctx, tx)
}

// Tokens lists the room's active tokens ordered by created_at, then token id. No
// token → an empty, non-nil slice.
func (st *Store) Tokens(ctx context.Context, roomID string) ([]TokenMeta, error) {
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return nil, err
	}
	defer st.release(r)
	rows, err := r.db.QueryContext(ctx,
		`SELECT token_id, kind, rights, name_blob, created_at, last_used_at, created_by_role, created_by_link_version
		 FROM credentials WHERE token_id IS NOT NULL AND `+activeCredential+` ORDER BY created_at, token_id`,
		st.webTokensEndedAt())
	if err != nil {
		return nil, fmt.Errorf("read tokens: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := []TokenMeta{}
	for rows.Next() {
		var m TokenMeta
		var lastUsed, byLinkVersion sql.NullInt64
		var byRole sql.NullString
		if err := rows.Scan(&m.ID, &m.Kind, &m.Rights, &m.NameBlob, &m.CreatedAt, &lastUsed, &byRole, &byLinkVersion); err != nil {
			return nil, fmt.Errorf("scan token: %w", err)
		}
		m.LastUsedAt = lastUsed.Int64
		m.CreatedByRole = byRole.String
		m.CreatedByLinkVersion = int(byLinkVersion.Int64)
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate tokens: %w", err)
	}
	return out, nil
}

// RevokeToken marks the token revoked and clears its name. The row stays, so the hash is refused
// for a new token, until revokedKept other tokens were revoked after it. web_connector_since is not changed
// (OQ-09). by is the caller's credential, the edit or the owner link. An unknown, revoked or ended
// token → ErrTokenNotFound.
func (st *Store) RevokeToken(ctx context.Context, roomID string, by Credential, tokenID string, now int64) (err error) {
	defer func() { err = mapDiskFull(err) }()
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
	if err := st.checkCredential(ctx, tx, by, RoleEdit); err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx,
		`UPDATE credentials SET revoked = 1 + (SELECT MAX(revoked) FROM credentials) WHERE token_id = ? AND `+activeCredential,
		tokenID, st.webTokensEndedAt())
	if err != nil {
		return fmt.Errorf("revoke token: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("revoke token: %w", err)
	}
	if n == 0 {
		return ErrTokenNotFound
	}
	if err := trimRevoked(ctx, tx); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	r.noteActivity(now)
	st.refreshSize(ctx, r, roomID)
	return nil
}

// SetTokenRights changes the rights of a web token, and with them its role, in one transaction; they
// count from the token's next request, also for one that is already on its way. by is the caller's
// credential, the owner link. Rights other than read and edit → ErrBadInput; an unknown, revoked or
// ended token → ErrTokenNotFound; a local token → ErrTokenKind.
func (st *Store) SetTokenRights(ctx context.Context, roomID string, by Credential, tokenID, rights string, now int64) (err error) {
	defer func() { err = mapDiskFull(err) }()
	role, ok := tokenRoles[rights]
	if !ok {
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
	var kind string
	err = tx.QueryRowContext(ctx, `SELECT kind FROM credentials WHERE token_id = ? AND `+activeCredential,
		tokenID, st.webTokensEndedAt()).Scan(&kind)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrTokenNotFound
	}
	if err != nil {
		return fmt.Errorf("read token: %w", err)
	}
	if kind != "web" {
		return ErrTokenKind
	}
	if _, err := tx.ExecContext(ctx,
		`UPDATE credentials SET rights = ?, role = ? WHERE token_id = ?`, rights, string(role), tokenID); err != nil {
		return fmt.Errorf("set token rights: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	r.noteActivity(now)
	st.refreshSize(ctx, r, roomID)
	return nil
}

// trimRevoked clears the names of all revoked tokens, also of those revoked by an older version,
// and deletes all but the revokedKept last revoked rows.
func trimRevoked(ctx context.Context, tx *sql.Tx) error {
	if _, err := tx.ExecContext(ctx,
		`UPDATE credentials SET name_blob = NULL WHERE token_id IS NOT NULL AND revoked > 0 AND name_blob IS NOT NULL`); err != nil {
		return fmt.Errorf("clear revoked token names: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM credentials WHERE token_id IS NOT NULL AND revoked > 0 AND rowid NOT IN
		 (SELECT rowid FROM credentials WHERE token_id IS NOT NULL AND revoked > 0 ORDER BY revoked DESC, rowid DESC LIMIT ?)`,
		revokedKept); err != nil {
		return fmt.Errorf("delete old revoked tokens: %w", err)
	}
	return nil
}

// TouchToken records that the token was used at now. It writes at most once per minute per token
// (the row is changed only when last_used_at is NULL or at least 60 s older). A revoked or ended
// token is not touched: nothing brings it back.
func (st *Store) TouchToken(ctx context.Context, roomID, tokenID string, now int64) error {
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return err
	}
	defer st.release(r)
	r.mu.Lock()
	defer r.mu.Unlock()
	res, err := r.db.ExecContext(ctx,
		`UPDATE credentials SET last_used_at = ? WHERE token_id = ? AND `+activeCredential+` AND (last_used_at IS NULL OR last_used_at <= ?)`,
		now, tokenID, st.webTokensEndedAt(), now-touchTokenEvery)
	if err != nil {
		return fmt.Errorf("touch token: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		st.refreshSize(ctx, r, roomID)
		return fmt.Errorf("touch token rows: %w", err)
	}
	if n > 0 {
		st.refreshSize(ctx, r, roomID)
	}
	return nil
}

package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// The sign-in of an AI app at its AI connection (PROTOCOL.md §12) is two columns of the connection's row:
// a key and a number. The app holds everything else, so there is no table of tokens to look after, and
// whatever deletes the row ends the sign-in.

// SignIn is the sign-in at an AI connection. The zero value means that nobody is signed in.
type SignIn struct {
	Key  crypto.Key // K, which seals the tokens of the app; without one of them it opens nothing
	Step int64      // the newest step that the app has used
}

// LogValue keeps the value out of every log line.
func (SignIn) LogValue() slog.Value { return slog.StringValue("[redacted]") }

// signInRow reads the two columns.
type signInRow struct {
	key  []byte
	step sql.NullInt64
}

// signIn returns what was read and wipes the bytes it came in.
func (r *signInRow) signIn() (SignIn, error) {
	defer clear(r.key)
	if r.key == nil {
		return SignIn{}, nil
	}
	key, err := crypto.KeyFromBytes(r.key)
	if err != nil {
		return SignIn{}, fmt.Errorf("read sign-in key: %w", err)
	}
	return SignIn{Key: key, Step: r.step.Int64}, nil
}

// SignInReady returns why the file cannot hold a sign-in, or nil.
func (in *Instance) SignInReady() error {
	switch {
	case in.closed.Load():
		return ErrClosed
	case in.old:
		return ErrInstanceOld
	}
	return nil
}

// SignedInConnection returns an AI connection and the sign-in there. When there is no such connection, it
// is expired or nobody is signed in → ErrRecordNotFound. It is no use of the connection: the caller opens
// the token of the app first and then calls NoteSignInUse.
func (in *Instance) SignedInConnection(ctx context.Context, connectionID string, now int64) (rec Record, at SignIn, err error) {
	defer func() { err = mapInstance(err) }()
	if err := in.SignInReady(); err != nil {
		return Record{}, SignIn{}, err
	}
	var row signInRow
	rec, err = in.findConnection(ctx, "connection_id", connectionID, now/dayMillis, `, signin_key, signin_step`, &row.key, &row.step)
	if err != nil {
		return Record{}, SignIn{}, err
	}
	at, err = row.signIn()
	if err == nil && at == (SignIn{}) {
		err = ErrRecordNotFound
	}
	if err != nil {
		return Record{}, SignIn{}, err
	}
	return rec, at, nil
}

// NoteSignInUse notes the day of a call and the step of its access token; rec and at are those of
// SignedInConnection. A sign-in that ended meanwhile is left alone. Day and step never go back, and when
// neither is new nothing is written. A failure is logged and does not fail the call; ok is false then.
func (in *Instance) NoteSignInUse(ctx context.Context, rec Record, at SignIn, step, now int64) (ok bool) {
	today := now / dayMillis
	if step <= at.Step && rec.LastUsedDay >= dayText(sql.NullInt64{Int64: today, Valid: true}) {
		return true
	}
	if _, err := in.db.ExecContext(ctx,
		`UPDATE ai_connections SET last_used_day = MAX(COALESCE(last_used_day, 0), ?), signin_step = MAX(signin_step, ?)
		 WHERE connection_id = ? AND signin_key = ?`, today, step, rec.ConnectionID, at.Key[:]); err != nil {
		in.log.Warn("note the use of an AI connection", "err", err)
		return false
	}
	return true
}

// SignInState is what a change of a sign-in is decided on.
type SignInState struct {
	SignIn
	Wrapped string // the wrapped list key of the connection
	Expired bool   // not used for 90 days, but not deleted yet
}

// LogValue keeps the value out of every log line.
func (SignInState) LogValue() slog.Value { return slog.StringValue("[redacted]") }

// ChangeSignIn stores the sign-in that decide returns, in one transaction with the read; the same one
// again writes nothing. An error of decide changes nothing and is returned as it is. An unknown connection
// → ErrRecordNotFound; an expired one is for decide, because a wrong clock looks the same. It is no use of
// the connection. When a key was replaced or removed, the files hold no copy of it after this.
func (in *Instance) ChangeSignIn(ctx context.Context, connectionID string, now int64, decide func(SignInState) (SignIn, error)) (err error) {
	defer func() { err = mapInstance(err) }()
	if err := in.SignInReady(); err != nil {
		return err
	}
	tx, err := in.begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	life := recordLife[AIConnections]
	var row signInRow
	var day int64
	var at SignInState
	err = tx.QueryRowContext(ctx,
		`SELECT signin_key, signin_step, wrapped, `+life.day+` FROM ai_connections WHERE connection_id = ?`, connectionID).
		Scan(&row.key, &row.step, &at.Wrapped, &day)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrRecordNotFound
	}
	if err != nil {
		return fmt.Errorf("read sign-in: %w", err)
	}
	if at.SignIn, err = row.signIn(); err != nil {
		return err
	}
	defer clear(at.Key[:])
	at.Expired = day <= now/dayMillis-life.keep
	next, err := decide(at)
	defer clear(next.Key[:])
	if err != nil || next == at.SignIn {
		return err
	}
	var key, step any // NULL: nobody is signed in
	if next != (SignIn{}) {
		key, step = next.Key[:], next.Step
	}
	if _, err := tx.ExecContext(ctx, `UPDATE ai_connections SET signin_key = ?, signin_step = ? WHERE connection_id = ?`,
		key, step, connectionID); err != nil {
		return fmt.Errorf("write sign-in: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	if at.SignIn != (SignIn{}) && next.Key != at.Key {
		in.emptyWAL(ctx)
	}
	return nil
}

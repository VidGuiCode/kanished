// Package bridge is the local MCP bridge (`kanished mcp --token`, PROTOCOL.md §9, FR-MCP-03): one
// room over the Kanished HTTP API. It decrypts and encrypts with the room key from the token on
// this machine; the server only ever sees ciphertext (FR-TOKEN-03). It never prints anything and
// never logs the token, the secret, the key, a payload, a blob or any board text.
package bridge

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/mcp"
	"github.com/VidGuiCode/kanished/internal/store"
)

// Options configure a Room. Zero values take the defaults.
type Options struct {
	HTTPClient *http.Client                                     // nil → newHTTPClient; redirects are never followed
	Log        *slog.Logger                                     // nil → discard
	MaxRetries int                                              // 0 → 3
	BaseDelay  time.Duration                                    // 0 → 500 * time.Millisecond
	Sleep      func(ctx context.Context, d time.Duration) error // nil → timer + ctx; tests inject
	Version    string                                           // for the User-Agent; "" → "dev"
}

// Room is one room for the MCP tools: it implements mcp.RoomClient and mcp.EventSource. It has no
// Burn: agents cannot burn a room (OQ-10), and the bridge never sends DELETE /rooms/{id}.
type Room struct {
	api     *API
	key     crypto.Key
	tokenID string
	log     *slog.Logger

	mu      sync.Mutex // guards loader and revoked; Load and the snapshot writer run under it
	loader  *mcp.Loader
	revoked map[string]bool // the members whose token is not active any more, as of the last Load

	metaMu sync.Mutex // guards the fields from the last room info
	limits events.Limits
	rights string

	pageLimit atomic.Int64 // the events page size that fits into one answer (0: not reduced yet)
}

// New checks the token and returns a Room. It makes no network call. Errors are plain sentences
// that never contain the token.
func New(tok crypto.Token, opts Options) (*Room, error) {
	if tok.Kind != "local" {
		return nil, errors.New("tokens that begin with kan_web_ are not used any more; create a local token on the API tokens page")
	}
	base, err := checkURL(tok.URL)
	if err != nil {
		return nil, err
	}
	if opts.HTTPClient == nil {
		opts.HTTPClient = newHTTPClient()
	}
	if opts.Log == nil {
		opts.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if opts.MaxRetries == 0 {
		opts.MaxRetries = 3
	}
	if opts.BaseDelay == 0 {
		opts.BaseDelay = 500 * time.Millisecond
	}
	if opts.Sleep == nil {
		opts.Sleep = sleepCtx
	}
	if opts.Version == "" {
		opts.Version = "dev"
	}
	api := &API{base: base, roomID: tok.RoomID, bearer: crypto.B64U(tok.Secret), client: noRedirects(opts.HTTPClient), opts: opts}
	return &Room{
		api:     api,
		key:     tok.Key,
		tokenID: tok.TokenID,
		log:     opts.Log,
		limits:  events.Limits{MaxCardsPerRoom: events.DefaultMaxCardsPerRoom, MaxColumnsPerBoard: events.DefaultMaxColumnsPerBoard},
	}, nil
}

// checkURL accepts https, or http only for localhost, 127.0.0.1 and ::1, with no path (other
// than "/"), query or fragment. It returns the origin.
func checkURL(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || u.Opaque != "" {
		return "", errors.New("the token's server address is not valid")
	}
	switch u.Scheme {
	case "https":
	case "http":
		switch u.Hostname() {
		case "localhost", "127.0.0.1", "::1":
		default:
			return "", errors.New("the token's server address must use https")
		}
	default:
		return "", errors.New("the token's server address must use https")
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.RawFragment != "" ||
		containsAny(raw, "?#") {
		return "", errors.New("the token's server address is not valid")
	}
	return u.Scheme + "://" + u.Host, nil
}

// containsAny reports whether s holds any byte of chars.
func containsAny(s, chars string) bool {
	for i := 0; i < len(s); i++ {
		for j := 0; j < len(chars); j++ {
			if s[i] == chars[j] {
				return true
			}
		}
	}
	return false
}

// sleepCtx waits d or until ctx ends.
func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// roomPath is the API path of the room plus suffix.
func (r *Room) roomPath(suffix string) string {
	return "/api/v1/rooms/" + r.api.roomID + suffix
}

// roomInfo is the body of GET /api/v1/rooms/{id} (PROTOCOL.md §6.1).
type roomInfo struct {
	RoomID             string `json:"roomId"`
	Role               string `json:"role"`
	CreatedAt          int64  `json:"createdAt"`
	LastActivityAt     int64  `json:"lastActivityAt"`
	InactivityDays     int    `json:"inactivityDays"`
	WebConnectorActive bool   `json:"webConnectorActive"`
	WebConnectorSince  *int64 `json:"webConnectorSince"`
	Limits             struct {
		MaxCardsPerRoom    int `json:"maxCardsPerRoom"`
		MaxColumnsPerBoard int `json:"maxColumnsPerBoard"`
	} `json:"limits"`
	SizeBytes     int64  `json:"sizeBytes"`
	Rights        string `json:"rights"`
	FormatVersion int    `json:"formatVersion"`
	// ActiveTokens are the ids of the room's active tokens; nil from an older server.
	ActiveTokens []string `json:"activeTokens"`
}

// fetchInfo is GET /rooms/{id}: it keeps the limits and the rights and counts as room activity
// (PROTOCOL.md §6 "Room activity": every MCP tool call).
func (r *Room) fetchInfo(ctx context.Context) (roomInfo, error) {
	var info roomInfo
	if err := r.api.do(ctx, http.MethodGet, r.roomPath(""), nil, &info); err != nil {
		return roomInfo{}, err
	}
	r.metaMu.Lock()
	if info.Limits.MaxCardsPerRoom > 0 && info.Limits.MaxColumnsPerBoard > 0 {
		r.limits = events.Limits{MaxCardsPerRoom: info.Limits.MaxCardsPerRoom, MaxColumnsPerBoard: info.Limits.MaxColumnsPerBoard}
	}
	r.rights = info.Rights
	r.metaMu.Unlock()
	return info, nil
}

// Info answers GET /rooms/{id} as store.RoomMeta.
func (r *Room) Info(ctx context.Context) (store.RoomMeta, error) {
	info, err := r.fetchInfo(ctx)
	if err != nil {
		return store.RoomMeta{}, err
	}
	m := store.RoomMeta{
		ID:                 info.RoomID,
		CreatedAt:          info.CreatedAt,
		LastActivityAt:     info.LastActivityAt,
		InactivityDays:     info.InactivityDays,
		SizeBytes:          info.SizeBytes,
		WebConnectorActive: info.WebConnectorActive,
	}
	if info.WebConnectorSince != nil {
		m.WebConnectorSince = *info.WebConnectorSince
	}
	return m, nil
}

// Identity reads the token's rights from the room info: the token string does not carry them.
func (r *Room) Identity(ctx context.Context) (mcp.Identity, error) {
	info, err := r.fetchInfo(ctx)
	if err != nil {
		return mcp.Identity{}, err
	}
	if info.Rights != "read" && info.Rights != "edit" {
		return mcp.Identity{}, mcp.ErrNoRights
	}
	return mcp.Identity{RoomID: r.api.roomID, TokenID: r.tokenID, Rights: info.Rights}, nil
}

// Limits returns the limits of the last room info (the defaults before the first one).
func (r *Room) Limits() events.Limits {
	r.metaMu.Lock()
	defer r.metaMu.Unlock()
	return r.limits
}

// canEdit reports whether the last room info gave the edit right.
func (r *Room) canEdit() bool {
	r.metaMu.Lock()
	defer r.metaMu.Unlock()
	return r.rights == "edit"
}

// Load fetches the room info (limits, rights, room activity) and the events after the last one
// applied, and returns the fresh state. Tools call it at the start of every tool call.
func (r *Room) Load(ctx context.Context) (*events.State, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	info, err := r.fetchInfo(ctx)
	if err != nil {
		return nil, err
	}
	if r.loader == nil {
		r.loader = mcp.NewLoader(r, r.key, r.api.roomID, r.Limits(), r.log)
	}
	st, err := r.loader.Refresh(ctx)
	if err != nil {
		return nil, err
	}
	revoked := mcp.RevokedAgents(st, info.ActiveTokens)
	for id := range revoked {
		if !r.revoked[id] {
			// The board is newer than the room info: this can be an agent that joined in between. So the
			// info is read once more, which happens only once for every agent that was revoked.
			if info, err = r.fetchInfo(ctx); err != nil {
				return nil, err
			}
			revoked = mcp.RevokedAgents(st, info.ActiveTokens)
			break
		}
	}
	r.revoked = revoked
	return st, nil
}

// Revoked returns the member ids of the revoked agents, as of the last Load.
func (r *Room) Revoked() map[string]bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.revoked
}

// Append encrypts p and posts it with a fresh 16-byte event id; a retry sends the same id. When it
// stays open whether the server stored the event, the error is mcp.ErrUnconfirmed. After
// a stored event an edit token writes a snapshot when one is due (P3-11); a failure there is
// logged and never fails the append.
func (r *Room) Append(ctx context.Context, p events.Payload) (int64, error) {
	id, err := crypto.NewID(16)
	if err != nil {
		return 0, fmt.Errorf("event id: %w", err)
	}
	blob, err := events.Encrypt(r.key, r.api.roomID, p)
	if err != nil {
		return 0, fmt.Errorf("encrypt event: %w", err)
	}
	var out struct {
		Seq int64 `json:"seq"`
	}
	if err := r.api.do(ctx, http.MethodPost, r.roomPath("/events"), map[string]string{"id": id, "blob": blob}, &out); err != nil {
		var ue *unsureError
		if errors.As(err, &ue) && !errors.Is(err, mcp.ErrTokenInvalid) && !errors.Is(err, mcp.ErrRoomNotFound) {
			r.log.Warn("the outcome of a write is not known", "error", err)
			return 0, mcp.ErrUnconfirmed
		}
		return 0, err
	}
	if out.Seq < 1 {
		return 0, mcp.ErrUnconfirmed // a 2xx answer that is not the server's
	}
	r.snapshotIfDue(ctx)
	return out.Seq, nil
}

// Applied reports whether the reducer applied the event with that seq. Append refreshed the state for
// the snapshot check, so no request is needed.
func (r *Room) Applied(seq int64) (applied, known bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.loader == nil {
		return false, false
	}
	return r.loader.Applied(seq)
}

// snapshotIfDue runs the P3-11 snapshot writer for an edit token.
func (r *Room) snapshotIfDue(ctx context.Context) {
	if !r.canEdit() {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.loader == nil {
		return
	}
	if _, err := r.loader.SnapshotIfDue(ctx, snapshotSink{r}); err != nil {
		r.log.Warn("snapshot not written", "error", err)
	}
}

// snapshotTimeout is the time of a snapshot upload with all its repeats. The upload runs inside a
// write tool whose change is stored already, so it must not hold the answer for long. A variable
// only so a test can lower it.
var snapshotTimeout = 15 * time.Second

// snapshotSink stores a snapshot with PUT /rooms/{id}/snapshot.
type snapshotSink struct{ r *Room }

// PutSnapshot sends the snapshot; 409 → mcp.ErrSnapshotConflict, 413 → mcp.ErrSnapshotTooLarge, no
// answer within snapshotTimeout → mcp.ErrSnapshotLate.
func (s snapshotSink) PutSnapshot(ctx context.Context, upToSeq int64, blob string) error {
	body := map[string]any{"upToSeq": upToSeq, "blob": blob, "formatVersion": events.FormatVersion}
	limited, cancel := context.WithTimeout(ctx, snapshotTimeout)
	defer cancel()
	err := s.r.api.do(limited, http.MethodPut, s.r.roomPath("/snapshot"), body, nil)
	var ae *mcp.APIError
	if errors.As(err, &ae) {
		switch ae.Status {
		case http.StatusConflict:
			return mcp.ErrSnapshotConflict
		case http.StatusRequestEntityTooLarge:
			return mcp.ErrSnapshotTooLarge
		}
	}
	if err != nil && ctx.Err() == nil && (limited.Err() != nil || isTimeout(err)) {
		return mcp.ErrSnapshotLate
	}
	return err
}

// Snapshot is GET /rooms/{id}/snapshot, with ?before= when before > 0; blob null →
// mcp.ErrNoSnapshot (PROTOCOL.md §6.1).
func (r *Room) Snapshot(ctx context.Context, before int64) (mcp.StoredSnapshot, error) {
	var out struct {
		UpToSeq       int64   `json:"upToSeq"`
		Blob          *string `json:"blob"`
		FormatVersion int     `json:"formatVersion"`
	}
	path := r.roomPath("/snapshot")
	if before > 0 {
		path += "?before=" + strconv.FormatInt(before, 10)
	}
	if err := r.api.do(ctx, http.MethodGet, path, nil, &out); err != nil {
		return mcp.StoredSnapshot{}, err
	}
	if out.Blob == nil {
		return mcp.StoredSnapshot{}, mcp.ErrNoSnapshot
	}
	return mcp.StoredSnapshot{UpToSeq: out.UpToSeq, Blob: *out.Blob, FormatVersion: out.FormatVersion}, nil
}

// FormatVersion asks the server for its format version (PROTOCOL.md §4.6). A server from before the
// field existed runs version 1.
func (r *Room) FormatVersion(ctx context.Context) (int, error) {
	info, err := r.fetchInfo(ctx)
	if err != nil {
		return 0, err
	}
	return max(info.FormatVersion, 1), nil
}

// Events is GET /rooms/{id}/events?after=&limit=. A page over maxResponse is asked again with half
// the limit, which then stays: 1000 events of 64 KiB do not fit into one answer.
func (r *Room) Events(ctx context.Context, after int64, limit int) ([]events.Envelope, int64, error) {
	if n := int(r.pageLimit.Load()); n > 0 {
		limit = min(limit, n)
	}
	for {
		var out struct {
			Events  []events.Envelope `json:"events"`
			LastSeq int64             `json:"lastSeq"`
		}
		q := "?after=" + strconv.FormatInt(after, 10) + "&limit=" + strconv.Itoa(limit)
		err := r.api.do(ctx, http.MethodGet, r.roomPath("/events")+q, nil, &out)
		if errors.Is(err, errPageTooLarge) && limit > 1 {
			limit /= 2
			r.pageLimit.Store(int64(limit))
			continue
		}
		if err != nil {
			return nil, 0, err
		}
		return out.Events, out.LastSeq, nil
	}
}

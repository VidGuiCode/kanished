// Package mcp holds the Kanished MCP tools once, for both transports: the stdio bridge
// (`kanished mcp`, internal/bridge) and the streamable HTTP endpoint `/mcp` (internal/server). The
// tools work on a RoomClient, so they never see HTTP or SQLite (PROTOCOL.md §11).
package mcp

import (
	"context"
	"errors"
	"fmt"

	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/store"
)

// Identity is the API token that calls the tools.
type Identity struct {
	RoomID  string
	TokenID string
	Rights  string // "read" | "edit"
}

// MemberID is the token's board member id, "tok_<tokenId>" (PROTOCOL.md §1).
func (id Identity) MemberID() string { return "tok_" + id.TokenID }

// CanEdit reports Rights == "edit".
func (id Identity) CanEdit() bool { return id.Rights == "edit" }

// RoomClient is one room as the tools see it. The bridge implements it over the HTTP API, `/mcp`
// over the store in memory.
//
// Contract: Load returns a fresh state (snapshot + every event, decrypted) that the caller must
// not modify. Append encrypts and posts one payload and returns its seq; it assigns the event id,
// sets nothing else in p, and is safe to retry (the same event id is sent again). Errors are
// ErrTokenInvalid, ErrRoomNotFound, ErrWrongKey, *APIError, or a wrapped transport error; Append
// returns ErrUnconfirmed when it is not known whether the event was stored. After an Append,
// Applied reports without a request whether the reducer applied the event with that seq (it ignores
// one that a concurrent change made impossible); known is false when the state does not reach it,
// because the read after the write failed. A later Load can change that.
type RoomClient interface {
	Load(ctx context.Context) (*events.State, error)
	Append(ctx context.Context, p events.Payload) (int64, error)
	Applied(seq int64) (applied, known bool)
	Info(ctx context.Context) (store.RoomMeta, error)
	Limits() events.Limits // card and column limits of the room
	// Revoked returns the member ids of the agents whose token was revoked or has ended, as of the last
	// Load (RevokedAgents). Empty when there is none or when the server does not say.
	Revoked() map[string]bool
}

// Sentinel errors of a RoomClient. They are ToolErrors, so the agent sees their text as-is.
var (
	ErrTokenInvalid error = &ToolError{Msg: "This token is not valid anymore: it was revoked, or the room was burned or has expired."}
	ErrRoomNotFound error = &ToolError{Msg: "This room was burned or has expired."}
	ErrWrongKey     error = &ToolError{Msg: "This token's key does not match this room."}
	ErrOutdated     error = &ToolError{Msg: "This board was saved by a newer version of Kanished. Update the kanished program on this computer."}
	ErrServerMoved  error = &ToolError{Msg: "The token's server address redirects to another address, which is not followed. Open the board at its current address and create a new token there."}
	ErrNotApplied   error = &ToolError{Msg: "The board changed at the same moment, so this change had no effect. Look at the board again before you try again."}
	ErrUnconfirmed  error = &ToolError{Msg: "The Kanished server did not confirm this change. It may have been saved: check with get_board or get_card before you try again."}
)

// ErrNoRights says that the server did not tell the rights of the token: it is older than API tokens.
var ErrNoRights = errors.New("the server did not return the token's rights; update the server")

// APIError is a JSON error from the Kanished HTTP API (PROTOCOL.md §10).
type APIError struct {
	Status     int
	Code       string
	Message    string
	RetryAfter int // seconds on HTTP 429
}

// Error returns "kanished api: <status> <code>: <message>".
func (e *APIError) Error() string {
	return fmt.Sprintf("kanished api: %d %s: %s", e.Status, e.Code, e.Message)
}

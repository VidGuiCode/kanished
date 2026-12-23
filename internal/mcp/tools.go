package mcp

import (
	"context"
	"io"
	"log/slog"
	"sync"
	"time"
)

// Tools are the Kanished MCP tools bound to one room and one token. The tools of one server run
// one at a time (mu), so a write tool never computes a position from a stale state.
type Tools struct {
	rc  RoomClient
	id  Identity
	now func() time.Time
	log *slog.Logger
	web bool // for a web AI app: the limits of page.go hold
	mu  sync.Mutex
}

// NewTools binds the tools to a room client and the calling token. now nil → time.Now; log nil
// discards.
func NewTools(rc RoomClient, id Identity, now func() time.Time, log *slog.Logger) *Tools {
	if now == nil {
		now = time.Now
	}
	if log == nil {
		log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &Tools{rc: rc, id: id, now: now, log: log}
}

// maxText is the size of an answer in bytes; 0: no limit.
func (t *Tools) maxText() int {
	if t.web {
		return webText
	}
	return 0
}

// checkCount refuses a call that names too many things, before anything is saved.
func (t *Tools) checkCount(n int, what string) error {
	if t.web && n > webChanges {
		return toolErrorf("Send at most %d %s at once.", webChanges, what)
	}
	return nil
}

// ListBoardsInput is the input of list_boards (none).
type ListBoardsInput struct{}

// GetBoardInput is the input of get_board.
type GetBoardInput struct {
	IncludeArchived bool `json:"includeArchived,omitempty" jsonschema:"also list archived cards"`
}

// GetCardInput is the input of get_card.
type GetCardInput struct {
	CardID string `json:"cardId" jsonschema:"the card id, as shown by get_board"`
}

// today is the current date in YYYY-MM-DD (the server's local time zone, like the browser's).
func (t *Tools) today() string { return t.now().Format("2006-01-02") }

// ListBoards answers list_boards.
func (t *Tools) ListBoards(ctx context.Context, _ ListBoardsInput) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	st, err := t.rc.Load(readToolContext(ctx))
	if err != nil {
		return "", clientError(err, t.log)
	}
	return ListBoardsText(st, t.id.RoomID), nil
}

// GetBoard answers get_board.
func (t *Tools) GetBoard(ctx context.Context, in GetBoardInput) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	st, err := t.rc.Load(readToolContext(ctx))
	if err != nil {
		return "", clientError(err, t.log)
	}
	return boardMarkdown(st, t.id, t.today(), in.IncludeArchived, t.maxText()), nil
}

// GetCard answers get_card.
func (t *Tools) GetCard(ctx context.Context, in GetCardInput) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if cleanID(in.CardID) == "" {
		return "", errMissing("cardId")
	}
	st, err := t.rc.Load(readToolContext(ctx))
	if err != nil {
		return "", clientError(err, t.log)
	}
	cid, _, err := findCard(st, in.CardID)
	if err != nil {
		return "", err
	}
	return cardMarkdown(st, cid, t.today(), t.maxText()), nil
}

package mcp

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log/slog"
	"net/http"

	"github.com/VidGuiCode/kanished/internal/events"
)

// ToolError is an error whose text is shown to the agent as-is: one plain sentence. Agent-facing
// sentences use it instead of errors.New, which staticcheck ST1005 refuses for capitalised text.
type ToolError struct{ Msg string }

// Error returns the sentence.
func (e *ToolError) Error() string { return e.Msg }

// toolErrorf builds a ToolError from a format.
func toolErrorf(format string, a ...any) error {
	return &ToolError{Msg: fmt.Sprintf(format, a...)}
}

// errReadOnly is the answer of a write tool to a read token. The rights of a local token are fixed; the
// owner of a room can change those of a web AI app at any time.
func errReadOnly(web bool) error {
	if web {
		return &ToolError{Msg: "This token is read-only. The owner of this board can give this AI app the right to edit in Kanished, under Room > API tokens."}
	}
	return &ToolError{Msg: "This token is read-only. Its rights cannot be changed: a person who can edit this board can create a new token " +
		"with Read and edit in Kanished, under Room > API tokens."}
}

// errCardNotFound names the card id the agent sent.
func errCardNotFound(id string) error {
	return toolErrorf("Card %s not found. Use get_board to see card ids.", id)
}

// errColumnNotFound lists every column with its id, so the agent can retry with a right one.
func errColumnNotFound(ref string, st *events.State) error {
	return toolErrorf("Column %q not found. Columns: %s.", ref, joinItems(errorItems, ", ", len(st.Columns), func(i int) string {
		return fmt.Sprintf("%s (`%s`)", listed(st.Columns[i].Title), st.Columns[i].ColumnID)
	}))
}

// errColumnAmbiguous asks for a column id when several columns share the title.
func errColumnAmbiguous(ref string, ids []string) error {
	return toolErrorf("More than one column is named %q; use a column id: %s.", ref, someIDs(ids))
}

// someIDs lists ids in an error.
func someIDs(ids []string) string {
	return joinItems(errorItems, ", ", len(ids), func(i int) string { return ids[i] })
}

// errHistoryMissing says that the board cannot be shown: the events before seq are gone and no
// snapshot replaces them (PROTOCOL.md §6.3).
func errHistoryMissing(seq int64) error {
	return toolErrorf("The board cannot be read: the history before #%d is not available and no saved board covers it. "+
		"Ask a person to check the board in the browser.", seq)
}

// errBoardReplaced says that the log changed under the load twice in one call (PROTOCOL.md §6.3): what
// was read belongs to a board that is gone.
func errBoardReplaced() error {
	return &ToolError{Msg: "The board was replaced on the server while it was read. Try again."}
}

// errMissing names a required input field.
func errMissing(field string) error { return toolErrorf("%s is required.", field) }

// clientError maps a RoomClient error to what the agent sees. Only an unexpected error is logged,
// and only through log (whose handler redacts); never a payload.
func clientError(err error, log *slog.Logger) error {
	var te *ToolError
	if errors.As(err, &te) {
		return te
	}
	var ae *APIError
	if errors.As(err, &ae) {
		// Prefer the specific code: room and server capacity both use 507.
		if ae.Status == http.StatusTooManyRequests {
			return &ToolError{Msg: RateLimitMessage(ae.RetryAfter)}
		}
		if msg, ok := LimitMessage(ae.Code); ok {
			return &ToolError{Msg: msg}
		}
		if ae.Status == http.StatusInsufficientStorage {
			return &ToolError{Msg: "There is not enough storage to save this change."}
		}
		return toolErrorf("The Kanished server refused the request: %s", ae.Message)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return &ToolError{Msg: "The Kanished server did not answer in time. Try again."}
	}
	if errors.Is(err, ErrNoRights) {
		return &ToolError{Msg: "The Kanished server is too old for this program. The person who runs it has to update it."}
	}
	if log != nil {
		log.Warn("room client error", "error", err)
	}
	var cert *tls.CertificateVerificationError
	if errors.As(err, &cert) {
		return &ToolError{Msg: "This computer does not trust the certificate of the Kanished server, so nothing was sent to it. " +
			"A person has to repair the certificate, or make this computer trust it."}
	}
	return &ToolError{Msg: "Could not reach the Kanished server. Try again."}
}

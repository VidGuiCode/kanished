package mcp

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
)

// BoardEntry is one board of an AI connection as the tools may know it: no secret and no key.
type BoardEntry struct {
	ID     string // the room id
	Name   string // the name in the list: the one the board had when the entry was written; can be empty
	Rights string // "read" | "edit"; only list_boards shows it
	Closed bool   // the board is not open to this AI app any more
	Failed bool   // the server could not find out Rights and Closed; only list_boards shows it
}

// LogValue keeps the value out of every log line: the name of a board is content.
func (e BoardEntry) LogValue() slog.Value { return slog.StringValue("[redacted]") }

// Board is one board that was opened for one tool call.
type Board struct {
	Room     RoomClient
	Identity Identity // rights and member on this board, as its room has them now
	Listed   string   // the name in the list; shown only when the board itself cannot be read
	Asked    string   // the name it was found by; "" when it was found by its id or is the only one
	Close    func()   // called once when the call is over, also after an error or a panic; may be nil
}

// BoardSource gives the tools of a server for several boards their board (PROTOCOL.md §11.1). The
// server calls it for one tool call at a time.
type BoardSource interface {
	// Boards lists every board without opening one, for list_boards.
	Boards(ctx context.Context) ([]BoardEntry, error)
	// OpenBoard opens the board that the text names, for this call only. It returns a *ToolError when
	// the text names none or more than one, or when the board cannot be opened.
	OpenBoard(ctx context.Context, board string) (*Board, error)
}

// ErrBoardClosed is returned by BoardList.Open for a board that is not open to this AI app any more:
// its token was revoked or has ended, or the room is gone.
var ErrBoardClosed = errors.New("the board is closed for this connection")

// BoardList is the BoardSource over the list of one connection. It holds the rules of PROTOCOL.md
// §11.1 for choosing a board; its functions reach the rooms.
type BoardList struct {
	// Entries are the boards of the list in its order. ID and Name are enough to choose one; an entry
	// with Closed set is refused without a call of Open.
	Entries []BoardEntry
	// Status returns the entries with Rights and Closed as the rooms have them now. It must not
	// decrypt a board. nil: Entries hold them already.
	Status func(ctx context.Context, entries []BoardEntry) ([]BoardEntry, error)
	// Open opens the room of an entry and returns the identity of the call on it, with the rights from
	// the room and never from the list, and a function that closes it (may be nil). With an error it
	// returns nothing to close: ErrBoardClosed, a *ToolError, or an error that the tools log and hide.
	// The limits of boards that are open at once are kept here, not by the servers.
	Open func(ctx context.Context, e BoardEntry) (RoomClient, Identity, func(), error)
}

// Boards returns the entries of the list with their present status.
func (l *BoardList) Boards(ctx context.Context) ([]BoardEntry, error) {
	if l.Status == nil {
		return l.Entries, nil
	}
	return l.Status(ctx, l.Entries)
}

// OpenBoard chooses a board of the list and opens it.
func (l *BoardList) OpenBoard(ctx context.Context, board string) (*Board, error) {
	e, asked, err := l.choose(board)
	if err != nil {
		return nil, err
	}
	if e.Closed {
		return nil, errBoardClosed(e.Name)
	}
	room, id, done, err := l.Open(ctx, e)
	if errors.Is(err, ErrBoardClosed) {
		return nil, errBoardClosed(e.Name)
	}
	if err != nil {
		return nil, err
	}
	return &Board{Room: room, Identity: id, Listed: e.Name, Asked: asked, Close: done}, nil
}

// choose finds the entry a text means: an id first, then a name. asked is the text when it was a name.
// A text in the form of a room id is never a name: the board of that id may have left the list, and
// another board could carry the id as its name.
func (l *BoardList) choose(board string) (e BoardEntry, asked string, err error) {
	ref := strings.TrimSpace(board)
	switch {
	case len(l.Entries) == 0:
		return BoardEntry{}, "", errNoBoard()
	case ref == "" && len(l.Entries) == 1:
		return l.Entries[0], "", nil
	case ref == "":
		return BoardEntry{}, "", errWhichBoard(l.Entries)
	}
	id := cleanID(ref)
	for _, e := range l.Entries {
		if e.ID == id {
			return e, "", nil
		}
	}
	var found []BoardEntry
	if !isRoomID(id) {
		found = l.named(ref)
	}
	switch len(found) {
	case 0:
		return BoardEntry{}, "", errBoardUnknown(ref, l.Entries)
	case 1:
		return found[0], ref, nil
	default:
		return BoardEntry{}, "", errBoardAmbiguous(ref, found)
	}
}

// isRoomID reports whether a text has the form of a room id: 16 bytes in base64url.
func isRoomID(s string) bool {
	b, err := crypto.DecodeB64U(s)
	return err == nil && len(b) == 16
}

// named returns the entries whose name the text can mean, as it is or without the escapes of the
// output. Both readings count at once: a board named like the shown name of another one makes the
// text ambiguous, it does not win.
func (l *BoardList) named(ref string) []BoardEntry {
	var found []BoardEntry
	for _, e := range l.Entries {
		if fitsBoardName(ref, e.Name) {
			found = append(found, e)
		}
	}
	return found
}

// sameBoardName compares two names, ignoring case and spaces at the ends.
func sameBoardName(a, b string) bool { return strings.EqualFold(plainBoardName(a), plainBoardName(b)) }

// fitsBoardName reports whether a text an agent sent means the name, also as the tools show it: with
// escapes, or as "(no name)" when it is empty.
func fitsBoardName(ref, name string) bool {
	return sameBoardName(ref, name) || sameBoardName(unescapeInline(ref), name) || sameBoardName(ref, boardName(name))
}

// plainBoardName is a board name on one line. Every character that some program shows as the end of a
// line becomes a space, not only CR and LF.
func plainBoardName(name string) string {
	return strings.TrimSpace(strings.Map(func(r rune) rune {
		if isLineBreak(r) || unicode.IsControl(r) {
			return ' '
		}
		return r
	}, name))
}

// boardName is a board name as the tools show it: escaped when it holds a mark of the board line.
func boardName(name string) string {
	s := plainBoardName(name)
	if s == "" {
		return "(no name)"
	}
	if shown := inline(s); shown != s {
		return shown
	}
	if strings.Contains(s, "`") { // inline knows the short ids only, not the id of a room
		return escaper.Replace(s)
	}
	return s
}

// boardLine is the first line of every answer about a board.
func boardLine(name, roomID string) string {
	return fmt.Sprintf("Board: **%s** (`%s`)", boardName(name), roomID)
}

// boardLike finds the form of a board line: the word "board" first, whatever marks, list number or
// ticked box stand before it, and the id of a room in backticks.
var boardLike = regexp.MustCompile("(?i)^[^\\pL]*(\\[x\\][^\\pL]*)?board[^\\pL\\pN].*`[A-Za-z0-9_-]{22}`")

// likeBoardLine reports whether a line could pass for a board line. Characters that nobody sees do not
// hide it.
func likeBoardLine(line string) bool {
	if !strings.Contains(line, "`") { // most lines
		return false
	}
	return boardLike.MatchString(strings.Map(func(r rune) rune {
		if isInvisible(r) {
			return -1
		}
		return r
	}, line))
}

// isInvisible reports whether a character shows nothing of its own: format and control characters,
// marks on the character before, and the fillers that Unicode tells programs not to draw.
func isInvisible(r rune) bool {
	return unicode.In(r, unicode.Cf, unicode.Mn, unicode.Me, unicode.Other_Default_Ignorable_Code_Point) ||
		unicode.IsControl(r) && !unicode.IsSpace(r)
}

// isLineBreak reports whether some program ends a line at the character.
func isLineBreak(r rune) bool {
	switch r {
	case '\n', '\v', '\f', '\r', '\x1c', '\x1d', '\x1e', '\u0085', '\u2028', '\u2029':
		return true
	}
	return false
}

// withoutBoardLines escapes every line of a text that could pass for a board line. Descriptions and
// comments are shown as they were written, so a person on one board could write the line of another.
func withoutBoardLines(text string) string {
	var b strings.Builder
	for text != "" {
		end := strings.IndexFunc(text, isLineBreak)
		if end < 0 {
			end = len(text)
		}
		line := text[:end]
		if likeBoardLine(line) {
			line = escaper.Replace(line)
		}
		b.WriteString(line)
		text = text[end:]
		if text != "" { // the break itself
			rest := strings.TrimLeftFunc(text, isLineBreak)
			b.WriteString(text[:len(text)-len(rest)])
			text = rest
		}
	}
	return b.String()
}

// askPerson ends every text that leaves the choice of a board open.
const askPerson = "If it is not clear which board is meant, ask the person instead of guessing."

// boardItems is a list of boards with their ids, one per line.
func boardItems(entries []BoardEntry, fact func(BoardEntry) string) string {
	var b strings.Builder
	for _, e := range entries {
		fmt.Fprintf(&b, "\n- **%s** (`%s`)%s", boardName(e.Name), e.ID, fact(e))
	}
	return b.String()
}

func noFact(BoardEntry) string { return "" }

// noBoards is the answer when the list of the connection is empty.
const noBoards = "No board is open to this AI app. A person adds boards to it in Kanished."

func errNoBoard() error { return &ToolError{Msg: noBoards} }

func errWhichBoard(entries []BoardEntry) error {
	return &ToolError{Msg: "Which board? Set board to the id or the name of one of these. " + askPerson + "\n" + boardItems(entries, noFact)}
}

func errBoardUnknown(ref string, entries []BoardEntry) error {
	return toolErrorf("No board %s is open to this AI app. %s", quoted(ref), errWhichBoard(entries))
}

func errBoardAmbiguous(ref string, found []BoardEntry) error {
	return toolErrorf("More than one board is named %s. Set board to the id of one of these. %s\n%s", quoted(ref), askPerson, boardItems(found, noFact))
}

func errBoardClosed(name string) error {
	return toolErrorf("The board %s is not open to this AI app any more.", boardName(name))
}

func errBoardRenamed(asked, name, roomID string) error {
	return toolErrorf("The board %s is now called %s. Use its id: `%s`.", boardName(asked), boardName(name), roomID)
}

func errOnlyBoard(name string) error {
	return toolErrorf("This token opens only the board %s.", boardName(name))
}

// quoted repeats a text of the agent in an error, cut to the length a board name can have.
func quoted(s string) string {
	if r := []rune(s); len(r) > events.MaxRoomName {
		s = string(r[:events.MaxRoomName]) + "…"
	}
	return fmt.Sprintf("%q", s)
}

// boardListText is the list_boards answer of a server for several boards.
func boardListText(entries []BoardEntry) string {
	if len(entries) == 0 {
		return noBoards
	}
	return plural(len(entries), "board") + " in this connection:\n" + boardItems(entries, func(e BoardEntry) string {
		switch {
		case e.Closed:
			return ": closed, not open to this AI app any more"
		case e.Failed:
			return ": could not be checked, try again in a moment"
		case e.Rights == "edit":
			return ": read and edit"
		default:
			return ": read only"
		}
	}) + "\n\nSet board to one of these ids in the other tools. " + askPerson
}

// boardCalls runs the tools of a server for several boards. The calls of one server run one after
// another (mu). Nothing is shared between servers: /mcp makes one for every request, so
// BoardList.Open has to keep the limit of boards that one connection has open.
type boardCalls struct {
	src BoardSource
	now func() time.Time
	log *slog.Logger
	mu  sync.Mutex
}

// turn waits until the calls before this one are done; without an error the caller unlocks mu. A call
// that was cancelled while it waited ends here, before it opens a board.
func (c *boardCalls) turn(ctx context.Context) error {
	c.mu.Lock()
	if err := ctx.Err(); err != nil {
		c.mu.Unlock()
		return clientError(err, nil)
	}
	return nil
}

// list answers list_boards.
func (c *boardCalls) list(ctx context.Context) (string, error) {
	if err := c.turn(ctx); err != nil {
		return "", err
	}
	defer c.mu.Unlock()
	entries, err := c.src.Boards(ctx)
	if err != nil {
		return "", clientError(err, c.log)
	}
	return boardListText(entries), nil
}

// run opens the board, runs one tool on it and closes it. The tool gets new Tools with the identity
// of this board, so nothing of one board reaches the next call. Every text about the opened board
// starts with its board line, errors included.
func (c *boardCalls) run(ctx context.Context, tool, board string, call toolCall) (string, error) {
	if err := c.turn(ctx); err != nil {
		return "", err
	}
	defer c.mu.Unlock()
	b, err := c.src.OpenBoard(ctx, board)
	if err != nil {
		return "", clientError(err, c.log)
	}
	if b.Close != nil {
		defer b.Close()
	}
	room := &openedRoom{RoomClient: b.Room, name: b.Listed}
	text, err := noPanic(tool, c.log, func() (string, error) {
		st, err := room.Load(ctx)
		if err != nil {
			return "", clientError(err, c.log)
		}
		room.first, room.name = st, st.Name
		// The name of the list counts, not the text that found it: that text can fit two different names.
		if b.Asked != "" && !sameBoardName(b.Listed, st.Name) {
			return "", errBoardRenamed(b.Listed, st.Name, b.Identity.RoomID)
		}
		tools := NewTools(room, b.Identity, c.now, c.log)
		tools.web = true
		return call(ctx, tools)
	})
	line := boardLine(room.name, b.Identity.RoomID) + "\n\n"
	if err != nil {
		return "", &ToolError{Msg: line + cutText(withoutBoardLines(cutText(err.Error(), webText)), webText)}
	}
	return line + cutText(withoutBoardLines(cutText(text, webText)), webText), nil // escapes make it longer
}

// openedRoom is the room of one call. It hands the state that was loaded for the board line to the
// first Load of the tool, so that both show the same state and the room is read once.
type openedRoom struct {
	RoomClient
	name  string // the name for the board line: the one of the list until the board was read
	first *events.State
}

// Load returns the state that is already there, once, and else a fresh one.
func (r *openedRoom) Load(ctx context.Context) (*events.State, error) {
	if st := r.first; st != nil {
		r.first = nil
		return st, nil
	}
	st, err := r.RoomClient.Load(ctx)
	return st, r.closedError(err)
}

// Append posts one event.
func (r *openedRoom) Append(ctx context.Context, p events.Payload) (int64, error) {
	seq, err := r.RoomClient.Append(ctx, p)
	return seq, r.closedError(err)
}

// closedError names the board when its room refuses the call: the token of the AI app itself is still
// good. It is done here because a tool that saved a part puts the reason into a text of its own.
func (r *openedRoom) closedError(err error) error {
	if errors.Is(err, ErrTokenInvalid) || errors.Is(err, ErrRoomNotFound) {
		return errBoardClosed(r.name)
	}
	return err
}

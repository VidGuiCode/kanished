package events

import (
	"bytes"
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"math"
)

// State is the board state of PROTOCOL.md §5. Every slice and map is non-nil so the canonical
// JSON has [] and {} where the protocol says so, never null. The fields of State and of the types in it
// stand in the order of their JSON names, which CanonicalJSON needs.
type State struct {
	Audit   []AuditEntry      `json:"audit"`
	Cards   map[string]*Card  `json:"cards"`
	Columns []Column          `json:"columns"`
	Ignored int               `json:"ignored"`
	Labels  map[string]Label  `json:"labels"`
	LastSeq int64             `json:"lastSeq"`
	Members map[string]Member `json:"members"`
	Name    string            `json:"name"`

	limits Limits
}

// Member is a board member (PROTOCOL.md §5).
type Member struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
}

// Column is a board column with its card ids in board order.
type Column struct {
	Cards    []string `json:"cards"`
	ColumnID string   `json:"columnId"`
	Done     bool     `json:"done"`
	Limit    *int     `json:"limit"`
	Title    string   `json:"title"`
}

// Card is a board card (PROTOCOL.md §5).
type Card struct {
	Archived    bool            `json:"archived"`
	Assignees   []string        `json:"assignees"`
	BlockedBy   []string        `json:"blockedBy"`
	Checklist   []ChecklistItem `json:"checklist"`
	ColumnID    string          `json:"columnId"`
	Comments    []Comment       `json:"comments"`
	CreatedAt   int64           `json:"createdAt"`
	CreatedBy   string          `json:"createdBy"`
	Description string          `json:"description"`
	DueDate     *string         `json:"dueDate"`
	History     []HistoryEntry  `json:"history"`
	Labels      []string        `json:"labels"`
	Links       []CardLink      `json:"links"`
	Priority    string          `json:"priority"`
	StartDate   *string         `json:"startDate"`
	Title       string          `json:"title"`
}

// Label is a room label (PROTOCOL.md §5).
type Label struct {
	Color string `json:"color"`
	Name  string `json:"name"`
}

// ChecklistItem is one checklist entry of a card.
type ChecklistItem struct {
	Done   bool   `json:"done"`
	ItemID string `json:"itemId"`
	Text   string `json:"text"`
}

// Comment is one comment of a card.
type Comment struct {
	At        int64  `json:"at"`
	By        string `json:"by"`
	CommentID string `json:"commentId"`
	Edited    bool   `json:"edited"`
	Text      string `json:"text"`
}

// CardLink is one link of a card.
type CardLink struct {
	LinkID string `json:"linkId"`
	Title  string `json:"title"`
	URL    string `json:"url"`
}

// HistoryEntry is one entry of a card's history (PROTOCOL.md §5); CardID and ColumnID are
// optional context fields, omitted when empty.
type HistoryEntry struct {
	At       int64  `json:"at"`
	By       string `json:"by"`
	CardID   string `json:"cardId,omitempty"`
	ColumnID string `json:"columnId,omitempty"`
	Seq      int64  `json:"seq"`
	Type     string `json:"type"`
}

// AuditEntry is one entry of the room audit (PROTOCOL.md §5).
type AuditEntry struct {
	Actor    string `json:"actor"`
	At       int64  `json:"at"`
	By       string `json:"by"`
	CardID   string `json:"cardId,omitempty"`
	ColumnID string `json:"columnId,omitempty"`
	Seq      int64  `json:"seq"`
	Type     string `json:"type"`
}

// NewState returns an empty board state. Zero or negative limit fields mean the defaults.
func NewState(l Limits) *State {
	if l.MaxCardsPerRoom <= 0 {
		l.MaxCardsPerRoom = DefaultMaxCardsPerRoom
	}
	if l.MaxColumnsPerBoard <= 0 {
		l.MaxColumnsPerBoard = DefaultMaxColumnsPerBoard
	}
	return &State{
		Name:    "",
		Members: map[string]Member{},
		Columns: []Column{},
		Cards:   map[string]*Card{},
		Labels:  map[string]Label{},
		Audit:   []AuditEntry{},
		limits:  l,
	}
}

// Limits returns the state's room limits.
func (s *State) Limits() Limits {
	return s.limits
}

// column returns a pointer to the column with the id, or nil.
func (s *State) column(id string) *Column {
	for i := range s.Columns {
		if s.Columns[i].ColumnID == id {
			return &s.Columns[i]
		}
	}
	return nil
}

// columnDone reports whether the column exists and is a done column.
func (s *State) columnDone(id string) bool {
	c := s.column(id)
	return c != nil && c.Done
}

// IsDoneColumn reports whether the column exists and has done == true.
func (s *State) IsDoneColumn(columnID string) bool {
	return s.columnDone(columnID)
}

// ColumnIndex returns the index of the column in s.Columns, or -1.
func (s *State) ColumnIndex(columnID string) int {
	for i := range s.Columns {
		if s.Columns[i].ColumnID == columnID {
			return i
		}
	}
	return -1
}

// Blocked reports whether the card is blocked: any blockedBy card exists, is not archived and is
// not in a done column (PROTOCOL.md §5 "Derived"). Unknown card → false.
func (s *State) Blocked(cardID string) bool {
	card, ok := s.Cards[cardID]
	if !ok {
		return false
	}
	for _, b := range card.BlockedBy {
		blocker, ok := s.Cards[b]
		if ok && !blocker.Archived && !s.columnDone(blocker.ColumnID) {
			return true
		}
	}
	return false
}

// Overdue reports whether the card is overdue: dueDate < today, not archived, not in a done
// column (PROTOCOL.md §5 "Derived"). Unknown card → false; an invalid today (not a calendar
// date) → false.
func (s *State) Overdue(cardID, today string) bool {
	if !IsCalendarDate(today) {
		return false
	}
	card, ok := s.Cards[cardID]
	if !ok || card.Archived || s.columnDone(card.ColumnID) || card.DueDate == nil {
		return false
	}
	return *card.DueDate < today
}

// CanonicalJSON serialises the state with sorted object keys, no HTML escaping and no trailing
// newline, so vector files can be compared byte for byte (PROTOCOL.md §5, §13).
func (s *State) CanonicalJSON() ([]byte, error) {
	// The size first: a buffer that grows with a large board would need up to three times its size.
	size, _, err := s.JSONSize(math.MaxInt)
	if err != nil {
		return nil, err
	}
	buf := bytes.NewBuffer(make([]byte, 0, size))
	if err := s.writeJSON(buf); err != nil {
		return nil, fmt.Errorf("marshal state: %w", err)
	}
	return buf.Bytes(), nil
}

// JSONSize returns the length of CanonicalJSON without building it. It stops when the text is longer
// than limit; fits is false then.
func (s *State) JSONSize(limit int) (size int, fits bool, err error) {
	c := &sizeCounter{limit: limit}
	switch err := s.writeJSON(c); {
	case c.size > limit:
		return 0, false, nil
	case err != nil:
		return 0, false, fmt.Errorf("marshal state: %w", err)
	}
	return c.size, true, nil
}

// writeJSON writes CanonicalJSON in pieces. The maps are written with sorted keys, and the fields of
// the structs above are in the order of their JSON names.
func (s *State) writeJSON(w io.Writer) error {
	return jsonv2.MarshalWrite(w, s, json.DefaultOptionsV1(), jsontext.EscapeForHTML(false))
}

// sizeCounter is a writer that counts up to limit bytes.
type sizeCounter struct{ size, limit int }

func (c *sizeCounter) Write(p []byte) (int, error) {
	if c.size += len(p); c.size > c.limit {
		return 0, errors.New("over the limit")
	}
	return len(p), nil
}

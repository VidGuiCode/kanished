package events

import (
	"bytes"
	"encoding/json"
	"fmt"
)

// State is the board state of PROTOCOL.md §5. Every slice and map is non-nil so the canonical
// JSON has [] and {} where the protocol says so, never null.
type State struct {
	Name    string            `json:"name"`
	Members map[string]Member `json:"members"`
	Columns []Column          `json:"columns"`
	Cards   map[string]*Card  `json:"cards"`
	Labels  map[string]Label  `json:"labels"`
	Audit   []AuditEntry      `json:"audit"`
	LastSeq int64             `json:"lastSeq"`
	Ignored int               `json:"ignored"`

	limits Limits
}

// Member is a board member (PROTOCOL.md §5).
type Member struct {
	Name string `json:"name"`
	Kind string `json:"kind"`
}

// Column is a board column with its card ids in board order.
type Column struct {
	ColumnID string   `json:"columnId"`
	Title    string   `json:"title"`
	Done     bool     `json:"done"`
	Limit    *int     `json:"limit"`
	Cards    []string `json:"cards"`
}

// Card is a board card (PROTOCOL.md §5).
type Card struct {
	Title       string          `json:"title"`
	Description string          `json:"description"`
	ColumnID    string          `json:"columnId"`
	Archived    bool            `json:"archived"`
	Priority    string          `json:"priority"`
	StartDate   *string         `json:"startDate"`
	DueDate     *string         `json:"dueDate"`
	Assignees   []string        `json:"assignees"`
	Labels      []string        `json:"labels"`
	Checklist   []ChecklistItem `json:"checklist"`
	Comments    []Comment       `json:"comments"`
	Links       []CardLink      `json:"links"`
	BlockedBy   []string        `json:"blockedBy"`
	CreatedBy   string          `json:"createdBy"`
	CreatedAt   int64           `json:"createdAt"`
	History     []HistoryEntry  `json:"history"`
}

// Label is a room label (PROTOCOL.md §5).
type Label struct {
	Name  string `json:"name"`
	Color string `json:"color"`
}

// ChecklistItem is one checklist entry of a card.
type ChecklistItem struct {
	ItemID string `json:"itemId"`
	Text   string `json:"text"`
	Done   bool   `json:"done"`
}

// Comment is one comment of a card.
type Comment struct {
	CommentID string `json:"commentId"`
	By        string `json:"by"`
	At        int64  `json:"at"`
	Text      string `json:"text"`
	Edited    bool   `json:"edited"`
}

// CardLink is one link of a card.
type CardLink struct {
	LinkID string `json:"linkId"`
	URL    string `json:"url"`
	Title  string `json:"title"`
}

// HistoryEntry is one entry of a card's history (PROTOCOL.md §5); CardID and ColumnID are
// optional context fields, omitted when empty.
type HistoryEntry struct {
	Seq      int64  `json:"seq"`
	Type     string `json:"type"`
	By       string `json:"by"`
	At       int64  `json:"at"`
	CardID   string `json:"cardId,omitempty"`
	ColumnID string `json:"columnId,omitempty"`
}

// AuditEntry is one entry of the room audit (PROTOCOL.md §5).
type AuditEntry struct {
	Seq      int64  `json:"seq"`
	Type     string `json:"type"`
	By       string `json:"by"`
	Actor    string `json:"actor"`
	At       int64  `json:"at"`
	CardID   string `json:"cardId,omitempty"`
	ColumnID string `json:"columnId,omitempty"`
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
	raw, err := json.Marshal(s)
	if err != nil {
		return nil, fmt.Errorf("marshal state: %w", err)
	}
	return canonicalize(raw)
}

// canonicalize re-encodes raw JSON with sorted keys, no HTML escaping and no trailing newline.
func canonicalize(raw []byte) ([]byte, error) {
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

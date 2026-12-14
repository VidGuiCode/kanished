package events

import "encoding/json"

// Data structs of the event types (PROTOCOL.md §4.3), one per type, named after the type in
// CamelCase without the dot. The JSON tags are exactly the keys of §4.3. A field that §4.3 marks
// optional is a pointer with `omitzero` (absent when nil). A field where null and absence mean two
// different things uses Opt with `omitzero`. A required field that may be null (`after`) is a
// pointer without `omitzero`, so nil encodes as null.
//
// The structs build payloads (the MCP write tools of P3-05) and read them in tools. They do not
// validate: Validate and Apply keep their own decoding, and a struct value is valid only when
// Validate accepts the payload built from it. Decode payload data into them with exact key names
// (PROTOCOL.md §4.2), never with encoding/json v1, which matches keys without case (D-026).

// Opt holds a JSON field that may be absent, null, or a value.
type Opt[T any] struct {
	Set   bool
	Null  bool
	Value T
}

// UnmarshalJSON marks the field as set; the JSON null sets Null, any other value fills Value with
// exact key names (PROTOCOL.md §4.2). A value that does not fit T is ErrInvalidPayload.
func (o *Opt[T]) UnmarshalJSON(b []byte) error {
	var zero T
	o.Set, o.Null, o.Value = true, false, zero
	if string(b) == "null" {
		o.Null = true
		return nil
	}
	return decodeData(b, &o.Value)
}

// MarshalJSON writes null when Null is set, else Value.
func (o Opt[T]) MarshalJSON() ([]byte, error) {
	if o.Null {
		return []byte("null"), nil
	}
	return json.Marshal(o.Value)
}

// IsZero reports whether the field is absent (!Set), so the tag option `omitzero` drops it.
func (o Opt[T]) IsZero() bool {
	return !o.Set
}

// RoomColumn is one column of room.created.
type RoomColumn struct {
	ColumnID string `json:"columnId"`
	Title    string `json:"title"`
	Done     bool   `json:"done"`
}

// RoomCreated is the data of room.created.
type RoomCreated struct {
	Name    string       `json:"name"`
	Columns []RoomColumn `json:"columns"`
}

// RoomRenamed is the data of room.renamed.
type RoomRenamed struct {
	Name string `json:"name"`
}

// MemberJoined is the data of member.joined.
type MemberJoined struct {
	MemberID string `json:"memberId"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
}

// MemberRenamed is the data of member.renamed.
type MemberRenamed struct {
	MemberID string `json:"memberId"`
	Name     string `json:"name"`
}

// ColumnCreated is the data of column.created; After nil is null (= first).
type ColumnCreated struct {
	ColumnID string  `json:"columnId"`
	Title    string  `json:"title"`
	After    *string `json:"after"`
}

// ColumnRenamed is the data of column.renamed.
type ColumnRenamed struct {
	ColumnID string `json:"columnId"`
	Title    string `json:"title"`
}

// ColumnMoved is the data of column.moved; After nil is null (= first).
type ColumnMoved struct {
	ColumnID string  `json:"columnId"`
	After    *string `json:"after"`
}

// ColumnUpdated is the data of column.updated. Limit null removes the limit; an absent Limit
// keeps it.
type ColumnUpdated struct {
	ColumnID string   `json:"columnId"`
	Done     *bool    `json:"done,omitzero"`
	Limit    Opt[int] `json:"limit,omitzero"`
}

// ColumnDeleted is the data of column.deleted.
type ColumnDeleted struct {
	ColumnID string `json:"columnId"`
}

// CardCreated is the data of card.created; After nil is null (= top).
type CardCreated struct {
	CardID   string  `json:"cardId"`
	ColumnID string  `json:"columnId"`
	Title    string  `json:"title"`
	After    *string `json:"after"`
}

// CardMoved is the data of card.moved; After nil is null (= top).
type CardMoved struct {
	CardID   string  `json:"cardId"`
	ColumnID string  `json:"columnId"`
	After    *string `json:"after"`
}

// CardUpdated is the data of card.updated. Only present fields change; a date set to null clears
// it, an absent date keeps it.
type CardUpdated struct {
	CardID      string      `json:"cardId"`
	Title       *string     `json:"title,omitzero"`
	Description *string     `json:"description,omitzero"`
	Priority    *string     `json:"priority,omitzero"`
	StartDate   Opt[string] `json:"startDate,omitzero"`
	DueDate     Opt[string] `json:"dueDate,omitzero"`
}

// CardArchived is the data of card.archived.
type CardArchived struct {
	CardID string `json:"cardId"`
}

// CardRestored is the data of card.restored.
type CardRestored struct {
	CardID string `json:"cardId"`
}

// CardDeleted is the data of card.deleted.
type CardDeleted struct {
	CardID string `json:"cardId"`
}

// CardAssigned is the data of card.assigned; MemberID may be "ai".
type CardAssigned struct {
	CardID   string `json:"cardId"`
	MemberID string `json:"memberId"`
}

// CardUnassigned is the data of card.unassigned.
type CardUnassigned struct {
	CardID   string `json:"cardId"`
	MemberID string `json:"memberId"`
}

// LabelCreated is the data of label.created.
type LabelCreated struct {
	LabelID string `json:"labelId"`
	Name    string `json:"name"`
	Color   string `json:"color"`
}

// LabelUpdated is the data of label.updated.
type LabelUpdated struct {
	LabelID string  `json:"labelId"`
	Name    *string `json:"name,omitzero"`
	Color   *string `json:"color,omitzero"`
}

// LabelDeleted is the data of label.deleted.
type LabelDeleted struct {
	LabelID string `json:"labelId"`
}

// CardLabeled is the data of card.labeled.
type CardLabeled struct {
	CardID  string `json:"cardId"`
	LabelID string `json:"labelId"`
}

// CardUnlabeled is the data of card.unlabeled.
type CardUnlabeled struct {
	CardID  string `json:"cardId"`
	LabelID string `json:"labelId"`
}

// ChecklistAdded is the data of checklist.added; After nil is null (= first).
type ChecklistAdded struct {
	CardID string  `json:"cardId"`
	ItemID string  `json:"itemId"`
	Text   string  `json:"text"`
	After  *string `json:"after"`
}

// ChecklistUpdated is the data of checklist.updated.
type ChecklistUpdated struct {
	CardID string  `json:"cardId"`
	ItemID string  `json:"itemId"`
	Text   *string `json:"text,omitzero"`
	Done   *bool   `json:"done,omitzero"`
}

// ChecklistMoved is the data of checklist.moved; After nil is null (= first).
type ChecklistMoved struct {
	CardID string  `json:"cardId"`
	ItemID string  `json:"itemId"`
	After  *string `json:"after"`
}

// ChecklistDeleted is the data of checklist.deleted.
type ChecklistDeleted struct {
	CardID string `json:"cardId"`
	ItemID string `json:"itemId"`
}

// CommentAdded is the data of comment.added.
type CommentAdded struct {
	CardID    string `json:"cardId"`
	CommentID string `json:"commentId"`
	Text      string `json:"text"`
}

// CommentEdited is the data of comment.edited.
type CommentEdited struct {
	CardID    string `json:"cardId"`
	CommentID string `json:"commentId"`
	Text      string `json:"text"`
}

// CommentDeleted is the data of comment.deleted.
type CommentDeleted struct {
	CardID    string `json:"cardId"`
	CommentID string `json:"commentId"`
}

// LinkAdded is the data of link.added; Title is required and may be "".
type LinkAdded struct {
	CardID string `json:"cardId"`
	LinkID string `json:"linkId"`
	URL    string `json:"url"`
	Title  string `json:"title"`
}

// LinkDeleted is the data of link.deleted.
type LinkDeleted struct {
	CardID string `json:"cardId"`
	LinkID string `json:"linkId"`
}

// DependencyAdded is the data of dependency.added: CardID is blocked by BlockedBy.
type DependencyAdded struct {
	CardID    string `json:"cardId"`
	BlockedBy string `json:"blockedBy"`
}

// DependencyRemoved is the data of dependency.removed.
type DependencyRemoved struct {
	CardID    string `json:"cardId"`
	BlockedBy string `json:"blockedBy"`
}

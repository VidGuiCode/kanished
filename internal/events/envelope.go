// Package events implements the event envelope, payload validation, payload encryption and the
// board state with its pure reducer (docs/PROTOCOL.md §4–5). The reducer is identical in Go and
// TypeScript; shared vectors in testdata/vectors/events/ prove it.
package events

import (
	"encoding/json"
	"slices"
)

// Envelope is what the server sees and stores (PROTOCOL.md §4.1).
type Envelope struct {
	Seq   int64  `json:"seq"`
	ID    string `json:"id"`
	Actor string `json:"actor"`
	TS    int64  `json:"ts"`
	Blob  string `json:"blob"`
}

// Payload is the plaintext inside an encrypted blob (PROTOCOL.md §4.2).
type Payload struct {
	V    int             `json:"v"`
	Type string          `json:"type"`
	By   string          `json:"by"`
	At   int64           `json:"at"`
	Data json.RawMessage `json:"data"`
}

// Phase 1 event types (PROTOCOL.md §4.3). Phase 2 types are added by the Phase 2 tasks; until
// then the reducer ignores them and counts them in State.Ignored.
const (
	TypeRoomCreated   = "room.created"
	TypeRoomRenamed   = "room.renamed"
	TypeMemberJoined  = "member.joined"
	TypeMemberRenamed = "member.renamed"

	TypeColumnCreated = "column.created"
	TypeColumnRenamed = "column.renamed"
	TypeColumnMoved   = "column.moved"
	TypeColumnUpdated = "column.updated"
	TypeColumnDeleted = "column.deleted"

	TypeCardCreated  = "card.created"
	TypeCardMoved    = "card.moved"
	TypeCardUpdated  = "card.updated"
	TypeCardArchived = "card.archived"
	TypeCardRestored = "card.restored"
	TypeCardDeleted  = "card.deleted"

	TypeCardAssigned   = "card.assigned"
	TypeCardUnassigned = "card.unassigned"

	TypeChecklistAdded   = "checklist.added"
	TypeChecklistUpdated = "checklist.updated"
	TypeChecklistMoved   = "checklist.moved"
	TypeChecklistDeleted = "checklist.deleted"

	TypeCommentAdded   = "comment.added"
	TypeCommentEdited  = "comment.edited"
	TypeCommentDeleted = "comment.deleted"

	TypeLabelCreated = "label.created"
	TypeLabelUpdated = "label.updated"
	TypeLabelDeleted = "label.deleted"

	TypeCardLabeled   = "card.labeled"
	TypeCardUnlabeled = "card.unlabeled"

	TypeLinkAdded   = "link.added"
	TypeLinkDeleted = "link.deleted"

	TypeDependencyAdded   = "dependency.added"
	TypeDependencyRemoved = "dependency.removed"
)

// phase1Types lists the event types Validate accepts (Phase 1 plus the checklist of P2-06, the
// comments of P2-07, the assignees of P2-08 and the labels of P2-09; later Phase 2 tasks add
// theirs here).
var phase1Types = map[string]bool{
	TypeRoomCreated: true, TypeRoomRenamed: true,
	TypeMemberJoined: true, TypeMemberRenamed: true,
	TypeColumnCreated: true, TypeColumnRenamed: true, TypeColumnMoved: true,
	TypeColumnUpdated: true, TypeColumnDeleted: true,
	TypeCardCreated: true, TypeCardMoved: true, TypeCardUpdated: true,
	TypeCardArchived: true, TypeCardRestored: true, TypeCardDeleted: true,
	TypeCardAssigned: true, TypeCardUnassigned: true,
	TypeLabelCreated: true, TypeLabelUpdated: true, TypeLabelDeleted: true,
	TypeCardLabeled: true, TypeCardUnlabeled: true,
	TypeChecklistAdded: true, TypeChecklistUpdated: true,
	TypeChecklistMoved: true, TypeChecklistDeleted: true,
	TypeCommentAdded: true, TypeCommentEdited: true, TypeCommentDeleted: true,
	TypeLinkAdded: true, TypeLinkDeleted: true,
	TypeDependencyAdded: true, TypeDependencyRemoved: true,
}

// allTypes lists every event type of PROTOCOL.md §4.3 (Phase 1 and Phase 2); the vector runner
// uses it to reject unknown types in vector files other than invalid.json.
var allTypes = map[string]bool{
	"room.created": true, "room.renamed": true,
	"member.joined": true, "member.renamed": true,
	"column.created": true, "column.renamed": true, "column.moved": true,
	"column.updated": true, "column.deleted": true,
	"card.created": true, "card.moved": true, "card.updated": true,
	"card.archived": true, "card.restored": true, "card.deleted": true,
	"card.assigned": true, "card.unassigned": true,
	"label.created": true, "label.updated": true, "label.deleted": true,
	"card.labeled": true, "card.unlabeled": true,
	"checklist.added": true, "checklist.updated": true,
	"checklist.moved": true, "checklist.deleted": true,
	"comment.added": true, "comment.edited": true, "comment.deleted": true,
	"link.added": true, "link.deleted": true,
	"dependency.added": true, "dependency.removed": true,
}

// AllTypes returns every event type of PROTOCOL.md §4.3, sorted. It is built from allTypes, the
// one list of them, and returns a new slice on each call, so a caller may change it freely.
func AllTypes() []string {
	out := make([]string, 0, len(allTypes))
	for t := range allTypes {
		out = append(out, t)
	}
	slices.Sort(out)
	return out
}

// Limits are the client limits of a room (FR-LIMIT-03, PROTOCOL.md §4.4).
type Limits struct {
	MaxCardsPerRoom    int `json:"maxCardsPerRoom"`
	MaxColumnsPerBoard int `json:"maxColumnsPerBoard"`
}

// Limit and text constants (PROTOCOL.md §4.3, §4.4).
const (
	DefaultMaxCardsPerRoom    = 1000
	DefaultMaxColumnsPerBoard = 20

	MaxHistoryPerCard = 100
	MaxAudit          = 2000

	MaxRoomName    = 100
	MaxMemberName  = 40
	MaxColumnTitle = 60
	MaxCardTitle   = 200
	MaxDescription = 20000
	MaxChecklist   = 500
	MaxComment     = 5000
	MaxLabelName   = 40
	MaxLinkURL     = 2000
	MaxLinkTitle   = 200
	MaxColumnLimit = 999
	maxAT          = int64(1)<<53 - 1
)

// Priorities of card.updated (PROTOCOL.md §4.3).
const (
	PriorityNone   = "none"
	PriorityLow    = "low"
	PriorityMedium = "medium"
	PriorityHigh   = "high"
	PriorityUrgent = "urgent"
)

// Kinds of member.joined.
const (
	KindHuman = "human"
	KindAgent = "agent"
)

// Actor values assigned by the server (PROTOCOL.md §4.1).
const (
	ActorLinkView  = "link:view"
	ActorLinkEdit  = "link:edit"
	ActorLinkOwner = "link:owner"
	// ActorTokenPrefix starts the actor of an API token: "token:" + the 11-character token id
	// (PROTOCOL.md §4.1).
	ActorTokenPrefix = "token:"
)

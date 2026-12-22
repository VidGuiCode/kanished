package events

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// TestVectors runs every case of every testdata/vectors/events/*.json file (PROTOCOL.md §13).
// The events and the expectedDerived of the files in buildVectorFiles are hand-written below; their
// expectedState is read from disk. -update only fills the expectedState of a case that is not on
// disk yet; it never changes an existing case. TestVectorFacts (vector_facts_test.go) checks the
// expectedState of the files in factFiles against the rules. Never pass -update to ./... — the flag
// exists only here.
var update = flag.Bool("update", false, "fill the expectedState of a new vector case")

const vectorsDir = "../../testdata/vectors/events"

type vectorFile struct {
	Name  string       `json:"name"`
	Cases []vectorCase `json:"cases"`
}

type vectorCase struct {
	Name            string          `json:"name"`
	Limits          *Limits         `json:"limits,omitempty"`
	Events          []vectorEvent   `json:"events"`
	ExpectedState   json.RawMessage `json:"expectedState"`
	ExpectedDerived *derivedSpec    `json:"expectedDerived,omitempty"`
}

type vectorEvent struct {
	Seq     int64           `json:"seq"`
	ID      string          `json:"id"`
	Actor   string          `json:"actor"`
	TS      int64           `json:"ts"`
	Payload json.RawMessage `json:"payload"`
}

type derivedSpec struct {
	Today   string   `json:"today,omitempty"`
	Overdue []string `json:"overdue,omitempty"`
	Blocked []string `json:"blocked,omitempty"`
}

// ev builds a vector event with a readable fixed id and ts = 1795770000000 + seq*1000.
func ev(seq int, actor, payload string) vectorEvent {
	return vectorEvent{
		Seq:     int64(seq),
		ID:      fmt.Sprintf("evt%019d", seq),
		Actor:   actor,
		TS:      1795770000000 + int64(seq)*1000,
		Payload: json.RawMessage(payload),
	}
}

// pl builds a payload; data is raw JSON.
func pl(seq int, typ, by, data string) string {
	return fmt.Sprintf(`{"v":1,"type":%q,"by":%q,"at":%d,"data":%s}`,
		typ, by, 1795770000000+int64(seq)*1000-100, data)
}

const (
	ana = "memberAna01"
	bob = "memberBob01"

	roomCreated3 = `{"name":"My project","columns":[` +
		`{"columnId":"colTodo0001","title":"To do","done":false},` +
		`{"columnId":"colDoing001","title":"Doing","done":false},` +
		`{"columnId":"colDone0001","title":"Done","done":true}]}`
)

// buildVectorFiles returns the hand-written vector files: events and expectedDerived only. Their
// expectedState lives in the file on disk and must match the reducer; -update fills it only for a
// case that is not on disk yet. Ids and times are fixed so the files stay deterministic.
func buildVectorFiles() map[string]vectorFile {
	files := map[string]vectorFile{}

	files["room.json"] = vectorFile{Name: "room", Cases: []vectorCase{
		{
			Name: "created with default columns and members join",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeMemberJoined, ana, `{"memberId":"memberAna01","name":"Ana","kind":"human"}`)),
				ev(3, ActorLinkEdit, pl(3, TypeMemberJoined, bob, `{"memberId":"memberBob01","name":"Bob","kind":"human"}`)),
			},
		},
		{
			Name: "rename, re-join, owner-only room rename",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeMemberJoined, ana, `{"memberId":"memberAna01","name":"Ana","kind":"human"}`)),
				ev(3, ActorLinkOwner, pl(3, TypeMemberRenamed, ana, `{"memberId":"memberAna01","name":"Ana B"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeMemberJoined, ana, `{"memberId":"memberAna01","name":"Ana C","kind":"agent"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeRoomRenamed, ana, `{"name":"Renamed by owner"}`)),
				ev(6, ActorLinkEdit, pl(6, TypeRoomRenamed, bob, `{"name":"Renamed by editor"}`)),
			},
		},
	}}

	files["columns.json"] = vectorFile{Name: "columns", Cases: []vectorCase{
		{
			Name: "create, rename, update, move",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeColumnCreated, ana, `{"columnId":"colExtra001","title":"Extra","after":"colDoing001"}`)),
				ev(3, ActorLinkOwner, pl(3, TypeColumnRenamed, ana, `{"columnId":"colExtra001","title":"Backlog"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeColumnUpdated, ana, `{"columnId":"colExtra001","done":true,"limit":5}`)),
				ev(5, ActorLinkOwner, pl(5, TypeColumnUpdated, ana, `{"columnId":"colExtra001","limit":null}`)),
				ev(6, ActorLinkOwner, pl(6, TypeColumnMoved, ana, `{"columnId":"colExtra001","after":null}`)),
				ev(7, ActorLinkOwner, pl(7, TypeColumnMoved, ana, `{"columnId":"colExtra001","after":"colDone0001"}`)),
			},
		},
		{
			Name: "after a missing id appends at the end",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeColumnCreated, ana, `{"columnId":"colExtra001","title":"Extra","after":"colMissing1"}`)),
			},
		},
		{
			Name: "move after itself is ignored",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeColumnMoved, ana, `{"columnId":"colTodo0001","after":"colTodo0001"}`)),
			},
		},
		{
			Name: "delete archives its cards with history entries",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"First","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"Second","after":"card0000001"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeColumnDeleted, ana, `{"columnId":"colTodo0001"}`)),
			},
		},
		{
			Name: "deleting the last remaining column is ignored",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, `{"name":"Single","columns":[{"columnId":"colTodo0001","title":"To do","done":false}]}`)),
				ev(2, ActorLinkOwner, pl(2, TypeColumnDeleted, ana, `{"columnId":"colTodo0001"}`)),
			},
		},
	}}

	files["cards.json"] = vectorFile{Name: "cards", Cases: []vectorCase{
		{
			Name: "create at top and after another card",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"Two","after":"card0000001"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardCreated, ana, `{"cardId":"card0000003","columnId":"colTodo0001","title":"Three","after":null}`)),
			},
		},
		{
			Name: "move within and across columns",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"Two","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardCreated, ana, `{"cardId":"card0000003","columnId":"colDoing001","title":"Three","after":null}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardMoved, ana, `{"cardId":"card0000001","columnId":"colDoing001","after":null}`)),
				ev(6, ActorLinkOwner, pl(6, TypeCardMoved, ana, `{"cardId":"card0000003","columnId":"colTodo0001","after":"card0000002"}`)),
			},
		},
		{
			Name: "update fields; start after due is ignored",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"Old title","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardUpdated, ana, `{"cardId":"card0000001","title":"  New title  ","description":"  keep spaces  ","priority":"high","startDate":"2026-01-01","dueDate":"2026-01-10"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardUpdated, ana, `{"cardId":"card0000001","startDate":"2026-02-01"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardUpdated, ana, `{"cardId":"card0000001","dueDate":null}`)),
			},
		},
		{
			Name: "delete removes the card",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"Two","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardDeleted, ana, `{"cardId":"card0000001"}`)),
			},
		},
	}}

	files["ordering.json"] = vectorFile{Name: "ordering", Cases: []vectorCase{
		{
			Name: "concurrent inserts after the same reference",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"Two","after":"card0000001"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardCreated, ana, `{"cardId":"card0000003","columnId":"colTodo0001","title":"Three","after":"card0000001"}`)),
			},
		},
		{
			Name: "move after a card in another column appends at the end",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"Two","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardCreated, ana, `{"cardId":"card0000003","columnId":"colDoing001","title":"Three","after":null}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardMoved, ana, `{"cardId":"card0000001","columnId":"colDoing001","after":"card0000002"}`)),
			},
		},
		{
			Name: "duplicate seq changes nothing and is not ignored",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)),
				{
					Seq: 2, ID: "evt0000000000000000002", Actor: ActorLinkOwner, TS: 1795770002000,
					Payload: json.RawMessage(pl(2, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"Two","after":null}`)),
				},
			},
		},
	}}

	files["archive.json"] = vectorFile{Name: "archive", Cases: []vectorCase{
		{
			Name: "archive, restore, edit while archived",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"Two","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardArchived, ana, `{"cardId":"card0000001"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardArchived, ana, `{"cardId":"card0000001"}`)),
				ev(6, ActorLinkOwner, pl(6, TypeCardMoved, ana, `{"cardId":"card0000001","columnId":"colDoing001","after":null}`)),
				ev(7, ActorLinkOwner, pl(7, TypeCardUpdated, ana, `{"cardId":"card0000001","title":"Renamed while archived"}`)),
				ev(8, ActorLinkOwner, pl(8, TypeCardRestored, ana, `{"cardId":"card0000001"}`)),
			},
		},
		{
			Name: "restore after the column was deleted goes to the first column",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colDoing001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardArchived, ana, `{"cardId":"card0000001"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeColumnDeleted, ana, `{"columnId":"colDoing001"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardRestored, ana, `{"cardId":"card0000001"}`)),
			},
		},
		{
			Name: "archive removes the middle card and keeps the order of the others",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"Two","after":"card0000001"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardCreated, ana, `{"cardId":"card0000003","columnId":"colTodo0001","title":"Three","after":"card0000002"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardArchived, ana, `{"cardId":"card0000002"}`)),
			},
		},
		{
			Name: "restore goes to the bottom of its column",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"Two","after":"card0000001"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardCreated, ana, `{"cardId":"card0000003","columnId":"colTodo0001","title":"Three","after":"card0000002"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardArchived, ana, `{"cardId":"card0000001"}`)),
				ev(6, ActorLinkOwner, pl(6, TypeCardRestored, ana, `{"cardId":"card0000001"}`)),
			},
		},
		{
			Name: "restore of a card that is not archived is ignored",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardRestored, ana, `{"cardId":"card0000001"}`)),
			},
		},
		{
			Name: "column deleted archives its two cards; restore goes to the first column",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colDoing001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colDoing001","title":"Two","after":"card0000001"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeColumnDeleted, ana, `{"columnId":"colDoing001"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardRestored, ana, `{"cardId":"card0000002"}`)),
				ev(6, ActorLinkOwner, pl(6, TypeCardRestored, ana, `{"cardId":"card0000001"}`)),
			},
		},
		{
			Name: "the only column cannot be deleted; restore follows the remaining column",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, `{"name":"Two","columns":[{"columnId":"colA0000001","title":"A","done":false},{"columnId":"colB0000001","title":"B","done":false}]}`)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colB0000001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardArchived, ana, `{"cardId":"card0000001"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeColumnDeleted, ana, `{"columnId":"colB0000001"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeColumnDeleted, ana, `{"columnId":"colA0000001"}`)),
				ev(6, ActorLinkOwner, pl(6, TypeCardRestored, ana, `{"cardId":"card0000001"}`)),
			},
		},
		{
			Name:   "archived cards and the card limit",
			Limits: &Limits{MaxCardsPerRoom: 2, MaxColumnsPerBoard: 4},
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"Two","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardArchived, ana, `{"cardId":"card0000001"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardCreated, ana, `{"cardId":"card0000003","columnId":"colTodo0001","title":"Three","after":null}`)),
			},
		},
		{
			// One column deleted whose list holds a card that was archived and restored again: both
			// cards are archived by the delete and each gets a `column.deleted` history entry.
			Name: "archive history",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colDoing001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardArchived, ana, `{"cardId":"card0000001"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardRestored, ana, `{"cardId":"card0000001"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colDoing001","title":"Two","after":"card0000001"}`)),
				ev(6, ActorLinkOwner, pl(6, TypeColumnDeleted, ana, `{"columnId":"colDoing001"}`)),
				ev(7, ActorLinkOwner, pl(7, TypeCardRestored, ana, `{"cardId":"card0000002"}`)),
			},
		},
	}}

	files["limits.json"] = vectorFile{Name: "limits", Cases: []vectorCase{
		{
			Name:   "limits never make the reducer ignore a create",
			Limits: &Limits{MaxCardsPerRoom: 3, MaxColumnsPerBoard: 4},
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"Two","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardCreated, ana, `{"cardId":"card0000003","columnId":"colTodo0001","title":"Three","after":null}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardCreated, ana, `{"cardId":"card0000004","columnId":"colTodo0001","title":"Four","after":null}`)),
				ev(6, ActorLinkOwner, pl(6, TypeCardArchived, ana, `{"cardId":"card0000001"}`)),
				ev(7, ActorLinkOwner, pl(7, TypeCardCreated, ana, `{"cardId":"card0000004","columnId":"colTodo0001","title":"Four again","after":null}`)),
				ev(8, ActorLinkOwner, pl(8, TypeColumnCreated, ana, `{"columnId":"colExtra001","title":"Extra","after":null}`)),
				ev(9, ActorLinkOwner, pl(9, TypeColumnCreated, ana, `{"columnId":"colExtra002","title":"Extra2","after":null}`)),
			},
		},
		{
			// A board that already holds more cards and columns than the current limits keeps
			// them and accepts every further create (OQ-21, PROTOCOL.md §4.4).
			Name:   "a lowered limit keeps every card",
			Limits: &Limits{MaxCardsPerRoom: 2, MaxColumnsPerBoard: 1},
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"Two","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardCreated, ana, `{"cardId":"card0000003","columnId":"colDoing001","title":"Three","after":null}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardCreated, ana, `{"cardId":"card0000004","columnId":"colDone0001","title":"Four","after":null}`)),
			},
		},
	}}

	longTitle200 := strings.Repeat("x", 200)
	longTitle201 := strings.Repeat("x", 201)
	files["invalid.json"] = vectorFile{Name: "invalid", Cases: []vectorCase{
		{
			Name: "invalid events are ignored and counted",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, "card.exploded", ana, `{"cardId":"card0000001"}`)),
				ev(3, ActorLinkOwner, fmt.Sprintf(`{"v":2,"type":%q,"by":%q,"at":%d,"data":{"cardId":"card0000001","title":"x"}}`, TypeCardUpdated, ana, 1795770000300)),
				ev(4, ActorLinkOwner, pl(4, TypeCardUpdated, "ai", `{"cardId":"card0000001","title":"x"}`)),
				ev(5, ActorLinkOwner, fmt.Sprintf(`{"v":1,"type":%q,"by":%q,"at":-1,"data":{"cardId":"card0000001","title":"x"}}`, TypeCardUpdated, ana)),
				ev(6, ActorLinkOwner, fmt.Sprintf(`{"v":1,"type":%q,"by":%q,"at":%d,"data":[1]}`, TypeCardUpdated, ana, 1795770000600)),
				ev(7, ActorLinkOwner, pl(7, TypeCardCreated, ana, fmt.Sprintf(`{"cardId":"card0000009","columnId":"colTodo0001","title":%q,"after":null}`, longTitle201))),
				ev(8, ActorLinkOwner, pl(8, TypeCardCreated, ana, fmt.Sprintf(`{"cardId":"card0000001","columnId":"colTodo0001","title":%q,"after":null}`, longTitle200))),
				ev(9, ActorLinkOwner, pl(9, TypeCardCreated, ana, `{"cardId":"card0000009","columnId":"colTodo0001","title":"   ","after":null}`)),
				ev(10, ActorLinkOwner, pl(10, TypeCardCreated, ana, `{"cardId":"card000001","columnId":"colTodo0001","title":"Ten chars","after":null}`)),
				ev(11, ActorLinkOwner, pl(11, TypeCardCreated, ana, `{"cardId":"card0000009","columnId":"colMissing1","title":"Missing column","after":null}`)),
				ev(12, ActorLinkOwner, pl(12, TypeCardMoved, ana, `{"cardId":"card0009999","columnId":"colTodo0001","after":null}`)),
				ev(13, ActorLinkOwner, pl(13, TypeRoomCreated, ana, roomCreated3)),
				ev(14, ActorLinkOwner, pl(14, TypeColumnUpdated, ana, `{"columnId":"colTodo0001"}`)),
				ev(15, ActorLinkOwner, pl(15, TypeCardUpdated, ana, `{"cardId":"card0000001","priority":"critical"}`)),
				ev(16, ActorLinkOwner, pl(16, TypeCardUpdated, ana, `{"cardId":"card0000001","dueDate":"2026-02-30"}`)),
			},
		},
	}}

	files["derived.json"] = vectorFile{Name: "derived", Cases: []vectorCase{
		{
			Name: "overdue flag with today; done-column card is not overdue",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardUpdated, ana, `{"cardId":"card0000001","dueDate":"2026-11-20"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colDone0001","title":"B","after":null}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardUpdated, ana, `{"cardId":"card0000002","dueDate":"2026-11-20"}`)),
			},
			ExpectedDerived: &derivedSpec{Today: "2026-12-01", Overdue: []string{"card0000001"}},
		},
	}}

	files["links.json"] = vectorFile{Name: "links", Cases: []vectorCase{
		{
			Name: "links add two and delete one",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeMemberJoined, ana, `{"memberId":"memberAna01","name":"Ana","kind":"human"}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"Docs card","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"https://example.com/docs","title":"Docs"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000002","url":"  http://a.b  ","title":"  Padded  "}`)),
				ev(6, ActorLinkOwner, pl(6, TypeLinkDeleted, ana, `{"cardId":"card0000001","linkId":"link0000001"}`)),
			},
		},
		{
			Name: "link url rule accepted",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"https://example.com","title":""}`)),
				ev(4, ActorLinkOwner, pl(4, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000002","url":"HTTP://EXAMPLE.COM/a?b#c","title":""}`)),
				ev(5, ActorLinkOwner, pl(5, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000003","url":"https://ex.com:8080/x","title":""}`)),
				ev(6, ActorLinkOwner, pl(6, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000004","url":"https://例え.jp/パス","title":""}`)),
				ev(7, ActorLinkOwner, pl(7, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000005","url":"https://a.b/`+strings.Repeat("x", 2000-12)+`","title":""}`)),
			},
		},
		{
			Name: "link url rule refused",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"ftp://x","title":""}`)),
				ev(4, ActorLinkOwner, pl(4, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"javascript:alert(1)","title":""}`)),
				ev(5, ActorLinkOwner, pl(5, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"https://","title":""}`)),
				ev(6, ActorLinkOwner, pl(6, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"https:///path","title":""}`)),
				ev(7, ActorLinkOwner, pl(7, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"https://ex ample.com","title":""}`)),
				ev(8, ActorLinkOwner, pl(8, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"https://ex.com/\u0007","title":""}`)),
				ev(9, ActorLinkOwner, pl(9, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"//example.com","title":""}`)),
				ev(10, ActorLinkOwner, pl(10, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"example.com","title":""}`)),
				ev(11, ActorLinkOwner, pl(11, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"","title":""}`)),
				ev(12, ActorLinkOwner, pl(12, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"https://a.b/`+strings.Repeat("x", 2000-12+1)+`","title":""}`)),
			},
		},
		{
			Name: "link title limits",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"https://a.b","title":"`+strings.Repeat("x", 200)+`"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000002","url":"https://a.b","title":"`+strings.Repeat("x", 201)+`"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000003","url":"https://c.d","title":""}`)),
			},
		},
		{
			Name: "link invalid events",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeLinkAdded, ana, `{"cardId":"card0009999","linkId":"link0000001","url":"https://a.b","title":""}`)),
				ev(4, ActorLinkOwner, pl(4, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"https://a.b","title":"One"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"https://a.b","title":"Two"}`)),
				ev(6, ActorLinkOwner, pl(6, TypeLinkDeleted, ana, `{"cardId":"card0000001","linkId":"link0009999"}`)),
				ev(7, ActorLinkOwner, pl(7, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000002","url":"https://a.b"}`)),
			},
		},
		{
			Name: "link history",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000001","url":"https://example.com","title":"Example"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeLinkAdded, ana, `{"cardId":"card0000001","linkId":"link0000002","url":"http://a.b","title":""}`)),
				ev(5, ActorLinkOwner, pl(5, TypeLinkDeleted, ana, `{"cardId":"card0000001","linkId":"link0000002"}`)),
			},
		},
	}}

	files["dependencies.json"] = vectorFile{Name: "dependencies", Cases: []vectorCase{
		{
			Name: "dependency add and remove",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"B","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"card0000002"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeDependencyRemoved, ana, `{"cardId":"card0000001","blockedBy":"card0000002"}`)),
			},
		},
		{
			Name: "dependency on itself is ignored",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"card0000001"}`)),
			},
		},
		{
			Name: "dependency twice: the second is ignored",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"B","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"card0000002"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"card0000002"}`)),
			},
		},
		{
			Name: "direct cycle: B by A, then A by B is ignored",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"B","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeDependencyAdded, ana, `{"cardId":"card0000002","blockedBy":"card0000001"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"card0000002"}`)),
			},
		},
		{
			Name: "long cycle: A by B, B by C, then C by A is ignored",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"B","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardCreated, ana, `{"cardId":"card0000003","columnId":"colTodo0001","title":"C","after":null}`)),
				ev(5, ActorLinkOwner, pl(5, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"card0000002"}`)),
				ev(6, ActorLinkOwner, pl(6, TypeDependencyAdded, ana, `{"cardId":"card0000002","blockedBy":"card0000003"}`)),
				ev(7, ActorLinkOwner, pl(7, TypeDependencyAdded, ana, `{"cardId":"card0000003","blockedBy":"card0000001"}`)),
			},
		},
		{
			Name: "diamond is not a cycle: all four applied",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"B","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardCreated, ana, `{"cardId":"card0000003","columnId":"colTodo0001","title":"C","after":null}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardCreated, ana, `{"cardId":"card0000004","columnId":"colTodo0001","title":"D","after":null}`)),
				ev(6, ActorLinkOwner, pl(6, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"card0000002"}`)),
				ev(7, ActorLinkOwner, pl(7, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"card0000003"}`)),
				ev(8, ActorLinkOwner, pl(8, TypeDependencyAdded, ana, `{"cardId":"card0000002","blockedBy":"card0000004"}`)),
				ev(9, ActorLinkOwner, pl(9, TypeDependencyAdded, ana, `{"cardId":"card0000003","blockedBy":"card0000004"}`)),
			},
		},
		{
			Name: "blocked derived: B moved to Done no longer blocks",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"B","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"card0000002"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardMoved, ana, `{"cardId":"card0000002","columnId":"colDone0001","after":null}`)),
			},
			ExpectedDerived: &derivedSpec{},
		},
		{
			// The first five events of the case above without the `done: false` one: the blocker
			// stays in a done column, so nothing is blocked.
			Name: "done column toggle: done true unblocks",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colDoing001","title":"B","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"card0000002"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeColumnUpdated, ana, `{"columnId":"colDoing001","done":true}`)),
			},
			ExpectedDerived: &derivedSpec{},
		},
		{
			Name: "blocked derived: B in Done does not block",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colDone0001","title":"B","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"card0000002"}`)),
			},
			ExpectedDerived: &derivedSpec{},
		},
		{
			Name: "archived blocker does not block",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"B","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"card0000002"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardArchived, ana, `{"cardId":"card0000002"}`)),
			},
			ExpectedDerived: &derivedSpec{},
		},
		{
			Name: "deleted blocker disappears from blockedBy",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colTodo0001","title":"B","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"card0000002"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardDeleted, ana, `{"cardId":"card0000002"}`)),
			},
		},
		{
			Name: "done column toggle blocks and unblocks",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeCardCreated, ana, `{"cardId":"card0000002","columnId":"colDoing001","title":"B","after":null}`)),
				ev(4, ActorLinkOwner, pl(4, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"card0000002"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeColumnUpdated, ana, `{"columnId":"colDoing001","done":true}`)),
				ev(6, ActorLinkOwner, pl(6, TypeColumnUpdated, ana, `{"columnId":"colDoing001","done":false}`)),
			},
			ExpectedDerived: &derivedSpec{Blocked: []string{"card0000001"}},
		},
		{
			Name: "column limit values",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeColumnUpdated, ana, `{"columnId":"colDoing001","limit":1}`)),
				ev(3, ActorLinkOwner, pl(3, TypeColumnUpdated, ana, `{"columnId":"colDoing001","limit":999}`)),
				ev(4, ActorLinkOwner, pl(4, TypeColumnUpdated, ana, `{"columnId":"colDoing001","limit":null}`)),
				ev(5, ActorLinkOwner, pl(5, TypeColumnUpdated, ana, `{"columnId":"colDoing001","limit":0}`)),
				ev(6, ActorLinkOwner, pl(6, TypeColumnUpdated, ana, `{"columnId":"colDoing001","limit":1000}`)),
				ev(7, ActorLinkOwner, pl(7, TypeColumnUpdated, ana, `{"columnId":"colDoing001","limit":2.5}`)),
				ev(8, ActorLinkOwner, pl(8, TypeColumnUpdated, ana, `{"columnId":"colDoing001","limit":"5"}`)),
				ev(9, ActorLinkOwner, pl(9, TypeColumnUpdated, ana, `{"columnId":"colMissing1","limit":5}`)),
				ev(10, ActorLinkOwner, pl(10, TypeColumnUpdated, ana, `{"columnId":"colDoing001"}`)),
			},
		},
		{
			Name: "dependency unknown card and remove missing are ignored",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(3, ActorLinkOwner, pl(3, TypeDependencyAdded, ana, `{"cardId":"card0009999","blockedBy":"card0000001"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"card0009999"}`)),
				ev(5, ActorLinkOwner, pl(5, TypeDependencyRemoved, ana, `{"cardId":"card0000001","blockedBy":"card0000002"}`)),
			},
		},
	}}

	// "constructor" is 11 base64url characters, so it is a valid id — and a key of
	// Object.prototype, which the browser must not treat as a special name (PROTOCOL.md §1).
	files["ids.json"] = vectorFile{Name: "ids", Cases: []vectorCase{
		{
			Name: "ids that are JavaScript prototype names",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated3)),
				ev(2, ActorLinkOwner, pl(2, TypeMemberJoined, ana, `{"memberId":"memberAna01","name":"Ana","kind":"human"}`)),
				ev(3, ActorLinkOwner, pl(3, TypeMemberRenamed, ana, `{"memberId":"constructor","name":"Eve"}`)),
				ev(4, ActorLinkOwner, pl(4, TypeCardCreated, ana, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`)),
				ev(5, ActorLinkOwner, pl(5, TypeCardAssigned, ana, `{"cardId":"card0000001","memberId":"constructor"}`)),
				ev(6, ActorLinkOwner, pl(6, TypeCardCreated, ana, `{"cardId":"constructor","columnId":"colTodo0001","title":"B","after":null}`)),
				ev(7, ActorLinkOwner, pl(7, TypeLabelCreated, ana, `{"labelId":"constructor","name":"bug","color":"red"}`)),
				ev(8, ActorLinkOwner, pl(8, TypeCardLabeled, ana, `{"cardId":"constructor","labelId":"constructor"}`)),
				ev(9, ActorLinkOwner, pl(9, TypeMemberJoined, ana, `{"memberId":"constructor","name":"Eve","kind":"human"}`)),
				ev(10, ActorLinkOwner, pl(10, TypeCardAssigned, ana, `{"cardId":"card0000001","memberId":"constructor"}`)),
				ev(11, ActorLinkOwner, pl(11, TypeDependencyAdded, ana, `{"cardId":"card0000001","blockedBy":"constructor"}`)),
			},
		},
	}}

	// actors.json: token authorship (PROTOCOL.md §4.5 rule 18, OQ-20). Every case starts with a
	// one-column room created by Ana under link:owner.
	const (
		roomCreated1 = `{"name":"Actors room","columns":[{"columnId":"colTodo0001","title":"To do","done":false}]}`
		tokA         = "tok_AAAAAAAAAAA"
		tokB         = "tok_BBBBBBBBBBB"
		actorTokA    = ActorTokenPrefix + "AAAAAAAAAAA"
		cardOne      = `{"cardId":"card0000001","columnId":"colTodo0001","title":"One","after":null}`
	)
	files["actors.json"] = vectorFile{Name: "actors", Cases: []vectorCase{
		{
			Name: "forged token by from a join link",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated1)),
				ev(2, ActorLinkEdit, pl(2, TypeCardCreated, tokA, cardOne)),
			},
		},
		{
			Name: "token posting as a person",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated1)),
				ev(2, actorTokA, pl(2, TypeCardCreated, ana, cardOne)),
				ev(3, actorTokA, pl(3, TypeCardCreated, tokB, cardOne)),
			},
		},
		{
			Name: "browser announces a new token",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated1)),
				ev(2, ActorLinkEdit, pl(2, TypeMemberJoined, ana, `{"memberId":"tok_AAAAAAAAAAA","name":"Agent A","kind":"agent"}`)),
				ev(3, ActorLinkEdit, pl(3, TypeMemberJoined, tokA, `{"memberId":"tok_AAAAAAAAAAA","name":"Agent A","kind":"agent"}`)),
				ev(4, ActorLinkEdit, pl(4, TypeMemberJoined, tokA, `{"memberId":"tok_BBBBBBBBBBB","name":"Agent B","kind":"agent"}`)),
			},
		},
		{
			Name: "token acts as itself",
			Events: []vectorEvent{
				ev(1, ActorLinkOwner, pl(1, TypeRoomCreated, ana, roomCreated1)),
				ev(2, actorTokA, pl(2, TypeCardCreated, tokA, cardOne)),
				ev(3, ActorLinkEdit, pl(3, TypeCardMoved, ana, `{"cardId":"card0000001","columnId":"colTodo0001","after":null}`)),
			},
		},
	}}

	return files
}

// TestVectors reads every *.json in testdata/vectors/events (glob plus the hand-written files
// below, no hard-coded list), applies each case's events to NewState(limits) and compares the
// canonical state with expectedState. The events come from buildVectorFiles for the files written
// there and mergeCases refuses a difference to the file on disk; a case that is only in the source
// gets its expectedState from the reducer once, with -update, and is then checked like any other.
func TestVectors(t *testing.T) {
	want := buildVectorFiles()
	paths := map[string]bool{}
	glob, err := filepath.Glob(filepath.Join(vectorsDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range glob {
		paths[p] = true
	}
	for base := range want {
		paths[filepath.Join(vectorsDir, base)] = true
	}
	if len(paths) == 0 {
		// No vector file at all is a failure, with and without -update: a vector run that checks
		// nothing must not look green.
		t.Fatalf("no vector files in %s", vectorsDir)
	}
	names := make([]string, 0, len(paths))
	for p := range paths {
		names = append(names, p)
	}
	sort.Strings(names)
	for _, path := range names {
		base := filepath.Base(path)
		t.Run(base, func(t *testing.T) {
			vf, ours := want[base]
			newNames := map[string]bool{}
			if ours {
				// Hand-written events; expectedState comes from disk when the file exists.
				var disk []vectorCase
				if data, err := os.ReadFile(path); err == nil {
					var diskFile vectorFile
					if err := json.Unmarshal(data, &diskFile); err != nil {
						t.Fatal(err)
					}
					disk = diskFile.Cases
				} else if !os.IsNotExist(err) {
					t.Fatal(err)
				}
				merged, adds, err := mergeCases(vf.Cases, disk, *update)
				if err != nil {
					t.Fatal(err)
				}
				for _, n := range adds {
					newNames[n] = true
				}
				vf.Cases = merged
			} else {
				data, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				if err := json.Unmarshal(data, &vf); err != nil {
					t.Fatal(err)
				}
			}
			if len(vf.Cases) == 0 {
				t.Fatalf("file %s has no case", base)
			}
			for ci := range vf.Cases {
				c := &vf.Cases[ci]
				t.Run(c.Name, func(t *testing.T) {
					if len(c.Events) == 0 {
						t.Fatal("case has no event")
					}
					l := Limits{}
					if c.Limits != nil {
						l = *c.Limits
					}
					st := NewState(l)
					for _, e := range c.Events {
						// The payload is applied from its raw JSON text, exactly as the browser
						// decodes it (PROTOCOL.md §4.2 "Decoding the payload"). The type is read
						// with exact keys: a payload that is not an object, or has no string
						// `type`, gives an empty type, which fails the §4.3 check below.
						var m map[string]json.RawMessage
						if err := json.Unmarshal(e.Payload, &m); err != nil {
							t.Fatalf("event seq %d: bad payload JSON: %v", e.Seq, err)
						}
						var typ string
						if raw, ok := m["type"]; ok {
							if err := json.Unmarshal(raw, &typ); err != nil {
								typ = ""
							}
						}
						if base != "invalid.json" && !allTypes[typ] {
							t.Fatalf("event type %q is not in PROTOCOL.md §4.3", typ)
						}
						env := Envelope{Seq: e.Seq, ID: e.ID, Actor: e.Actor, TS: e.TS}
						st.ApplyPlaintext(env, e.Payload)
					}
					got, err := st.CanonicalJSON()
					if err != nil {
						t.Fatal(err)
					}
					if len(c.ExpectedState) == 0 {
						// Only a case that mergeCases just reported as new may be filled here;
						// and only with -update.
						if !newNames[c.Name] {
							t.Fatal("expectedState missing (run with -update once)")
						}
						c.ExpectedState = json.RawMessage(got)
					}
					// The reducer output is compared with expectedState always, also with
					// -update: -update never turns a wrong state into the expected one.
					wantBytes, err := canonicalize(c.ExpectedState)
					if err != nil {
						t.Fatal(err)
					}
					gotBytes, err := canonicalize(got)
					if err != nil {
						t.Fatal(err)
					}
					if !bytes.Equal(gotBytes, wantBytes) {
						t.Errorf("state mismatch\n got: %s\nwant: %s", gotBytes, wantBytes)
					}
					checkDerived(t, st, c, base)
				})
			}
			if ours && len(newNames) > 0 {
				writeVectorFile(t, path, vf)
			}
		})
	}
}

// mergeCases joins the hand-written source cases of a buildVectorFiles file with the cases on
// disk, matched by name. A case on disk keeps its expectedState; its events, limits and
// expectedDerived must equal the source. A source case missing on disk is new: it is returned
// in newNames and is allowed only when update is true. -update never changes a case on disk.
func mergeCases(source, disk []vectorCase, update bool) (cases []vectorCase, newNames []string, err error) {
	onDisk := make(map[string]vectorCase, len(disk))
	for _, c := range disk {
		if _, dup := onDisk[c.Name]; dup {
			return nil, nil, fmt.Errorf("duplicate case name %q", c.Name)
		}
		onDisk[c.Name] = c
	}
	seen := make(map[string]bool, len(source))
	cases = make([]vectorCase, 0, len(source))
	for _, src := range source {
		if seen[src.Name] {
			return nil, nil, fmt.Errorf("duplicate case name %q", src.Name)
		}
		seen[src.Name] = true
		d, ok := onDisk[src.Name]
		if !ok {
			if !update {
				return nil, nil, fmt.Errorf("new case %q has no expectedState: run -update once, then check it by hand (vector_facts_test.go)", src.Name)
			}
			newNames = append(newNames, src.Name)
			cases = append(cases, src)
			continue
		}
		same, err := sameCaseContent(src, d)
		if err != nil {
			return nil, nil, fmt.Errorf("case %q: %w", src.Name, err)
		}
		if !same {
			return nil, nil, fmt.Errorf("case %q: events, limits or expectedDerived differ between buildVectorFiles and the file on disk; -update never changes an existing case: edit both by hand", src.Name)
		}
		c := src
		c.ExpectedState = d.ExpectedState
		cases = append(cases, c)
	}
	for _, d := range disk {
		if !seen[d.Name] {
			return nil, nil, fmt.Errorf("case %q is on disk but not in buildVectorFiles", d.Name)
		}
	}
	return cases, newNames, nil
}

// sameCaseContent reports whether the source and the disk case hold the same events, limits and
// expectedDerived. Values are compared after canonicalisation, so formatting does not matter but a
// changed value does. A nil ExpectedDerived (`null`) differs from an empty `{}` one.
func sameCaseContent(src, disk vectorCase) (bool, error) {
	events, err := canonicalValue(src.Events)
	if err != nil {
		return false, err
	}
	diskEvents, err := canonicalValue(disk.Events)
	if err != nil {
		return false, err
	}
	if !bytes.Equal(events, diskEvents) {
		return false, nil
	}
	if (src.Limits == nil) != (disk.Limits == nil) {
		return false, nil
	}
	if src.Limits != nil && *src.Limits != *disk.Limits {
		return false, nil
	}
	derived, err := canonicalValue(src.ExpectedDerived)
	if err != nil {
		return false, err
	}
	diskDerived, err := canonicalValue(disk.ExpectedDerived)
	if err != nil {
		return false, err
	}
	return bytes.Equal(derived, diskDerived), nil
}

// canonicalValue marshals v and canonicalises it, so two values compare equal whatever their key
// order or spacing.
func canonicalValue(v any) ([]byte, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return canonicalize(raw)
}

// checkDerived compares the derived flags (PROTOCOL.md §13) when the case has expectedDerived.
func checkDerived(t *testing.T, st *State, c *vectorCase, base string) {
	t.Helper()
	if c.ExpectedDerived == nil {
		return
	}
	d := c.ExpectedDerived
	if len(d.Overdue) > 0 && d.Today == "" {
		t.Fatalf("%s/%s: overdue without today is a malformed vector", base, c.Name)
	}
	var overdue, blocked []string
	for id := range st.Cards {
		if st.Overdue(id, d.Today) {
			overdue = append(overdue, id)
		}
		if st.Blocked(id) {
			blocked = append(blocked, id)
		}
	}
	sort.Strings(overdue)
	sort.Strings(blocked)
	if !slices.Equal(overdue, d.Overdue) {
		t.Errorf("overdue = %v, want %v", overdue, d.Overdue)
	}
	if !slices.Equal(blocked, d.Blocked) {
		t.Errorf("blocked = %v, want %v", blocked, d.Blocked)
	}
}

// writeVectorFile writes a vector file with sorted keys, no HTML escaping, indent "  " and a
// trailing newline — the same writer settings as the crypto vectors.
func writeVectorFile(t *testing.T, path string, vf vectorFile) {
	t.Helper()
	raw, err := json.Marshal(vf)
	if err != nil {
		t.Fatal(err)
	}
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
}

const decodeVectorsPath = "../../testdata/vectors/decode.json"

// decodeVectorFile is the layout of testdata/vectors/decode.json (PROTOCOL.md §4.2 "Decoding the
// payload", §13): raw payload text, hand-written, with only the checked fields in `expect`.
type decodeVectorFile struct {
	Version int          `json:"version"`
	Note    string       `json:"note"`
	Cases   []decodeCase `json:"cases"`
}

type decodeCase struct {
	Name   string        `json:"name"`
	Events []decodeEvent `json:"events"`
	Expect struct {
		LastSeq *int64   `json:"lastSeq"`
		Ignored *int     `json:"ignored"`
		Name    *string  `json:"name"`
		Columns []string `json:"columns"`
		Cards   map[string]struct {
			Title    string `json:"title"`
			Archived bool   `json:"archived"`
		} `json:"cards"`
		Members map[string]struct {
			Name string `json:"name"`
		} `json:"members"`
		Labels map[string]struct {
			Name string `json:"name"`
		} `json:"labels"`
	} `json:"expect"`
}

// decodeEvent is the plaintext of one event: a JSON string (its UTF-8 bytes), or {"b64u": "…"} for
// bytes a JSON string cannot hold.
type decodeEvent []byte

func (e *decodeEvent) UnmarshalJSON(b []byte) error {
	var text string
	if err := json.Unmarshal(b, &text); err == nil {
		*e = []byte(text)
		return nil
	}
	var raw struct {
		B64U string `json:"b64u"`
	}
	if err := json.Unmarshal(b, &raw); err != nil {
		return err
	}
	var err error
	*e, err = crypto.DecodeB64U(raw.B64U)
	return err
}

// TestDecodeVectors runs every case of testdata/vectors/decode.json: the raw payload text is
// decoded, validated and applied by the Go reducer, so a decoding difference from the browser
// fails here (and in the TypeScript "decode vectors" block). The file is hand-written; -update
// never writes it.
func TestDecodeVectors(t *testing.T) {
	data, err := os.ReadFile(decodeVectorsPath)
	if err != nil {
		t.Fatalf("read decode vectors: %v", err)
	}
	var vf decodeVectorFile
	if err := json.Unmarshal(data, &vf); err != nil {
		t.Fatalf("decode vectors: %v", err)
	}
	if len(vf.Cases) == 0 {
		t.Fatal("decode.json has no case")
	}
	for _, c := range vf.Cases {
		t.Run(c.Name, func(t *testing.T) {
			if len(c.Events) == 0 {
				t.Fatal("case has no event")
			}
			st := NewState(Limits{})
			for i, text := range c.Events {
				seq := int64(i + 1)
				env := Envelope{
					Seq:   seq,
					ID:    fmt.Sprintf("evt%019d", seq),
					Actor: ActorLinkOwner,
					TS:    1795770000000 + seq*1000,
				}
				st.ApplyPlaintext(env, text)
			}
			checkDecodeExpect(t, st, c)
		})
	}
}

// checkDecodeExpect compares every field the case's `expect` holds; absent fields are not checked.
func checkDecodeExpect(t *testing.T, st *State, c decodeCase) {
	t.Helper()
	if c.Expect.LastSeq != nil && st.LastSeq != *c.Expect.LastSeq {
		t.Errorf("lastSeq = %d, want %d", st.LastSeq, *c.Expect.LastSeq)
	}
	if c.Expect.Ignored != nil && st.Ignored != *c.Expect.Ignored {
		t.Errorf("ignored = %d, want %d", st.Ignored, *c.Expect.Ignored)
	}
	if c.Expect.Name != nil && st.Name != *c.Expect.Name {
		t.Errorf("name = %q, want %q", st.Name, *c.Expect.Name)
	}
	if c.Expect.Columns != nil {
		got := make([]string, 0, len(st.Columns))
		for _, col := range st.Columns {
			got = append(got, col.ColumnID)
		}
		if !slices.Equal(got, c.Expect.Columns) {
			t.Errorf("columns = %v, want %v", got, c.Expect.Columns)
		}
	}
	if c.Expect.Cards != nil {
		if len(st.Cards) != len(c.Expect.Cards) {
			t.Errorf("cards = %d, want %d", len(st.Cards), len(c.Expect.Cards))
		}
		for id, want := range c.Expect.Cards {
			card, ok := st.Cards[id]
			if !ok {
				t.Errorf("card %s is missing", id)
				continue
			}
			if card.Title != want.Title || card.Archived != want.Archived {
				t.Errorf("card %s = {title %q, archived %v}, want {title %q, archived %v}",
					id, card.Title, card.Archived, want.Title, want.Archived)
			}
		}
	}
	if c.Expect.Members != nil {
		if len(st.Members) != len(c.Expect.Members) {
			t.Errorf("members = %d, want %d", len(st.Members), len(c.Expect.Members))
		}
		for id, want := range c.Expect.Members {
			member, ok := st.Members[id]
			if !ok {
				t.Errorf("member %s is missing", id)
				continue
			}
			if member.Name != want.Name {
				t.Errorf("member %s name = %q, want %q", id, member.Name, want.Name)
			}
		}
	}
	if c.Expect.Labels != nil {
		if len(st.Labels) != len(c.Expect.Labels) {
			t.Errorf("labels = %d, want %d", len(st.Labels), len(c.Expect.Labels))
		}
		for id, want := range c.Expect.Labels {
			if got := st.Labels[id].Name; got != want.Name {
				t.Errorf("label %s name = %q, want %q", id, got, want.Name)
			}
		}
	}
}

// TestLimitFacts pins the facts about the room limits of PROTOCOL.md §4.4 (OQ-21, option C) on the
// hand-written cases of buildVectorFiles: a lowered card or column limit never makes the reducer
// ignore a create, and the limits still ride on the state for the sending side. The expected
// numbers are written from the rule, not taken from the reducer's output.
func TestLimitFacts(t *testing.T) {
	facts := []struct {
		file, name             string
		columns, cards         int
		archived, ignoredCount int
		lastSeq                int64
	}{
		// Limits 2 cards / 4 columns. seq 5 creates card0000003 although the board already holds
		// its card limit of 2 (archived cards count): 3 cards, one of them archived, none ignored.
		{"archive.json", "archived cards and the card limit", 3, 3, 1, 0, 5},
		// Limits 3 cards / 4 columns. seq 5 creates card0000004 (a fourth card beyond the limit),
		// seq 7 repeats an existing card id and is ignored, seq 8 and 9 add two columns beyond the
		// column limit: 5 columns.
		{"limits.json", "limits never make the reducer ignore a create", 5, 4, 1, 1, 9},
		// Limits 2 cards / 1 column. The room starts with 3 columns and then receives 4 cards.
		{"limits.json", "a lowered limit keeps every card", 3, 4, 0, 0, 5},
	}
	files := buildVectorFiles()
	for _, f := range facts {
		t.Run(f.file+"/"+f.name, func(t *testing.T) {
			vf, ok := files[f.file]
			if !ok {
				t.Fatalf("vector file %s is not built", f.file)
			}
			var found *vectorCase
			for i := range vf.Cases {
				if vf.Cases[i].Name == f.name {
					found = &vf.Cases[i]
				}
			}
			if found == nil {
				t.Fatalf("case %q is missing from %s", f.name, f.file)
			}
			st := replayCase(t, *found)
			if len(st.Columns) != f.columns {
				t.Errorf("columns = %d, want %d", len(st.Columns), f.columns)
			}
			if len(st.Cards) != f.cards {
				t.Errorf("cards = %d, want %d", len(st.Cards), f.cards)
			}
			archived := 0
			for _, c := range st.Cards {
				if c.Archived {
					archived++
				}
			}
			if archived != f.archived {
				t.Errorf("archived cards = %d, want %d", archived, f.archived)
			}
			if st.Ignored != f.ignoredCount {
				t.Errorf("ignored = %d, want %d", st.Ignored, f.ignoredCount)
			}
			if st.LastSeq != f.lastSeq {
				t.Errorf("lastSeq = %d, want %d", st.LastSeq, f.lastSeq)
			}
			// The limits stay on the state as data: the sending app reads them (P4-07, P3-05).
			if found.Limits != nil && st.Limits() != *found.Limits {
				t.Errorf("limits = %+v, want %+v", st.Limits(), *found.Limits)
			}
		})
	}
}

// replayCase applies a hand-written case's events to a new state with the case's limits.
func replayCase(t *testing.T, c vectorCase) *State {
	t.Helper()
	l := Limits{}
	if c.Limits != nil {
		l = *c.Limits
	}
	st := NewState(l)
	for _, e := range c.Events {
		st.ApplyPlaintext(Envelope{Seq: e.Seq, ID: e.ID, Actor: e.Actor, TS: e.TS}, e.Payload)
	}
	return st
}

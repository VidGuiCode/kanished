// Package mcptest holds an in-memory room for the tests of the MCP tools (P3-04 … P3-07): no HTTP,
// no crypto, the real reducer.
package mcptest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/store"
)

// baseTS is the envelope time of seq 0 for appended events: ts = baseTS + seq.
const baseTS = 1795770000000

// FakeRoom is a RoomClient (internal/mcp) over an in-memory state.
type FakeRoom struct {
	Actor    string           // envelope actor for appended events, e.g. "token:x1Yz9AbCdEf"
	Payloads []events.Payload // every appended payload, in order
	Meta     store.RoomMeta
	Lim      events.Limits
	Loads    int   // number of Load calls (P3-05 tests that some tools do not load)
	Err      error // when set, every method that returns an error returns it

	// FailAppendN makes the Append call with this number (1-based, counted over the room's life)
	// fail with FailAppendErr, or with a plain transport error when FailAppendErr is nil (P3-05).
	FailAppendN   int
	FailAppendErr error

	// BeforeAppend, when set, runs before the Append call with number n (1-based) takes the room's
	// lock, so a test can Seed a change that another client posted at the same moment.
	BeforeAppend func(n int)

	// ReadsAfterAppend, when set, stands for a room that cannot be read after a write: Applied then
	// does not know an appended event until a later Load worked, and each Load after the first Append
	// asks this function for its error (nil: the read works).
	ReadsAfterAppend func() error

	Gone map[string]bool // the answer of Revoked

	mu      sync.Mutex
	state   *events.State
	seq     int64
	appends int
	applied map[int64]bool // whether the reducer applied each appended event
	read    int64          // the seq the last Load reached
}

// NewFakeRoom returns an empty room whose appended events carry actor.
func NewFakeRoom(actor string, l events.Limits) *FakeRoom {
	return &FakeRoom{Actor: actor, Lim: l, state: events.NewState(l), applied: map[int64]bool{}}
}

// Seed applies payloads as the room's people would post them: under "link:owner", except a
// payload whose by is a token member "tok_<id>", which is posted under its own actor
// "token:<id>" (PROTOCOL.md §4.5 rule 18). The envelope time is the payload's at when it is set,
// else baseTS + seq. A payload the reducer ignores fails the test: a fixture never relies on it.
func (f *FakeRoom) Seed(t testing.TB, ps ...events.Payload) {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	for i, p := range ps {
		f.seq++
		actor := events.ActorLinkOwner
		if tok, ok := strings.CutPrefix(p.By, "tok_"); ok {
			actor = events.ActorTokenPrefix + tok
		}
		ts := p.At
		if ts <= 0 {
			ts = baseTS + f.seq
		}
		env := events.Envelope{Seq: f.seq, ID: fmt.Sprintf("seed%018d", f.seq), Actor: actor, TS: ts}
		if !f.state.Apply(env, p) {
			t.Fatalf("seed payload %d (%s) was ignored", i, p.Type)
		}
	}
}

// State returns the current state (the caller must not modify it).
func (f *FakeRoom) State() *events.State {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.state
}

// Load returns the current state and counts the call.
func (f *FakeRoom) Load(_ context.Context) (*events.State, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Loads++
	if f.Err != nil {
		return nil, f.Err
	}
	if f.ReadsAfterAppend != nil && f.appends > 0 {
		if err := f.ReadsAfterAppend(); err != nil {
			return nil, err
		}
	}
	f.read = f.seq
	return f.state, nil
}

// Append validates the payload, applies it under f.Actor at ts = baseTS + seq and records it. An
// invalid payload is an error, so tests catch a tool that posts a bad event.
func (f *FakeRoom) Append(_ context.Context, p events.Payload) (int64, error) {
	f.mu.Lock()
	n := f.appends + 1
	f.mu.Unlock()
	if f.BeforeAppend != nil {
		f.BeforeAppend(n)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.Err != nil {
		return 0, f.Err
	}
	f.appends++
	if f.appends == f.FailAppendN {
		if f.FailAppendErr != nil {
			return 0, f.FailAppendErr
		}
		return 0, errors.New("fake room: connection reset")
	}
	if err := events.Validate(p); err != nil {
		return 0, fmt.Errorf("fake room: invalid payload: %w", err)
	}
	f.seq++
	env := events.Envelope{Seq: f.seq, ID: fmt.Sprintf("evt%019d", f.seq), Actor: f.Actor, TS: baseTS + f.seq}
	f.applied[f.seq] = f.state.Apply(env, p)
	f.Payloads = append(f.Payloads, p)
	return f.seq, nil
}

// Applied reports whether the reducer applied the appended event with that seq.
func (f *FakeRoom) Applied(seq int64) (applied, known bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.ReadsAfterAppend != nil && f.read < seq {
		return false, false
	}
	applied, known = f.applied[seq]
	return applied, known
}

// Info returns Meta with LastSeq set to the room's last seq.
func (f *FakeRoom) Info(_ context.Context) (store.RoomMeta, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.Err != nil {
		return store.RoomMeta{}, f.Err
	}
	m := f.Meta
	m.LastSeq = f.seq
	return m, nil
}

// Limits returns Lim.
func (f *FakeRoom) Limits() events.Limits { return f.Lim }

// Revoked returns Gone.
func (f *FakeRoom) Revoked() map[string]bool { return f.Gone }

// P builds a payload for Seed: by, the time (UTC, "2006-01-02 15:04"; "" leaves at unset), the type
// and the data as JSON text.
func P(t testing.TB, by, at, typ, data string) events.Payload {
	t.Helper()
	var ms int64
	if at != "" {
		tm, err := time.Parse("2006-01-02 15:04", at)
		if err != nil {
			t.Fatalf("bad fixture time %q: %v", at, err)
		}
		ms = tm.UTC().UnixMilli()
	}
	if !json.Valid([]byte(data)) {
		t.Fatalf("bad fixture data for %s: %s", typ, data)
	}
	return events.Payload{V: 1, Type: typ, By: by, At: ms, Data: json.RawMessage(data)}
}

// Fixture ids of BoardFixture (P3-04 step 7 examples).
const (
	FixtureRoomID = "Qm9hcmQxMjM0NTY3ODkwMT"
	FixtureAna    = "m3mb3rAna01"
	FixtureToken  = "x1Yz9AbCdEf"
	FixtureAgent  = "tok_" + FixtureToken
)

// BoardFixture seeds the board of the P3-04 Markdown examples: room "Website relaunch" with To do
// (limit 5), Doing and Done; Ana and the token "Claude backend"; labels copy (blue) and bug (red);
// the archived card c4rd0000005 "Old idea" in To do; c4rd0000001 with description, checklist,
// links, comments and a blocker; c4rd0000009 blocked by c4rd0000001. Appended events carry the
// fixture token's actor.
func BoardFixture(t testing.TB) *FakeRoom {
	t.Helper()
	f := NewFakeRoom(events.ActorTokenPrefix+FixtureToken, events.Limits{})
	f.Meta = store.RoomMeta{ID: FixtureRoomID}
	a, tok := FixtureAna, FixtureAgent
	f.Seed(t,
		P(t, a, "2026-11-10 09:00", events.TypeRoomCreated, `{"name":"Website relaunch","columns":[`+
			`{"columnId":"c0lTodo0001","title":"To do","done":false},`+
			`{"columnId":"c0lDoing001","title":"Doing","done":false},`+
			`{"columnId":"c0lDone0001","title":"Done","done":true}]}`),
		P(t, a, "2026-11-10 09:01", events.TypeMemberJoined, `{"memberId":"m3mb3rAna01","name":"Ana","kind":"human"}`),
		P(t, a, "2026-11-10 09:02", events.TypeMemberJoined, `{"memberId":"tok_x1Yz9AbCdEf","name":"Claude backend","kind":"agent"}`),
		P(t, a, "2026-11-10 09:03", events.TypeColumnUpdated, `{"columnId":"c0lTodo0001","limit":5}`),
		P(t, a, "2026-11-10 09:04", events.TypeLabelCreated, `{"labelId":"l4b3l000001","name":"copy","color":"blue"}`),
		P(t, a, "2026-11-10 09:05", events.TypeLabelCreated, `{"labelId":"l4b3l000002","name":"bug","color":"red"}`),
		P(t, a, "2026-11-10 09:14", events.TypeCardCreated, `{"cardId":"c4rd0000001","columnId":"c0lTodo0001","title":"Write landing copy","after":null}`),
		P(t, a, "2026-11-10 09:15", events.TypeCardCreated, `{"cardId":"c4rd0000002","columnId":"c0lTodo0001","title":"Fix footer","after":"c4rd0000001"}`),
		P(t, a, "2026-11-10 09:16", events.TypeCardCreated, `{"cardId":"c4rd0000007","columnId":"c0lTodo0001","title":"Choose tone of voice","after":"c4rd0000002"}`),
		P(t, a, "2026-11-10 09:17", events.TypeCardCreated, `{"cardId":"c4rd0000005","columnId":"c0lTodo0001","title":"Old idea","after":"c4rd0000007"}`),
		P(t, a, "2026-11-10 09:18", events.TypeCardArchived, `{"cardId":"c4rd0000005"}`),
		P(t, a, "2026-11-10 09:19", events.TypeCardCreated, `{"cardId":"c4rd0000003","columnId":"c0lDoing001","title":"Deploy preview","after":null}`),
		P(t, a, "2026-11-10 09:20", events.TypeCardCreated, `{"cardId":"c4rd0000009","columnId":"c0lDoing001","title":"Publish page","after":"c4rd0000003"}`),
		P(t, a, "2026-11-10 09:21", events.TypeCardCreated, `{"cardId":"c4rd0000004","columnId":"c0lDone0001","title":"Pick domain","after":null}`),
		P(t, a, "2026-11-10 09:22", events.TypeCardUpdated, `{"cardId":"c4rd0000001","description":"We need copy for the hero section.","priority":"high","startDate":"2026-11-10","dueDate":"2026-11-20"}`),
		P(t, a, "2026-11-10 09:23", events.TypeCardAssigned, `{"cardId":"c4rd0000001","memberId":"m3mb3rAna01"}`),
		P(t, a, "2026-11-10 09:24", events.TypeCardAssigned, `{"cardId":"c4rd0000001","memberId":"ai"}`),
		P(t, a, "2026-11-10 09:25", events.TypeCardLabeled, `{"cardId":"c4rd0000001","labelId":"l4b3l000001"}`),
		P(t, a, "2026-11-10 09:26", events.TypeChecklistAdded, `{"cardId":"c4rd0000001","itemId":"it3m0000001","text":"Draft headline","after":null}`),
		P(t, a, "2026-11-10 09:27", events.TypeChecklistAdded, `{"cardId":"c4rd0000001","itemId":"it3m0000002","text":"Draft body","after":"it3m0000001"}`),
		P(t, a, "2026-11-10 09:28", events.TypeChecklistUpdated, `{"cardId":"c4rd0000001","itemId":"it3m0000001","done":true}`),
		P(t, a, "2026-11-10 09:29", events.TypeLinkAdded, `{"cardId":"c4rd0000001","linkId":"l1nk0000001","url":"https://example.com/brief","title":"Brief"}`),
		P(t, a, "2026-11-10 09:30", events.TypeLinkAdded, `{"cardId":"c4rd0000001","linkId":"l1nk0000002","url":"https://example.com/raw","title":""}`),
		P(t, a, "2026-11-10 09:31", events.TypeDependencyAdded, `{"cardId":"c4rd0000001","blockedBy":"c4rd0000007"}`),
		P(t, a, "2026-11-10 09:32", events.TypeDependencyAdded, `{"cardId":"c4rd0000009","blockedBy":"c4rd0000001"}`),
		P(t, a, "2026-11-10 09:33", events.TypeCardLabeled, `{"cardId":"c4rd0000002","labelId":"l4b3l000002"}`),
		P(t, a, "2026-11-10 09:34", events.TypeCardUpdated, `{"cardId":"c4rd0000003","priority":"urgent"}`),
		P(t, a, "2026-11-10 09:35", events.TypeCardAssigned, `{"cardId":"c4rd0000003","memberId":"tok_x1Yz9AbCdEf"}`),
		P(t, a, "2026-11-11 10:02", events.TypeCommentAdded, `{"cardId":"c4rd0000001","commentId":"c0mm3nt0001","text":"Please keep it short."}`),
		P(t, tok, "2026-11-12 08:00", events.TypeCommentAdded, `{"cardId":"c4rd0000001","commentId":"c0mm3nt0002","text":"Draft is in teh brief."}`),
		P(t, tok, "2026-11-12 08:05", events.TypeCommentEdited, `{"cardId":"c4rd0000001","commentId":"c0mm3nt0002","text":"Draft is in the brief."}`),
	)
	return f
}

package mcptest

import (
	"context"
	"errors"
	"testing"

	"github.com/VidGuiCode/kanished/internal/events"
)

func TestFakeRoomAppend(t *testing.T) {
	f := NewFakeRoom("token:x1Yz9AbCdEf", events.Limits{MaxCardsPerRoom: 7})
	f.Seed(t, P(t, FixtureAna, "", events.TypeRoomCreated, `{"name":"R","columns":[{"columnId":"colTodo0001","title":"To do","done":false}]}`))
	ctx := context.Background()
	seq, err := f.Append(ctx, P(t, FixtureAgent, "", events.TypeCardCreated, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`))
	if err != nil || seq != 2 {
		t.Fatalf("append: %d %v", seq, err)
	}
	st, err := f.Load(ctx)
	if err != nil || st.Cards["card0000001"] == nil || st.Audit[1].Actor != "token:x1Yz9AbCdEf" || f.Loads != 1 {
		t.Fatalf("load after append: %v %+v loads %d", err, st.Audit, f.Loads)
	}
	if len(f.Payloads) != 1 || f.Payloads[0].Type != events.TypeCardCreated {
		t.Fatalf("payloads: %+v", f.Payloads)
	}
	if _, err := f.Append(ctx, P(t, FixtureAgent, "", events.TypeCardCreated, `{"cardId":"bad","columnId":"colTodo0001","title":"A","after":null}`)); err == nil {
		t.Fatal("an invalid payload was accepted")
	}
	if len(f.Payloads) != 1 {
		t.Fatal("an invalid payload was recorded")
	}
	m, err := f.Info(ctx)
	if err != nil || m.LastSeq != 2 {
		t.Fatalf("info: %+v %v", m, err)
	}
	if f.Limits().MaxCardsPerRoom != 7 {
		t.Fatalf("limits: %+v", f.Limits())
	}
	f.Gone = map[string]bool{FixtureAgent: true}
	if !f.Revoked()[FixtureAgent] {
		t.Fatal("Revoked is not Gone")
	}
	if f.State() != st {
		t.Fatal("State is not the loaded state")
	}
}

func TestFakeRoomErr(t *testing.T) {
	f := NewFakeRoom("token:x1Yz9AbCdEf", events.Limits{})
	f.Err = errors.New("down")
	ctx := context.Background()
	if _, err := f.Load(ctx); err != f.Err {
		t.Errorf("load: %v", err)
	}
	if _, err := f.Append(ctx, events.Payload{}); err != f.Err {
		t.Errorf("append: %v", err)
	}
	if _, err := f.Info(ctx); err != f.Err {
		t.Errorf("info: %v", err)
	}
}

func TestBoardFixtureSeedsTheExampleBoard(t *testing.T) {
	st := BoardFixture(t).State()
	if st.Name != "Website relaunch" || st.LastSeq != 31 || st.Ignored != 0 || len(st.Cards) != 7 {
		t.Fatalf("fixture: name %q lastSeq %d ignored %d cards %d", st.Name, st.LastSeq, st.Ignored, len(st.Cards))
	}
	if c := st.Cards["c4rd0000001"]; len(c.Comments) != 2 || !c.Comments[1].Edited || c.Comments[1].By != FixtureAgent {
		t.Fatalf("comments: %+v", c.Comments)
	}
}

// fatalRecorder records Fatalf instead of stopping, so the fixture guards can be tested.
type fatalRecorder struct {
	testing.TB
	failed bool
}

func (r *fatalRecorder) Helper()               {}
func (r *fatalRecorder) Fatalf(string, ...any) { r.failed = true }

func TestSeedAndPGuards(t *testing.T) {
	r := &fatalRecorder{TB: t}
	f := NewFakeRoom("token:x1Yz9AbCdEf", events.Limits{})
	// A card in a room that does not exist is ignored: Seed reports it.
	f.Seed(r, events.Payload{V: 1, Type: events.TypeCardArchived, By: FixtureAna, Data: []byte(`{"cardId":"card0000001"}`)})
	if !r.failed {
		t.Error("an ignored seed payload was not reported")
	}
	r.failed = false
	P(r, FixtureAna, "not a time", events.TypeRoomCreated, `{}`)
	if !r.failed {
		t.Error("a bad time was not reported")
	}
	r.failed = false
	P(r, FixtureAna, "", events.TypeRoomCreated, `{`)
	if !r.failed {
		t.Error("bad JSON was not reported")
	}
	if p := P(t, FixtureAna, "2026-11-10 09:14", events.TypeRoomCreated, `{}`); p.At != 1794302040000 {
		t.Errorf("at = %d", p.At)
	}
}

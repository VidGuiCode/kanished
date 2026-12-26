package server

import (
	"io"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unsafe"

	"github.com/VidGuiCode/kanished/internal/store"
)

// TestClockStep: time that passes is no step, whatever the readings are made of.
func TestClockStep(t *testing.T) {
	now := time.Now()
	for name, c := range map[string][2]time.Time{
		"time passed":            {now, now.Add(3 * time.Hour)},
		"no time passed":         {now, now},
		"without a steady clock": {time.UnixMilli(1000), time.UnixMilli(900_000_000)},
	} {
		if got := clockStep(c[0], c[1]); got != 0 {
			t.Errorf("%s: %s, want 0", name, got)
		}
	}
	for _, step := range []time.Duration{time.Hour, -time.Hour} {
		later := setBy(t, now.Add(3*time.Minute), step)
		if got := clockStep(now, later); got != step {
			t.Errorf("a clock set by %s, 3 minutes later: %s", step, got)
		}
	}
}

// setBy returns now as it is read when the clock was set by step: the clock shows another time, and the time
// that passed is the same. No function of the time package makes one, so it changes the seconds inside of the
// value and checks that they are what it takes them for.
func setBy(t *testing.T, now time.Time, step time.Duration) time.Time {
	t.Helper()
	set := now
	*(*uint64)(unsafe.Pointer(&set)) += uint64(int64(step/time.Second) << 30)
	if passed, shown := set.Sub(now), set.Round(0).Sub(now.Round(0)); passed != 0 || shown != step {
		t.Fatalf("time.Time is made in another way now: %s passed, the clock shows %s more", passed, shown)
	}
	return set
}

// TestClockSet: when the clock is set while the server runs, forward or back, nothing is deleted for its age
// until it was steady for the same time as after a start.
func TestClockSet(t *testing.T) {
	for name, step := range map[string]time.Duration{"forward": 400 * 24 * time.Hour, "back": -400 * 24 * time.Hour} {
		t.Run(name, func(t *testing.T) {
			log := &syncBuffer{}
			s, clock := newRecordServer(t, log, nil)
			// No time passes in this test, so all that the clock moves between two looks is a step.
			s.clockStep = func(from, to time.Time) time.Duration { return to.Sub(from) }
			roomID, secrets := newTestRoom(t, s)
			fillRoom(t, s, roomID, secrets, 3, 100)
			s.expireFirst = 0
			s.startClock()
			if !s.clockTrusted() {
				t.Fatal("a steady clock is not trusted")
			}

			s.expireFirst = time.Hour
			s.steadySince = time.Now().Add(-time.Hour)
			clock.add(maxClockStep) // a time service that corrects the clock
			if !s.clockTrusted() {
				t.Error("a small correction made the clock doubtful")
			}
			if strings.Contains(log.String(), "the clock was set") {
				t.Error("the log says that the clock was set")
			}
			clock.add(step)
			sweeper := s.newSweeper()
			for range 2 { // also when the step was seen already
				if checked, burned, err := sweeper.SweepOnce(t.Context()); checked != 0 || burned != 0 || err != nil {
					t.Errorf("a sweep after the clock was set: %d checked, %d burned, %v", checked, burned, err)
				}
				if !s.clockDoubt.Load() {
					t.Error("requests do not know that the clock is in doubt")
				}
			}
			if left := s.clockDoubtLeft(); left <= 59*time.Minute || left > time.Hour {
				t.Errorf("the doubt lasts %s, want an hour", left)
			}
			if n := strings.Count(log.String(), `"level":"WARN","msg":"the clock was set;`); n != 1 {
				t.Errorf("%d lines say that the clock was set, want 1", n)
			}

			s.steadySince = time.Now().Add(-time.Hour) // an hour later
			_, burned, err := sweeper.SweepOnce(t.Context())
			if err != nil || (burned == 1) != (step > 0) {
				t.Errorf("an hour later: %d burned, %v", burned, err)
			}
			if s.clockDoubt.Load() {
				t.Error("the clock stays in doubt")
			}
		})
	}
}

// TestRecordsWaitForTheClock: the same doubt holds back the deletion of expired records.
func TestRecordsWaitForTheClock(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	auth, _ := newAuth(t)
	wantVersion(t, "create", sendJSON(t, s, "POST", listPath, auth, newList(t, roomID, secrets[store.RoleOwner])), 201, 1)
	var set, looks atomic.Int64
	s.clockStep = func(_, _ time.Time) time.Duration {
		looks.Add(1)
		return time.Duration(set.Load()) // set again and again: the doubt does not end
	}
	set.Store(int64(time.Hour))
	s.expireFirst, s.expireEvery, s.sweepEvery = time.Millisecond, time.Millisecond, time.Millisecond
	clock.add(400 * 24 * time.Hour)
	runServer(t, s)
	waitFor(t, 5*time.Second, func() bool { return looks.Load() > 20 }, "nobody looks at the clock")
	wantError(t, "an expired list in doubt", sendJSON(t, s, "GET", listPath, auth, nil), 503, "storage_unavailable")
	clock.add(-400 * 24 * time.Hour)
	if rec := sendJSON(t, s, "GET", listPath, auth, nil); rec.Code != 200 {
		t.Errorf("the list when the clock is right: %d", rec.Code)
	}
	clock.add(400 * 24 * time.Hour)
	set.Store(0)
	waitFor(t, 5*time.Second, func() bool {
		return sendJSON(t, s, "GET", listPath, auth, nil).Code == 404
	}, "the expired list is still there")
}

// TestRequestSeesTheClockSet: a request that comes after the clock was set, and before the server looked at it
// by itself, ends nothing for its age either.
func TestRequestSeesTheClockSet(t *testing.T) {
	const ahead = 400 * 24 * time.Hour
	for name, request := range map[string]func(t *testing.T, s *Server, roomID string, owner []byte, auth string, connection fields){
		"an expired list": func(t *testing.T, s *Server, _ string, _ []byte, auth string, _ fields) {
			wantError(t, "the list", sendJSON(t, s, "GET", listPath, auth, nil), 503, "storage_unavailable")
		},
		"a new token": func(t *testing.T, s *Server, roomID string, owner []byte, _ string, _ fields) {
			mustToken(t, s, roomID, owner, "local", "read")
		},
		"a new record": func(t *testing.T, s *Server, roomID string, owner []byte, _ string, connection fields) {
			unknown, _ := newAuth(t)
			other := newAIConnection(t, roomID, owner)
			other["connectionId"] = connection["connectionId"]
			wantError(t, "a second connection with the same id", sendJSON(t, s, "POST", aiPath, unknown, other), 409, "conflict")
		},
	} {
		t.Run(name, func(t *testing.T) {
			s, clock := newRecordServer(t, io.Discard, nil)
			s.clockStep = func(from, to time.Time) time.Duration { return to.Sub(from) }
			roomID, secrets := newTestRoom(t, s)
			owner := secrets[store.RoleOwner]
			webID, _ := mustToken(t, s, roomID, owner, "web", "read")
			auth, _ := newAuth(t)
			wantVersion(t, "list", sendJSON(t, s, "POST", listPath, auth, newList(t, roomID, owner)), 201, 1)
			aiAuth, _ := newAuth(t)
			connection := newAIConnection(t, roomID, owner)
			wantVersion(t, "connection", sendJSON(t, s, "POST", aiPath, aiAuth, connection), 201, 1)
			s.expireFirst = 0
			s.startClock()
			if !s.clockTrusted() {
				t.Fatal("a steady clock is not trusted")
			}
			s.expireFirst = time.Hour
			s.steadySince = time.Now().Add(-time.Hour)

			clock.add(ahead)
			request(t, s, roomID, owner, auth, connection)
			clock.add(-ahead)
			for path, auth := range map[string]string{listPath: auth, aiPath: aiAuth} {
				if rec := sendJSON(t, s, "GET", path, auth, nil); rec.Code != 200 {
					t.Errorf("%s when the clock is right: %d %s", path, rec.Code, rec.Body.String())
				}
			}
			tokens, err := s.st.Tokens(t.Context(), roomID)
			if err != nil || !slices.ContainsFunc(tokens, func(m store.TokenMeta) bool { return m.ID == webID }) {
				t.Errorf("the web token when the clock is right: %+v, %v", tokens, err)
			}
		})
	}
}

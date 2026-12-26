package server

import (
	"context"
	"time"
)

// The clock of a machine can be wrong after its start, and it can be set while the server runs. What is
// deleted for its age would be gone for good, so the server deletes nothing while the clock is in doubt:
// for the first expireFirst after the start and after every step of the clock (DECISIONS.md D-039).
const (
	// clockEvery is how often the server looks whether the clock was set.
	clockEvery = time.Minute
	// maxClockStep is how far the clock may move against the time that passed between two looks. Time
	// services correct a clock slowly by much less.
	maxClockStep = time.Minute
)

// clockStep returns how far the clock was set between two readings. Both have the time that passed
// (Go's monotonic reading) beside the clock's time; readings without one give 0.
func clockStep(from, to time.Time) time.Duration {
	return to.Round(0).Sub(from.Round(0)) - to.Sub(from)
}

// doubtClock says whether the clock may be wrong. While it is in doubt, nothing ends for its age that
// could not come back (DECISIONS.md D-033, D-039).
func (s *Server) doubtClock(on bool) {
	s.clockDoubt.Store(on)
	s.st.DoubtClock(on)
	if s.instance != nil {
		s.instance.DoubtClock(on)
	}
}

// startClock begins the doubt of a server that starts.
func (s *Server) startClock() {
	s.clockMu.Lock()
	defer s.clockMu.Unlock()
	s.clockSeen, s.steadySince = s.now(), time.Now()
	s.doubtClock(true)
}

// clockTrusted looks at the clock and reports whether nobody has set it for expireFirst. A request that can
// end something for its age calls it first, so that the stores know of a step that watchClock did not see yet.
func (s *Server) clockTrusted() bool { return s.clockDoubtLeft() == 0 }

// clockDoubtLeft looks at the clock, begins or ends the doubt and returns how long it still lasts.
func (s *Server) clockDoubtLeft() time.Duration {
	s.clockMu.Lock()
	defer s.clockMu.Unlock()
	now := s.now()
	step := s.clockStep(s.clockSeen, now)
	s.clockSeen = now
	if step.Abs() > maxClockStep {
		s.steadySince = time.Now()
		s.doubtClock(true)
		s.log.Warn("the clock was set; nothing is deleted for its age for a while", "step", step.Round(time.Second).String(), "wait", s.expireFirst.String())
	}
	if left := s.expireFirst - time.Since(s.steadySince); left > 0 {
		return left
	}
	if s.clockDoubt.Load() {
		s.doubtClock(false)
	}
	return 0
}

// watchClock looks at the clock until ctx ends, so that requests know about the doubt too.
func (s *Server) watchClock(ctx context.Context) {
	t := time.NewTimer(min(s.expireFirst, clockEvery))
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			wait := clockEvery
			if left := s.clockDoubtLeft(); left > 0 {
				wait = min(left, clockEvery)
			}
			t.Reset(wait)
		}
	}
}

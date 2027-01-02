package core

import (
	"testing"
	"time"
)

func (f *wsFixture) wait(ids ...string) {
	f.t.Helper()
	for _, id := range ids {
		if _, err := f.changeLifecycle(id, "wait", time.Now()); err != nil {
			f.t.Fatal(err)
		}
	}
}

func (f *wsFixture) stage(clock time.Time, busy map[string]bool, counts map[string]int) time.Duration {
	f.t.Helper()
	delay, err := f.stageWakes(busy, counts, clock)
	if err != nil {
		f.t.Fatal(err)
	}
	return delay
}
func (f *wsFixture) batch(id string, n int) []Delivery {
	f.t.Helper()
	b, err := f.claimBatch(id, time.Now())
	if err != nil || len(b) != n {
		f.t.Fatalf("%s expected %d got %v, err=%v", id, n, b, err)
	}
	return b
}

func TestWorkspaceDeferredWake(t *testing.T) {
	f := newWorkspace(t, "a", "reader")
	f.wait("reader")
	f.state("reader", "idle")
	f.emit("a", "change")
	f.stage(time.Now(), nil, nil)
	batch := f.batch("reader", 1)
	if err := f.finish(batch, "retry", "pending confirmation", time.Now()); err != nil {
		t.Fatal(err)
	}
	if f.member("reader").WakeCursorTraceID != 0 {
		t.Fatal("unconfirmed wake advanced")
	}
	f.call("search", "reader", M{"pattern": "absent", "trace": "t1"})
	batch = f.batch("reader", 1)
	if err := f.finish(batch, "retry", "", time.Now()); err != nil {
		t.Fatal(err)
	}
	f.call("log", "reader", M{})
	f.batch("reader", 0)
	if ds, err := f.deliveries("", "reader", "cancelled", 0, 10); err != nil || len(ds) != 1 {
		t.Fatal(ds, err)
	}
	if ids := f.emit("reader", "next").AccessedTraceIDs; len(ids) != 0 {
		t.Fatal(ids)
	}
}

func TestWorkspaceWakeTurns(t *testing.T) {
	f := newWorkspace(t, "a", "b")
	f.wait("b")
	clock := time.Now().Truncate(time.Millisecond)
	if _, err := f.update("b", M{"state": "stopped", "stop_outcome": "hibernated"}, "b"); err != nil {
		t.Fatal(err)
	}
	f.emit("a", "change")
	f.stage(clock, map[string]bool{"b": true}, nil)
	f.batch("b", 0)
	f.stage(clock, nil, nil)
	f.stage(clock, nil, nil)
	batch := f.batch("b", 1)
	f.emit("a", "newer")
	if err := f.finish(batch, "delivered", "", clock); err != nil {
		t.Fatal(err)
	}
	if m := f.member("b"); m.Lifecycle != "active" || m.WakeCursorTraceID != 1 || m.LastWakeAt != int(clock.UnixMilli()) {
		t.Fatal(m)
	}
	f.state("b", "working")
	f.state("b", "blocked")
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	s, err := OpenStore(f.home, "")
	if err != nil {
		t.Fatal(err)
	}
	f.Store = s
	f.state("b", "working")
	f.state("b", "idle")
	if err := f.finish(batch, "delivered", "", clock); err != nil {
		t.Fatal(err)
	}
	if m := f.member("b"); m.IdleWakeStreak != 1 {
		t.Fatal(m)
	}
	for i, wait := range []time.Duration{60 * time.Second, 180 * time.Second, 300 * time.Second, 600 * time.Second, 600 * time.Second} {
		f.wait("b")
		f.emit("a", string(rune('A'+i)))
		if got := f.stage(clock, nil, nil); got != wait {
			t.Fatal(got)
		}
		clock = clock.Add(wait)
		f.stage(clock, nil, nil)
		if err := f.finish(f.batch("b", 1), "delivered", "", clock); err != nil {
			t.Fatal(err)
		}
		f.state("b", "working")
		f.state("b", "idle")
	}
	f.wait("b")
	f.emit("a", "last")
	f.stage(clock.Add(time.Hour), nil, nil)
	f.batch("b", 1)
	f.emit("b", "reset")
	if f.member("b").IdleWakeStreak != 0 {
		t.Fatal("idle streak not reset")
	}
}

func TestWorkspaceWakeBudget(t *testing.T) {
	f := newWorkspace(t, "a", "b", "c", "d")
	f.add("x", "other")
	f.add("y", "other")
	f.wait("a", "b", "c", "d", "x", "y")
	f.emit("a", "one")
	f.emit("y", "two")
	for _, id := range []string{"a", "b", "c", "d", "x", "y"} {
		f.state(id, "idle")
	}
	if f.add("late", "g").WakeCursorTraceID != 1 {
		t.Fatal("stale cursor")
	}
	f.wait("late")
	f.state("late", "idle")
	if _, err := f.db.Exec("UPDATE sessions SET last_wake_at=100 WHERE id='b'"); err != nil {
		t.Fatal(err)
	}
	clock := time.Now()
	counts := map[string]int{}
	if got := f.stage(clock, nil, counts); got != 250*time.Millisecond {
		t.Fatal(got)
	}
	f.stage(clock, nil, counts)
	if counts["g"] != 2 || counts["other"] != 1 {
		t.Fatal(counts)
	}
	for _, id := range []string{"a", "b", "y", "late"} {
		f.batch(id, 0)
	}
	for _, id := range []string{"c", "d", "x"} {
		if err := f.finish(f.batch(id, 1), "failed", "Delivery uncertain", clock); err != nil {
			t.Fatal(err)
		}
	}
	f.stage(clock, nil, nil)
	f.batch("b", 1)
	for _, id := range []string{"c", "d", "x"} {
		f.batch(id, 0)
	}
	f.emit("a", "another")
	f.stage(clock, nil, nil)
	f.batch("c", 1)
}

func TestWakeTurnBeforeAcknowledgement(t *testing.T) {
	for _, tc := range []struct {
		name       string
		emit, idle bool
		want       int
	}{
		{"empty turn", false, true, 1},
		{"already emitted and idle", true, true, 0},
		{"already emitted and working", true, false, 0},
		{"working", false, false, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWorkspace(t, "a", "reader")
			f.wait("reader")
			f.state("reader", "idle")
			f.emit("a", "change")
			f.stage(time.Now(), nil, nil)
			batch := f.batch("reader", 1)
			before := f.member("reader")
			f.state("reader", "working")
			if tc.emit {
				f.emit("reader", "response")
			}
			if tc.idle {
				f.state("reader", "idle")
			}
			for range 2 {
				if err := f.finishTurn(batch, "delivered", "", time.Now(), &before); err != nil {
					t.Fatal(err)
				}
			}
			if !tc.idle {
				f.state("reader", "idle")
			}
			f.state("reader", "working")
			f.state("reader", "idle")
			if got := f.member("reader").IdleWakeStreak; got != tc.want {
				t.Fatalf("streak=%d, expected %d", got, tc.want)
			}
		})
	}
}

func TestWakeTracksLatestUnseenPeerAtStageAndClaim(t *testing.T) {
	f := newWorkspace(t, "peer", "reader")
	f.wait("reader")
	clock := time.Now()
	f.emit("peer", "one")
	f.emit("peer", "two")
	f.emit("reader", "self")
	f.state("reader", "idle")
	f.stage(clock, nil, nil)
	check := func(status string, want float64) {
		t.Helper()
		ds, err := f.deliveries("g", "reader", status, 0, 10)
		if err != nil || len(ds) != 1 || ds[0].Event.Type != "workspace.wake" || ds[0].Event.Payload["trace_id"] != want {
			t.Fatal(ds, err)
		}
	}
	check("pending", 2)
	f.emit("peer", "three")
	f.emit("reader", "self again")
	batch := f.batch("reader", 1)
	check("delivering", 4)
	if err := f.finish(batch, "failed", "Delivery uncertain", clock); err != nil {
		t.Fatal(err)
	}
	f.emit("reader", "self only")
	f.stage(clock, nil, nil)
	f.batch("reader", 0)
	f.emit("peer", "four")
	f.stage(clock, nil, nil)
	check("pending", 7)
	f.batch("reader", 1)
	check("delivering", 7)
}

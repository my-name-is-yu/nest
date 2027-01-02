package core

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/my-name-is-yu/nest/internal/rex"
)

// Drive the real coordinator and SQLite store, with external processes disabled.
// Hooks let each scenario place an observation exactly at an operation boundary.
func (f *wsFixture) dispatcher() *dispatcher {
	f.t.Helper()
	for _, k := range []string{"NEST_HOSTS", "NEST_HARNESSES", "NEST_ENVIRONMENTS"} {
		f.t.Setenv(k, "")
	}
	r, err := rex.New(f.home, "http://127.0.0.1:7431", "", "/opt/agent's tools/nest", false)
	if err != nil {
		f.t.Fatal(err)
	}
	d, err := start(f.Store, r, f.home)
	if err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(d.close)
	return d
}

func reserveMember(t *testing.T, d *dispatcher, id string) *operation {
	t.Helper()
	var op *operation
	if err := d.do(func() error { var err error; op, err = d.begin(id, "g"); return err }); err != nil {
		t.Fatal(err)
	}
	return op
}

func hasCode(err error, code int) bool {
	var e *apiError
	return errors.As(err, &e) && e.code == code
}

func TestConcurrentResumesShareLastSlot(t *testing.T) {
	f := newWorkspace(t, "a", "b")
	if _, err := f.setGroup("g", M{"session_cap": 1}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"a", "b"} {
		if _, err := f.update(id, M{"state": "stopped", "stop_outcome": "hibernated"}, "system"); err != nil {
			t.Fatal(err)
		}
	}
	d := f.dispatcher()
	requests := []*operation{reserveMember(t, d, "a"), reserveMember(t, d, "b")}
	results := make([]error, len(requests))
	var wg sync.WaitGroup
	for i, op := range requests {
		wg.Go(func() { results[i] = d.capacity(op) })
	}
	wg.Wait()
	if results[0] != nil {
		requests[0], requests[1] = requests[1], requests[0]
		results[0], results[1] = results[1], results[0]
	}
	if results[0] != nil || !hasCode(results[1], 429) {
		t.Fatalf("one slot should admit exactly one resume: %v", results)
	}
	winner, other := requests[0], requests[1]
	a := f.member(winner.id)
	a.RexSessionID = "session:1"
	a.RexBlockID = "block:1"
	hooks := d.hooks()
	if err := hooks.Mapped(winner.ctx, a); err != nil {
		t.Fatal(err)
	}
	if err := d.finishOp(winner, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	if err := d.capacity(other); !hasCode(err, 429) {
		t.Fatalf("mapping did not retain the slot: %v", err)
	}
	hooks.Status(a, rex.Status{State: "stopped", Outcome: "stopped"})
	if err := d.capacity(other); err != nil {
		t.Fatalf("confirmed stop did not free capacity: %v", err)
	}
}

func TestStopCancelsReservationAndLateCompletion(t *testing.T) {
	f := newWorkspace(t, "a")
	f.state("a", "stopped")
	d := f.dispatcher()
	original := reserveMember(t, d, "a")
	if err := d.capacity(original); err != nil {
		t.Fatal(err)
	}
	if _, err := d.stopGroup("g", "cancel", false); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(original.ctx.Err(), context.Canceled) {
		t.Fatal("stop left launch in progress")
	}
	if err := d.do(func() error { _, err := f.setGroup("g", M{"stopped": false}); return err }); err != nil {
		t.Fatal(err)
	}
	next := reserveMember(t, d, "a")
	if err := d.capacity(next); err != nil {
		t.Fatal(err)
	}
	hooks := d.hooks()
	a := f.member("a")
	a.RexSessionID = "session:1"
	a.RexBlockID = "block:new"
	if err := hooks.Mapped(next.ctx, a); err != nil {
		t.Fatal(err)
	}
	stale := a
	stale.RexBlockID = "block:old"
	if err := hooks.Mapped(original.ctx, stale); !errors.Is(err, context.Canceled) {
		t.Fatalf("stale mapping: %v", err)
	}
	if err := d.finishOp(original, func() error { return errors.New("stale completion ran") }); !hasCode(err, 409) {
		t.Fatal(err)
	}
	if err := d.finishOp(next, func() error { return nil }); err != nil {
		t.Fatalf("stale completion displaced current operation: %v", err)
	}
	if cur := f.member("a"); cur.RexBlockID != a.RexBlockID || cur.State != "unknown" {
		t.Fatal(cur)
	}
}

func TestRexObservationsRequireLiveBinding(t *testing.T) {
	f := newWorkspace(t, "a")
	a, err := f.update("a", M{"rex_session_id": "s", "rex_block_id": "b"}, "system")
	if err != nil {
		t.Fatal(err)
	}
	d := f.dispatcher()
	hooks := d.hooks()
	cmd := []string{"codex", "resume", "thread"}
	hooks.Resume(a, cmd)
	hooks.Native(a, "thread")
	hooks.Status(a, rex.Status{State: "blocked", BlockedKind: "quota", Reason: "usage limit reached"})
	otherHost, otherSession, otherBlock := a, a, a
	otherHost.Host = "other"
	otherSession.RexSessionID = "old"
	otherBlock.RexBlockID = "old"
	for _, old := range []Session{otherHost, otherSession, otherBlock} {
		hooks.Native(old, "other")
		hooks.Resume(old, []string{"obsolete"})
		hooks.Status(old, rex.Status{State: "idle"})
	}
	if cur := f.member("a"); cur.State != "blocked" || cur.BlockedKind != "quota" || cur.NativeID != "thread" || !slices.Equal(cur.ResumeCommand, cmd) {
		t.Fatal(cur)
	}
	hooks.Status(a, rex.Status{State: "stopped", Outcome: "stopped"})
	hooks.Status(a, rex.Status{State: "working"})
	hooks.Native(a, "late")
	if cur := f.member("a"); cur.State != "stopped" || cur.NativeID != "thread" {
		t.Fatal(cur)
	}
	if _, err := d.retireWithSource(a.ID, "finished", "human"); err != nil {
		t.Fatal(err)
	}
	hooks.Status(a, rex.Status{State: "idle"})
	if cur := f.member("a"); cur.State != "retired" || cur.RexBlockID != "" {
		t.Fatal(cur)
	}
}

func TestHibernationRequiresResumableIdlePeerAndPreservesTrace(t *testing.T) {
	f := newWorkspace(t, "unsafe", "recent", "old")
	trace := f.emit("old", "keep")
	if _, err := f.setGroup("g", M{"session_cap": 3}); err != nil {
		t.Fatal(err)
	}
	for i, id := range []string{"unsafe", "old", "recent"} {
		native := "6b2e0265-089c-83ec-8a9e-9572ad67e0af"
		if id == "unsafe" {
			native = "ambiguous"
		}
		if _, err := f.update(id, M{"state": "idle", "native_id": native, "transport": "rex"}, "system"); err != nil {
			t.Fatal(err)
		}
		// These peers have seen the shared work. No automatic wake should compete here.
		if _, err := f.db.Exec("UPDATE sessions SET lifecycle='waiting',updated_at=?,wake_cursor_trace_id=? WHERE id=?", time.Unix(int64(i), 0).UTC().Format(time.RFC3339), trace.ID, id); err != nil {
			t.Fatal(err)
		}
	}
	d := f.dispatcher()
	op := reserveMember(t, d, "new")
	if err := d.capacity(op); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"recent", "unsafe"} {
		if got := f.member(id); got.State != "idle" {
			t.Fatal(got)
		}
	}
	if old := f.member("old"); old.State != "stopped" || old.StopOutcome != "hibernated" || old.LatestTraceID != trace.ID || old.NativeID == "" {
		t.Fatal(old)
	}
	if stored, err := f.trace(trace.ID); err != nil || stored.TreeHash != trace.TreeHash {
		t.Fatal(stored, err)
	}
}

func TestFailedStopNeverFreesCapacity(t *testing.T) {
	f := newWorkspace(t, "a")
	if _, err := f.setGroup("g", M{"session_cap": 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.update("a", M{"state": "idle", "native_id": "6b2e0265-089c-83ec-8a9e-9572ad67e0af", "rex_session_id": "s", "rex_block_id": "b"}, "system"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec("UPDATE sessions SET lifecycle='waiting',updated_at='2020-01-01T00:00:00Z'"); err != nil {
		t.Fatal(err)
	}
	d := f.dispatcher()
	if err := d.capacity(reserveMember(t, d, "another")); !hasCode(err, 429) {
		t.Fatal(err)
	}
	if cur := f.member("a"); cur.State != "idle" || cur.RexBlockID != "b" {
		t.Fatal(cur)
	}
}

func TestRecoverInflightDeliveryWhileQuotaParked(t *testing.T) {
	f := newWorkspace(t, "a")
	if err := f.target("session.init", "human", "human", "a", M{"prompt": "original"}); err != nil {
		t.Fatal(err)
	}
	claimed := f.batch("a", 1)[0]
	if _, err := f.update("a", M{"state": "blocked", "blocked_kind": "quota"}, "rex"); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	s, err := OpenStore(f.home, "")
	if err != nil {
		t.Fatal(err)
	}
	f.Store = s
	d := f.dispatcher()
	checkPending := func() {
		t.Helper()
		rows, err := f.deliveries("g", "a", "", 0, 10)
		if err != nil || len(rows) != 1 || rows[0].ID != claimed.ID || rows[0].Status != "pending" || rows[0].Attempts != 1 || rows[0].Event.Payload["prompt"] != "original" {
			t.Fatalf("wrong recovery: %+v %v", rows, err)
		}
	}
	checkPending()
	if d.deliverQueued("a", false) {
		t.Fatal("quota should not schedule another attempt")
	}
	checkPending()
	// Explicit retry can run, but an offline host defers without spending another attempt.
	if _, err := d.resume("a", ""); err != nil {
		t.Fatal(err)
	}
	checkPending()
	result, err := d.stopGroup("g", "operator", false)
	if err != nil || result.Cancelled != 1 {
		t.Fatalf("%+v %v", result, err)
	}
	if rows, err := f.deliveries("g", "a", "cancelled", 0, 10); err != nil || len(rows) != 1 || rows[0].ID != claimed.ID {
		t.Fatal(rows, err)
	}
}

func TestDeliveryAttemptsAndHumanReview(t *testing.T) {
	f := newWorkspace(t, "a")
	for _, prompt := range []string{"allow", "deny"} {
		if err := f.target("session.init", "peer", "untrusted", "a", M{"prompt": prompt}); err != nil {
			t.Fatal(err)
		}
	}
	f.batch("a", 0)
	held, err := f.deliveries("g", "a", "held", 0, 10)
	if err != nil || len(held) != 2 {
		t.Fatal(held, err)
	}
	if _, err := f.review(held[1].ID, false); err != nil {
		t.Fatal(err)
	}
	if _, err := f.review(held[1].ID, false); !hasCode(err, 404) {
		t.Fatalf("repeated rejection: %v", err)
	}
	if _, err := f.review(held[0].ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := f.review(held[0].ID, true); !hasCode(err, 400) {
		t.Fatal(err)
	}
	if err := f.finish(f.batch("a", 1), "defer", "working", time.Now()); err != nil {
		t.Fatal(err)
	}
	for i := range 5 {
		batch := f.batch("a", 1)
		if batch[0].ID != held[0].ID || batch[0].Attempts != i {
			t.Fatal(batch)
		}
		if err := f.finish(batch, "retry", "failed", time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	f.batch("a", 0)
	rows, err := f.deliveries("g", "a", "", 0, 10)
	if err != nil || len(rows) != 2 || rows[0].Status != "failed" || rows[0].Attempts != 5 || rows[1].Status != "cancelled" || rows[1].Attempts != 0 {
		t.Fatal(rows, err)
	}
}

func TestQueuedWakeGuidance(t *testing.T) {
	f := newWorkspace(t, "a")
	d := f.dispatcher()
	s := f.member("a")
	wake := Delivery{delta: []wakeTrace{{1, "peer", s.SeedTreeHash, s.SeedTreeHash}}, Event: Event{Type: "workspace.wake", Payload: M{"delivery_mode": "queue"}}}
	const header = "[nest] wake: t1 (+1; author=peer; files=0) lifecycle=active"
	for _, tc := range []struct {
		group Group
		want  string
	}{
		{Group{}, header + " | " + DefaultWakeObservationPrefix + " " + DefaultGuidance},
		{Group{Guidance: new("try again")}, header + " | " + DefaultWakeObservationPrefix + " try again"},
		{Group{WakeGuidance: new("read\n first")}, header + " | read first"},
		{Group{WakeGuidance: new("")}, header},
		{Group{Guidance: new("")}, header},
		{Group{Guidance: new(""), WakeGuidance: new("observe")}, header + " | observe"},
	} {
		text, override, resume, err := d.message(s, tc.group, []Delivery{wake})
		if err != nil || resume || override != "queue" || text != tc.want {
			t.Fatalf("got %q %q %t, want %q queued", text, override, resume, tc.want)
		}
	}
	direct := Delivery{Event: Event{Type: "session.resume", Payload: M{"delivery_mode": "steer", "prompt": "continue"}}}
	text, override, resume, err := d.message(s, Group{}, []Delivery{wake, direct})
	if err != nil || !resume || override != "steer" || !strings.HasSuffix(text, "\ncontinue") {
		t.Fatal(text, override, resume)
	}
}

func TestUnconfirmedRemoteStopSurvivesRepeatedStop(t *testing.T) {
	f := newWorkspace(t, "local")
	if _, _, err := f.register(M{"id": "remote", "group_id": "g", "mode": "managed", "environment": "cloud", "harness": "codex", "state": "working", "transport": "rex"}); err != nil {
		t.Fatal(err)
	}
	d := f.dispatcher()
	for range 2 {
		result, err := d.stopGroup("g", "manual", false)
		if err != nil || !slices.Equal(result.Stopped, []string{"local"}) || len(result.Unconfirmed) != 1 || result.Unconfirmed[0]["session_id"] != "remote" {
			t.Fatalf("%+v %v", result, err)
		}
		remote := f.member("remote")
		if remote.State != "unknown" || remote.StopOutcome != "stop_unconfirmed" || remote.StateReason != result.Unconfirmed[0]["reason"] {
			t.Fatal(remote, result)
		}
	}
}

func TestFailedForkLeavesPeerTracesUnread(t *testing.T) {
	f := newWorkspace(t, "author", "peer")
	file := f.entry("result", "private")
	trace := f.publish("author", file)
	if _, err := f.setGroup("g", M{"max_forks": 2}); err != nil {
		t.Fatal(err)
	}
	d := f.dispatcher()
	for _, code := range []int{429, 503} {
		if _, err := d.fork("peer"); !hasCode(err, code) {
			t.Fatalf("want %d, got %v", code, err)
		}
		f.access("peer", file, false)
		if rows, err := f.wakeTraces("peer"); err != nil || len(rows) != 1 {
			t.Fatal("failed fork marked peer trace as read", trace.ID, err)
		}
		if err := d.do(func() error { _, err := f.setGroup("g", M{"max_forks": 3}); return err }); err != nil {
			t.Fatal(err)
		}
	}
}

func TestSharedCWDGuardCrossesGroupsAndEnvironments(t *testing.T) {
	f := newWorkspace(t)
	here, err := filepath.Abs(".")
	if err != nil {
		t.Fatal(err)
	}
	for _, b := range []M{
		{"id": "a", "group_id": "g", "host": "local", "environment": "cloud:a", "harness": "codex", "cwd": "."},
		{"id": "b", "group_id": "other", "host": "local", "environment": "cloud:b", "harness": "codex", "cwd": here + "/"},
		{"id": "c", "group_id": "g", "host": "mb", "environment": "cloud:a", "harness": "codex", "cwd": here},
	} {
		if _, _, err := f.register(b); err != nil {
			t.Fatal(err)
		}
	}
	d := f.dispatcher()
	if got := d.peers(f.member("a")); got != 1 {
		t.Fatalf("got %d peers for local", got)
	}
	if got := d.peers(f.member("b")); got != 1 {
		t.Fatalf("got %d peers for absolute path", got)
	}
	if got := d.peers(f.member("c")); got != 0 {
		t.Fatalf("got %d peers on different host", got)
	}
}

func TestForkBudgetIncludesPendingWorkspaces(t *testing.T) {
	f := newWorkspace(t, "origin")
	g, err := f.setGroup("g", M{"max_forks": 2})
	if err != nil {
		t.Fatal(err)
	}
	d := f.dispatcher()
	reserve := func(id string) error {
		return d.do(func() error {
			_, err := d.beginSpawn(id, g, true)
			return err
		})
	}
	if err := reserve("first"); err != nil {
		t.Fatal(err)
	}
	// The first fork is still copying files and has no session row yet.
	if err := d.do(func() error {
		limits, err := d.limits(g, nil)
		if err == nil && (limits.Pending != 1 || limits.Registered != 1 || limits.Remaining != 0) {
			t.Errorf("pending fork missing from group limits: %+v", limits)
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := reserve("second"); !hasCode(err, 429) {
		t.Fatalf("another fork started copying with no slots remaining: %v", err)
	}
	if err := d.do(func() error { d.abort("first"); return nil }); err != nil {
		t.Fatal(err)
	}
	if err := reserve("second"); err != nil {
		t.Fatalf("cancelled fork leaked its slot: %v", err)
	}
}

func TestRexAttachAndStatusPayloads(t *testing.T) {
	f := newWorkspace(t)
	hooks := f.dispatcher().hooks()
	a := Session{ID: "imported", GroupID: "g", Host: "local", RexSessionID: "s", RexBlockID: "b",
		State: "blocked", BlockedKind: "permission", StateReason: "approve access", Description: "approve access"}
	if err := hooks.Attach(a); err != nil {
		t.Fatal(err)
	}
	if got := f.member(a.ID); got.BlockedKind != a.BlockedKind || got.StateReason != a.StateReason || got.Description != a.Description || got.CreatedBy != "rex" {
		t.Fatal(got)
	}
	hooks.Status(a, rex.Status{State: "idle"})
	hooks.Status(a, rex.Status{State: "blocked", BlockedKind: "permission", Reason: "Trust project?"})
	hooks.Status(a, rex.Status{State: "stopped", Outcome: "stopped", ExitCode: []byte("7")})
	events, err := f.events("", "", 0, 20)
	if err != nil {
		t.Fatal(err)
	}
	var blocked, exit M
	for _, e := range events {
		switch e.Type {
		case "session.blocked":
			blocked = e.Payload
		case "rex_block_exit":
			exit = e.Payload
		}
	}
	if blocked["blocked_kind"] != "permission" || blocked["reason"] != "Trust project?" || exit["exit_code"] != float64(7) || exit["rex_block_id"] != "b" {
		t.Fatalf("blocked=%v exit=%v", blocked, exit)
	}
}

func TestLateHistoryOnlyFillsMissingIdentityForStoppedBlock(t *testing.T) {
	f := newWorkspace(t)
	a, _, err := f.register(M{"id": "a", "environment": "cloud", "rex_session_id": "s", "rex_block_id": "b", "state": "stopped"})
	if err != nil {
		t.Fatal(err)
	}
	hooks := f.dispatcher().hooks()
	stale := a
	stale.RexBlockID = "old"
	hooks.Native(stale, "stale")
	hooks.Native(a, "thread")
	hooks.Native(a, "other")
	hooks.Resume(a, []string{"late"})
	if got := f.member("a"); got.NativeID != "thread" || got.State != "stopped" || len(got.ResumeCommand) != 0 {
		t.Fatal(got)
	}
}

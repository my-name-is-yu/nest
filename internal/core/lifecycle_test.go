package core

import (
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/my-name-is-yu/nest/internal/workspace"
)

func TestLifecycleConfiguration(t *testing.T) {
	f := newWorkspace(t)
	set := func(b M) Group {
		t.Helper()
		g, err := f.setGroup("g", b)
		if err != nil {
			t.Fatal(err)
		}
		return g
	}
	for value, want := range map[any]int{"60m": 3600, "2h": 7200, "1h30m": 5400, "90s": 90, "12": 12, 15: 15, float64(20): 20} {
		g := set(M{"duration": value})
		if g.DurationSeconds == nil || *g.DurationSeconds != want || g.DeadlineAt != nil || g.InitialLifecycle != "active" || g.Unattended {
			t.Fatal(value, g)
		}
	}
	if a, _, err := f.register(M{"id": "passive", "group_id": "g"}); err != nil || a.Lifecycle != "waiting" {
		t.Fatal(a, err)
	}
	if g := set(M{"duration_seconds": 90, "unattended": true, "initial_lifecycle": "waiting"}); g.DeadlineAt != nil {
		t.Fatal(g)
	}
	start := time.Now()
	if a := f.add("first", "g"); a.Lifecycle != "waiting" {
		t.Fatal(a)
	}
	g := set(M{"brief": "update"})
	if g.DeadlineAt == nil || !g.Unattended || *g.DurationSeconds != 90 {
		t.Fatal(g)
	}
	dl, err := time.Parse(timeLayout, *g.DeadlineAt)
	if err != nil || dl.Before(start.Add(90*time.Second).Truncate(time.Millisecond)) || dl.After(time.Now().Add(90*time.Second)) {
		t.Fatal(dl, err)
	}
	for _, tc := range []struct{ id, mode, transport, override, want string }{
		{"forced", "managed", "rex", "active", "active"},
		{"attached", "attached", "rex", "", "waiting"},
		{"manual", "managed", "none", "", "waiting"},
		{"explicit", "passive", "none", "active", "active"},
	} {
		body := M{"id": tc.id, "group_id": "g", "mode": tc.mode, "transport": tc.transport}
		if tc.override != "" {
			body["lifecycle"] = tc.override
		}
		if a, _, err := f.register(body); err != nil || a.Lifecycle != tc.want {
			t.Fatal(a, err)
		}
	}
	if current := set(M{}); *current.DeadlineAt != *g.DeadlineAt {
		t.Fatal(current)
	}
	if g := set(M{"duration": "2h"}); g.DeadlineAt == nil || g.remaining(time.Now()) < 119*time.Minute {
		t.Fatal(g)
	}
	if g := set(M{"deadline_at": "2030-02-01T09:30:00.123456789+09:00", "unattended": false}); g.DurationSeconds != nil || *g.DeadlineAt != "2030-02-01T00:30:00.123Z" || g.Unattended {
		t.Fatal(g)
	}
	for _, patch := range []M{{"duration": ""}, {"duration": 0}, {"duration_seconds": "0"}, {"duration": nil}, {"deadline_at": nil}, {"deadline_at": ""}} {
		set(M{"duration": 60})
		if g := set(patch); g.DeadlineAt != nil || g.DurationSeconds != nil {
			t.Fatal(patch, g)
		}
	}
}

func TestLifecycleValidation(t *testing.T) {
	f := newAPI(t, nil)
	for _, bad := range []any{-1, 0.5, "500ms", "1.5s", "-1m", "garbage", "9223372037", true, []any{}} {
		f.post("/api/groups/g", f.admin, M{"duration": bad}, 400)
	}
	for _, bad := range []M{{"duration": nil, "deadline_at": ""}, {"duration_seconds": 5, "deadline_at": nil}, {"deadline_at": 10}, {"deadline_at": "tomorrow"}, {"unattended": "true"}, {"unattended": nil}} {
		f.post("/api/groups/g", f.admin, bad, 400)
	}
	for _, bad := range []any{"", "leaving", "ACTIVE", nil, 1, true} {
		f.post("/api/groups/g", f.admin, M{"initial_lifecycle": bad}, 400)
		f.post("/api/sessions/register", f.admin, M{"id": "worker", "group_id": "g", "lifecycle": bad}, 400)
	}
	if g := f.get("/api/groups/g", f.admin, 200)["group"]; g != nil {
		t.Fatal(g)
	}
	tok := f.register("worker", "g")
	for _, op := range []string{"wait", "continue", "leave"} {
		path := "/api/workspace/" + op
		f.post(path, "", M{}, 401)
		f.post(path, f.admin, M{}, 400)
		f.post(path, f.admin, M{"session_id": "missing"}, 404)
		f.post(path, tok, M{"session_id": "other"}, 403)
		f.post(path, tok, M{"prompt": "ignore"}, 400)
	}
	body := M{"session_id": "worker"}
	f.post("/api/groups/g/stop", f.admin, M{}, 200)
	for _, op := range []string{"wait", "continue"} {
		f.post("/api/workspace/"+op, tok, M{}, 409)
	}
	f.post("/api/groups/g/resume", f.admin, M{}, 200)
	f.post("/api/sessions/worker/update", f.admin, M{"state": "stopped"}, 200)
	for _, op := range []string{"wait", "continue"} {
		f.post("/api/workspace/"+op, tok, M{}, 409)
	}
	f.post("/api/workspace/leave", tok, M{}, 200)
	for end := time.Now().Add(3 * time.Second); time.Now().Before(end); time.Sleep(time.Millisecond) {
		if a, err := f.s.session("worker"); err == nil && a.State == "retired" {
			break
		}
	}
	for _, op := range []string{"wait", "continue", "leave"} {
		f.post("/api/workspace/"+op, tok, M{}, 409)
		if out := f.post("/api/workspace/"+op, f.admin, body, 409); out["error"] != "Session is retired" {
			t.Fatal(out)
		}
	}
}

func TestLifecycleTransitions(t *testing.T) {
	f := newAPI(t, nil)
	w := wsFixture{f.s, t, f.home}
	w.add("peer", "g")
	tok := str(f.post("/api/sessions/register", f.admin, M{"id": "worker", "group_id": "g", "mode": "managed", "transport": "rex", "state": "working"}, 201)["token"])
	reserveMember(t, f.dispatcher, "worker")
	w.emit("peer", "first")
	w.call("log", "worker", M{})
	w.emit("peer", "second")
	if err := w.target("workspace.continue", "system", "human", "worker", M{}); err != nil {
		t.Fatal(err)
	}
	out := f.post("/api/workspace/wait", tok, M{}, 200)
	if !reflect.DeepEqual(out, M{"session_id": "worker", "lifecycle": "waiting", "other_active_peers": 1.0, "unseen_traces": 1.0}) || w.member("worker").WakeCursorTraceID != 2 {
		t.Fatal(out)
	}
	var accesses int
	if err := w.db.QueryRow("SELECT count(*) FROM session_trace_access WHERE session_id='worker'").Scan(&accesses); err != nil || accesses != 1 {
		t.Fatal(accesses, err)
	}
	w.emit("worker", "answer")
	if a := w.member("worker"); a.Lifecycle != "waiting" {
		t.Fatal(a)
	}
	log := f.post("/api/workspace/log", tok, M{}, 200)
	if log["lifecycle"] != "waiting" || log["unattended"] != false || log["deadline_at"] != nil || log["time_remaining_seconds"] != nil || log["population"].(M)["waiting"] != 1.0 || log["population"].(M)["active"] != 1.0 {
		t.Fatal(log)
	}
	body := M{"session_id": "worker"}
	if out := f.post("/api/workspace/continue", f.admin, body, 200); out["lifecycle"] != "active" {
		t.Fatal(out)
	}
	for _, tier := range []string{"human", "untrusted"} {
		if err := w.target("session.init", "peer", tier, "worker", M{}); err != nil {
			t.Fatal(err)
		}
	}
	f.post("/api/groups/g", f.admin, M{"max_forks": 5, "duration": "1h"}, 200)
	out = f.post("/api/workspace/leave", tok, M{}, 200)
	remaining, _ := out["time_remaining_seconds"].(float64)
	if out["lifecycle"] != "leaving" || w.member("worker").State != "working" || out["other_active_peers"] != 1.0 ||
		out["fork_limit"] != 5.0 || out["forks_remaining"] != 3.0 || remaining < 3540 || remaining > 3600 {
		t.Fatal(out)
	}
	rows, err := w.deliveries("g", "worker", "cancelled", 0, 10)
	if err != nil || len(rows) != 3 || *rows[0].LastError != "session entered waiting" || *rows[1].LastError != "session leaving" || *rows[2].LastError != "session leaving" {
		t.Fatal(rows, err)
	}
	events, err := w.events("g", "", 0, 50)
	if err != nil {
		t.Fatal(err)
	}
	var transitions []string
	for _, e := range events {
		if e.Type != "session.lifecycle_changed" {
			continue
		}
		p := e.Payload
		if e.Source != "worker" || p["session_id"] != "worker" || p["to"] == "waiting" && (p["wake_cursor_trace_id"] != 2.0 || p["unseen_traces"] != 1.0 || p["other_active_peers"] != 1.0) {
			t.Fatal(e)
		}
		transitions = append(transitions, str(p["from"])+"->"+str(p["to"]))
	}
	if strings.Join(transitions, ",") != "active->waiting,waiting->active,active->leaving" {
		t.Fatal(transitions)
	}
}

func TestWorkspaceInputPreview(t *testing.T) {
	input := []workspace.Entry{{Path: "z"}, {Path: "data/1"}, {Path: "data/2"}, {Path: "extra/src/app"}, {Path: "b"}, {Path: "a"}, {Path: "y"}}
	if got := workspacePrompt("nest", "cloud", groupLimits{}, input); !strings.HasPrefix(got, "Workspace: $NEST_INPUT_DIR (read-only: a, b, data/, extra/, +2), $NEST_WORK_DIR (private).") {
		t.Fatal(got)
	}
}

func TestActiveTurns(t *testing.T) {
	f := newWorkspace(t, "worker", "peer")
	clock := time.Now().Truncate(time.Millisecond)
	f.emit("peer", "unseen")
	f.state("worker", "idle")
	if _, err := f.db.Exec("UPDATE sessions SET last_wake_at=?,read_wake_streak=3,idle_wake_streak=3 WHERE id='worker'", clock.UnixMilli()); err != nil {
		t.Fatal(err)
	}
	f.stage(clock, map[string]bool{"worker": true}, nil)
	f.batch("worker", 0)
	if _, err := f.db.Exec("INSERT INTO host_states(name,online,updated_at) VALUES('local',0,?)", now()); err != nil {
		t.Fatal(err)
	}
	f.stage(clock, nil, nil)
	f.batch("worker", 0)
	if _, err := f.db.Exec("UPDATE host_states SET online=1"); err != nil {
		t.Fatal(err)
	}
	turn := func(status, reason string) {
		t.Helper()
		f.stage(clock, nil, map[string]int{"g": 2})
		f.stage(clock, nil, nil)
		batch := f.batch("worker", 1)
		if e := batch[0].Event; e.Type != "workspace.continue" || e.Source != "system" || !reflect.DeepEqual(e.Payload, M{"delivery_mode": "queue"}) {
			t.Fatal(e)
		}
		f.stage(clock, nil, nil)
		f.batch("worker", 0)
		if err := f.finish(batch, status, reason, clock); err != nil {
			t.Fatal(err)
		}
	}
	turn("delivered", "")
	var cursor int
	var emit, read *int
	if err := f.db.QueryRow("SELECT wake_cursor_trace_id,wake_emit_seq,wake_read_seq FROM sessions WHERE id='worker'").Scan(&cursor, &emit, &read); err != nil || cursor != 0 || read != nil || emit != nil {
		t.Fatal(cursor, emit, read, err)
	}
	turn("failed", "Delivery uncertain: timeout")
	f.wait("peer")
	f.emit("peer", "still unseen")
	f.stage(clock, nil, nil)
	f.batch("worker", 0)
	if _, err := f.changeLifecycle("worker", "continue", clock); err != nil {
		t.Fatal(err)
	}
	turn("failed", "Delivery uncertain")
	f.state("worker", "working")
	f.state("worker", "idle")
	turn("delivered", "")
}

func TestContinuationMessage(t *testing.T) {
	f := newWorkspace(t, "worker", "peer")
	f.emit("peer", "unseen")
	d := f.dispatcher()
	a := f.member("worker")
	batch := []Delivery{{Event: Event{Type: "workspace.continue", Payload: M{"delivery_mode": "queue"}}}}
	check := func(g Group, want string) {
		t.Helper()
		text, override, resume, err := d.message(a, g, batch)
		if err != nil || text != want || override != "queue" || resume {
			t.Fatal(text, override, resume, err)
		}
	}
	g, err := f.group("g")
	if err != nil {
		t.Fatal(err)
	}
	check(g, "[nest] lifecycle=active sessions=2 unseen_traces=1")
	f.call("log", "worker", M{})
	g.SessionCap, g.MaxForks, g.Unattended = new(4), new(unlimited), true
	g.DeadlineAt = new(deadlineAfter(5445))
	check(g, "[nest] lifecycle=active sessions=2/4 forks_remaining=unlimited time_remaining=1h30m unattended=true unseen_traces=0")
}

func TestClaimTurnEligibility(t *testing.T) {
	f := newWorkspace(t, "a", "b", "peer")
	f.wait("b")
	f.state("a", "idle")
	f.state("b", "idle")
	f.emit("peer", "one")
	queue := func(id string) {
		t.Helper()
		for _, kind := range []string{"workspace.continue", "workspace.wake", "workspace.continue", "workspace.wake"} {
			if err := f.target(kind, "system", "human", id, M{"delivery_mode": "queue"}); err != nil {
				t.Fatal(err)
			}
		}
	}
	clock := time.Now().Truncate(time.Millisecond)
	for id, want := range map[string]string{"a": "workspace.continue", "b": "workspace.wake"} {
		queue(id)
		batch := f.batch(id, 1)
		if batch[0].Event.Type != want {
			t.Fatal(batch)
		}
		if err := f.finish(batch, "failed", "cancel", clock); err != nil {
			t.Fatal(err)
		}
		f.batch(id, 0)
	}
	queue("a")
	f.state("a", "working")
	f.batch("a", 0)
	f.state("a", "idle")
	if _, err := f.setGroup("g", M{"deadline_at": clock.UTC().Format(timeLayout)}); err != nil {
		t.Fatal(err)
	}
	f.stage(clock, nil, nil)
	for _, id := range []string{"a", "b"} {
		if rows, err := f.deliveries("g", id, "pending", 0, 10); err != nil || len(rows) > 0 {
			t.Fatal(rows, err)
		}
		queue(id)
		if batch, err := f.claimBatch(id, clock); err != nil || len(batch) > 0 {
			t.Fatal(batch, err)
		}
	}
	if _, err := f.setGroup("g", M{"deadline_at": nil}); err != nil {
		t.Fatal(err)
	}
	f.stage(clock, nil, nil)
	batch := f.batch("b", 1)
	if _, err := f.changeLifecycle("b", "leave", clock); err != nil {
		t.Fatal(err)
	}
	if err := f.finish(batch, "delivered", "", clock); err != nil || f.member("b").Lifecycle != "leaving" {
		t.Fatal(err)
	}
	queue("b")
	f.batch("b", 0)
}

func TestHibernationExcludesActiveAndCloud(t *testing.T) {
	for _, tc := range []struct{ env, lifecycle string }{{"local", "active"}, {"cloud:project", "waiting"}} {
		t.Run(tc.env, func(t *testing.T) {
			f := newWorkspace(t)
			if _, err := f.setGroup("g", M{"session_cap": 1}); err != nil {
				t.Fatal(err)
			}
			if _, _, err := f.register(M{"id": "peer", "group_id": "g", "mode": "managed", "harness": "codex", "transport": "rex", "environment": tc.env, "lifecycle": tc.lifecycle, "native_id": "6b2e0265-089c-83ec-8a9e-9572ad67e0af"}); err != nil {
				t.Fatal(err)
			}
			if _, err := f.db.Exec("UPDATE sessions SET updated_at='2020-01-01T00:00:00Z'"); err != nil {
				t.Fatal(err)
			}
			if tc.lifecycle == "active" {
				f.stage(time.Now(), nil, nil)
				if err := f.finish(f.batch("peer", 1), "failed", "Delivery uncertain", time.Now()); err != nil {
					t.Fatal(err)
				}
			}
			d := f.dispatcher()
			if !d.r.CanResume(f.member("peer"), 0) {
				t.Fatal("peer must be resumable")
			}
			if err := d.capacity(reserveMember(t, d, "next")); !hasCode(err, 429) || f.member("peer").State != "idle" {
				t.Fatal(err)
			}
		})
	}
}

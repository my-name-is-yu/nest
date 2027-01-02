package core

import (
	"testing"

	"github.com/my-name-is-yu/nest/internal/rex"
)

func TestRetiredBlockCannotBeReattached(t *testing.T) {
	f := newWorkspace(t, "worker")
	a, err := f.update("worker", M{"rex_session_id": "sid", "rex_block_id": "bid"}, "system")
	if err != nil {
		t.Fatal(err)
	}
	d := f.dispatcher()
	if _, err = d.retireWithSource(a.ID, "test", "human"); err != nil {
		t.Fatal(err)
	}
	d.hooks().Status(a, rex.Status{State: "working"})
	if cur := f.member(a.ID); cur.State != "retired" || cur.StopOutcome != "stop_failed" || cur.RexSessionID != "sid" || cur.RexBlockID != "bid" {
		t.Fatal(cur)
	}
	a.ID = "reimport"
	if err = d.hooks().Attach(a); !hasCode(err, 409) {
		t.Fatal("retired block could be reattached", err)
	}
	res, err := d.stopGroup("g", "", false)
	if err != nil || len(res.Failed) != 1 || res.Failed[0]["rex_block_id"] != "bid" {
		t.Fatal(res, err)
	}
	if _, err = d.confirmStopped("worker"); err != nil {
		t.Fatal(err)
	}
	if cur := f.member("worker"); cur.State != "retired" || cur.StopOutcome != "stopped" || cur.RexBlockID != "" {
		t.Fatal(cur)
	}
	if _, err = d.confirmStopped("worker"); !hasCode(err, 409) {
		t.Fatal(err)
	}
}

func TestConfirmStoppedRequiresRetirementAndOperator(t *testing.T) {
	f := newAPI(t, nil)
	tok := f.register("worker", "g")
	f.post("/api/sessions/worker/confirm-stopped", tok, M{}, 403)
	f.post("/api/sessions/worker/confirm-stopped?dry-run", f.admin, M{}, 400)
	f.post("/api/sessions/worker/retire", f.admin, M{"dry_run": true}, 400)
	f.post("/api/sessions/worker/confirm-stopped", f.admin, M{}, 409)
	f.post("/api/sessions/worker/retire", f.admin, M{}, 200)
	f.post("/api/sessions/worker/confirm-stopped", f.admin, M{}, 409)
	f.post("/api/sessions/worker/update", f.admin, M{"state": "idle"}, 409)
}

func TestLateRexObservationCannotConfirmFailedStop(t *testing.T) {
	f := newWorkspace(t, "worker")
	a, err := f.update("worker", M{"rex_session_id": "sid", "rex_block_id": "bid"}, "system")
	if err != nil {
		t.Fatal(err)
	}
	d := f.dispatcher()
	res, err := d.stopGroup("g", "", false)
	if err != nil || len(res.Failed) != 1 {
		t.Fatal(res, err)
	}
	d.hooks().Status(a, rex.Status{State: "idle"})
	if cur := f.member(a.ID); cur.StopOutcome != "stop_failed" {
		t.Fatal(cur)
	}
	d.hooks().Status(a, rex.Status{State: "stopped", Outcome: "stopped"})
	if cur := f.member(a.ID); cur.StopOutcome != "stopped" {
		t.Fatal(cur)
	}
}

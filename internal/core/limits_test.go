package core

import (
	"strings"
	"testing"
)

func TestGroupForkPolicy(t *testing.T) {
	f := newAPI(t, nil)
	// Registering an initial session can create the group implicitly.
	add := func(id, state string) string {
		t.Helper()
		return str(f.post("/api/sessions/register", f.admin, M{"id": id, "group_id": "g", "mode": "managed", "transport": "rex", "harness": "codex", "state": state}, 201)["token"])
	}
	agent := add("first", "working")
	add("second", "retired")
	f.register("passive", "g")
	f.register("other", "other")
	show := func() M {
		t.Helper()
		return f.get("/api/groups/g", f.admin, 200)["limits"].(M)
	}
	fork := func(code int) M {
		t.Helper()
		return f.post("/api/workspace/fork", agent, M{}, code)
	}
	if v := show(); v["fork_limit"] != 0.0 || v["forks_remaining"] != 0.0 || v["fork_reason"] != "Forks disabled" || v["session_cap"] != "unlimited" {
		t.Fatal(v)
	}
	fork(429)
	f.post("/api/groups/g", f.admin, M{"session_cap": 3}, 200)
	if v := show(); v["active_sessions"] != 1.0 || v["session_cap"] != 3.0 || v["registered_sessions"] != 2.0 || v["fork_limit"] != 3.0 || v["forks_remaining"] != 1.0 || v["fork_reason"] != nil {
		t.Fatal(v)
	}
	f.post("/api/groups/g", f.admin, M{"max_forks": 1}, 200)
	denied := fork(429)
	if l := denied["limits"].(M); l["fork_reason"] != "Fork limit reached" || l["forks_remaining"] != 0.0 {
		t.Fatal(denied)
	}
	for _, text := range []string{"active 1/3", "registered 2", "fork limit 1", "remaining 0"} {
		if !strings.Contains(str(denied["error"]), text) {
			t.Fatal(denied)
		}
	}
	f.post("/api/groups/g", f.admin, M{"max_forks": "unlimited"}, 200)
	for _, bad := range []any{-1, -2, true, "infinite", 0.5} {
		f.post("/api/groups/g", f.admin, M{"max_forks": bad}, 400)
	}
	f.post("/api/groups/g", f.admin, M{"session_cap": 1}, 200)
	if v := show(); v["forks_remaining"] != "unlimited" || v["fork_limit"] != "unlimited" || v["session_cap"] != 1.0 {
		t.Fatal(v)
	}
	fork(503) // Unlimited bypasses the fork budget. No Rex is running here.
	f.post("/api/groups/g", f.admin, M{"max_forks": 0}, 200)
	fork(429)
	f.post("/api/groups/g", f.admin, M{"session_cap": 0, "max_forks": nil}, 200)
	if v := show(); v["session_cap"] != "unlimited" || v["fork_limit"] != 0.0 {
		t.Fatal(v)
	}
}

func TestRetiredUnconfirmedStopsStillUseCapacity(t *testing.T) {
	f := newWorkspace(t, "peer")
	if _, err := f.setGroup("g", M{"session_cap": 1, "max_forks": "unlimited"}); err != nil {
		t.Fatal(err)
	}
	d := f.dispatcher()
	op := reserveMember(t, d, "next")
	for _, outcome := range []string{"stop_unconfirmed", "stop_failed", "status_unavailable", "detached", "stopped"} {
		if err := d.do(func() error {
			_, err := f.update("peer", M{"state": "retired", "stop_outcome": outcome}, "system")
			return err
		}); err != nil {
			t.Fatal(err)
		}
		err := d.capacity(op)
		if outcome == "stopped" {
			if err != nil {
				t.Fatal(err)
			}
		} else if !hasCode(err, 429) || !strings.Contains(err.Error(), "active 1/1") || !strings.Contains(err.Error(), "remaining unlimited") {
			t.Fatalf("retirement %q: %v", outcome, err)
		}
	}
}

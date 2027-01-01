package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestExploration(t *testing.T) {
	f := prepare(t)
	rex := filepath.Join(f.home, "rex")
	if out, err := exec.Command("go", "build", "-o", rex, "./testdata/rex").CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	mustWrite(t, filepath.Join(f.home, "harnesses.json"), fmt.Sprintf(`{"probe":{"start_cmd":[%q,"agent"],"osc7501":true,"submit_key":"enter","startup_timeout_ms":2000,"app_names":["probe"]}}`, rex))
	run := func(args ...string) string {
		t.Helper()
		cmd := f.cmd(args...)
		cmd.Env = []string{"HOME=" + f.home, "PATH=" + f.home + ":/usr/bin:/bin", "NEST_HOME=" + f.home, "NEST_URL=" + f.base}
		out, e := cmd.CombinedOutput()
		if e != nil {
			t.Fatalf("%v: %s %s", args, e, out)
		}
		return string(out)
	}
	var server daemon
	if err := json.Unmarshal([]byte(run("daemon", "start", "--port", "0", "--json")), &server); err != nil {
		t.Fatal(err)
	}
	f.base = server.URL
	t.Cleanup(func() { _ = f.cmd("daemon", "stop").Run() })
	run("group", "set", "lab", "--max-sessions", "3", "--max-forks", "3", "--brief", "two prime numbers")
	spawn := run("spawn", "--group", "lab", "--id", "alice", "--harness", "probe", "--json")
	for _, field := range []string{`"active_sessions":1`, `"registered_sessions":1`, `"forks_remaining":2`} {
		if !strings.Contains(spawn, field) {
			t.Fatalf("missing %s after spawn", field)
		}
	}
	run("spawn", "--group", "lab", "--id", "bob", "--harness", "probe", "--prompt", "private-note")
	run("resume", "alice", "--prompt", "publish")
	var child string
	for deadline := time.Now().Add(16 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		if logs, _ := filepath.Glob(filepath.Join(f.home, "*.error")); len(logs) > 0 {
			data, _ := os.ReadFile(logs[0])
			t.Fatalf("%s: %s", logs[0], data)
		}
		if raw, e := os.ReadFile(filepath.Join(f.home, "child")); e == nil {
			child = string(raw)
			break
		}
	}
	var dag struct {
		Traces []struct {
			Author string
			Parent int   `json:"parent_id"`
			Access []int `json:"accessed_trace_ids"`
		}
	}
	raw := run("dag", "--group", "lab", "--json")
	if err := json.Unmarshal([]byte(raw), &dag); err != nil || child == "" || len(dag.Traces) != 3 || dag.Traces[0].Author != "alice" || dag.Traces[1].Author != "bob" || len(dag.Traces[1].Access) != 1 || dag.Traces[1].Access[0] != 1 || dag.Traces[2].Author != child || dag.Traces[2].Parent != 2 {
		t.Fatalf("incorrect DAG: %s, deliveries: %s", raw, run("deliveries", "--json"))
	}
	run("harvest", "lab", "out", "--all-traces")
	requireFile(t, filepath.Join(f.home, "out", "latest", child, "result"), "13")
	run("group", "stop", "lab")
	for _, id := range []string{"alice", "bob", child} {
		requireFile(t, filepath.Join(f.home, id+".closed"), "yes")
		raw, e := os.ReadFile(filepath.Join(f.home, id+".log"))
		if id == child && (!strings.Contains(string(raw), "origin=fork(t2 by bob)") || strings.Contains(string(raw), "fork [")) {
			t.Fatal(string(raw))
		}
		if id == "bob" && !strings.Contains(string(raw), "[nest] wake: t1 (+1; author=alice; files=1: proof)") {
			t.Fatal(string(raw))
		}
		if e != nil || strings.Count(string(raw), "[nest session]") != 1 || id == "bob" && strings.Count(string(raw), "[nest] wake:") != 1 {
			t.Fatalf("unexpected inputs for %s: %s (%v)", id, raw, e)
		}
	}
}

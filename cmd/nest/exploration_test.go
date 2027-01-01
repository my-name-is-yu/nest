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

func startProbe(t *testing.T) (fixture, func(...string) string) {
	t.Helper()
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
	return f, run
}

func TestExploration(t *testing.T) {
	f, run := startProbe(t)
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

func TestGroupLaunchAndPeerVisibility(t *testing.T) {
	f, run := startProbe(t)
	mustWrite(t, filepath.Join(f.home, "stay-working"), "yes")
	for _, args := range [][]string{{"group", "-h"}, {"help", "admin"}} {
		if !strings.Contains(run(args...), "[--authorization TEXT]") {
			t.Fatal(args)
		}
	}
	prompt := func(id string) string {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(f.home, id+".log"))
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	run("group", "set", "g", "--max-sessions", "12", "--max-forks", "24", "--authorization", "  scope\n  A only  ")
	if out := run("group", "set", "g", "--brief", "study", "--json"); !strings.Contains(out, `"authorization":"scope\n  A only"`) {
		t.Fatal(out)
	}
	run("spawn", "--group", "g", "--id", "parent", "--harness", "probe", "--prompt", "private-note")
	const scope = " | Shared objective: study | Operator authorization: scope A only | "
	if p := prompt("parent"); !strings.Contains(p, scope) || !strings.Contains(p, "sessions=1/12 forks_remaining=23") || !strings.Contains(p, "sharing host compute") || !strings.Contains(p, "with no active peers, an idle session stays asleep") {
		t.Fatal(p)
	}
	work := filepath.Join(f.home, "workspaces", "g", "parent", "work")
	parent := func(args ...string) string {
		t.Helper()
		cmd := f.cmd(append([]string{"--as", "parent"}, args...)...)
		cmd.Env = append(cmd.Env, "NEST_WORK_DIR="+work)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %s %v", args, out, err)
		}
		return string(out)
	}
	if out := parent("log"); out != "# group=g sessions=1/12 (working=1 idle=0) forks_remaining=23 total=0 latest=none showing=0\n# peers: none (only self=parent)\n" {
		t.Fatal(out)
	}
	if out := parent("log", "--json"); !strings.Contains(out, `"peers":[]`) || !strings.Contains(out, `"forks_remaining":23`) {
		t.Fatal(out)
	}
	if out := f.fail("--as", "parent", "ls"); !strings.Contains(out, "403") {
		t.Fatal(out)
	}
	for _, args := range [][]string{{"--label", "x"}, {"--label=x"}, {"t1", "--label", "x"}, {"--focus", "x"}, {"--prompt", "x"}} {
		if out := f.fail(append([]string{"--as", "parent", "fork"}, args...)...); !strings.Contains(out, "usage: nest fork") {
			t.Fatal(out)
		}
	}
	mustWrite(t, filepath.Join(work, "file"), "one")
	parent("emit")
	fork := func(suffix string) string {
		t.Helper()
		out := parent("fork", "t1")
		child, _, ok := strings.Cut(strings.TrimPrefix(out, "forked child="), " ")
		if !ok || !strings.HasPrefix(child, "probe-") || out != "forked child="+child+" from t1 "+suffix+"\n" {
			t.Fatal(out)
		}
		return child
	}
	child := fork("(sessions=2/12, forks_remaining=22)")
	if p := prompt(child); !strings.Contains(p, scope) || !strings.Contains(p, "sessions=2/12 forks_remaining=22") || strings.Contains(p, "private-note") {
		t.Fatal(p)
	}
	if out := parent("log"); !strings.HasPrefix(out, "# group=g sessions=2/12 (working=2 idle=0) forks_remaining=22 total=1 latest=t1 showing=1 (t1..t1)\n# peers: "+child+" (working, origin=t1, emits=0, age=") {
		t.Fatal(out)
	}
	var log struct {
		Population map[string]any
		Peers      []map[string]any
	}
	raw := parent("log", "--json")
	if err := json.Unmarshal([]byte(raw), &log); err != nil || len(log.Peers) != 1 || log.Population["active_sessions"] != 2.0 || log.Population["forks_remaining"] != 22.0 {
		t.Fatal(raw, err)
	}
	if p := log.Peers[0]; len(p) != 7 || p["id"] != child || p["origin"] != "t1" || p["state"] != "working" || p["emit_seq"] != 0.0 || p["latest_trace_id"] != nil || p["age_seconds"] == nil || p["created_at"] == nil {
		t.Fatal(p)
	}
	if out := run("group", "set", "g", "--authorization", "", "--max-sessions", "0", "--max-forks", "unlimited", "--json"); !strings.Contains(out, `"authorization":null`) {
		t.Fatal(out)
	}
	mustWrite(t, filepath.Join(work, "file"), "two")
	next := fork("(sessions=3, forks_remaining=unlimited); warning: unpublished local changes omitted")
	if p := prompt(next); strings.Contains(p, "Operator authorization") || !strings.Contains(p, "sessions=3 forks_remaining=unlimited") {
		t.Fatal(p)
	}
	run("group", "set", "g", "--max-forks", "0")
	for _, id := range []string{"cleared", "unset"} {
		group := "g"
		if id == "unset" {
			group = "fresh"
		}
		run("spawn", "--group", group, "--id", id, "--harness", "probe")
		if p := prompt(id); strings.Contains(p, "Operator authorization") || strings.Contains(p, "fork") {
			t.Fatal(p)
		}
	}
	run("stop-all")
}

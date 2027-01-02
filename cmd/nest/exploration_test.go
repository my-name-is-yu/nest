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

	"github.com/my-name-is-yu/nest/internal/core"
)

func startProbe(t *testing.T) (fixture, func(...string) string) {
	t.Helper()
	f := prepare(t)
	rex := filepath.Join(f.home, "rex")
	if out, err := exec.Command("go", "build", "-o", rex, "./testdata/rex").CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	mustWrite(t, filepath.Join(f.home, "harnesses.json"), fmt.Sprintf(`{"probe":{"start_cmd":[%q,"agent"],"instructions_args":["--instructions","{{guidance}}"],"osc7501":true,"submit_key":"enter","startup_timeout_ms":2000,"app_names":["probe"]}}`, rex))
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
			Parent *int  `json:"parent_id"`
			Access []int `json:"accessed_trace_ids"`
		}
	}
	raw := run("dag", "--group", "lab", "--json")
	if err := json.Unmarshal([]byte(raw), &dag); err != nil || child == "" || len(dag.Traces) != 3 ||
		dag.Traces[0].Author != "alice" || dag.Traces[1].Author != "bob" ||
		len(dag.Traces[1].Access) != 1 || dag.Traces[1].Access[0] != 1 ||
		dag.Traces[2].Author != child || dag.Traces[2].Parent != nil ||
		len(dag.Traces[2].Access) != 1 || dag.Traces[2].Access[0] != 2 {
		t.Fatalf("incorrect DAG: %s, deliveries: %s", raw, run("deliveries", "--json"))
	}
	run("harvest", "lab", "out", "--all-traces")
	requireFile(t, filepath.Join(f.home, "out", "latest", child, "result"), "13")
	run("group", "stop", "lab")
	for _, id := range []string{"alice", "bob", child} {
		requireFile(t, filepath.Join(f.home, id+".closed"), "yes")
		raw, e := os.ReadFile(filepath.Join(f.home, id+".log"))
		if id == child && (strings.Contains(string(raw), "origin=") || strings.Contains(string(raw), ", fork,")) {
			t.Fatal(string(raw))
		}
		if !strings.HasPrefix(string(raw), "[nest session] id="+id+" ") || !strings.Contains(string(raw), " | Shared objective: two prime numbers | Guidance: "+core.DefaultGuidance+" | Workspace:") {
			t.Fatal(string(raw))
		}
		if id == "bob" && !strings.Contains(string(raw), "[nest] wake: t1 (+1; author=alice; files=1: proof) | "+core.DefaultWakeObservationPrefix+" "+core.DefaultGuidance+"\n") {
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
		if !strings.Contains(run(args...), "[--authorization TEXT] [--guidance TEXT] [--wake-guidance TEXT]") {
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
	run("group", "set", "g", "--max-sessions", "12", "--max-forks", "24",
		"--authorization", "  scope\n  A only  ", "--guidance", " test\n  assumptions ", "--wake-guidance", "observe")
	out := run("group", "set", "g", "--brief", "study", "--json")
	if !strings.Contains(out, `"authorization":"scope\n  A only"`) || !strings.Contains(out, `"wake_guidance":"observe"`) {
		t.Fatal(out)
	}
	run("spawn", "--group", "g", "--id", "parent", "--harness", "probe", "--prompt", "private-note")
	const scope = " | Shared objective: study | Operator authorization: scope A only | Guidance: test assumptions | Workspace:"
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
	for _, args := range [][]string{{"t1"}, {"--clean"}, {"--prompt", "x"}} {
		if out := f.fail(append([]string{"--as", "parent", "fork"}, args...)...); out != "usage: nest fork\n" {
			t.Fatal(out)
		}
	}
	mustWrite(t, filepath.Join(work, "file"), "one")
	parent("emit")
	fork := func(suffix string) string {
		t.Helper()
		out := parent("fork")
		child, _, ok := strings.Cut(strings.TrimPrefix(out, "forked "), " ")
		if !ok || !strings.HasPrefix(child, "probe-") || out != "forked "+child+" "+suffix+"\n" {
			t.Fatal(out)
		}
		return child
	}
	child := fork("(sessions=2/12, forks_remaining=22)")
	for _, id := range []string{"parent", child} {
		args, err := os.ReadFile(filepath.Join(f.home, id+".argv"))
		if err != nil || !strings.HasSuffix(string(args), `,"--instructions","test assumptions"]`) {
			t.Fatalf("%s: missing launch instructions (%v)", id, err)
		}
	}
	if p := prompt(child); !strings.Contains(p, scope) || !strings.Contains(p, "sessions=2/12 forks_remaining=22") || strings.Contains(p, "private-note") {
		t.Fatal(p)
	}
	if out := parent("log"); !strings.HasPrefix(out, "# group=g sessions=2/12 (working=2 idle=0) forks_remaining=22 total=1 latest=t1 showing=1 (t1..t1)\n# peers: "+child+" (working, emits=0, age=") {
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
	p := log.Peers[0]
	if _, found := p["origin"]; found || len(p) != 6 || p["id"] != child || p["state"] != "working" || p["emit_seq"] != 0.0 || p["latest_trace_id"] != nil || p["age_seconds"] == nil || p["created_at"] == nil {
		t.Fatal(p)
	}
	out = run("group", "set", "g", "--authorization", "", "--guidance", "", "--wake-guidance", "",
		"--max-sessions", "0", "--max-forks", "unlimited", "--json")
	if !strings.Contains(out, `"authorization":null`) || !strings.Contains(out, `"guidance":""`) || !strings.Contains(out, `"wake_guidance":""`) {
		t.Fatal(out)
	}
	mustWrite(t, filepath.Join(work, "file"), "two")
	next := fork("(sessions=3, forks_remaining=unlimited)")
	if p := prompt(next); strings.Contains(p, "Operator authorization") || strings.Contains(p, "Guidance:") || !strings.Contains(p, "sessions=3 forks_remaining=unlimited") {
		t.Fatal(p)
	}
	run("group", "set", "g", "--max-forks", "0")
	for _, id := range []string{"cleared", "unset"} {
		group := "g"
		if id == "unset" {
			group = "fresh"
		}
		run("spawn", "--group", group, "--id", id, "--harness", "probe")
		if p := prompt(id); strings.Contains(p, "Operator authorization") || strings.Contains(p, "fork") || strings.Contains(p, "Guidance:") != (id == "unset") {
			t.Fatal(p)
		}
	}
	run("stop-all")
}

func TestForkCleanWorkspace(t *testing.T) {
	f, run := startProbe(t)
	mustWrite(t, filepath.Join(f.home, "stay-working"), "yes")
	run("group", "set", "g", "--max-forks", "unlimited", "--brief", "study", "--authorization", "scope A")
	seed := filepath.Join(f.home, "seed")
	if err := os.Mkdir(seed, 0700); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(seed, "starter"), "initial")
	run("group", "seed", "g", "--work", seed)
	run("spawn", "--group", "g", "--id", "parent", "--harness", "probe")
	work := func(id string) string { return filepath.Join(f.home, "workspaces", "g", id, "work") }
	worker := func(id string, args ...string) string {
		t.Helper()
		cmd := f.cmd(append([]string{"--as", id}, args...)...)
		cmd.Dir = work(id)
		cmd.Env = append(cmd.Env, "NEST_WORK_DIR="+cmd.Dir)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%s %v: %v %s", id, args, err, out)
		}
		return string(out)
	}
	mustWrite(t, filepath.Join(work("parent"), "starter"), "modified")
	mustWrite(t, filepath.Join(work("parent"), "published"), "t1")
	worker("parent", "emit")
	mustWrite(t, filepath.Join(work("parent"), "private"), "unpublished")

	var result map[string]any
	raw := worker("parent", "fork", "--json")
	if err := json.Unmarshal([]byte(raw), &result); err != nil || len(result) != 2 || result["limits"] == nil {
		t.Fatal(raw, err)
	}
	child, ok := result["child_id"].(string)
	if !ok || child == "" {
		t.Fatal(raw)
	}
	files, err := os.ReadDir(work(child))
	if err != nil || len(files) != 2 || files[0].Name() != ".nest" || files[1].Name() != "starter" {
		t.Fatalf("initial workspace: %v %v", files, err)
	}
	requireFile(t, filepath.Join(work(child), "starter"), "initial")
	var dag struct {
		Sessions []map[string]any
		Accesses []map[string]any
	}
	if err := json.Unmarshal([]byte(run("dag", "--group", "g", "--include-accesses", "--json")), &dag); err != nil {
		t.Fatal(err)
	}
	for _, access := range dag.Accesses {
		if access["session_id"] == child {
			t.Fatalf("unexpected access at launch: %v", access)
		}
	}
	if out := worker(child, "init", "--json"); !strings.Contains(out, `"parent_trace_id":null`) {
		t.Fatal(out)
	}
	if out := worker(child, "show", "self", "--json"); !strings.Contains(out, `"ref":"seed"`) {
		t.Fatal(out)
	}
	if out := worker(child, "log", "--unaccessed"); !strings.Contains(out, "t1 parent#1 <- seed [head,leaf,new]") || strings.Contains(out, "origin=") {
		t.Fatal(out)
	}

	parentPrompt, err := os.ReadFile(filepath.Join(f.home, "parent.log"))
	if err != nil {
		t.Fatal(err)
	}
	want := strings.NewReplacer("id=parent", "id="+child, "--as parent", "--as "+child, "sessions=1 ", "sessions=2 ").Replace(string(parentPrompt))
	if strings.Contains(want, "origin=") || !strings.Contains(want, "Shared objective: study | Operator authorization: scope A") {
		t.Fatal(want)
	}
	requireFile(t, filepath.Join(f.home, child+".log"), want)

	var history struct {
		Events []struct {
			Type    string
			Payload map[string]any
		}
	}
	if err := json.Unmarshal([]byte(run("events", "--group", "g", "--json")), &history); err != nil {
		t.Fatal(err)
	}
	for id, creator := range map[string]string{"parent": "human", child: "parent"} {
		var session, registration map[string]any
		for _, row := range dag.Sessions {
			if row["id"] == id {
				session = row
			}
		}
		for _, event := range history.Events {
			if event.Type == "session.registered" && event.Payload["session_id"] == id {
				registration = event.Payload
			}
		}
		if session["created_by"] != creator || session["seed_trace_id"] != nil || registration["created_by"] != creator {
			t.Fatalf("%s: session %v, registration %v", id, session, registration)
		}
		trace, hasTrace := registration["caller_trace_id"]
		if id == child && trace != 1.0 || id == "parent" && hasTrace {
			t.Fatalf("%s: %v", id, registration)
		}
	}
	run("stop-all")
}

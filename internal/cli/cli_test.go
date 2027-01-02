package cli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/my-name-is-yu/nest/internal/model"
	"github.com/my-name-is-yu/nest/internal/workspace"
)

func TestGlobalOptions(t *testing.T) {
	f, rest, err := globals([]string{"log", "--as", "bob", "--url", "http://localhost/prefix///", "--limit", "2", "--json", "--", "--as"})
	if err != nil || f.Session != "bob" || f.URL != "http://localhost/prefix" || !f.JSON || strings.Join(rest, " ") != "log --limit 2 -- --as" {
		t.Fatal(f, rest, err)
	}
	for _, invalid := range [][]string{{"--as", "x", "--as", "y"}, {"--url", "--json"}, {"--token", ""}} {
		if _, _, err := globals(invalid); err == nil {
			t.Fatal(invalid)
		}
	}
}

func TestWorkerActionsRejectArguments(t *testing.T) {
	for _, cmd := range []string{"fork", "wait", "continue", "leave"} {
		for _, args := range [][]string{{"t1"}, {"seed"}, {"self"}, {"--clean"}, {"--prompt", "x"}, {"--"}, {"t1", "t2"}, {"--help", "t1"}} {
			err := dispatch(append([]string{"--token", "scoped", cmd}, args...), nil)
			if err == nil || err.Error() != "usage: nest "+cmd {
				t.Errorf("%s %q: %v", cmd, args, err)
			}
		}
	}
}

func TestStopAllRejectsSelectorsBeforeSending(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("invalid stop reached server: %s", r.URL)
	}))
	defer s.Close()
	for _, args := range [][]string{{"--group", "g"}, {"--group=g"}, {"--dry-run"}, {"g"}, {"--", "g"}, {"--as", "agent"}} {
		err := dispatch(append([]string{"--url", s.URL, "--token", "operator", "stop-all"}, args...), nil)
		if err == nil || !strings.Contains(err.Error(), "nest group stop") {
			t.Errorf("%v: %v", args, err)
		}
	}
}

func TestWorkspaceRequest(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer scoped" || r.URL.Path != "/prefix/api/workspace/search" || r.Method != "POST" {
			t.Errorf("bad request %s %s", r.Method, r.URL)
		}
		var body object
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		if body["session_id"] != "bob" || body["pattern"] != "-literal" || body["path"] != "**/*.go" || body["ignore_case"] != true {
			t.Error(body)
		}
		http.Error(w, "prefix dropped", 404)
	}))
	defer s.Close()
	f := Flags{URL: s.URL + "/prefix", Session: "bob", Token: "scoped"}
	err := f.run("search", []string{"--ignore-case", "--path=**/*.go", "--", "-literal"})
	if err == nil || !strings.Contains(err.Error(), "HTTP 404 prefix dropped") {
		t.Fatal(err)
	}
}

func TestArgumentBoundaries(t *testing.T) {
	f, rest, err := globals([]string{"--home=/tmp/h", "--token=tok", "--url=https://example.test/", "--as=worker", "resume", "peer", "--prompt", "--json"})
	if err != nil || f.Home != "/tmp/h" || f.Token != "tok" || f.URL != "https://example.test" || f.Session != "worker" || f.JSON {
		t.Fatal(f, rest, err)
	}
	opts, _, err := Parse(rest[1:], "prompt", 1, 1)
	if err != nil || opts["prompt"] != "--json" {
		t.Fatal(opts, err)
	}
	opts, pos, err := Parse([]string{"-s", "-F", "-i", "-n=4", "-p", "-literal", "--prompt=-1", "--", "-h"}, "stat fixed ignore-case limit path prompt", 1, 1)
	if err != nil || opts["stat"] != true || opts["fixed"] != true || opts["ignore_case"] != true || opts["limit"] != uint64(4) || opts["path"] != "-literal" || opts["prompt"] != "-1" || pos[0] != "-h" {
		t.Fatal(opts, pos, err)
	}
	if err := dispatch([]string{"cat", "t1:x"}, nil); err == nil || !strings.Contains(err.Error(), "nest show") {
		t.Fatal(err)
	}
}

func TestEmitMessageHint(t *testing.T) {
	for _, args := range [][]string{
		{"-m", "message"}, {"-m=message"}, {"--message", "message"}, {"--message=foo"},
		{"--dry-run", "-m", "foo"}, {"--allow-sensitive", ".env", "--dry-run", "--message=foo"},
		{"--message", "--help"},
	} {
		if err := dispatch(append([]string{"emit"}, args...), nil); err == nil || err.Error() != "snapshots have no commit message; run 'nest emit'" {
			t.Errorf("%q: %v", args, err)
		}
	}
	for _, arg := range []string{"-m", "--message=foo"} {
		if err := dispatch([]string{"emit", "--dry-run", "--", arg}, nil); err == nil || !strings.Contains(err.Error(), "positional") {
			t.Errorf("%s after --: %v", arg, err)
		}
	}
}

func historyOutput(t *testing.T, response object, cmd string, args ...string) string {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/workspace/"+cmd {
			t.Errorf("unexpected endpoint %s", r.URL.Path)
		}
		if err := json.NewEncoder(w).Encode(response); err != nil {
			t.Error(err)
		}
	}))
	defer server.Close()
	file, err := os.CreateTemp(t.TempDir(), "output")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	original := os.Stdout
	os.Stdout = file
	defer func() { os.Stdout = original }()
	if err := (Flags{URL: server.URL}).run(cmd, args); err != nil {
		t.Fatal(err)
	}
	output, err := os.ReadFile(file.Name())
	if err != nil {
		t.Fatal(err)
	}
	return string(output)
}

func TestShowUnavailableFile(t *testing.T) {
	for _, ref := range []string{"seed", "t3"} {
		out := historyOutput(t, object{"ref": ref, "file": object{"path": "data", "size": 600000}, "unavailable": true}, "show", ref+":data")
		if !strings.Contains(out, "binary or >512 KiB") {
			t.Fatal(out)
		}
		if ref == "seed" {
			if strings.Contains(out, "nest pull") || !strings.Contains(out, "$NEST_WORK_DIR") {
				t.Fatal(out)
			}
		} else if !strings.Contains(out, "nest pull t3") {
			t.Fatal(out)
		}
	}
}

func TestShowEmptyFile(t *testing.T) {
	out := historyOutput(t, object{"ref": "t1", "trace": object{"author": "bob"}, "file": object{"path": "empty", "size": 0}, "lines": []string{}, "start_line": 0, "end_line": 0, "total_lines": 0}, "show", "t1:empty")
	if out != "# t1:empty (empty, 0B, author=bob)\n" {
		t.Fatal(out)
	}
}

func TestSearchEmptySummary(t *testing.T) {
	for _, tc := range []struct {
		skipped int
		timed   bool
		notes   string
	}{
		{2, false, "; 2 files >512 KiB skipped"},
		{0, true, "; 250ms budget reached"},
		{1, true, "; 1 files >512 KiB skipped; 250ms budget reached"},
	} {
		out := historyOutput(t, object{"matches": []object{}, "scanned_traces": 4, "scanned_blobs": 5, "truncated": true, "skipped_large": tc.skipped, "timed_out": tc.timed}, "search", "needle")
		if out != "# 0 matches for \"needle\" (scanned 4 traces, 5 blobs"+tc.notes+")\n" {
			t.Fatal(out)
		}
	}
}

func TestLogPeerSummary(t *testing.T) {
	for seconds, want := range map[int]string{0: "0s", 59: "59s", 60: "1m", 3599: "59m", 3600: "1h0m", 7380: "2h3m"} {
		if got := model.CompactDuration(seconds); got != want {
			t.Errorf("%d: %s", seconds, got)
		}
	}
	peers := make([]object, 14)
	retired := make([]object, 14)
	for i := range peers {
		peers[i] = object{"id": "peer", "state": "idle", "lifecycle": "waiting", "emit_seq": 1, "latest_trace_id": 7, "age_seconds": 7380}
		retired[i] = object{"id": "past", "state": "retired", "emit_seq": 2, "latest_trace_id": 5}
	}
	out := historyOutput(t, object{"group": "g", "lifecycle": "active", "time_remaining_seconds": 5400, "unattended": true, "peers": peers, "retired_peers": retired, "population": object{
		"active_sessions": 14, "session_cap": "unlimited", "fork_limit": 0, "forks_remaining": 0,
		"working": 1, "idle": 12, "retired": 14, "hibernated": 1, "blocked": 1,
	}}, "log")
	const peer = "peer (idle/waiting, emits=1, latest=t7, age=2h3m), "
	if out != "# group=g lifecycle=active time_remaining=1h30m unattended=true sessions=14 (working=1 idle=12 retired=14 hibernated=1 blocked=1) total=0 latest=none showing=0\n# peers: "+strings.Repeat(peer, 12)+"+2 more\n# retired: "+strings.Repeat("past (emits=2, latest=t5), ", 12)+"+2 more\n" {
		t.Fatal(out)
	}
}

func TestCheckoutArguments(t *testing.T) {
	if len(workerHelp)+1 > 600 || !strings.Contains(workerHelp, "checkout [--force] T [PATH]...") || cards["checkout"] == "" {
		t.Fatal(workerHelp)
	}
	opts, pos, err := Parse([]string{"--force", "self^", "a", "b", "--", "--literal"}, "force", 1, -1)
	if err != nil || opts["force"] != true || strings.Join(pos, " ") != "self^ a b --literal" {
		t.Fatal(opts, pos, err)
	}
	if _, _, err := Parse(nil, "", 1, 1); err == nil || err.Error() != "expected 1 positional arguments" {
		t.Fatal(err)
	}
	t.Setenv("NEST_WORK_DIR", t.TempDir())
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("invalid checkout reached %s", r.URL)
	}))
	defer s.Close()
	f := Flags{URL: s.URL}
	for _, args := range [][]string{nil, {"--force"}, {"--force=false", "t1"}, {"t1", "dir", "../bad"},
		{"seed", "/abs"}, {"self", ".NeSt/state.json"}, {"self", "x/.git"}, {"t1", "--force", "x\ty"}} {
		if err := f.run("checkout", args); err == nil {
			t.Fatal(args)
		}
	}
}

func TestCheckoutPrivateGuardAndCache(t *testing.T) {
	work := t.TempDir()
	t.Setenv("NEST_WORK_DIR", work)
	data := []byte("private")
	if err := os.WriteFile(filepath.Join(work, "local"), data, 0600); err != nil {
		t.Fatal(err)
	}
	snap, err := workspace.Snapshot(work, true)
	if err != nil {
		t.Fatal(err)
	}
	hash, err := workspace.TreeHash(snap.Entries)
	if err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body object
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || r.Method != "POST" {
			t.Error(r.Method, err)
		}
		switch r.URL.Path {
		case "/api/workspace/tree":
			if !reflect.DeepEqual(body, object{"from": "self", "to": "work"}) {
				t.Error(body)
			}
			json.NewEncoder(w).Encode(object{"tree": []workspace.Entry{}})
		case "/api/workspace/checkout":
			if !reflect.DeepEqual(body, object{"trace": "t1", "paths": []any{"dest"}, "force": false, "work_tree_hash": hash}) {
				t.Error(body)
			}
			e := snap.Entries[0]
			e.Path = "dest/file"
			json.NewEncoder(w).Encode(object{"tree": []workspace.Entry{e}, "ref": "t1", "mode": "selective", "paths": []string{"dest"}, "files": 1, "total_bytes": e.Size})
		default:
			t.Errorf("unexpected request %s", r.URL)
		}
	}))
	defer s.Close()
	f := Flags{URL: s.URL}
	if err := f.run("checkout", []string{"t1", "local"}); err == nil || !strings.Contains(err.Error(), "unemitted") {
		t.Fatal(err)
	}
	if err := f.run("checkout", []string{"t1", "dest/"}); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(work, "dest/file")); err != nil || string(got) != string(data) {
		t.Fatal(string(got), err)
	}
}

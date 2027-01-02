package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/my-name-is-yu/nest/internal/workspace"
)

var binary string

func TestMain(m *testing.M) {
	// Test the production executable, including its detached service subcommands.
	dir, err := os.MkdirTemp("", "nest-cli-test-")
	if err != nil {
		panic(err)
	}
	binary = filepath.Join(dir, "nest")
	if path := os.Getenv("NEST_TEST_BINARY"); path != "" {
		binary, err = filepath.Abs(path)
		if err != nil {
			panic(err)
		}
	} else {
		cmd := exec.Command("go", "build", "-o", binary, ".")
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		if err := cmd.Run(); err != nil {
			panic(err)
		}
	}
	result := m.Run()
	os.RemoveAll(dir)
	os.Exit(result)
}

type fixture struct {
	t          *testing.T
	home, base string
}

func prepare(t *testing.T) fixture {
	t.Helper()
	// Unix sockets have short pathname limits, particularly on macOS.
	home, err := os.MkdirTemp("/tmp", "nest-cli-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := workspace.RemoveTree(home); err != nil {
			t.Error(err)
		}
	})
	return fixture{t, home, ""}
}

func (f fixture) cmd(args ...string) *exec.Cmd {
	c := exec.Command(binary, args...)
	c.Dir = f.home
	c.Env = []string{"HOME=" + f.home, "PATH=/usr/bin:/bin", "NEST_HOME=" + f.home, "NEST_NO_REX=1", "NEST_URL=" + f.base}
	return c
}
func (f fixture) run(args ...string) string {
	f.t.Helper()
	out, err := f.cmd(args...).CombinedOutput()
	if err != nil {
		f.t.Fatalf("%v: %s: %s", args, err, out)
	}
	return string(out)
}
func (f fixture) fail(args ...string) string {
	f.t.Helper()
	out, err := f.cmd(args...).CombinedOutput()
	if err == nil {
		f.t.Fatalf("unexpected success %v: %s", args, out)
	}
	return string(out)
}

type daemon struct {
	PID    int
	URL    string
	MCPURL string `json:"mcp_url"`
}

func (f fixture) start(name string) daemon {
	f.t.Helper()
	var d daemon
	out := f.run(name, "start", "--port", "0", "--json")
	if err := json.Unmarshal([]byte(out), &d); err != nil || d.PID < 2 || d.URL+d.MCPURL == "" {
		f.t.Fatalf("start failed: %s %v", out, err)
	}
	f.t.Cleanup(func() { _ = f.cmd(name, "stop").Run() })
	return d
}

func mustWrite(t *testing.T, path, data string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
}
func requireFile(t *testing.T, path, content string) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil || string(b) != content {
		t.Fatalf("%s: got %q %v, wanted %q", path, b, err, content)
	}
}
func checkMode(t *testing.T, path string, mode os.FileMode) {
	t.Helper()
	st, err := os.Stat(path)
	if err != nil || st.Mode().Perm() != mode {
		t.Fatalf("expected %s mode %o, got %v %v", path, mode, st, err)
	}
}

func TestServiceOwnership(t *testing.T) {
	for name, pidFile := range map[string]string{"daemon": "nestd.pid", "mcp": "nest-mcp.pid"} {
		t.Run(name, func(t *testing.T) {
			f := prepare(t)
			pid := filepath.Join(f.home, pidFile)
			for _, s := range []string{"", "0", "1", "-1", "2.5", "1e2", "bogus"} {
				mustWrite(t, pid, s)
				if !strings.Contains(f.fail(name, "stop"), "Invalid") {
					t.Fatal("unsafe PID accepted")
				}
			}
			d := f.start(name)
			owner := fmt.Sprintln(d.PID)
			f.fail(name, "start", "--port", "0", "--json")
			requireFile(t, pid, owner)
			checkMode(t, pid+".sock", 0600)
			mustWrite(t, pid, fmt.Sprint(os.Getpid()))
			defer func() {
				if _, err := os.Stat(pid); err == nil {
					mustWrite(t, pid, owner)
				}
			}()
			if !strings.Contains(f.fail(name, "stop"), "owner mismatch") {
				t.Fatal("accepted another PID")
			}
			mustWrite(t, pid, owner)
			f.run(name, "stop")
			for _, p := range []string{pid, pid + ".sock"} {
				if _, err := os.Stat(p); !os.IsNotExist(err) {
					t.Fatalf("still exists %s", p)
				}
			}
		})
	}
}

func TestRestartAfterCrash(t *testing.T) {
	f := prepare(t)
	c := f.cmd("daemon", "run", "--port", "0")
	pipe, err := c.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = c.Start(); err != nil {
		t.Fatal(err)
	}
	var info daemon
	err = json.NewDecoder(pipe).Decode(&info)
	_ = c.Process.Signal(syscall.SIGKILL)
	_ = c.Wait()
	if err != nil || info.PID != c.Process.Pid {
		t.Fatalf("foreground daemon: %v %v", info, err)
	}
	f.fail("daemon", "stop")
	f.start("daemon")
}

func (f fixture) peer(id string) fixture {
	f.t.Helper()
	tok, err := os.ReadFile(filepath.Join(f.home, "admin.token"))
	if err != nil {
		f.t.Fatal(err)
	}
	b, _ := json.Marshal(map[string]string{"id": id, "group_id": "g"})
	req, err := http.NewRequest("POST", f.base+"/api/sessions/register", bytes.NewReader(b))
	if err != nil {
		f.t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(tok)))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 201 {
		f.t.Fatalf("register %s: %d", id, resp.StatusCode)
	}
	return f
}

func TestStopScope(t *testing.T) {
	f := prepare(t)
	f.base = f.start("daemon").URL
	for _, group := range []string{"one", "two"} {
		f.run("group", "set", group)
	}
	check := func(one, two bool) {
		t.Helper()
		var r struct {
			Groups []struct {
				ID      string
				Stopped bool
			}
		}
		out := f.run("group", "ls", "--json")
		if err := json.Unmarshal([]byte(out), &r); err != nil || len(r.Groups) != 2 ||
			r.Groups[0].ID != "one" || r.Groups[0].Stopped != one || r.Groups[1].ID != "two" || r.Groups[1].Stopped != two {
			t.Fatalf("unexpected group states: %s", out)
		}
	}
	f.fail("stop-all", "--group", "one")
	f.fail("stop-all", "--dry-run")
	f.fail("group", "stop", "typo")
	check(false, false)
	f.run("group", "stop", "one")
	check(true, false)
	f.run("group", "resume", "one")
	f.run("stop-all", "--json")
	check(true, true)
}

func TestCLIWorkspace(t *testing.T) {
	f := prepare(t)
	for _, cmd := range []string{"log", "diff", "emit", "pull", "search", "fork", "harvest", "dag", "spawn", "group seed", "--max-forks", "--unaccessed"} {
		if !strings.Contains(f.run("help"), cmd) {
			t.Fatal(cmd)
		}
	}
	f.base = f.start("daemon").URL
	f.run("group", "set", "g", "--max-sessions", "10", "--max-forks", "5", "--brief", "test")
	for _, dir := range []string{"input", "seed"} {
		if err := os.Mkdir(filepath.Join(f.home, dir), 0700); err != nil {
			t.Fatal(err)
		}
		mustWrite(t, filepath.Join(f.home, dir, "file"), dir)
	}
	f.run("group", "seed", "g", "--input", "input", "--work", "seed")
	peer := func(id string) func(...string) string {
		f.peer(id)
		root := filepath.Join(f.home, id)
		run := func(args ...string) string {
			t.Helper()
			c := f.cmd(append([]string{"--as", id}, args...)...)
			c.Env = append(c.Env, "NEST_WORK_DIR="+filepath.Join(root, "work"))
			out, err := c.CombinedOutput()
			if err != nil {
				t.Fatalf("%s %v: %v %s", id, args, err, out)
			}
			return string(out)
		}
		run("init")
		checkMode(t, filepath.Join(root, "input"), 0555)
		checkMode(t, filepath.Join(root, "input", "file"), 0444)
		requireFile(t, filepath.Join(root, "work", "file"), "seed")
		return run
	}
	a, b := peer("alice"), peer("bob")
	alice := filepath.Join(f.home, "alice", "work")
	bob := filepath.Join(f.home, "bob", "work")
	mustWrite(t, filepath.Join(alice, "file"), "alpha")
	mustWrite(t, filepath.Join(alice, "large"), strings.Repeat("x", 3<<20))
	if !strings.Contains(a("emit"), "skipped=1 -> .nest/skipped") {
		t.Fatal("emit omission")
	}
	if !strings.Contains(b("log", "--stat"), "latest=t1 showing=1") || !strings.Contains(b("search", "ALPHA", "--fixed", "--ignore-case"), "file:1: alpha") {
		t.Fatal("history")
	}
	if !strings.Contains(b("diff", "t1"), "# diff t1 -> work") {
		t.Fatal("direction")
	}
	b("pull", "t1")
	pull := filepath.Join(bob, ".nest", "traces", "t1")
	checkMode(t, pull, 0755)
	checkMode(t, pull+".json", 0444)
	requireFile(t, filepath.Join(pull, "file"), "alpha")
	mustWrite(t, filepath.Join(bob, "file"), "beta")
	if out := b("diff"); !strings.Contains(out, "+beta") {
		t.Fatal(out)
	}
	if out := b("emit", "--json"); !strings.Contains(out, `"accessed_trace_ids":[1]`) {
		t.Fatal(out)
	}
	if out := b("diff", "seed", "t2", "--stat"); !strings.Contains(out, "file | +1") {
		t.Fatal(out)
	}
	f.run("harvest", "g", "out", "--all-traces")
	requireFile(t, filepath.Join(f.home, "out", "latest", "bob", "file"), "beta")
	requireFile(t, filepath.Join(f.home, "out", "traces", "t1_alice_s1", "file"), "alpha")
	f.fail("harvest", "g", "out")
	f.fail("--as", "alice", "fork", "--prompt", "x")
	f.fail("--as", "alice", "search", "(a+)+$")
	f.run("group", "stop", "g")
	f.run("group", "resume", "g")
}

func TestInitRequiresMatchingWorkspaceBeforeReplacingInput(t *testing.T) {
	f := prepare(t)
	f.base = f.start("daemon").URL
	f.peer("alice")
	work := filepath.Join(f.home, "work")
	input := filepath.Join(f.home, "input")
	initWork := func(ok bool) {
		t.Helper()
		c := f.cmd("--as", "alice", "init")
		c.Env = append(c.Env, "NEST_WORK_DIR="+work)
		if out, err := c.CombinedOutput(); (err == nil) != ok {
			t.Fatalf("init: %s %v", out, err)
		}
	}
	initWork(true)
	other := t.TempDir()
	mustWrite(t, filepath.Join(other, "sentinel"), "unmanaged")
	redirect := f.cmd("--as", "alice", "init")
	redirect.Env = append(redirect.Env, "NEST_WORK_DIR="+work, "NEST_INPUT_DIR="+other)
	if err := redirect.Run(); err == nil {
		t.Fatal("allowed managed input to be redirected to a non-empty directory")
	}
	requireFile(t, filepath.Join(other, "sentinel"), "unmanaged")
	state := filepath.Join(work, ".nest", "state.json")
	valid, err := os.ReadFile(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(input, 0700); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(input, "sentinel")
	mustWrite(t, sentinel, "keep")
	if err := os.Remove(state); err != nil {
		t.Fatal(err)
	}
	initWork(false)
	requireFile(t, sentinel, "keep")
	mustWrite(t, filepath.Join(filepath.Dir(state), "copy"), string(valid))
	for _, target := range []string{"missing", "copy"} {
		if err := os.Symlink(target, state); err != nil {
			t.Fatal(err)
		}
		initWork(false)
		requireFile(t, sentinel, "keep")
		if err := os.Remove(state); err != nil {
			t.Fatal(err)
		}
	}
	for _, invalid := range []string{
		"{", "null", `{"session_id":"alice","group_id":"g"}`,
		strings.Replace(string(valid), `"alice"`, `"bob"`, 1),
		strings.Replace(string(valid), `"g"`, `"other"`, 1),
	} {
		mustWrite(t, state, invalid)
		initWork(false)
		requireFile(t, sentinel, "keep")
	}
	// Publishing here cannot turn the other group's input into Alice's.
	mustWrite(t, filepath.Join(work, "result"), "one")
	c := f.cmd("--as", "alice", "emit")
	c.Env = append(c.Env, "NEST_WORK_DIR="+work)
	if out, err := c.CombinedOutput(); err != nil {
		t.Fatalf("emit: %s %v", out, err)
	}
	initWork(false)
	requireFile(t, sentinel, "keep")
	mustWrite(t, state, string(valid))
	initWork(true)
	if _, err := os.Stat(sentinel); !os.IsNotExist(err) {
		t.Fatalf("expected managed input to be refreshed, got %v", err)
	}
	checkMode(t, input, 0555)
}

func TestEmitDistinguishesMissingWorkFromEmptyWork(t *testing.T) {
	f := prepare(t)
	f.base = f.start("daemon").URL
	f.peer("alice")
	work := filepath.Join(f.home, "work")
	if err := os.Mkdir(work, 0700); err != nil {
		t.Fatal(err)
	}
	emit := func(ok bool) string {
		t.Helper()
		c := f.cmd("--as", "alice", "emit", "--json")
		c.Env = append(c.Env, "NEST_WORK_DIR="+work)
		out, err := c.CombinedOutput()
		if (err == nil) != ok {
			t.Fatalf("emit: %s %v", out, err)
		}
		return string(out)
	}
	mustWrite(t, filepath.Join(work, "file"), "one")
	if out := emit(true); !strings.Contains(out, `"files_count":1`) {
		t.Fatal(out)
	}
	if err := os.Rename(work, work+".moved"); err != nil {
		t.Fatal(err)
	}
	emit(false)
	if _, err := os.Lstat(work); !os.IsNotExist(err) {
		t.Fatalf("emit recreated missing work: %v", err)
	}
	if out := f.run("--as", "alice", "log"); !strings.Contains(out, "total=1 latest=t1") {
		t.Fatal(out)
	}
	if err := os.Mkdir(work, 0700); err != nil {
		t.Fatal(err)
	}
	if out := emit(true); !strings.Contains(out, `"files_count":0`) || !strings.Contains(out, `"seq":2`) {
		t.Fatal(out)
	}
}

func TestRemoteClientWithoutHome(t *testing.T) {
	f := prepare(t)
	f.base = f.start("daemon").URL
	f.peer("alice")
	c := f.cmd("--url", f.base, "log", "--json")
	c.Env = []string{"NEST_TOKEN_FILE=" + filepath.Join(f.home, "tokens", "alice.token")}
	if out, err := c.CombinedOutput(); err != nil || !bytes.Contains(out, []byte(`"group":"g"`)) {
		t.Fatalf("log: %s %v", out, err)
	}
	// No default home must never cause a lookup under the working directory.
	c = f.cmd("--url", f.base, "--as", "alice", "log")
	c.Env = []string{}
	if out, err := c.CombinedOutput(); err == nil || !bytes.Contains(out, []byte("HOME")) {
		t.Fatalf("unexpected fallback to local credentials: %s %v", out, err)
	}
}

func TestMCPTransport(t *testing.T) {
	f := prepare(t)
	f.base = f.start("daemon").URL
	mcp := f.start("mcp")
	token, err := os.ReadFile(filepath.Join(f.home, "mcp.token"))
	if err != nil {
		t.Fatal(err)
	}
	call := func(body string, auth bool, status int) string {
		req, err := http.NewRequest("POST", mcp.MCPURL, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if auth {
			req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(token)))
		}
		resp, err := (&http.Client{Timeout: 2 * time.Second}).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != status {
			t.Fatalf("got %v, wanted %v", resp.StatusCode, status)
		}
		var out bytes.Buffer
		_, _ = out.ReadFrom(resp.Body)
		return out.String()
	}
	const tools = `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`
	call(tools, false, 401)
	call(`{"method":"notifications/initialized"}`, true, 202)
	if got := call(tools, true, 200); !strings.Contains(got, "nest_whoami") || strings.Contains(got, "nest_spawn") {
		t.Fatal(got)
	}
	c := f.cmd("mcp", "stdio")
	c.Stdin = strings.NewReader("not json\n" + tools + "\n" + `{"id":"abc","method":"tools/call","params":{"name":"nest_groups"}}` + "\n")
	out, err := c.CombinedOutput()
	if err != nil || !bytes.Contains(out, []byte("-32700")) || !bytes.Contains(out, []byte(`"isError":false`)) {
		t.Fatalf("stdio %v: %s", err, out)
	}
}

func TestCLIForkLimits(t *testing.T) {
	f := prepare(t)
	f.base = f.start("daemon").URL
	f.run("group", "set", "g")
	f.peer("peer")
	if out := f.fail("--as", "peer", "fork"); !strings.Contains(out, "Forks disabled") {
		t.Fatal(out)
	}
	if out := f.fail("--as", "peer", "fork", "--json"); !json.Valid([]byte(out)) || !strings.Contains(out, `"status":429`) || !strings.Contains(out, `"forks_remaining":0`) {
		t.Fatalf("missing machine-readable cap error: %s", out)
	}
	f.run("group", "set", "g", "--max-sessions", "2", "--max-forks", "unlimited")
	if out := f.run("group", "show", "g", "--json"); !strings.Contains(out, `"forks_remaining":"unlimited"`) || !strings.Contains(out, `"session_cap":2`) {
		t.Fatal(out)
	}
	f.fail("group", "set", "g", "--max-forks=-1")
	f.run("group", "set", "g", "--max-forks=0")
	if out := f.run("group", "show", "g", "--json"); !strings.Contains(out, `"forks_remaining":0`) {
		t.Fatal(out)
	}
}

func TestWorkerContext(t *testing.T) {
	f := prepare(t)
	f.base = f.start("daemon").URL
	f.peer("author")
	f.peer("reader")
	if help := f.run("--as=reader", "help"); len(help) > 600 || strings.Contains(help, "spawn") || !strings.Contains(help, "show T") {
		t.Fatal(help)
	}
	if out := f.run("--as=reader", "help", "admin"); !strings.Contains(out, "doctor") || !strings.Contains(out, "resume ID [--prompt") {
		t.Fatal(out)
	}
	for _, arg := range []string{"-h", "--help"} {
		if out := f.run("--as=reader", "show", arg); !strings.Contains(out, "--lines") || len(out) > 320 {
			t.Fatal(out)
		}
	}
	if out := f.fail("--as=reader", "diff", "work"); !strings.Contains(out, "cannot diff work against itself") {
		t.Fatal(out)
	}
	run := func(id string, args ...string) string {
		t.Helper()
		c := f.cmd(append([]string{"--as=" + id}, args...)...)
		c.Env = append(c.Env, "NEST_WORK_DIR="+filepath.Join(f.home, id, "work"), "NEST_MAX_FILE_BYTES=100")
		out, err := c.CombinedOutput()
		if err != nil {
			t.Fatalf("%v %s %s", args, err, out)
		}
		return string(out)
	}
	run("author", "init")
	run("reader", "init")
	work := filepath.Join(f.home, "author", "work")
	for _, file := range []string{".ignore", ".gitignore"} {
		requireFile(t, filepath.Join(work, ".nest", file), "*\n")
	}
	if err := os.Mkdir(filepath.Join(work, "dir"), 0700); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(work, "dir", "file"), "one\n--help\nthree\n")
	mustWrite(t, filepath.Join(work, ".env.example"), "example")
	if out := run("author", "emit", "--dry-run"); !strings.Contains(out, "sensitive paths require") || !strings.Contains(out, `"ready": false`) {
		t.Fatal(out)
	}
	for i := range 270 {
		mustWrite(t, filepath.Join(work, fmt.Sprintf("file-%03d", i)), strings.Repeat("x", 101+i))
	}
	if out := run("author", "diff"); !strings.Contains(out, "local_skipped=270") || !strings.Contains(out, "+three") {
		t.Fatal(out)
	}
	if out := run("author", "emit", "--allow-sensitive", ".env.example"); !strings.HasPrefix(out, "emitted t1 (seq=1, parent=seed, files=2,") || strings.Count(out, "\n") != 1 || !strings.Contains(out, "skipped=270") {
		t.Fatal(out)
	}
	all, err := os.ReadFile(filepath.Join(work, ".nest", "skipped"))
	var skipped []workspace.SkippedFile
	if err != nil || json.Unmarshal(all, &skipped) != nil || len(skipped) != 270 {
		t.Fatal(err, len(skipped))
	}
	reader := func(args ...string) string { t.Helper(); return run("reader", args...) }
	if out := reader("search", "--", "--help"); !strings.Contains(out, "dir/file:2: --help") {
		t.Fatal(out)
	}
	if out := reader("search", "absent"); !strings.Contains(out, `# 0 matches for "absent" (scanned 1 traces, 2 blobs)`) {
		t.Fatal(out)
	}
	if out := reader("log", "--unaccessed"); !strings.Contains(out, "# peers: none (only self=reader)\nt1 author#1 <- seed [head,leaf,new] Δ2f") || len(out) > 210 {
		t.Fatal(out)
	}
	if out := reader("show", "t1", "-p", "dir/*"); !strings.Contains(out, "skipped_total=270") || !strings.Contains(out, "dir/file") {
		t.Fatal(out)
	}
	if out := reader("diff", "t1", "--stat", "--json"); strings.Contains(out, `"diff"`) {
		t.Fatal(out)
	}
	if out := reader("log", "--unaccessed"); !strings.Contains(out, "showing=1") {
		t.Fatal(out)
	}
	a, b := reader("show", "t1:dir/file", "--lines", "2:2"), reader("show", "t1", "dir/file", "--lines=2:2")
	if a != b || !strings.Contains(a, "   2: --help\n") || !strings.Contains(a, "next: --lines 3:3") {
		t.Fatal(a, b)
	}
	if out := reader("log", "--unaccessed"); !strings.Contains(out, "showing=0") {
		t.Fatal(out)
	}
	if out := reader("diff", "t1"); !strings.Contains(out, "-three") || !strings.Contains(out, "+work / -t1") {
		t.Fatal(out)
	}
	if out := reader("diff", "work", "t1"); !strings.Contains(out, "+three") {
		t.Fatal(out)
	}
	if out := reader("pull", "t1"); !strings.HasPrefix(out, ".nest/traces/t1 (author=author, 2 files,") {
		t.Fatal(out)
	}
	dir := filepath.Join(f.home, "reader", "work", ".nest", "traces", "t1")
	checkMode(t, filepath.Join(dir, "dir"), 0755)
	checkMode(t, filepath.Join(dir, "dir", "file"), 0444)
	raw, err := os.ReadFile(dir + ".json")
	var tr struct {
		Skipped []workspace.SkippedFile
		Total   int `json:"skipped_total"`
	}
	if err != nil || json.Unmarshal(raw, &tr) != nil || tr.Total != 270 || len(tr.Skipped) != 64 || tr.Skipped[0].Size != 370 {
		t.Fatal(err, tr.Total, len(tr.Skipped))
	}
	if err = os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
}

func TestCLICheckout(t *testing.T) {
	f := prepare(t)
	f.base = f.start("daemon").URL
	f.run("group", "set", "g", "--brief", "test")
	seed := filepath.Join(f.home, "seed")
	if err := os.Mkdir(seed, 0700); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(seed, "old"), "seed")
	f.run("group", "seed", "g", "--work", "seed")
	author := filepath.Join(f.home, "author/work")
	work := filepath.Join(f.home, "reader/work")
	run := func(id string, exit int, args ...string) string {
		t.Helper()
		dir := filepath.Join(f.home, id, "work")
		c := f.cmd(append([]string{"--as", id}, args...)...)
		c.Env = append(c.Env, "NEST_WORK_DIR="+dir)
		if args[0] == "checkout" {
			c.Dir = dir
		}
		out, err := c.CombinedOutput()
		if c.ProcessState == nil || c.ProcessState.ExitCode() != exit {
			t.Fatalf("%s %v: %v %s", id, args, err, out)
		}
		return string(out)
	}
	for _, id := range []string{"author", "reader"} {
		f.peer(id)
		run(id, 0, "init")
	}
	if err := os.Remove(filepath.Join(author, "old")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(author, "src"), 0700); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(author, "src/file"), "peer")
	if err := os.WriteFile(filepath.Join(author, "run"), []byte("run"), 0755); err != nil {
		t.Fatal(err)
	}
	run("author", 0, "emit")
	before, err := os.Stat(work)
	if err != nil {
		t.Fatal(err)
	}
	state := filepath.Join(work, ".nest/state.json")
	readState := func() string {
		t.Helper()
		b, err := os.ReadFile(state)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	initial := readState()
	for _, dir := range []string{".git", ".venv", ".nest/traces", "src"} {
		if err := os.Mkdir(filepath.Join(work, dir), 0700); err != nil {
			t.Fatal(err)
		}
		mustWrite(t, filepath.Join(work, dir, "keep"), "local")
	}
	mustWrite(t, filepath.Join(work, "src/file"), "edit")
	mustWrite(t, filepath.Join(work, "extra"), "private")
	checkout := func(exit int, args ...string) string {
		t.Helper()
		return run("reader", exit, append([]string{"checkout"}, args...)...)
	}
	if out := checkout(1, "t1"); !strings.Contains(out, "409 Work has unemitted local edits") {
		t.Fatal(out)
	}
	if out := checkout(1, "t1", "src/"); !strings.Contains(out, "unemitted local edits") {
		t.Fatal(out)
	}
	if out := checkout(1, "t1", "run", "absent"); !strings.Contains(out, "404 Path not found in t1: absent") {
		t.Fatal(out)
	}
	if out := run("reader", 0, "log", "--unaccessed"); !strings.Contains(out, "showing=1") {
		t.Fatal(out)
	}
	requireFile(t, filepath.Join(work, "src/file"), "edit")
	if out := checkout(0, "t1", "run"); out != "checked out t1 into $NEST_WORK_DIR (selective, 1 files, 3B)\n" {
		t.Fatal(out)
	}
	checkMode(t, filepath.Join(work, "run"), 0755)
	if out := run("reader", 0, "log", "--unaccessed"); !strings.Contains(out, "showing=0") {
		t.Fatal(out)
	}
	out := checkout(0, "--force", "t1", "src/", "src/file", "--json")
	if strings.TrimSpace(out) != `{"files":1,"force":true,"mode":"selective","paths":["src","src/file"],"ref":"t1","total_bytes":4,"trace_id":1}` {
		t.Fatal(out)
	}
	requireFile(t, filepath.Join(work, "src/file"), "peer")
	requireFile(t, filepath.Join(work, "src/keep"), "local")
	requireFile(t, filepath.Join(work, "extra"), "private")
	requireFile(t, state, initial)
	if out := run("reader", 0, "emit", "--json"); !strings.Contains(out, `"parent_id":null`) || !strings.Contains(out, `"accessed_trace_ids":[1]`) {
		t.Fatal(out)
	}
	saved := readState()
	if out := checkout(0, "t1"); out != "checked out t1 into $NEST_WORK_DIR (full, 2 files, 7B)\n" {
		t.Fatal(out)
	}
	checkMode(t, filepath.Join(work, "src/file"), 0644)
	checkMode(t, filepath.Join(work, "run"), 0755)
	requireFile(t, filepath.Join(work, "run"), "run")
	requireFile(t, filepath.Join(work, "src/file"), "peer")
	checkWork := func(absent ...string) {
		t.Helper()
		if after, err := os.Stat(work); err != nil || !os.SameFile(before, after) {
			t.Fatal("work replaced", err)
		}
		for _, name := range absent {
			if _, err := os.Lstat(filepath.Join(work, name)); !os.IsNotExist(err) {
				t.Fatal(name, err)
			}
		}
		for _, dir := range []string{".git", ".venv", ".nest/traces"} {
			requireFile(t, filepath.Join(work, dir, "keep"), "local")
		}
		requireFile(t, filepath.Join(work, ".nest/.ignore"), "*\n")
		requireFile(t, state, saved)
	}
	checkWork("old", "extra", "src/keep")
	mustWrite(t, filepath.Join(work, "run"), "edited")
	if out := checkout(1, "seed"); !strings.Contains(out, "409") {
		t.Fatal(out)
	}
	out = checkout(0, "--force", "seed", "--json")
	if strings.TrimSpace(out) != `{"files":1,"force":true,"mode":"full","paths":[],"ref":"seed","total_bytes":4,"trace_id":null}` {
		t.Fatal(out)
	}
	requireFile(t, filepath.Join(work, "old"), "seed")
	checkWork("src", "run", "extra")
	if out := run("reader", 0, "emit", "--json"); !strings.Contains(out, `"parent_id":2`) || !strings.Contains(out, `"accessed_trace_ids":[1]`) {
		t.Fatal(out)
	}
}

func TestLifecycleCLI(t *testing.T) {
	f := prepare(t)
	f.base = f.start("daemon").URL
	f.peer("worker")
	for _, flags := range [][]string{{"--until", "", "--duration", "0"}, {"--unattended", "--no-unattended"}} {
		if out := f.fail(append([]string{"group", "set", "g"}, flags...)...); !strings.Contains(out, "cannot be combined") {
			t.Fatal(out)
		}
	}
	for _, args := range [][]string{{"--duration", "1ms"}, {"--initial-lifecycle", "leaving"}, {"--until", "invalid"}} {
		if out := f.fail(append([]string{"group", "set", "g"}, args...)...); !strings.Contains(out, "400") {
			t.Fatal(out)
		}
	}
	if out := f.run("--as", "worker", "wait"); out != "lifecycle=waiting (other_active_peers=0, unseen_traces=0; no active peer exists to emit unseen traces)\n" {
		t.Fatal(out)
	}
	if out := f.run("--as", "worker", "continue", "--json"); out != "{\"lifecycle\":\"active\",\"session_id\":\"worker\"}\n" {
		t.Fatal(out)
	}
	if out := f.run("--as", "worker", "leave", "--json"); out != "{\"fork_limit\":0,\"forks_remaining\":0,\"lifecycle\":\"leaving\",\"other_active_peers\":0,\"session_id\":\"worker\"}\n" {
		t.Fatal(out)
	}
}

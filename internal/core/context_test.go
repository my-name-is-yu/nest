package core

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/my-name-is-yu/nest/internal/workspace"
)

func TestConcurrentReadsLeaveCoordinatorFree(t *testing.T) {
	f := newAPI(t, nil)
	author, reader := f.register("author", "g"), f.register("reader", "g")
	data := []byte(strings.Repeat("sample\n", 4096))
	hash := workspace.SHA256(data)
	f.post("/api/cas/put-blobs", author, M{"blobs": M{hash: data}}, 200)
	f.post("/api/workspace/emit", author, M{"entries": []workspace.Entry{{Path: "x", SHA256: hash, Size: int64(len(data)), Mode: 0644}}}, 200)
	// A coordinator job waiting for the requests proves none queues behind it.
	entered, done := make(chan struct{}), make(chan struct{})
	result := make(chan error, 1)
	go func() {
		result <- f.do(func() error {
			close(entered)
			select {
			case <-done:
				return nil
			case <-time.After(5 * time.Second):
				return fmt.Errorf("workspace reads blocked behind dispatcher")
			}
		})
	}()
	<-entered
	var wg sync.WaitGroup
	requests := map[string]M{"log": {"stat": true}, "diff": {"from": "seed", "to": "t1"}, "search": {"pattern": "sample"}, "show": {"ref": "t1", "target": "x"}, "tree": {"from": "work", "to": "t1"}, "pull": {"trace": "t1"}}
	for range 3 {
		for op, body := range requests {
			wg.Go(func() {
				raw, _ := json.Marshal(body)
				req := httptest.NewRequest("POST", "/api/workspace/"+op, bytes.NewReader(raw))
				req.Header.Set("Authorization", "Bearer "+reader)
				out := httptest.NewRecorder()
				f.ServeHTTP(out, req)
				if out.Code != 200 {
					t.Errorf("%s: %d %s", op, out.Code, out.Body)
				}
			})
		}
	}
	wg.Wait()
	close(done)
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	if m, err := f.s.session("reader"); err != nil || m.ReadSeq != 15 {
		t.Fatal(m, err)
	}
}

func TestProvenanceAndSeed(t *testing.T) {
	f := newWorkspace(t, "a", "b", "reader")
	first := f.entry("x", "deep")
	f.publish("a", first)
	f.publish("a", first, f.entry("bin", "\x00"))
	f.publish("b", first)
	f.call("search", "reader", M{"trace": "t3", "pattern": "absent"})
	f.call("pull", "a", M{"trace": "t1"})
	var count int
	if err := f.db.QueryRow("SELECT count(*) FROM session_trace_access").Scan(&count); err != nil || count != 0 {
		t.Fatal(count, err)
	}
	if got := f.call("show", "reader", M{"ref": "self"})["ref"]; got != "seed" {
		t.Fatal(got)
	}
	if _, err := f.workspace("show", "reader", M{"ref": "self^"}); !hasCode(err, 400) {
		t.Fatal(err)
	}
	if got := f.call("log", "reader", M{"ancestors": "self"})["showing"]; got != 0 {
		t.Fatal(got)
	}
	f.call("show", "reader", M{"ref": "t1"})
	if got := f.call("show", "reader", M{"ref": "t2", "target": "bin"}); got["unavailable"] != true {
		t.Fatal(got)
	}
	f.call("diff", "reader", M{"from": "t1", "to": "t3"})
	f.call("diff", "reader", M{"from": "seed", "to": "t2", "stat": true})
	f.call("search", "reader", M{"trace": "t3", "pattern": "deep"})
	unread := func(id string) []logEntry { return f.call("log", id, M{"unaccessed": true})["traces"].([]logEntry) }
	if got := unread("reader"); len(got) != 3 {
		t.Fatal(got)
	}
	f.call("show", "reader", M{"ref": "t2", "target": "x"})
	if got := unread("reader"); len(got) != 2 || got[0].ID != 3 || got[1].ID != 1 {
		t.Fatal(got)
	}
	tr := f.emit("reader", "report")
	if !slices.Equal(tr.AccessedTraceIDs, []int{2}) || !slices.Equal(tr.SearchedTraceIDs, []int{1, 3}) {
		t.Fatal(tr)
	}
	seed, err := f.trace(2)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.register(M{"id": "child", "group_id": "g", "seed_trace_id": 2, "seed_tree_hash": seed.TreeHash}); err != nil {
		t.Fatal(err)
	}
	if got := unread("child"); len(got) != 2 || got[1].ID != 3 {
		t.Fatal(got)
	}
	if got := f.call("show", "child", M{"ref": "self^"})["ref"]; got != "t1" {
		t.Fatal(got)
	}
	if got := f.call("search", "child", M{"trace": "self", "pattern": "deep"})["matches"].([]M); len(got) != 1 || got[0]["latest_trace_id"] != 2 {
		t.Fatal(got)
	}
	if tr := f.emit("child", "new"); len(tr.AccessedTraceIDs) != 0 || *tr.ParentID != 2 {
		t.Fatal(tr)
	}
}

func TestWakeCursorAcrossMixedReads(t *testing.T) {
	for _, tc := range []struct {
		op   string
		body M
	}{
		{"pull", M{"trace": "t1"}},
		{"show", M{"ref": "t1", "target": "x"}},
		{"diff", M{"from": "seed", "to": "t1"}},
	} {
		t.Run(tc.op, func(t *testing.T) {
			f := newWorkspace(t, "author", "reader")
			f.emit("author", "one")
			f.emit("author", "two")
			f.emit("author", "three")
			f.call("log", "reader", M{"after": "t2"})
			f.call("show", "reader", M{"ref": "t1"})
			f.call("search", "reader", M{"pattern": "one"})
			f.call("diff", "reader", M{"from": "seed", "to": "t1", "stat": true})
			if got := f.member("reader").WakeCursorTraceID; got != 0 {
				t.Fatalf("advanced across unseen t1: %d", got)
			}
			f.call(tc.op, "reader", tc.body)
			if got := f.member("reader").WakeCursorTraceID; got != 1 {
				t.Fatalf("after %s: %d, want 1", tc.op, got)
			}
			rows := f.call("log", "reader", M{"unaccessed": true})["traces"].([]logEntry)
			if len(rows) != 2 || rows[0].ID != 3 || rows[1].ID != 2 {
				t.Fatal(rows)
			}
			if got := f.member("reader").WakeCursorTraceID; got != 3 {
				t.Fatalf("after unread log: %d, want 3", got)
			}
		})
	}
}

func TestWakeCursorClosesGapThroughSeed(t *testing.T) {
	f := newWorkspace(t, "author")
	seed := f.emit("author", "one")
	if _, _, err := f.register(M{"id": "child", "group_id": "g", "seed_trace_id": seed.ID, "seed_tree_hash": seed.TreeHash}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec("UPDATE sessions SET wake_cursor_trace_id=0 WHERE id='child'"); err != nil {
		t.Fatal(err)
	}
	f.emit("author", "two")
	f.emit("author", "three")
	f.call("log", "child", M{"unaccessed": true, "limit": 1})
	if got := f.member("child").WakeCursorTraceID; got != 1 {
		t.Fatalf("seed coverage: %d, want 1", got)
	}
	f.call("pull", "child", M{"trace": "t2"})
	if got := f.member("child").WakeCursorTraceID; got != 3 {
		t.Fatalf("after closing gap: %d, want 3", got)
	}
}

func TestShowEmptyFile(t *testing.T) {
	f := newWorkspace(t, "author", "reader")
	f.emit("author", "")
	out := f.call("show", "reader", M{"ref": "t1", "target": "x"})
	if out["start_line"] != 0 || out["end_line"] != 0 || out["total_lines"] != 0 || len(out["lines"].([]string)) != 0 {
		t.Fatal(out)
	}
}

func TestLogPagesAndStatBudget(t *testing.T) {
	f := newWorkspace(t, "author", "reader")
	for i := range 30 {
		var tree []workspace.Entry
		for j := range 10 {
			tree = append(tree, f.entry(fmt.Sprintf("%02d-%s", j, strings.Repeat("long", 30)), strings.Repeat(fmt.Sprintf("%d\n", i), j+1)))
		}
		tr := f.publish("author", tree...)
		if tr.ChangedFilesCount != 10 {
			t.Fatal(tr)
		}
	}
	page := f.call("log", "reader", M{"stat": true})
	rows := page["traces"].([]logEntry)
	if len(rows) != 20 || rows[0].ID != 30 || page["unseen_older"] != 10 || page["stat_truncated"] != true || !strings.HasPrefix(rows[0].Stat, "  09-") || !strings.Contains(rows[0].Stat, "+2 more files") {
		t.Fatal(page["unseen_older"], rows[0])
	}
	n := 0
	for _, r := range rows {
		n += len(r.Stat)
		if strings.Count(r.Stat, "\n") > 9 {
			t.Fatal(r.Stat)
		}
	}
	if n > 16384 || f.member("reader").WakeCursorTraceID != 0 {
		t.Fatal(n)
	}
	rows = f.call("log", "reader", M{"before": "t11", "after": "t5", "reverse": true})["traces"].([]logEntry)
	if len(rows) != 5 || rows[0].ID != 6 {
		t.Fatal(rows)
	}
	f.call("log", "reader", M{"before": "t6"})
	if got := f.member("reader").WakeCursorTraceID; got != 30 {
		t.Fatal(got)
	}
	if _, err := f.workspace("log", "reader", M{"after": "2027-01-01"}); !hasCode(err, 400) || !strings.Contains(err.Error(), "not a timestamp") {
		t.Fatal(err)
	}
}

func TestSearchBreadthAndShowWindows(t *testing.T) {
	f := newWorkspace(t, "author", "reader")
	deep := strings.Repeat("界", 5000) + "needle" + strings.Repeat("語", 200)
	f.publish("author", f.entry("archive/find", deep))
	for i := range 4 {
		f.publish("author", f.entry("noise", fmt.Sprint(i)+"\n"+strings.Repeat("needle\n", 450)))
	}
	page := f.call("search", "reader", M{"pattern": "needle", "limit": 2})
	hits := page["matches"].([]M)
	if len(hits) != 2 || hits[0]["path"] == hits[1]["path"] || page["hits"] != 13 || page["per_file_capped"] != true {
		t.Fatal(page)
	}
	snippet := str(hits[1]["text"])
	if !strings.Contains(snippet, "needle") || !utf8.ValidString(snippet) || !strings.HasPrefix(snippet, "...") {
		t.Fatal(snippet)
	}
	next := f.call("search", "reader", M{"pattern": "needle", "after": "t1", "before": "t4", "offset": 3})["matches"].([]M)
	if len(next) != 3 || next[0]["latest_trace_id"] != 2 {
		t.Fatal(next)
	}
	if got := f.call("search", "reader", M{"trace": "t5", "path": "noise", "pattern": "needle", "limit": 15})["matches"].([]M); len(got) != 15 {
		t.Fatal(got)
	}
	meta := f.call("show", "reader", M{"ref": "t1", "target": "archive/"})
	if len(meta["tree"].([]workspace.Entry)) != 1 {
		t.Fatal(meta)
	}
	line := f.call("show", "reader", M{"ref": "t1", "target": "archive/find"})["lines"].([]string)[0]
	if !utf8.ValidString(line) || !strings.Contains(line, "line truncated:") {
		t.Fatal(line)
	}
	if out := f.call("show", "reader", M{"ref": "t5", "target": "noise", "lines": "2:999"}); out["start_line"] != 2 || out["end_line"] != 401 || out["total_lines"] != 451 {
		t.Fatal(out["start_line"], out["end_line"], out["total_lines"])
	}
}

func TestWakeDeltasAndReadCooldown(t *testing.T) {
	f := newWorkspace(t, "a", "b", "reader")
	f.wait("reader")
	f.state("reader", "idle")
	e := f.entry("x", "one")
	f.publish("a", e, f.entry("z", "delete"))
	e.Mode = 0755
	f.publish("a", e)
	f.publish("b", f.entry("y", "new"))
	clock := time.Now().Truncate(time.Millisecond)
	f.stage(clock, nil, nil)
	batch := f.batch("reader", 1)
	if text := f.wakeText(0, batch[0].delta, Group{Guidance: new("")}, clock); text != "[nest] wake: t1..t3 (+3; authors=a,b; files=3: x, y, z) lifecycle=active" {
		t.Fatal(text)
	}
	for i, seconds := range []int{30, 60, 120, 240, 240} {
		before := f.member("reader")
		f.state("reader", "working")
		f.call("search", "reader", M{"pattern": "absent"})
		if i%2 == 0 {
			f.state("reader", "idle")
		}
		if err := f.finishTurn(batch, "delivered", "", clock, &before); err != nil {
			t.Fatal(err)
		}
		if i%2 != 0 {
			f.state("reader", "idle")
		}
		if m := f.member("reader"); m.ReadWakeStreak != i+1 || m.IdleWakeStreak != 0 {
			t.Fatal(m)
		}
		f.wait("reader")
		f.emit("b", fmt.Sprint(i))
		wait := time.Duration(seconds) * time.Second
		if got := f.stage(clock, nil, nil); got != wait {
			t.Fatal(got, wait)
		}
		clock = clock.Add(wait)
		f.stage(clock, nil, nil)
		batch = f.batch("reader", 1)
		if text := f.wakeText(i+3, batch[0].delta, Group{Guidance: new("")}, clock); !strings.Contains(text, fmt.Sprintf("+1 since t%d; author=b", i+3)) || len(text) >= 240 {
			t.Fatal(text)
		}
	}
}

func TestPromptTracksForkAvailability(t *testing.T) {
	for _, tc := range []struct {
		limits  groupLimits
		enabled bool
	}{
		{groupLimits{}, false},
		{groupLimits{ForkLimit: 2, Remaining: 0}, false},
		{groupLimits{ForkLimit: 2, Remaining: 1}, true},
		{groupLimits{ForkLimit: unlimited, Remaining: unlimited}, true},
	} {
		prompt := workspacePrompt("/tmp/nest", "local", tc.limits, nil)
		if strings.Contains(prompt, ", fork, help.") != tc.enabled || !strings.Contains(prompt, "$NEST_WORK_DIR") || !strings.Contains(prompt, "$NEST_INPUT_DIR") || !strings.Contains(prompt, "show <ref>") {
			t.Fatal(prompt)
		}
	}
}

func TestWakeUnionAndByteLimit(t *testing.T) {
	f := newWorkspace(t, "reader")
	var changes []wakeTrace
	for i := range 6 {
		id := fmt.Sprintf("s%d", i)
		f.add(id, "g")
		tr := f.publish(id, f.entry(fmt.Sprintf("%d.py", i), "same"))
		changes = append(changes, wakeTrace{tr.ID, id, workspace.EmptyTreeHash, tr.TreeHash})
	}
	if text := f.wakeText(0, changes, Group{Guidance: new("")}, time.Now()); text != "[nest] wake: t1..t6 (+6; authors=s0,s1,s2,s3,+2; files=6: 0.py, 1.py, 2.py, +3) lifecycle=active" {
		t.Fatal(text)
	}
	for i := range changes {
		changes[i].author += strings.Repeat("a", 46)
	}
	header := f.wakeText(0, changes, Group{Guidance: new("")}, time.Now())
	if len(strings.TrimSuffix(header, " lifecycle=active")) >= 240 || strings.ContainsAny(header, "\r\n") {
		t.Fatal(header)
	}
	if text := f.wakeText(0, changes, Group{WakeGuidance: new(DefaultGuidance)}, time.Now()); text != header+" | "+DefaultGuidance {
		t.Fatal(text)
	}
}

func TestShowCapsAndLargeFiles(t *testing.T) {
	f := newWorkspace(t, "alice", "bob")
	tree := []workspace.Entry{f.entry("a", strings.Repeat("x", 513<<10)), f.entry("b", strings.Repeat(strings.Repeat("語", 800)+"\n", 200))}
	for i := range 82 {
		tree = append(tree, f.entry(fmt.Sprintf("file%02d", i), "x"))
	}
	f.publish("alice", tree...)
	meta := f.call("show", "bob", M{"ref": "t1"})
	if len(meta["tree"].([]workspace.Entry)) != 80 || meta["omitted_files"] != 4 || len(meta["stat"].([]string)) != 41 {
		t.Fatal(meta["omitted_files"])
	}
	if out := f.call("show", "bob", M{"ref": "t1", "target": "a"}); out["unavailable"] != true {
		t.Fatal("large file read")
	}
	if out := f.call("search", "bob", M{"pattern": "absent"}); out["skipped_large"] != 1 || out["truncated"] != true {
		t.Fatal(out)
	}
	if rows := f.call("log", "bob", M{"unaccessed": true}); rows["showing"] != 1 {
		t.Fatal(rows)
	}
	out := f.call("show", "bob", M{"ref": "t1", "target": "b"})
	lines := out["lines"].([]string)
	if len(lines) == 0 || len(lines) > 32 || len(strings.Join(lines, "\n")) > 32<<10 {
		t.Fatal(len(lines))
	}
}

func TestWorkspacePromptPhysics(t *testing.T) {
	for kind, resource := range map[string]string{
		"cloud":  "isolated cloud container with independent compute",
		"remote": "remote session",
		"local":  "workspace process sharing host compute",
	} {
		got := workspacePrompt("nest", kind, groupLimits{ForkLimit: 24, Remaining: 23}, nil)
		want := "Workspace: $NEST_INPUT_DIR (read-only, empty), $NEST_WORK_DIR (private). Tools: nest log, search, show <ref>[:<path>], diff [A [B]], pull t<ID>, checkout [--force] <ref> [path...], emit, wait, continue, leave, fork, help. Each fork starts an independent active peer (equal authority; no parent-child hierarchy) from the clean initial workspace and runs in a separate " + resource + " (no private prompt; published traces are shared via log/show/checkout). The research environment persists independently of individual sessions: active sessions continue across turns, 'nest wait' pauses turns until unseen peer emits arrive (waking to active), and 'nest leave' terminates only your own session and releases its slot while published traces remain available to current and future peers."
		if got != want {
			t.Errorf("%s: %s", kind, got)
		}
	}
}

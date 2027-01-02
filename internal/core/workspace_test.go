package core

import (
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/my-name-is-yu/nest/internal/model"
	"github.com/my-name-is-yu/nest/internal/workspace"
)

type wsFixture struct {
	*Store
	t    *testing.T
	home string
}

func newWorkspace(t *testing.T, ids ...string) *wsFixture {
	t.Helper()
	home := t.TempDir()
	s, err := OpenStore(home, "")
	if err != nil {
		t.Fatal(err)
	}
	f := &wsFixture{s, t, home}
	t.Cleanup(func() { f.Close() })
	for _, id := range ids {
		f.add(id, "g")
	}
	return f
}
func (f *wsFixture) add(id, group string) Session {
	f.t.Helper()
	m, _, err := f.register(M{"id": id, "group_id": group, "harness": "codex", "mode": "managed", "transport": "rex", "state": "working"})
	if err != nil {
		f.t.Fatal(err)
	}
	return m
}
func (f *wsFixture) member(id string) Session {
	f.t.Helper()
	m, err := f.session(id)
	if err != nil {
		f.t.Fatal(err)
	}
	return m
}
func (f *wsFixture) state(id, state string) {
	f.t.Helper()
	if _, err := f.update(id, M{"state": state}, id); err != nil {
		f.t.Fatal(err)
	}
}
func (f *wsFixture) call(op, id string, body M) M {
	f.t.Helper()
	v, err := f.workspace(op, id, body)
	if err != nil {
		f.t.Fatalf("%s %s %v: %v", op, id, body, err)
	}
	return v.(M)
}
func (f *wsFixture) entry(path, value string) workspace.Entry {
	f.t.Helper()
	h, err := f.cas.PutBlob([]byte(value), "")
	if err != nil {
		f.t.Fatal(err)
	}
	return workspace.Entry{Path: path, SHA256: h, Size: int64(len(value)), Mode: 0644}
}
func (f *wsFixture) publish(id string, tree ...workspace.Entry) Trace {
	f.t.Helper()
	if err := f.grantTree(id, tree); err != nil {
		f.t.Fatal(err)
	}
	return f.call("emit", id, M{"entries": tree})["trace"].(Trace)
}
func (f *wsFixture) emit(id, text string) Trace {
	f.t.Helper()
	return f.publish(id, f.entry("x", text))
}
func (f *wsFixture) access(id string, file workspace.Entry, want bool) {
	f.t.Helper()
	if got, err := f.allowed(id, file.SHA256); err != nil || got != want {
		f.t.Fatal(id, file, got, err)
	}
}

func TestWorkspaceNumericArguments(t *testing.T) {
	f := newAPI(t, nil)
	token := f.register("author", "g")
	if _, err := f.s.db.Exec("INSERT INTO sqlite_sequence(name,seq) VALUES('traces',999999)"); err != nil {
		t.Fatal(err)
	}
	data := []byte(strings.Repeat("hit\n", 205))
	h := workspace.SHA256(data)
	f.post("/api/cas/put-blobs", token, M{"blobs": M{h: data}}, 200)
	f.post("/api/workspace/emit", token, M{"entries": []workspace.Entry{{Path: "x", SHA256: h, Size: int64(len(data)), Mode: 0644}}}, 200)
	f.post("/api/workspace/log", token, M{"limit": 1_000_000}, 200)
	search := M{"pattern": "hit", "trace": "t1000000", "path": "x", "limit": 1_000_000}
	if hits := f.post("/api/workspace/search", token, search, 200)["matches"].([]any); len(hits) != 200 {
		t.Fatalf("expected search limit to be capped at 200, got %d", len(hits))
	}
	for _, invalid := range []any{0, -1, 1.25, 1 << 53} {
		f.post("/api/workspace/log", token, M{"limit": invalid}, 400)
	}
	f.post("/api/workspace/pull", token, M{"trace": 1_000_000.5}, 404)
}

func TestWorkspaceEntryRequiresExplicitSize(t *testing.T) {
	f := newAPI(t, nil)
	token := f.register("author", "g")
	h := workspace.SHA256(nil)
	f.post("/api/cas/put-blobs", token, M{"blobs": M{h: ""}}, 200)
	entry := M{"path": "empty", "sha256": h, "mode": 0644}
	check := func(want int) {
		t.Helper()
		f.post("/api/groups/g/seed", f.admin, M{"input_tree": []M{entry}}, want)
		f.post("/api/workspace/emit", token, M{"entries": []M{entry}}, want)
	}
	check(400)
	entry["size"] = nil
	check(400)
	entry["size"] = 0
	check(200)
}

func TestWorkspaceHistory(t *testing.T) {
	f := newWorkspace(t, "a", "b", "reader")
	f.emit("a", "one")
	f.emit("a", "two")
	f.emit("b", "two")
	if _, err := f.workspace("emit", "b", M{"entries": []workspace.Entry{f.entry("x", "two")}}); err == nil || !strings.Contains(err.Error(), "Empty diff") {
		t.Fatal(err)
	}
	f.state("a", "retired")
	log := func(filters M, want ...int) {
		t.Helper()
		traces := f.call("log", "reader", filters)["traces"].([]logEntry)
		var got []int
		for _, tr := range traces {
			got = append(got, tr.ID)
		}
		if !slices.Equal(got, want) {
			t.Error(filters, got, want)
		}
	}
	log(M{"author": "a", "after": "t1"}, 2)
	log(M{"ancestors": "t2"}, 2, 1)
	log(M{"leaves": true}, 3, 2)
	log(M{"heads": true}, 3, 2)
	log(M{"limit": "2"}, 3, 2)
	traces := f.call("log", "reader", M{"stat": true})["traces"].([]logEntry)
	if !strings.Contains(traces[1].Stat, "+1 -1") {
		t.Fatal(traces[1].Stat)
	}
	log(M{"unaccessed": true}, 3, 2, 1)
	for range 2 {
		f.call("pull", "reader", M{"trace": "t3"})
	}
	log(M{"unaccessed": true}, 2, 1)
	dag, err := f.dag("g", "", 0, 50, true)
	if err != nil || len(dag.(M)["sessions"].([]Session)) != 3 {
		t.Fatal(err)
	}
	var pulls int
	for _, a := range dag.(M)["accesses"].([]M) {
		if a["kind"] == "pull" && a["trace_id"] == 3 {
			pulls = a["access_count"].(int)
		}
	}
	if pulls != 2 {
		t.Fatal(pulls)
	}
	first := f.emit("reader", "two")
	if !slices.Equal(first.AccessedTraceIDs, []int{3}) {
		t.Fatal(first)
	}
	f.call("diff", "reader", M{"from": "self", "to": "t1"})
	if tr := f.emit("reader", "next"); !slices.Equal(tr.AccessedTraceIDs, []int{1, 3}) || *tr.ParentID != first.ID {
		t.Fatal(tr)
	}
	if got, err := f.trace(first.ID); err != nil || !reflect.DeepEqual(first, got) {
		t.Fatal(got, err)
	}
}

func TestPartialLogsAndAccess(t *testing.T) {
	f := newWorkspace(t, "a", "b", "reader")
	f.emit("a", "one")
	f.emit("a", "two")
	f.emit("b", "three")
	for _, filters := range []M{{"author": "b"}, {"ancestors": "t3"}, {"after": "t1"}, {"leaves": true}, {"limit": 1}, {"unaccessed": true, "limit": 1}} {
		f.call("log", "reader", filters)
		if f.member("reader").WakeCursorTraceID != 0 {
			t.Fatal(filters)
		}
	}
	f.call("log", "reader", M{"stat": true})
	if f.member("reader").WakeCursorTraceID != 3 || len(f.emit("reader", "new").AccessedTraceIDs) != 0 {
		t.Fatal("metadata affected provenance")
	}
}
func TestWorkspaceGrantsAndReferences(t *testing.T) {
	f := newWorkspace(t, "a", "b", "reader")
	f.add("outside", "other")
	input, seed := f.entry("a", "input"), f.entry("b", "seed")
	inputHash, err := f.cas.PutTree([]workspace.Entry{input})
	if err != nil {
		t.Fatal(err)
	}
	seedHash, err := f.cas.PutTree([]workspace.Entry{seed})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.setGroup("g", M{"input_tree_hash": inputHash, "seed_work_tree_hash": seedHash}); err != nil {
		t.Fatal(err)
	}
	f.add("late", "g")
	for _, e := range []workspace.Entry{input, seed} {
		f.access("a", e, true)
		f.access("late", e, true)
		f.access("outside", e, false)
	}
	a, b := f.entry("SRC/a.TS", "needle"), f.entry("src2/b.ts", "hidden")
	f.publish("a", a, b)
	f.publish("b", a, b)
	hits := f.call("search", "reader", M{"pattern": "NEEDLE", "ignore_case": true, "path": "src/*.ts"})["matches"].([]M)
	if len(hits) != 1 || hits[0]["origin_author"] != "a" || hits[0]["author"] != "b" {
		t.Fatal(hits)
	}
	f.call("diff", "reader", M{"from": "seed", "to": "t1"})
	f.access("reader", a, false)
	f.call("tree", "reader", M{"from": "work", "to": "t1", "path": "SRC"})
	f.access("reader", a, true)
	f.access("reader", b, false)
	if _, err := f.workspace("emit", "reader", M{"entries": []workspace.Entry{b}}); err == nil {
		t.Fatal("ungranted emit")
	}
	f.emit("a", "second")
	f.emit("a", "third")
	if d := f.call("diff", "a", M{"from": "self^", "to": "t3^"}); d["from"] != "t3" || d["to"] != "t1" {
		t.Fatal(d)
	}
	if d := f.call("diff", "a", M{"from": "t1^", "to": "self^"}); d["from"] != "seed" {
		t.Fatal(d)
	}
	if got := f.call("pull", "reader", M{"trace": "t3^"})["trace"].(Trace); got.ID != 1 {
		t.Fatal(got)
	}
	f.access("reader", b, true)
	f.access("outside", b, false)
	f.publish("reader", b)
	if _, err := f.workspace("pull", "reader", M{"trace": "seed"}); err == nil {
		t.Fatal("pull needs a trace")
	}
	for op, b := range map[string]M{"pull": {"trace": "t1"}, "log": {"after": "t1"}, "search": {"trace": "t1", "pattern": "x"}, "diff": {"from": "seed", "to": "t1"}} {
		if _, err := f.workspace(op, "outside", b); err == nil {
			t.Fatal(op)
		}
	}
}

func TestSearchRevisionBoundaries(t *testing.T) {
	f := newWorkspace(t, "a", "b", "reader")
	file := f.entry("dir/file.txt", "A.b\nA.b")
	for _, v := range []string{"1", "2", "3"} {
		f.publish("a", file, f.entry("x", v))
	}
	f.publish("b", f.entry("bin", "Axb"))
	search := func(body M) []M { return f.call("search", "reader", body)["matches"].([]M) }
	hits := search(M{"pattern": "a.b", "fixed": true, "ignore_case": true, "path": "**/*.txt"})
	if len(hits) != 2 {
		t.Fatal(hits)
	}
	for i, m := range hits {
		if m["line"] != i+1 || m["text"] != "A.b" || m["origin_trace_id"] != 1 || m["latest_trace_id"] != 3 {
			t.Fatal(m)
		}
	}
	if got := f.emit("reader", "report").SearchedTraceIDs; !slices.Equal(got, []int{1}) {
		t.Fatal(got)
	}
	if len(search(M{"pattern": "^A.b$"})) != 3 {
		t.Fatal("regex mismatch")
	}
	path := search(M{"pattern": "file", "trace": "t2"})[0]
	if path["line"] != nil || path["origin_trace_id"] != 1 {
		t.Fatal(path)
	}
	for _, filter := range []string{"leaves", "heads"} {
		hits := search(M{"pattern": "A", "path": "dir/file.txt", filter: true, "limit": 1})
		if len(hits) != 1 || hits[0]["origin_trace_id"] != 1 {
			t.Fatal(filter, hits)
		}
	}
	f.access("reader", file, false)
	for _, body := range []M{{"pattern": "("}, {"pattern": "(a+)+"}, {"pattern": strings.Repeat("x", 257), "fixed": true}, {"pattern": "x", "limit": -1}} {
		if _, err := f.workspace("search", "reader", body); err == nil {
			t.Error(body)
		}
	}
	g, _ := f.group("g")
	if r, err := f.searchBefore(f.member("reader"), g, M{"pattern": "A"}, time.Time{}); err != nil || r.(M)["timed_out"] != true {
		t.Fatal(err)
	}
}

func TestLogPopulationScopeAndStates(t *testing.T) {
	f := newWorkspace(t, "reader", "writer", "idle", "unknown", "blocked", "asleep", "retired", "stopped")
	f.add("elsewhere", "other")
	if _, _, err := f.register(M{"id": "passive", "group_id": "g"}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.setGroup("g", M{"session_cap": 10}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"idle", "unknown", "blocked", "stopped"} {
		f.state(id, id)
	}
	for id, patch := range map[string]M{
		"asleep":  {"state": "stopped", "stop_outcome": "hibernated"},
		"retired": {"state": "retired", "stop_outcome": "stop_failed"},
	} {
		if _, err := f.update(id, patch, "system"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.db.Exec("UPDATE sessions SET created_at=CASE WHEN id='writer' THEN '2020-01-01T00:00:00.000Z' ELSE '2021-01-01T00:00:00.000Z' END"); err != nil {
		t.Fatal(err)
	}
	f.emit("writer", "first")
	log := f.call("log", "reader", M{"group_id": "other", "author": "absent"})
	want := M{"active": 5, "waiting": 0, "active_sessions": 6, "session_cap": limit(10), "fork_limit": limit(10), "forks_remaining": limit(2), "working": 2, "idle": 1, "blocked": 1, "hibernated": 1, "retired": 1, "other_active": 2}
	if !reflect.DeepEqual(log["population"], want) {
		t.Fatal(log)
	}
	retired := log["retired_peers"].([]model.Peer)
	if len(retired) != 1 || retired[0].ID != "retired" || retired[0].State != "retired" {
		t.Fatal(retired)
	}
	peers := log["peers"].([]model.Peer)
	if len(peers) != 5 {
		t.Fatal(peers)
	}
	for i, id := range []string{"writer", "asleep", "blocked", "idle", "unknown"} {
		p := peers[i]
		if p.ID != id || p.AgeSeconds < 3600 {
			t.Fatal(p)
		}
	}
	if p := peers[0]; p.LatestTraceID == nil || *p.LatestTraceID != 1 || p.EmitSeq != 1 || peers[1].State != "hibernated" {
		t.Fatal(peers)
	}
}

func TestCheckoutValidation(t *testing.T) {
	api := newAPI(t, nil)
	api.register("author", "g")
	token := api.register("reader", "g")
	other := api.register("other", "outside")
	f := wsFixture{Store: api.s, t: t}
	file := f.entry("src/file", "peer")
	f.publish("author", file)
	own := f.emit("reader", "mine")
	events, err := f.events("", "", 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	const path = "/api/workspace/checkout"
	for _, paths := range []any{nil, "src", 1, M{}, []any{nil}, []any{true}, []any{"src", 2},
		[]string{""}, []string{"../x"}, []string{"src//x"}, []string{"/x"}, []string{".Nest/"}, []string{"x/.git"}, []string{"a\nb"}} {
		api.post(path, token, M{"trace": "t1", "paths": paths, "force": true}, 400)
	}
	for _, force := range []any{nil, "true", 1} {
		api.post(path, token, M{"trace": "t1", "force": force}, 400)
	}
	api.post(path, other, M{"trace": "t1", "force": true}, 404)
	for _, missing := range []string{"src/*", "sr", "SRC", "absent"} {
		got := api.post(path, token, M{"trace": "t1", "paths": []string{"src", missing + "/"}}, 404)
		if got["error"] != "Path not found in t1: "+missing {
			t.Fatal(got)
		}
	}
	for _, hash := range []string{"", workspace.EmptyTreeHash, workspace.SHA256([]byte("dirty"))} {
		got := api.post(path, token, M{"trace": "t1", "work_tree_hash": hash}, 409)
		if got["error"] != "Work has unemitted local edits; run 'nest emit' to save, 'nest diff' to inspect, or pass --force" {
			t.Fatal(got)
		}
	}
	if got, err := f.events("", "", 0, 100); err != nil || !reflect.DeepEqual(got, events) {
		t.Fatal(got, err)
	}
	var count int
	if err := f.db.QueryRow("SELECT count(*) FROM session_trace_access").Scan(&count); err != nil || count != 0 || f.member("reader").ReadSeq != 0 {
		t.Fatal(count, err)
	}
	f.access("reader", file, false)
	got := api.post(path, token, M{"trace": "self^", "work_tree_hash": own.TreeHash}, 200)
	if got["trace"] != nil || got["trace_id"] != nil || got["ref"] != "seed" ||
		!reflect.DeepEqual(got["tree"], []any{}) || !reflect.DeepEqual(got["paths"], []any{}) {
		t.Fatal(got)
	}
	api.post(path, token, M{"trace": "t1", "force": true}, 200)
	f.access("reader", file, true)
}

func TestCheckoutAccess(t *testing.T) {
	f := newWorkspace(t, "author", "reader")
	a, b, c := f.entry("src/a", "one"), f.entry("src/b", "two"), f.entry("src2/c", "other")
	f.publish("author", c, b, a)
	f.emit("author", "next")
	got := f.call("checkout", "reader", M{"trace": "t2^", "paths": []string{"src/b", "src/", "src"}})
	if !reflect.DeepEqual(got["tree"], []workspace.Entry{a, b}) || got["files"] != 2 || got["total_bytes"] != int64(6) {
		t.Fatal(got)
	}
	f.access("reader", a, true)
	f.access("reader", b, true)
	f.access("reader", c, false)
	if s := f.member("reader"); s.ReadSeq != 1 || s.WakeCursorTraceID != 1 || currentParent(s) != nil {
		t.Fatal(s)
	}
	f.call("checkout", "reader", M{"trace": "t2", "force": true})
	f.call("checkout", "reader", M{"trace": "seed", "work_tree_hash": workspace.EmptyTreeHash})
	events, err := f.events("g", "", 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	var payloads []M
	for _, e := range events {
		if e.Source == "reader" && strings.HasPrefix(e.Type, "workspace.") {
			if e.Type != "workspace.checkout" {
				t.Fatal(e)
			}
			payloads = append(payloads, e.Payload)
		}
	}
	want := []M{
		{"ref": "t1", "trace_id": 1, "trace_ids": []int{1}, "mode": "selective", "paths": []string{"src/b", "src", "src"}, "files": 2, "force": false},
		{"ref": "t2", "trace_id": 2, "trace_ids": []int{2}, "mode": "full", "paths": []string{}, "files": 1, "force": true},
		{"ref": "seed", "trace_id": nil, "trace_ids": []int{}, "mode": "full", "paths": []string{}, "files": 0, "force": false},
	}
	var wire []M
	if err := decode(want, &wire); err != nil || !reflect.DeepEqual(payloads, wire) {
		t.Fatal(payloads, err)
	}
	var count int
	if err := f.db.QueryRow("SELECT count(*) FROM session_trace_access WHERE session_id='reader' AND kind='pull' AND access_count=1").Scan(&count); err != nil || count != 2 {
		t.Fatal(count, err)
	}
	if traces := f.call("log", "reader", M{"unaccessed": true})["traces"].([]logEntry); len(traces) != 0 {
		t.Fatal(traces)
	}
	first := f.emit("reader", "mine")
	if first.ParentID != nil || !slices.Equal(first.AccessedTraceIDs, []int{1, 2}) {
		t.Fatal(first)
	}
	if got := f.call("checkout", "reader", M{"trace": "self", "work_tree_hash": first.TreeHash}); got["trace_id"] != first.ID {
		t.Fatal(got)
	}
}

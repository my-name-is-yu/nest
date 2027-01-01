package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/my-name-is-yu/nest/internal/workspace"
)

type apiFixture struct {
	*server
	t *testing.T
}

func newAPI(t *testing.T, config map[string]string) *apiFixture {
	t.Helper()
	for _, name := range []string{"NEST_DB", "NEST_HARNESSES", "NEST_HOSTS", "NEST_ENVIRONMENTS"} {
		t.Setenv(name, "")
	}
	home := t.TempDir()
	for file, data := range config {
		if err := os.WriteFile(filepath.Join(home, file), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	handler, closeServer, _, err := Open(home, "http://localhost", "", "nest", "operator-token", false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(closeServer)
	return &apiFixture{handler.(*server), t}
}

func (f *apiFixture) request(method, path, token string, body any, headers map[string]string, want int) M {
	f.t.Helper()
	data, raw := body.([]byte)
	if body != nil && !raw {
		var err error
		data, err = json.Marshal(body)
		if err != nil {
			f.t.Fatal(err)
		}
	}
	req := httptest.NewRequest(method, path, bytes.NewReader(data))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	out := httptest.NewRecorder()
	f.ServeHTTP(out, req)
	if out.Code != want {
		f.t.Fatalf("%s %s status %d, want %d: %s", method, path, out.Code, want, out.Body)
	}
	if out.Header().Get("Cache-Control") != "no-store" {
		f.t.Fatalf("%s is cacheable", path)
	}
	var result M
	if err := json.Unmarshal(out.Body.Bytes(), &result); err != nil {
		f.t.Fatalf("%s: %v", path, err)
	}
	if out.Code >= 400 && str(result["error"]) == "" {
		f.t.Fatalf("missing error for %s", path)
	}
	return result
}

func (f *apiFixture) get(path, token string, want int) M {
	f.t.Helper()
	return f.request("GET", path, token, nil, nil, want)
}

func (f *apiFixture) post(path, token string, b any, want int) M {
	f.t.Helper()
	return f.request("POST", path, token, b, nil, want)
}

func (f *apiFixture) register(id, group string) string {
	f.t.Helper()
	info := f.post("/api/sessions/register", f.admin, M{"id": id, "group_id": group}, 201)
	tok := str(info["token"])
	if len(tok) < 20 || info["created"] != true || info["session"].(M)["id"] != id {
		f.t.Fatal("invalid registration response")
	}
	return tok
}

func TestAPISessionPermissions(t *testing.T) {
	f := newAPI(t, nil)
	f.get("/api/health", "", 200)
	f.get("/api/groups", "", 401)
	f.post("/api/sessions/register", "invalid", M{"id": "worker"}, 401)
	tok := f.register("agent", "g")
	for _, path := range []string{"sessions", "events", "groups", "dag", "deliveries", "traces/1/tree", "harvest", "hosts", "harnesses", "environments", "usage", "doctor", "admin/refresh-rex", "health", "workspace/not-real", "cas/no"} {
		f.get("/api/"+path, tok, 403)
	}
	for _, path := range []string{"sessions/register", "sessions/spawn", "sessions/agent/update", "sessions/agent/resume", "sessions/agent/retire", "groups/g", "groups/g/seed", "groups/g/stop", "groups/g/resume", "harvest", "admin/refresh-rex", "stop-all", "deliveries/1/approve", "deliveries/1/reject", "workspace/not-real", "cas/no"} {
		f.post("/api/"+path, tok, M{}, 403)
	}
	f.post("/api/workspace/init", tok, M{}, 200)
	f.post("/api/workspace/log", tok, M{"session_id": "other"}, 403)
	f.post("/api/cas/put-blobs", tok, M{"session_id": "other", "blobs": M{}}, 403)
	f.post("/api/workspace/init", f.admin, M{}, 400)
	f.post("/api/workspace/init", f.admin, M{"session_id": "agent"}, 200)
	for _, bad := range []M{{"label": "x"}, {"authorization": "x"}, {"prompt": "private"}, {"description": "bad"}, {"model": "bad"}, {"source": "t1"}, {"session_id": "agent", "source": nil}, {"caller_trace_id": 1}} {
		for _, token := range []string{tok, f.admin} {
			if got := f.post("/api/workspace/fork", token, bad, 400)["error"]; got != "Fork takes no arguments" {
				t.Errorf("fork %v: %v", bad, got)
			}
		}
	}
	f.post("/api/workspace/log", tok, []string{"invalid"}, 400)
	f.post("/api/workspace/log", tok, []byte("{"), 400)
	f.post("/api/sessions/agent/retire", f.admin, M{}, 200)
	f.post("/api/workspace/init", tok, M{}, 403)
	f.get("/cli/nest/linux/amd64", tok, 403)
	if rows := f.get("/api/sessions", f.admin, 200)["sessions"].([]any); len(rows) != 0 {
		t.Fatal("retired session listed")
	}
	if rows := f.get("/api/sessions?include_retired=1", f.admin, 200)["sessions"].([]any); len(rows) != 1 {
		t.Fatal("retired session lost")
	}
}

func TestAPIBlobAndTraceScope(t *testing.T) {
	f := newAPI(t, nil)
	author, reader, private := f.register("author", "g"), f.register("reader", "g"), f.register("private", "other")
	file := func(data string) workspace.Entry {
		return workspace.Entry{Path: "nested/x", SHA256: workspace.SHA256([]byte(data)), Size: int64(len(data)), Mode: 0644}
	}
	theirs, mine := file("secret"), file("mine")
	f.post("/api/cas/put-blobs", private, M{"blobs": M{theirs.SHA256: []byte("secret")}}, 200)
	secret := M{"entries": []workspace.Entry{theirs}}
	f.post("/api/workspace/emit", private, secret, 200)
	f.post("/api/workspace/emit", author, secret, 403)
	for op, body := range map[string]M{
		"log": {"after": "t1"}, "search": {"pattern": "x", "trace": "t1"}, "pull": {"trace": "t1"}, "diff": {"from": "seed", "to": "t1"},
	} {
		f.post("/api/workspace/"+op, author, body, 404)
	}
	put := "/api/cas/blob/" + mine.SHA256
	f.request(http.MethodPut, put, author, []byte("wrong"), nil, 400)
	f.request(http.MethodPut, put, author, []byte("mine"), nil, 200)
	both := M{"sha256s": []string{mine.SHA256, theirs.SHA256}}
	for i := 0; i < 2; i++ {
		result := f.post("/api/cas/fetch-blobs", author, both, 403)
		if _, ok := result["blobs"]; ok {
			t.Fatal("partially returned mixed fetch")
		}
		if i == 0 {
			f.post("/api/workspace/emit", author, M{"entries": []workspace.Entry{mine}}, 200)
		}
	}
	hashes := M{"sha256s": []string{mine.SHA256}}
	if got := f.post("/api/cas/missing", reader, hashes, 200)["missing"]; !reflect.DeepEqual(got, []any{mine.SHA256}) {
		t.Fatal(got)
	}
	f.post("/api/cas/fetch-blobs", reader, hashes, 403)
	f.post("/api/workspace/pull", reader, M{"trace": "t2"}, 200)
	got := f.post("/api/cas/fetch-blobs", reader, hashes, 200)["blobs"].(M)
	if got[mine.SHA256] != base64.StdEncoding.EncodeToString([]byte("mine")) {
		t.Fatal(got)
	}
	f.post("/api/cas/fetch-blobs", reader, both, 403)
	f.post("/api/cas/fetch-blobs", f.admin, both, 200)
}

func TestAPISeedAndOmissions(t *testing.T) {
	f := newAPI(t, nil)
	tok := f.register("a", "g")
	for _, key := range []string{"input_tree_hash", "seed_work_tree_hash"} {
		f.post("/api/groups/g", f.admin, M{key: workspace.EmptyTreeHash}, 400)
	}
	f.post("/api/groups/g/seed", f.admin, M{"input_tree": []any{}}, 200)
	valid := M{"path": "dummy.npz", "size": 3 << 20, "reason": "exceeds_max_file_bytes"}
	tooMany := make([]M, 65)
	for i := range tooMany {
		tooMany[i] = valid
	}
	for _, bad := range [][]M{
		{{"path": "../bad", "size": 1, "reason": "exceeds_max_file_bytes"}},
		{{"path": "x", "size": -1, "reason": "exceeds_max_file_bytes"}},
		{{"path": "x", "reason": "exceeds_max_file_bytes"}},
		{{"path": "x", "size": 1, "reason": "other"}}, tooMany,
	} {
		f.post("/api/workspace/emit", tok, M{"entries": []any{}, "skipped": bad}, 400)
	}
	h := workspace.SHA256([]byte("x"))
	f.post("/api/cas/put-blobs", tok, M{"blobs": M{h: []byte("x")}}, 200)
	publish := M{"entries": []workspace.Entry{{Path: "x", SHA256: h, Size: 1, Mode: 0644}}, "skipped": []M{valid}}
	result := f.post("/api/workspace/emit", tok, publish, 200)
	if omissions := result["trace"].(M)["skipped"].([]any); len(omissions) != 1 || omissions[0].(M)["path"] != "dummy.npz" {
		t.Fatal(omissions)
	}
	if msg := str(f.post("/api/workspace/emit", tok, publish, 409)["error"]); !strings.Contains(msg, "skipped 1") {
		t.Fatal(msg)
	}
	f.post("/api/groups/g/seed", f.admin, M{"input_tree": []any{}}, 409)
	f.post("/api/groups/g", f.admin, M{"stopped": true}, 200)
	f.post("/api/workspace/emit", tok, M{"entries": []any{}}, 409)
}
func TestAPIClaims(t *testing.T) {
	f := newAPI(t, nil)
	old := f.register("agent", "g")
	other := f.register("other", "g")
	issue := func() string {
		t.Helper()
		code, _, err := f.s.issue("agent", "bound")
		if err != nil {
			t.Fatal(err)
		}
		return code
	}
	claim := func(code, secret string, status int) M {
		t.Helper()
		return f.request("POST", "/api/auth/claim", "", M{"code": code}, map[string]string{"X-Nest-Env-Secret": secret}, status)
	}
	expired := issue()
	if _, err := f.s.db.Exec("UPDATE session_claims SET expires_at='2000-01-01T00:00:00.000Z'"); err != nil {
		t.Fatal(err)
	}
	claim(expired, "bound", 401)
	code := issue()
	f.get("/cli/nest/linux/amd64", code, 401)
	f.get("/api/sessions", code, 401)
	claim(code, "", 401)
	claim(code, "incorrect", 401)
	f.post("/api/workspace/init", old, M{}, 200)
	result := claim(code, "bound", 200)
	tok := str(result["token"])
	if result["session_id"] != "agent" || tok == old || len(tok) < 20 {
		t.Fatal("claim did not rotate session token")
	}
	claim(code, "bound", 401)
	f.post("/api/workspace/init", old, M{}, 401)
	f.post("/api/workspace/init", other, M{}, 200)
	f.post("/api/workspace/init", tok, M{"session_id": "other"}, 403)
	f.get("/api/events", tok, 403)
	f.post("/api/workspace/init", tok, M{}, 200)
	path := filepath.Join(f.home, "tokens", "agent.token")
	if got, err := os.ReadFile(path); err != nil || strings.TrimSpace(string(got)) != tok {
		t.Fatal("token file not rotated", err)
	}
	if st, err := os.Stat(path); err != nil || st.Mode().Perm() != 0600 {
		t.Fatal("unsafe token mode", err)
	}
	outstanding := issue()
	f.post("/api/sessions/agent/retire", f.admin, M{}, 200)
	claim(outstanding, "bound", 401)
}

func TestAPIProtectedFields(t *testing.T) {
	f := newAPI(t, map[string]string{
		"environments.json": `{"vault":{"kind":"cloud","env_id":"vault1","env_secret":"sensitive-env","custom_api_token":"sensitive-future"}}`,
		"harnesses.json":    `{"custom":{"start_cmd":["custom"],"env":{"API_KEY":"sensitive-key"},"env_modes":{"cloud":{"start_cmd":["custom","cloud"],"future_token":"sensitive-extra"}}}}`,
	})
	info := f.post("/api/sessions/register", f.admin, M{"id": "worker", "group_id": "g", "harness": "custom", "environment": "vault", "resume_command": []string{"custom", "sensitive-argv"}}, 201)
	session := info["session"].(M)
	assertSafe := func(v any) {
		t.Helper()
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		for _, secret := range []string{"sensitive-", f.admin, str(info["token"]), `"resume_command":`, `"auth_token_hash":`, `"env_secret":`} {
			if bytes.Contains(raw, []byte(secret)) {
				t.Fatal("private field exposed")
			}
		}
	}
	if session["has_resume_command"] != true {
		t.Fatal("resume availability suppressed")
	}
	assertSafe(session)
	update := f.post("/api/sessions/worker/update", f.admin, M{"description": "new"}, 200)
	assertSafe(update)
	if update["session"].(M)["has_resume_command"] != true {
		t.Fatal("resume command lost")
	}
	for _, path := range []string{"sessions", "events", "groups", "dag", "dag?group=g", "hosts", "environments", "harnesses"} {
		assertSafe(f.get("/api/"+path, f.admin, 200))
	}
	find := func(path, name string) M {
		t.Helper()
		for _, row := range f.get("/api/"+path, f.admin, 200)[path].([]any) {
			if item := row.(M); item["name"] == name {
				return item
			}
		}
		t.Fatalf("missing %s %s", path, name)
		return nil
	}
	if find("environments", "vault")["has_env_secret"] != true || find("environments", "local")["has_env_secret"] != false {
		t.Fatal("invalid secret-presence metadata")
	}
	if keys := find("harnesses", "custom")["env_keys"]; !reflect.DeepEqual(keys, []any{"API_KEY"}) {
		t.Fatal(keys)
	}
}

func TestInvalidStopHasNoSideEffects(t *testing.T) {
	f := newAPI(t, nil)
	f.post("/api/sessions/register", f.admin, M{"id": "worker", "group_id": "live", "mode": "managed", "transport": "rex", "state": "working"}, 201)
	if err := f.s.target("session.init", "peer", "untrusted", "worker", M{"prompt": "held"}); err != nil {
		t.Fatal(err)
	}
	snapshot := func() []M {
		return []M{f.get("/api/groups", f.admin, 200), f.get("/api/sessions", f.admin, 200), f.get("/api/deliveries", f.admin, 200), f.get("/api/events", f.admin, 200)}
	}
	before := snapshot()
	if len(before[2]["deliveries"].([]any)) != 1 {
		t.Fatal("expected held delivery")
	}
	f.post("/api/stop-all?group=live", f.admin, M{}, 400)
	f.post("/api/stop-all", f.admin, M{"group_id": "live"}, 400)
	f.post("/api/stop-all", f.admin, M{"dry_run": true}, 400)
	f.post("/api/groups/live/stop", f.admin, M{"detach_only": "false"}, 400)
	f.post("/api/groups/live/stop?dry-run", f.admin, M{}, 400)
	f.post("/api/groups/typo/stop", f.admin, M{}, 404)
	if after := snapshot(); !reflect.DeepEqual(before, after) {
		t.Fatalf("rejected stop changed state: %v -> %v", before, after)
	}
}

func TestSpawnValidationAndStopAll(t *testing.T) {
	f := newAPI(t, nil)
	f.post("/api/spawn", f.admin, M{"group_id": "ghost", "harness": "unknown-harness"}, 400)
	if g := f.get("/api/groups/ghost", f.admin, 200)["group"]; g != nil {
		t.Fatalf("invalid launch created a group: %v", g)
	}
	f.register("agent", "g")
	f.post("/api/stop-all", f.admin, M{}, 200)
	f.post("/api/spawn", f.admin, M{"group_id": "g", "harness": "codex"}, 429)
	events := f.get("/api/events?group=g", f.admin, 200)["events"].([]any)
	for _, item := range events {
		event := item.(M)
		if event["type"] == "group.stopped" && event["payload"].(M)["reason"] == "stop-all" {
			return
		}
	}
	t.Fatalf("missing stop-all reason: %v", events)
}

func TestPendingPromptIsPrivateUntilDelivered(t *testing.T) {
	f := newAPI(t, nil)
	f.post("/api/sessions/register", f.admin, M{"id": "worker", "group_id": "g", "mode": "managed", "transport": "rex", "state": "blocked", "blocked_kind": "quota"}, 201)
	const prompt = "[nest session] claim=nest_claim_test | Entry context: private-note"
	if err := f.s.target("session.init", "peer", "untrusted", "worker", M{"prompt": prompt, "reason": "review"}); err != nil {
		t.Fatal(err)
	}
	check := func(result M) {
		t.Helper()
		data, err := json.Marshal(result)
		if err != nil || bytes.Contains(data, []byte("nest_claim_")) || bytes.Contains(data, []byte("private-note")) || !bytes.Contains(data, []byte("review")) {
			t.Fatal("prompt exposed or useful metadata lost")
		}
	}
	check(f.get("/api/events", f.admin, 200))
	check(f.get("/api/deliveries", f.admin, 200))
	check(f.post("/api/deliveries/1/approve", f.admin, M{}, 200))
	rows, err := f.s.deliveries("g", "worker", "", 0, 10)
	if err != nil || len(rows) != 1 || rows[0].Event.Payload["prompt"] != prompt {
		t.Fatal("dispatcher lost private prompt")
	}
}

func TestOperatorFilters(t *testing.T) {
	f := newAPI(t, nil)
	f.register("alpha", "g")
	f.register("beta", "g")
	f.register("elsewhere", "h")
	if _, err := f.s.db.Exec("UPDATE sessions SET host='lab' WHERE id='alpha'"); err != nil {
		t.Fatal(err)
	}
	for i, author := range []string{"alpha", "beta", "alpha"} {
		data := []byte{byte(i)}
		h := workspace.SHA256(data)
		if err := f.s.put(author, h, data); err != nil {
			t.Fatal(err)
		}
		f.post("/api/workspace/emit", f.admin, M{"session_id": author, "entries": []workspace.Entry{{Path: "x", SHA256: h, Mode: 0644, Size: 1}}}, 200)
	}
	summaries := f.get("/api/dag", f.admin, 200)["groups"].([]any)
	if len(summaries) != 2 || summaries[0].(M)["session_count"] != float64(2) || summaries[0].(M)["trace_count"] != float64(3) || summaries[0].(M)["traces"] != nil {
		t.Fatal(summaries)
	}
	dag := f.get("/api/dag?group=g&host=lab&since=1&limit=1", f.admin, 200)
	if len(dag["sessions"].([]any)) != 1 || dag["accesses"] != nil || len(dag["traces"].([]any)) != 1 || dag["traces"].([]any)[0].(M)["id"] != float64(3) {
		t.Fatal(dag)
	}
	f.post("/api/workspace/log", f.admin, M{"session_id": "beta"}, 200)
	if a := f.get("/api/dag?group=g&include_accesses=true&limit=1", f.admin, 200)["accesses"].([]any); len(a) != 1 {
		t.Fatal(a)
	}
	for _, path := range []string{"sessions", "events"} {
		rows := f.get("/api/"+path+"?group=g&host=lab&limit=1", f.admin, 200)[path].([]any)
		if len(rows) != 1 {
			t.Fatal(path, rows)
		}
		if rows := f.get("/api/"+path+"?group=g&host=lab&since=9999", f.admin, 200)[path].([]any); len(rows) > 0 {
			t.Fatal(path, rows)
		}
	}
	if _, err := f.s.db.Exec(`INSERT INTO deliveries(event_seq,target_session,status,created_at)
 SELECT seq,source,'delivered',created_at FROM events WHERE type='workspace.emit' ORDER BY seq`); err != nil {
		t.Fatal(err)
	}
	if rows := f.get("/api/deliveries?group=g&host=lab&since=1&limit=1&status=delivered", f.admin, 200)["deliveries"].([]any); len(rows) != 1 || rows[0].(M)["id"] != float64(3) {
		t.Fatal(rows)
	}
	if rows := f.get("/api/deliveries?status=held", f.admin, 200)["deliveries"].([]any); len(rows) != 0 {
		t.Fatal(rows)
	}
}

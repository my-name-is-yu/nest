package service

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/my-name-is-yu/nest/internal/cli"
)

func TestReadOnlyTools(t *testing.T) {
	t.Setenv("NEST_ADMIN_TOKEN", "operator")
	seen := make(chan string, 10)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.Header.Get("Authorization") != "Bearer operator" {
			w.WriteHeader(403)
			return
		}
		seen <- r.URL.Path
		fmt.Fprint(w, `{"ok":true}`)
	}))
	defer server.Close()
	call := func(method, name string) object {
		b, _ := json.Marshal(object{"id": "id", "method": method, "params": object{"name": name}})
		return rpc(t.Context(), cli.Flags{URL: server.URL + "/base"}, b)
	}
	if call("initialize", "")["result"].(object)["serverInfo"].(object)["version"] != "4.0.0" {
		t.Fatal("version")
	}
	names := []string{"nest_whoami", "nest_status", "nest_groups", "nest_sessions", "nest_dag", "nest_usage", "nest_events", "nest_deliveries"}
	list := call("tools/list", "")["result"].(object)["tools"].([]object)
	if len(list) != len(names) {
		t.Fatal(list)
	}
	for i, name := range names {
		if list[i]["name"] != name || call("tools/call", name)["result"].(object)["isError"] != false {
			t.Fatal(name)
		}
	}
	if call("tools/call", "nest_spawn")["error"].(object)["code"] != -32601 {
		t.Fatal("unsupported tool")
	}
	close(seen)
	var paths []string
	for p := range seen {
		paths = append(paths, p)
	}
	if !slices.Equal(paths, []string{"/base/api/health", "/base/api/health", "/base/api/groups", "/base/api/sessions", "/base/api/dag", "/base/api/usage", "/base/api/events", "/base/api/deliveries"}) {
		t.Fatal(paths)
	}
}

func TestToolArgumentsAndDaemonErrors(t *testing.T) {
	t.Setenv("NEST_ADMIN_TOKEN", "ignored")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer explicit" {
			t.Error("token precedence")
		}
		switch r.URL.Path {
		case "/api/health":
			fmt.Fprint(w, `{"ok":true}`)
		case "/api/dag":
			if r.URL.RawQuery != "group=g&include_accesses=true&limit=500&since=8" && r.URL.RawQuery != "limit=50" {
				t.Error(r.URL)
			}
			fmt.Fprint(w, `{"groups":[]}`)
		default:
			http.Error(w, "proxy busy", 503)
		}
	}))
	defer server.Close()
	call := func(name, args string) object {
		return rpc(t.Context(), cli.Flags{URL: server.URL, Token: "explicit"}, []byte(fmt.Sprintf(`{"id":41,"method":"tools/call","params":{"name":%q,"arguments":%s}}`, name, args)))
	}
	for _, args := range []string{`{"limit":"1"}`, `{"group":1}`, `{"limit":501}`, `{"since":1.5}`, `{"include_accesses":1}`, `{"extra":false}`, "[]", "null"} {
		got := call("nest_dag", args)
		if string(got["id"].(json.RawMessage)) != "41" || got["error"].(object)["code"] != -32602 {
			t.Fatal(got)
		}
	}
	for _, args := range []string{"{}", `{"group":"g","include_accesses":true,"limit":500,"since":8}`} {
		if v := call("nest_dag", args)["result"].(object); v["isError"] != false {
			t.Fatal(v)
		}
	}
	text := func(name string) string {
		return call(name, "{}")["result"].(object)["content"].([]object)[0]["text"].(string)
	}
	if v := text("nest_whoami"); !strings.Contains(v, `"kind":"admin"`) || !strings.Contains(v, `"ok":true`) {
		t.Fatal(v)
	}
	if v := text("nest_events"); !strings.Contains(v, "HTTP 503") || !strings.Contains(v, "proxy busy") {
		t.Fatal(v)
	}
	for _, v := range toolList() {
		if v["annotations"].(object)["readOnlyHint"] != true {
			t.Fatal(v)
		}
	}
}

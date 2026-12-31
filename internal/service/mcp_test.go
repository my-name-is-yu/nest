package service

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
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
	names := []string{"nest_whoami", "nest_status", "nest_groups", "nest_sessions", "nest_dag", "nest_usage"}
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
	if !slices.Equal(paths, []string{"/base/api/groups", "/base/api/health", "/base/api/groups", "/base/api/sessions", "/base/api/dag", "/base/api/usage"}) {
		t.Fatal(paths)
	}
}

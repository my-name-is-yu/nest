package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func TestSpawnKeepsTokenPrivate(t *testing.T) {
	f := prepare(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || r.URL.Path != "/api/sessions/spawn" ||
			len(body) != 1 || body["group_id"] != "g" {
			t.Errorf("unexpected spawn request %s %v", r.URL.Path, body)
		}
		fmt.Fprintln(w, `{"token":"private-session-token","session":{"id":"s"},"callback_reachable":true}`)
	}))
	defer srv.Close()
	f.base = srv.URL
	for _, opts := range [][]string{nil, {"--json"}, {"--show-token"}, {"--json", "--show-token"}} {
		out := f.run(append([]string{"spawn", "--group", "g"}, opts...)...)
		var result map[string]any
		if err := json.Unmarshal([]byte(out), &result); err != nil || result["callback_reachable"] != true || result["session"] == nil {
			t.Fatalf("missing spawn metadata for %v", opts)
		}
		show := slices.Contains(opts, "--show-token")
		if _, ok := result["token"]; ok != show || strings.Contains(out, "private-session-token") != show {
			t.Fatalf("unexpected disclosure policy for %v", opts)
		}
	}
	f.fail("spawn", "--group", "g", "--show-token=false")
}

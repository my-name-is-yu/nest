package cli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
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

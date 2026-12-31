package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestStopExitStatus(t *testing.T) {
	for _, tc := range []struct {
		args    string
		outcome string
		ok      bool
	}{
		{"group stop g", "stopped", true},
		{"group stop g", "stop_unconfirmed", false},
		{"group stop g", "detached", false},
		{"group stop g --detach-only", "detached", true},
		{"group stop g --detach-only", "stop_failed", false},
		{"stop-all", "status_unavailable", false},
		{"stop-all", "stop_failed", false},
		{"retire bob", "stop_unconfirmed", false},
	} {
		t.Run(tc.args+"/"+tc.outcome, func(t *testing.T) {
			f := prepare(t)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				fmt.Fprintf(w, `{"stop_results":[{"session_id":"alice","outcome":"stopped"},{"session_id":"bob","host":"builder","environment":"cloud","outcome":%q}]}`, tc.outcome)
			}))
			defer srv.Close()
			f.base = srv.URL
			var stderr bytes.Buffer
			cmd := f.cmd(append(strings.Fields(tc.args), "--json")...)
			cmd.Stderr = &stderr
			out, err := cmd.Output()
			if (err == nil) != tc.ok || !json.Valid(out) || !strings.Contains(string(out), tc.outcome) {
				t.Fatalf("out %s stderr %s err %v", out, stderr.String(), err)
			}
			if tc.outcome != "stopped" {
				for _, detail := range []string{"bob", "builder", "cloud", tc.outcome, "nest ls --include-retired"} {
					if !strings.Contains(stderr.String(), detail) {
						t.Fatalf("missing %q in %s", detail, stderr.String())
					}
				}
			}
		})
	}
}

func TestRetiredStopSurvivesRestart(t *testing.T) {
	f := prepare(t)
	f.base = f.start("daemon").URL
	tok, err := os.ReadFile(filepath.Join(f.home, "admin.token"))
	if err != nil {
		t.Fatal(err)
	}
	body := strings.NewReader(`{"id":"worker","group_id":"g","host":"build","environment":"cloud","mode":"managed","transport":"rex","state":"working"}`)
	req, err := http.NewRequest("POST", f.base+"/api/sessions/register", body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(tok)))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 201 {
		t.Fatal(resp.StatusCode)
	}
	f.fail("retire", "worker", "--confirm-stopped")
	for _, args := range [][]string{{"group", "stop", "g"}, {"stop-all"}, {"retire", "worker"}} {
		out := f.fail(args...)
		if !strings.Contains(out, "stop_unconfirmed") || !strings.Contains(out, "build") {
			t.Fatalf("%v: %s", args, out)
		}
	}
	f.run("daemon", "stop")
	f.base = f.start("daemon").URL
	if out := f.run("ls", "--group", "g", "--include-retired", "--json"); !strings.Contains(out, `"state":"retired"`) || !strings.Contains(out, `"stop_outcome":"stop_unconfirmed"`) {
		t.Fatal(out)
	}
	f.fail("stop-all")
	f.fail("retire", "worker")
	checkCapacity := func(want int) {
		t.Helper()
		var report struct {
			Limits struct {
				Active     int `json:"active_sessions"`
				Registered int `json:"registered_sessions"`
			}
		}
		out := f.run("group", "show", "g", "--json")
		if err := json.Unmarshal([]byte(out), &report); err != nil || report.Limits.Active != want || report.Limits.Registered != 1 {
			t.Fatalf("unexpected capacity after retirement: %s", out)
		}
	}
	checkCapacity(1)
	f.run("retire", "worker", "--confirm-stopped")
	checkCapacity(0)
	f.run("stop-all")
	f.run("group", "resume", "g")
	f.fail("resume", "worker")
	if out := f.run("events", "--group", "g"); !strings.Contains(out, "session.stop_confirmed") {
		t.Fatal(out)
	}
}

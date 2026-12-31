package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func doctorEnv(t *testing.T, f fixture) []string {
	t.Helper()
	for name, body := range map[string]string{
		"codex": `: > "$HOME/model-started"`,
		"rex": `
case "$*" in
  "hosts list --json") echo '[]' ;;
  "whoami --json"|"-S builder whoami --json") echo '{"rex_version":"1.0.1"}' ;;
  "whoami --json --autostart=false") echo '{"rex_version":"1.0.1"}' ;;
  "-S builder whoami --json --autostart=false")
    : > "$HOME/checked-builder"
    echo 'private-diagnostic-error' >&2
    exit 1 ;;
  *) exit 1 ;;
esac`,
	} {
		if err := os.WriteFile(filepath.Join(f.home, name), []byte("#!/bin/sh\n"+body+"\n"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	return []string{"NEST_NO_REX=", "PATH=" + f.home + ":/usr/bin:/bin"}
}

func startDoctorDaemon(t *testing.T, f fixture, env []string, args ...string) fixture {
	t.Helper()
	cmd := f.cmd(append([]string{"daemon", "start", "--port", "0", "--json"}, args...)...)
	cmd.Env = append(cmd.Env, env...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("start: %v %s", err, out)
	}
	t.Cleanup(func() { _ = f.cmd("daemon", "stop").Run() })
	var d daemon
	if err := json.Unmarshal(out, &d); err != nil || d.URL == "" {
		t.Fatal(string(out))
	}
	f.base = d.URL
	return f
}

func TestDoctorUsesDaemonTarget(t *testing.T) {
	f := prepare(t)
	mustWrite(t, filepath.Join(f.home, "hosts.json"), `{"build":{"endpoint":"builder","nest_url":"https://nest.invalid"}}`)
	// Only the daemon can see the fake executables.
	f = startDoctorDaemon(t, f, doctorEnv(t, f))
	local := f.run("doctor", "--json", "--host", "local", "--harness", "codex", "--env", "local")
	checkDoctor(t, local, true, map[string]string{"target": "pass", "rex": "pass", "cli": "pass", "provider_auth": "unknown"})
	// Local is still online, and build was online at daemon startup.
	remote := f.fail("doctor", "--json", "--host", "build")
	checkDoctor(t, remote, false, map[string]string{"target": "pass", "rex": "fail", "cli": "unknown", "callback_http": "unknown"})
	requireFile(t, filepath.Join(f.home, "checked-builder"), "")
	checkDoctor(t, f.fail("doctor", "--json", "--host", "missing"), false, map[string]string{"target": "fail"})
	checkDoctor(t, f.fail("doctor", "--json", "--harness", "claude", "--env", "cloud"), false, map[string]string{"target": "fail"})
	if _, err := os.Stat(filepath.Join(f.home, "model-started")); !os.IsNotExist(err) {
		t.Fatal("doctor executed the harness")
	}
}

func TestDoctorDisabledRexAndInvalidToken(t *testing.T) {
	f := prepare(t)
	f.base = f.start("daemon").URL
	cmd := f.cmd("doctor", "--json")
	cmd.Env = append(cmd.Env, doctorEnv(t, f)...)
	out, err := cmd.CombinedOutput()
	if err == nil {
		t.Fatal("doctor passed with Rex disabled on daemon")
	}
	checkDoctor(t, string(out), false, map[string]string{"admin": "pass", "rex": "fail"})
	checkDoctor(t, f.fail("doctor", "--json", "--token", "private-diagnostic-token"), false, map[string]string{"admin": "fail"})
}

func checkDoctor(t *testing.T, output string, ok bool, want map[string]string) {
	t.Helper()
	var report struct {
		OK     bool
		Checks []struct{ ID, Status string }
	}
	if strings.Contains(output, "private-diagnostic") {
		t.Fatal("diagnostics leaked private details")
	}
	if err := json.Unmarshal([]byte(output), &report); err != nil || report.OK != ok {
		t.Fatalf("unexpected doctor report: %s", output)
	}
	got := map[string]string{}
	for _, c := range report.Checks {
		got[c.ID] = c.Status
	}
	for id, status := range want {
		if got[id] != status {
			t.Errorf("expected %s=%s in %s", id, status, output)
		}
	}
}

func TestDoctorOffline(t *testing.T) {
	f := prepare(t)
	f.base = "http://127.0.0.1:1"
	home := filepath.Join(f.home, "unused")
	result := f.fail("doctor", "--json", "--home", home)
	checkDoctor(t, result, false, map[string]string{"daemon": "fail", "home": "pass", "database": "pass"})
	if _, err := os.Stat(home); !os.IsNotExist(err) {
		t.Fatal("offline checks created the home")
	}
	db := filepath.Join(f.home, "nest.sqlite")
	mustWrite(t, db, "private-diagnostic-data")
	report := f.fail("doctor", "--json")
	checkDoctor(t, report, false, map[string]string{"database": "fail"})
	if !strings.Contains(report, "mktemp -d") {
		t.Fatalf("missing recovery advice: %s", report)
	}
	requireFile(t, db, "private-diagnostic-data")
	if files, err := os.ReadDir(f.home); err != nil || len(files) != 1 {
		t.Fatalf("unexpected files: %v %v", files, err)
	}
}

func TestDoctorCloudProxy(t *testing.T) {
	f := prepare(t)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.Header.Get("Authorization") != "" || r.Header.Get("X-Nest-Env-Secret") != "" || r.URL.RawQuery != "" {
			t.Error("expected anonymous health probe")
		}
		switch r.URL.Path {
		case "/team/api/health":
			http.Error(w, "private-diagnostic-proxy-body", 503)
		case "/working/api/health":
			fmt.Fprint(w, `{"ok":true,"version":"4.0.0","rex":false}`)
		case "/redirect/api/health":
			http.Redirect(w, r, "/working/api/health", 302)
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer proxy.Close()
	mustWrite(t, filepath.Join(f.home, "environments.json"), `{
		"ok":{"kind":"cloud","nest_url":"http://nest.invalid/working/","env_secret":"private-diagnostic-secret"},
		"redirect":{"kind":"cloud","nest_url":"http://nest.invalid/redirect"},
		"bad":{"kind":"cloud","nest_url":"http://user:private-diagnostic-password@nest.invalid/"}
	}`)
	f = startDoctorDaemon(t, f, []string{"HTTP_PROXY=" + proxy.URL}, "--public-url", "http://nest.invalid/team/")
	// The daemon runs with Rex disabled so every invocation should exit nonzero.
	for env, want := range map[string]string{"cloud:example": "HTTP 503", "redirect": "HTTP 302"} {
		result := f.fail("doctor", "--json", "--env", env)
		checkDoctor(t, result, false, map[string]string{"callback_url": "pass", "callback_http": "fail", "bootstrap": "unknown"})
		if !strings.Contains(result, want) {
			t.Errorf("missing %s in %s", want, result)
		}
	}
	checkDoctor(t, f.fail("doctor", "--json", "--env", "ok"), false, map[string]string{"callback_http": "pass", "bootstrap": "unknown"})
	checkDoctor(t, f.fail("doctor", "--json", "--env", "bad"), false, map[string]string{"callback_url": "fail", "callback_http": "unknown"})
}

func TestDoctorRejectsInvalidInputAndResponses(t *testing.T) {
	f := prepare(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/health":
			fmt.Fprint(w, `{"ok":true,"version":"4.0.0","rex":true}`)
		case "/api/doctor":
			fmt.Fprint(w, `{"checks":[{}]}`)
		default:
			t.Error("unexpected request")
		}
	}))
	defer server.Close()
	f.base = server.URL
	for _, arg := range []string{"--host", "--env=", "extra", "--public-url"} {
		if out := f.fail("doctor", arg); !strings.Contains(out, "expected") && !strings.Contains(out, "requires") && !strings.Contains(out, "unknown option") {
			t.Fatalf("did not reject %s: %s", arg, out)
		}
	}
	checkDoctor(t, f.fail("doctor", "--json", "--token", "private-diagnostic-token"), false, map[string]string{"doctor": "fail"})
}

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

	"github.com/my-name-is-yu/nest/internal/dist"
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
	checkDoctor(t, local, true, map[string]string{"admin": "pass", "target": "pass", "rex": "pass", "cli": "pass", "callback_http": "pass"})
	// Local is still online, and build was online at daemon startup.
	remote := f.fail("doctor", "--json", "--host", "build")
	checkDoctor(t, remote, false, map[string]string{"target": "pass", "rex": "fail", "cli": "unknown", "callback_http": "unknown"})
	requireFile(t, filepath.Join(f.home, "checked-builder"), "")
	if out := f.fail("spawn", "--host", "build", "--group", "offline"); !strings.Contains(out, "503") {
		t.Fatalf("accepted stale remote host status: %s", out)
	}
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

func TestDoctorOfflineAdvice(t *testing.T) {
	f := prepare(t)
	f.base = "http://127.0.0.1:1"
	cmd := f.cmd("doctor", "--json")
	cmd.Env = append(cmd.Env, "NEST_DB="+filepath.Join(f.home, "missing", "private-diagnostic-db"))
	out, err := cmd.CombinedOutput()
	if err == nil || !strings.Contains(string(out), "parent directory") {
		t.Fatalf("missing NEST_DB advice: %s", out)
	}
	checkDoctor(t, string(out), false, map[string]string{"database": "fail"})
	mustWrite(t, filepath.Join(f.home, "hosts.json"), `{"private-diagnostic-host":{"endpoint":""}}`)
	result := f.fail("doctor", "--json")
	checkDoctor(t, result, false, map[string]string{"target": "fail"})
	if !strings.Contains(result, "hosts.json") || !strings.Contains(result, "endpoint") {
		t.Fatalf("missing configuration advice: %s", result)
	}
}

func TestDoctorChecksLocalAgentURL(t *testing.T) {
	for _, config := range []string{"hosts.json", "harnesses.json", "NEST_URL"} {
		t.Run(config, func(t *testing.T) {
			f := prepare(t)
			env := doctorEnv(t, f)
			switch config {
			case "hosts.json":
				mustWrite(t, filepath.Join(f.home, config), `{"local":{"nest_url":"http://127.0.0.1:1"}}`)
			case "harnesses.json":
				mustWrite(t, filepath.Join(f.home, config), `{"codex":{"env":{"NEST_URL":"http://127.0.0.1:1"}}}`)
			default:
				env = append(env, "NEST_URL=http://127.0.0.1:1")
			}
			f = startDoctorDaemon(t, f, env)
			checkDoctor(t, f.fail("doctor", "--json"), false, map[string]string{
				"daemon": "pass", "admin": "pass", "rex": "pass", "callback_http": "fail",
			})
		})
	}
}

func TestDoctorCloudProxy(t *testing.T) {
	f := prepare(t)
	script, scriptErr := dist.Bootstrap("http://nest.invalid/working")
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.Header.Get("Authorization") != "" || r.Header.Get("X-Nest-Env-Secret") != "" {
			t.Error("expected anonymous bootstrap probe")
		}
		if r.URL.Path == "/team/api/health" {
			fmt.Fprint(w, `{"ok":true,"version":"4.0.0","rex":true}`)
			return
		}
		base := "http://nest.invalid" + strings.TrimSuffix(r.URL.Path, "/cli/bootstrap")
		if q := r.URL.Query(); len(q) != 1 || q.Get("url") != base {
			t.Error("bootstrap must include only the advertised URL with the proxy path prefix")
		}
		switch r.URL.Path {
		case "/team/cli/bootstrap":
			http.Error(w, "private-diagnostic-proxy-body", 503)
		case "/working/cli/bootstrap":
			fmt.Fprint(w, script)
		case "/redirect/cli/bootstrap":
			http.Redirect(w, r, "/working/cli/bootstrap", 302)
		case "/wrong/cli/bootstrap":
			fmt.Fprint(w, "<html>private-diagnostic-page</html>")
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer proxy.Close()
	mustWrite(t, filepath.Join(f.home, "environments.json"), `{
		"ok":{"kind":"cloud","nest_url":"http://nest.invalid/working/","env_secret":"private-diagnostic-secret"},
		"redirect":{"kind":"cloud","nest_url":"http://nest.invalid/redirect"},
		"wrong":{"kind":"cloud","nest_url":"http://nest.invalid/wrong"},
		"bad":{"kind":"cloud","nest_url":"http://user:private-diagnostic-password@nest.invalid/"}
	}`)
	f = startDoctorDaemon(t, f, append(doctorEnv(t, f), "HTTP_PROXY="+proxy.URL), "--public-url", "http://nest.invalid/team/")
	for env, want := range map[string]string{"cloud:example": "HTTP 503", "redirect": "HTTP 302"} {
		result := f.fail("doctor", "--json", "--env", env)
		checkDoctor(t, result, false, map[string]string{"callback_url": "pass", "callback_http": "fail"})
		if !strings.Contains(result, want) || !strings.Contains(result, "/cli/bootstrap") {
			t.Errorf("missing %s in %s", want, result)
		}
	}
	checkDoctor(t, f.fail("doctor", "--json", "--env", "bad"), false, map[string]string{"callback_url": "fail", "callback_http": "unknown"})
	checkDoctor(t, f.fail("doctor", "--json", "--env", "wrong"), false, map[string]string{"callback_http": "fail"})
	if scriptErr != nil { // A clean source build has no embedded clients.
		checkDoctor(t, f.fail("doctor", "--json", "--env", "ok"), false, map[string]string{"clients": "fail"})
		return
	}
	result := f.run("doctor", "--json", "--env", "ok")
	checkDoctor(t, result, true, map[string]string{"callback_http": "pass"})
	if strings.Contains(result, `"id":"bootstrap"`) {
		t.Fatal("reported VM status without a session")
	}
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

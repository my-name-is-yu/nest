package rex

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/my-name-is-yu/nest/internal/model"
)

const validID = "6b2e0265-089c-83ec-8a9e-9572ad67e0af"

func setup(t *testing.T, files map[string]string) *Runtime {
	t.Helper()
	home := t.TempDir()
	for _, kind := range []string{"harnesses", "environments", "hosts"} {
		t.Setenv("NEST_"+strings.ToUpper(kind), "")
		if data, ok := files[kind]; ok {
			if err := os.WriteFile(filepath.Join(home, kind+".json"), []byte(data), 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	r, err := New(home, "http://127.0.0.1:7431", "", "/opt/nest", true)
	if err != nil {
		t.Fatal(err)
	}
	r.submitDelay = 0
	r.verifyDelay = time.Millisecond
	r.debounce = 5 * time.Millisecond
	r.settle = time.Millisecond
	r.tailIP = func() string { return "100.1.2.3" }
	return r
}

func worker() model.Session {
	return model.Session{ID: "alpha", GroupID: "test", State: "idle", Mode: "managed", Host: "local", Harness: "codex", Environment: "local", RexSessionID: "s", RexBlockID: "b", CWD: "/tmp/ws/work"}
}

func TestResolveEnvironmentAndPublicProjection(t *testing.T) {
	r := setup(t, map[string]string{
		"hosts":        `{"Laptop":{"endpoint":"https://laptop","nest_bin":"/opt/remote/nest"}}`,
		"environments": `{"research":{"kind":"cloud","env_secret":"secret-value","env_id":"env42","custom":"secret-value"}}`,
		"harnesses":    `{"codex":{"permission_args":["secret-value"]},"newtool":{"start_cmd":["example"],"env":{"KEY":"secret-value"},"env_modes":{"cloud":{"start_cmd":["example","--cloud"],"token":"secret-value"}}}}`,
	})
	host, e, h, err := r.Resolve("LAPTOP", "research", "")
	if err != nil || host.Endpoint != "https://laptop" || !e.HasEnvSecret || e.EnvSecret != "secret-value" || e.NestBin != "/tmp/nest" || h.Name != "codex" {
		t.Fatalf("%+v %+v %+v %v", host, e, h, err)
	}
	public, _ := json.Marshal([]any{r.Environments(), r.Harnesses()})
	if strings.Contains(string(public), "secret-value") || !strings.Contains(string(public), `"env_keys":["KEY"]`) {
		t.Fatal(string(public))
	}
	s := worker()
	s.Model = "m"
	cmd, _, err := h.command(s, e, "", false, 0)
	if err != nil || !slices.Equal(cmd, []string{"codex", "--cloud", "--env", "env42", "-m", "m"}) {
		t.Fatal(cmd, err)
	}
	s.NativeID = validID
	cmd, _, err = h.command(s, e, "", true, 0)
	if err != nil || !slices.Equal(cmd, []string{"codex", "resume", "--cloud", validID, "-m", "m"}) {
		t.Fatal(cmd, err)
	}
	_, e, h, err = r.Resolve("", "remote:project", "")
	if err != nil || h.Name != "agy" || e.EnvID != "project" || e.NestBin != "/tmp/nest" {
		t.Fatal(e, h, err)
	}
	cmd, _, err = h.command(s, e, "", false, 0)
	if err != nil || !slices.Equal(cmd, []string{"agy", "--no-server", "--mode", "auto", "--remote-agent", "--project", "project", "--model", "m"}) {
		t.Fatal(cmd, err)
	}
	s.NativeID = ""
	if _, _, err = h.command(s, e, "", true, 0); err == nil {
		t.Fatal("remote resumed without id")
	}
	for _, args := range [][3]string{{"missing", "", "codex"}, {"", "missing", "codex"}, {"", "cloud", "claude"}, {"", "", "missing"}} {
		if _, _, _, err = r.Resolve(args[0], args[1], args[2]); err == nil {
			t.Fatal("accepted", args)
		}
	}
}

func TestLaunchResolvesHostAndCallbackSeparately(t *testing.T) {
	r := setup(t, map[string]string{"hosts": `{"mb":{"nest_bin":"/usr/bin/nest","path":"/bin"}}`})
	s := worker()
	host, e, h, _ := r.Resolve(s.Host, s.Environment, s.Harness)
	args, _, err := r.launch(s, host, e, h, "test", false, 0)
	if err != nil || !slices.Contains(args, "NEST_INPUT_DIR=/tmp/ws/input") || !slices.Contains(args, "NEST_WORK_DIR=/tmp/ws/work") {
		t.Fatal(args, err)
	}
	s.Host = "mb"
	host = r.host(s.Host)
	args, _, err = r.launch(s, host, e, h, "test", false, 0)
	if err != nil || !slices.Contains(args, "NEST_URL=http://100.1.2.3:7431") || !slices.Contains(args, "NEST_TOKEN=test") || strings.Contains(strings.Join(args, " "), "NEST_HOME=") {
		t.Fatal(args, err)
	}
	s.Environment = "cloud:abc"
	if _, _, ok, _ := r.CLI(s); ok {
		t.Fatal("cloud must reject loopback")
	}
	r.public = "https://example.com/prefix/"
	if b, u, ok, _ := r.CLI(s); !ok || u != "https://example.com/prefix" || b != "/tmp/nest" {
		t.Fatal(b, u, ok)
	}
}

func TestHarnessPoliciesAndExactIdentity(t *testing.T) {
	r := setup(t, map[string]string{"harnesses": `{"codex":{"permission_args":["-a","never"]},"agy":{"permission_args":["--allow","{{nest_bin}} emit"]},"custom":{"start_cmd":["future","--tui"],"model_args":["--model","{{model}}"],"resume_cmd":["future","--resume","{{native_id}}"],"resume_last_cmd":["future","--continue"],"untrusted_args":["--read-only"]}}`})
	s := worker()
	_, e, c, _ := r.Resolve("", "", "codex")
	for _, id := range []string{"", "--last", "shared-name"} {
		s.NativeID = id
		if r.CanResume(s, 0) {
			t.Fatalf("accepted %q", id)
		}
	}
	s.NativeID = ""
	s.ResumeCommand = []string{"codex", "resume", validID, "-s", "danger-full-access"}
	args, _, err := c.command(s, e, "", true, 0)
	if err != nil || !slices.Equal(args, []string{"codex", "resume", validID, "-a", "never"}) {
		t.Fatal(args, err)
	}
	s.NativeID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
	if r.CanResume(s, 0) {
		t.Fatal("conflicting ID")
	}
	s.NativeID = ""
	s.TrustTier = "untrusted"
	args, _, err = c.command(s, e, "", true, 0)
	if err != nil || !slices.Equal(args, []string{"codex", "resume", validID, "-s", "workspace-write"}) {
		t.Fatal(args, err)
	}
	_, _, custom, _ := r.Resolve("", "", "custom")
	s.Model = "v5"
	args, _, err = custom.command(s, e, "", false, 0)
	if err != nil || !slices.Equal(args, []string{"future", "--tui", "--model", "v5", "--read-only"}) {
		t.Fatal(args, err)
	}
	if _, _, err = custom.command(s, e, "", true, 1); err == nil {
		t.Fatal("unsafe last resume in shared cwd")
	}
	_, _, agy, _ := r.Resolve("", "", "agy")
	s.TrustTier = "standard"
	s.Model = ""
	for _, bin := range []string{"", "nest", "/tmp/*", "/tmp/a b", "/tmp/a)"} {
		if _, _, err = agy.command(s, e, bin, false, 0); err == nil {
			t.Fatal(bin)
		}
	}
	for _, marker := range []string{"-r", "--resume", "--conversation"} {
		s.ResumeCommand = []string{"agy", "--dangerously-skip-permissions", marker, "id"}
		args, _, err = agy.command(s, e, "/opt/bin/nest", true, 0)
		if err != nil || !slices.Equal(args, []string{"agy", "--no-server", "-r", "id", "--allow", "/opt/bin/nest emit"}) {
			t.Fatal(args, err)
		}
	}
}

func TestHarnessGuidance(t *testing.T) {
	r := setup(t, nil)
	const codexArg = `developer_instructions="Check \"A\" in C:\\work"`
	const claudeArg = `Check "A" in C:\work`
	recorded := []string{"claude", "--resume", validID, "--append-system-prompt", "original"}
	for _, tc := range []struct {
		harness, env string
		resume       bool
		command      []string
		want         []string
	}{
		{"codex", "local", false, nil, []string{"codex", "-c", codexArg}},
		{"codex", "local", true, nil, []string{"codex", "resume", validID, "-c", codexArg}},
		{"claude", "local", false, nil, []string{"claude", "--append-system-prompt", claudeArg}},
		{"claude", "local", true, nil, []string{"claude", "--resume", validID, "--append-system-prompt", claudeArg}},
		{"claude", "local", true, recorded, recorded},
		{"codex", "cloud", false, nil, []string{"codex", "--cloud"}},
		{"codex", "cloud", true, nil, []string{"codex", "resume", "--cloud", validID}},
		{"agy", "local", false, nil, []string{"agy", "--no-server", "--mode", "auto"}},
		{"agy", "local", true, nil, []string{"agy", "--no-server", "-r", validID, "--mode", "auto"}},
	} {
		_, e, h, err := r.Resolve("", tc.env, tc.harness)
		if err != nil {
			t.Fatal(err)
		}
		s := worker()
		s.NativeID, s.ResumeCommand = validID, tc.command
		s.Guidance = "  Check \"A\"\n  in\tC:\\work  "
		got, _, err := h.command(s, e, "", tc.resume, 0)
		if err != nil || !slices.Equal(got, tc.want) {
			t.Errorf("got %q, %v, want %q", got, err, tc.want)
		}
	}
}

func TestInvalidPolicyFailsClosed(t *testing.T) {
	home := t.TempDir()
	t.Setenv("NEST_HARNESSES", "")
	for _, s := range []string{
		"{", "[]", `{"codex":{"permission_args":"-a never"}}`, `{"agy":{"permission_args":[null]}}`, `{"codex":{"blocked_patterns":["("]}}`,
		`{"codex":{"instructions_args":null}}`, `{"codex":{"instructions_args":[null]}}`, `{"claude":{"instructions_args":[1]}}`,
	} {
		if err := os.WriteFile(filepath.Join(home, "harnesses.json"), []byte(s), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := New(home, "", "", "", true); err == nil {
			t.Fatal("invalid policy accepted", s)
		}
	}
}

func TestConfigHint(t *testing.T) {
	for _, kind := range []string{"HOSTS", "ENVIRONMENTS", "HARNESSES"} {
		t.Setenv("NEST_"+kind, "")
	}
	for _, tc := range []struct{ source, data, want string }{
		{"hosts.json", "{", "JSON object"},
		{"hosts.json", `{"private-name":{"endpoint":""}}`, "endpoint"},
		{"environments.json", `{"private-name":{"kind":"private-value","env_secret":"private-secret"}}`, "kind"},
		{"harnesses.json", `{"private-name":{"permission_args":"private-value"}}`, "permission_args"},
		{"harnesses.json", `{"private-name":{}}`, "start_cmd"},
		{"NEST_HARNESSES", `{"private-name":{"start_cmd":["private-value"],"blocked_patterns":["(private-pattern"]}}`, "regular expressions"},
		{"NEST_HOSTS", `{"private-name":{"endpoint":123}}`, "field types"},
	} {
		t.Run(tc.source, func(t *testing.T) {
			home := t.TempDir()
			file := filepath.Join(home, tc.source)
			if strings.HasPrefix(tc.source, "NEST_") {
				file = filepath.Join(home, "private-path")
				t.Setenv(tc.source, file)
			}
			if err := os.WriteFile(file, []byte(tc.data), 0600); err != nil {
				t.Fatal(err)
			}
			_, err := New(home, "", "", "", true)
			hint := ConfigHint(err)
			if !strings.Contains(hint, tc.source) || !strings.Contains(hint, tc.want) || strings.Contains(hint, home) || strings.Contains(hint, "private-") {
				t.Fatalf("unexpected hint %q", hint)
			}
		})
	}
}

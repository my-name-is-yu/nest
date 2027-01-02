package rex

import (
	"cmp"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/my-name-is-yu/nest/internal/model"
)

//go:embed defaults.json
var defaults []byte

type Mode struct {
	Start     []string `json:"start_cmd"`
	Resume    []string `json:"resume_cmd,omitempty"`
	Last      []string `json:"resume_last_cmd,omitempty"`
	EnvIDArgs []string `json:"env_id_args,omitempty"`
	Model     []string `json:"model_args,omitempty"`
	Timeout   int      `json:"startup_timeout_ms,omitempty"`
}

// Public views only include explicitly approved fields.
type HarnessView struct {
	Mode
	Name      string          `json:"name"`
	Provider  string          `json:"provider,omitempty"`
	OSC       bool            `json:"osc7501"`
	Delay     int             `json:"startup_delay_ms,omitempty"`
	Cooldown  int             `json:"send_cooldown_ms,omitempty"`
	Working   string          `json:"working_delivery"`
	Submit    string          `json:"submit_key"`
	Interrupt []string        `json:"interrupt_keys"`
	Apps      []string        `json:"app_names,omitempty"`
	EnvKeys   []string        `json:"env_keys,omitempty"`
	Modes     map[string]Mode `json:"env_modes,omitempty"`
}

type Harness struct {
	HarnessView
	PermissionArgs        []string          `json:"permission_args"`
	UntrustedArgs         []string          `json:"untrusted_args"`
	InstructionsArgs      []string          `json:"instructions_args"`
	AllowShared           bool              `json:"allow_shared_cwd_resume_last"`
	Env                   map[string]string `json:"env"`
	EmptyPattern          string            `json:"empty_prompt_pattern"`
	BlockedPatterns       []string          `json:"blocked_patterns"`
	QuotaPatterns         []string          `json:"quota_patterns"`
	empty, blocked, quota *regexp.Regexp
}

type Host struct {
	Name       string   `json:"name"`
	Endpoint   string   `json:"endpoint"`
	NestBin    string   `json:"nest_bin"`
	NestURL    string   `json:"nest_url"`
	DefaultCWD string   `json:"default_cwd"`
	Path       string   `json:"path"`
	Harnesses  []string `json:"harnesses"`
}

type EnvironmentView struct {
	Name          string   `json:"name"`
	Kind          string   `json:"kind"`
	EnvID         string   `json:"env_id,omitempty"`
	Harnesses     []string `json:"harnesses,omitempty"`
	NestURL       string   `json:"nest_url,omitempty"`
	NestBin       string   `json:"nest_bin,omitempty"`
	InterruptWait int      `json:"interrupt_wait_ms,omitempty"`
	Description   string   `json:"description,omitempty"`
	HasEnvSecret  bool     `json:"has_env_secret"`
}

type Environment struct {
	EnvironmentView
	EnvSecret string `json:"env_secret"`
}

func key(s string) string { return strings.ToLower(strings.TrimSpace(s)) }

type configError struct {
	error
	hint string
}

func (e *configError) Unwrap() error { return e.error }

// Only static validation messages are safe to include in a hint.
type configRule string

func (r configRule) Error() string { return string(r) }

func configProblem(kind, hint string, err error) error {
	source := kind + ".json"
	if name := "NEST_" + strings.ToUpper(kind); os.Getenv(name) != "" {
		source = name
	}
	return &configError{err, "Check " + source + ". " + hint}
}

// ConfigHint keeps file paths, entry names and JSON values out of doctor reports.
func ConfigHint(err error) string {
	if e, ok := errors.AsType[*configError](err); ok {
		return e.hint
	}
	return "Cannot load Nest configuration. Check the installed binary"
}

func loadOverrides[T any](home, kind string, vals []T, nameOf func(T) string, patch func(*T, string, json.RawMessage) error) ([]T, error) {
	file := cmp.Or(os.Getenv("NEST_"+strings.ToUpper(kind)), filepath.Join(home, kind+".json"))
	data, err := os.ReadFile(file)
	if os.IsNotExist(err) {
		return vals, nil
	}
	if err != nil {
		return nil, configProblem(kind, "Make sure the file is readable", err)
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil || fields == nil {
		return nil, configProblem(kind, "Use a JSON object with named entries", fmt.Errorf("invalid configuration: %s", file))
	}
	for _, name := range slices.Sorted(maps.Keys(fields)) {
		raw := fields[name]
		name = strings.TrimSpace(name)
		i := slices.IndexFunc(vals, func(v T) bool { return strings.EqualFold(name, nameOf(v)) })
		if i < 0 {
			i = len(vals)
			var v T
			vals = append(vals, v)
		}
		if name == "" || len(raw) == 0 || raw[0] != '{' {
			err = configRule("Each entry must be a JSON object with a nonempty name")
		} else {
			err = patch(&vals[i], name, raw)
		}
		if err != nil {
			hint, ok := err.(configRule)
			if !ok {
				hint = "Check the JSON field types in each entry"
			}
			return nil, configProblem(kind, string(hint), fmt.Errorf("invalid configuration in %s for %q", file, name))
		}
	}
	return vals, nil
}

func patchHarness(h *Harness, name string, data json.RawMessage) error {
	if h.Name == "" {
		h.HarnessView = HarnessView{Mode: Mode{Timeout: 15000}, Delay: 1500, Cooldown: 2500, Submit: "enter", Working: "defer", Interrupt: []string{"escape", "ctrl+c"}}
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(data, &obj); err != nil {
		return err
	}
	for k, v := range obj {
		switch key(k) {
		case "permission_args", "untrusted_args", "instructions_args":
			var args []*string
			if json.Unmarshal(v, &args) != nil || args == nil || slices.Contains(args, nil) {
				return configRule("Use an array of strings for " + key(k))
			}
		case "env_modes":
			h.Modes = nil
		}
	}
	if err := json.Unmarshal(data, h); err != nil {
		return err
	}
	h.Name = key(name)
	h.EnvKeys = slices.Sorted(maps.Keys(h.Env))
	h.EnvIDArgs = nil
	return nil
}

func (h *Harness) validate() error {
	if len(h.Start) == 0 || h.Start[0] == "" {
		return configProblem("harnesses", "Set a nonempty start_cmd for each harness", fmt.Errorf("missing start_cmd for %s", h.Name))
	}
	for _, mode := range h.Modes {
		if len(mode.Start) == 0 || mode.Start[0] == "" {
			return configProblem("harnesses", "Set a nonempty start_cmd for each env_modes entry", fmt.Errorf("missing env_modes start_cmd for %s", h.Name))
		}
	}
	for _, p := range []struct {
		field      **regexp.Regexp
		mode, expr string
	}{{&h.empty, "m", h.EmptyPattern}, {&h.quota, "i", strings.Join(h.QuotaPatterns, "|")}, {&h.blocked, "i", strings.Join(h.BlockedPatterns, "|")}} {
		if p.expr == "" {
			continue
		}
		r, err := regexp.Compile("(?" + p.mode + ")" + p.expr)
		if err != nil {
			return configProblem("harnesses", "Fix invalid regular expressions in the harness patterns", fmt.Errorf("invalid pattern for harness %s", h.Name))
		}
		*p.field = r
	}
	return nil
}

func patchEnvironment(e *Environment, name string, raw json.RawMessage) error {
	if e.Kind == "" {
		var hint struct{ Kind string }
		if err := json.Unmarshal(raw, &hint); err != nil {
			return err
		}
		var builtin struct{ Environments []Environment }
		if err := json.Unmarshal(defaults, &builtin); err != nil {
			return err
		}
		for _, v := range builtin.Environments {
			if v.Kind == "local" || hint.Kind == v.Kind || hint.Kind == "" && strings.HasPrefix(key(name), v.Kind) {
				*e = v
			}
		}
	}
	if err := json.Unmarshal(raw, e); err != nil {
		return err
	}
	if !slices.Contains([]string{"local", "remote", "cloud"}, e.Kind) {
		return configRule("Use local, cloud or remote for kind")
	}
	e.Name = name
	e.HasEnvSecret = strings.TrimSpace(e.EnvSecret) != ""
	return nil
}

func patchHost(h *Host, name string, raw json.RawMessage) error {
	name = key(name)
	if name != "local" {
		h.Endpoint = name
	}
	if err := json.Unmarshal(raw, h); err != nil {
		return err
	}
	h.Name = name
	if (name == "local") != (h.Endpoint == "") {
		return configRule("Leave endpoint empty for local and set it for remote hosts")
	}
	for i, s := range h.Harnesses {
		h.Harnesses[i] = key(s)
	}
	return nil
}

func (h Harness) matches(app string) bool {
	return h.Name == key(app) || slices.ContainsFunc(h.Apps, func(n string) bool { return key(n) == key(app) })
}

func (h Harness) codex() bool {
	return h.matches("codex") || len(h.Start) > 0 && key(filepath.Base(h.Start[0])) == "codex"
}

func (h Harness) supports(e Environment) bool {
	_, ok := h.Modes[e.Kind]
	return e.Kind == "local" || ok
}

func loopback(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" {
		return true
	}
	h := key(u.Hostname())
	ip, _ := netip.ParseAddr(h)
	return h == "localhost" || ip.IsLoopback() || ip.IsUnspecified()
}

func tailnet() string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	data, err := exec.CommandContext(ctx, "tailscale", "ip", "-4").Output()
	if err != nil {
		return ""
	}
	ip, err := netip.ParseAddr(strings.TrimSpace(strings.SplitN(string(data), "\n", 2)[0]))
	if err != nil || !ip.Is4() {
		return ""
	}
	return ip.String()
}

func callback(local, public string, h Host, e Environment, ip func() string) (string, bool, string) {
	clean := func(u string) string { return strings.TrimRight(strings.TrimSpace(u), "/") }
	local, public, remote := clean(local), clean(public), clean(h.NestURL)
	if e.Kind != "local" {
		if u := clean(e.NestURL); u != "" {
			if loopback(u) {
				return u, false, fmt.Sprintf("Environment %q nest_url is loopback and unreachable from %s", e.Name, e.Kind)
			}
			return u, true, ""
		}
		for _, u := range []string{public, remote, local} {
			if !loopback(u) {
				return u, true, ""
			}
		}
		return "", false, fmt.Sprintf("No non-loopback Nest URL configured for %s environment %q (use --public-url or set nest_url in environments.json)", e.Kind, e.Name)
	}
	if remote != "" {
		return remote, true, ""
	}
	if h.Endpoint == "" {
		return local, true, ""
	}
	if public != "" {
		return public, true, ""
	}
	if u, err := url.Parse(local); err == nil && loopback(local) {
		if addr := ip(); addr != "" {
			port := u.Port()
			u.Host = addr
			if port != "" {
				u.Host = net.JoinHostPort(addr, port)
			}
			return u.String(), true, ""
		}
	}
	return local, !loopback(local), ""
}

func (r *Runtime) load() error {
	var conf struct {
		Environments []Environment
		Harnesses    []Harness
	}
	if err := json.Unmarshal(defaults, &conf); err != nil {
		return err
	}
	var err error
	r.harnesses, err = loadOverrides(r.home, "harnesses", conf.Harnesses, func(h Harness) string { return h.Name }, patchHarness)
	if err != nil {
		return fmt.Errorf("Invalid harness configuration: %w", err)
	}
	for i := range r.harnesses {
		if err := r.harnesses[i].validate(); err != nil {
			return err
		}
	}
	r.environments, err = loadOverrides(r.home, "environments", conf.Environments, func(e Environment) string { return e.Name }, patchEnvironment)
	if err != nil {
		return err
	}
	r.hosts, err = loadOverrides(r.home, "hosts", []Host{{Name: "local"}}, func(h Host) string { return h.Name }, patchHost)
	return err
}

func (r *Runtime) Environments() any {
	var views []EnvironmentView
	for _, e := range r.environments {
		views = append(views, e.EnvironmentView)
	}
	return views
}

func (r *Runtime) Harnesses() any {
	var views []HarnessView
	for _, h := range r.harnesses {
		views = append(views, h.HarnessView)
	}
	return views
}

func (r *Runtime) host(name string) Host {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, h := range r.hosts {
		if h.Name == cmp.Or(key(name), "local") {
			return h
		}
	}
	return Host{}
}

func (r *Runtime) environment(name string) Environment {
	name = cmp.Or(strings.TrimSpace(name), "local")
	for _, e := range r.environments {
		if key(e.Name) == key(name) {
			return e
		}
	}
	if base, id, _ := strings.Cut(name, ":"); strings.TrimSpace(id) != "" && (key(base) == "cloud" || key(base) == "remote") {
		e := r.environment(base)
		e.Name = name
		e.EnvID = strings.TrimSpace(id)
		return e
	}
	return Environment{}
}

func (r *Runtime) Resolve(host, env, harness string) (Host, Environment, Harness, error) {
	h, e := r.host(host), r.environment(env)
	if h.Name == "" {
		return h, e, Harness{}, fmt.Errorf("Unknown host %q", host)
	}
	if e.Name == "" {
		return h, e, Harness{}, fmt.Errorf("Unknown environment %q", env)
	}
	names := []string{key(harness)}
	if names[0] == "" {
		names = []string{"codex"}
		names = append(names, e.Harnesses...)
		for _, cfg := range r.harnesses {
			names = append(names, cfg.Name)
		}
	}
	for _, n := range names {
		for _, cfg := range r.harnesses {
			if cfg.Name == key(n) {
				if cfg.supports(e) {
					return h, e, cfg, nil
				}
				if harness != "" {
					return h, e, cfg, fmt.Errorf("Harness %q does not support environment %q", cfg.Name, e.Name)
				}
			}
		}
	}
	return h, e, Harness{}, fmt.Errorf("Unknown harness %q", harness)
}

// CheckCallback resolves the advertised address without priming the
// launcher's cached Tailscale address.
func (r *Runtime) CheckCallback(h Host, e Environment, agent Harness) (string, bool) {
	// launch appends harness variables after the default NEST_URL.
	if override, ok := agent.Env["NEST_URL"]; ok && e.Kind == "local" {
		return strings.TrimRight(override, "/"), true
	}
	base, ok, _ := callback(r.url, r.public, h, e, tailnet)
	return base, ok
}

func (r *Runtime) CLI(s model.Session) (string, string, bool, string) {
	h, e := r.host(s.Host), r.environment(s.Environment)
	bin := r.bin
	if e.Kind != "local" {
		bin = cmp.Or(e.NestBin, "nest")
	} else if h.Endpoint != "" {
		bin = cmp.Or(h.NestBin, "nest")
	}
	u, ok, note := callback(r.url, r.public, h, e, r.tailIP)
	return bin, u, ok, note
}

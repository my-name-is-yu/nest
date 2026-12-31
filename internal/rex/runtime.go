// Package rex runs terminal operations. Only the dispatcher commits session changes.
package rex

import (
	"bufio"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/my-name-is-yu/nest/internal/model"
)

type Hooks struct {
	Sessions func() []model.Session
	Host     func(name string, online bool, reason string)
	Status   func(s model.Session, st Status)
	Resume   func(s model.Session, cmd []string)
	Native   func(s model.Session, id string)
	Attach   func(s model.Session) error
	Ready    func()
	Mapped   func(ctx context.Context, s model.Session) error
}

type Status struct {
	State, BlockedKind, Reason, Outcome string
	ExitCode                            json.RawMessage
}

type Result struct {
	Status
	RexSessionID, RexBlockID, NativeID                     string
	Warnings                                               []string
	Submitted, Deferred, Permanent, Uncertain, PendingInit bool
}

type block struct{ host, sid, bid string }

func ref(s model.Session) block { return block{s.Host, s.RexSessionID, s.RexBlockID} }

type activity struct {
	epoch                 uint64
	observed              Status
	sent, idle, submitted time.Time
	history               *pendingHistory
}

type Runtime struct {
	home, url, public, bin                     string
	enabled                                    bool
	harnesses                                  []Harness
	environments                               []Environment
	hooks                                      Hooks
	ctx                                        context.Context
	tailIP                                     func() string
	exec                                       func(context.Context, []string, string) (string, error)
	submitDelay, verifyDelay, debounce, settle time.Duration
	wg                                         sync.WaitGroup
	mu                                         sync.Mutex
	hosts                                      []Host
	online                                     map[string]bool
	seen                                       map[string]string
	activity                                   map[block]activity
	watching                                   map[block]context.CancelFunc
	locks                                      sync.Map
}

func New(home, url, public, bin string, enabled bool) (*Runtime, error) {
	r := &Runtime{home: home, url: url, public: public, bin: bin, enabled: enabled,
		tailIP: sync.OnceValue(tailnet), exec: execute, submitDelay: 120 * time.Millisecond, verifyDelay: 500 * time.Millisecond, debounce: 8 * time.Second, settle: 3 * time.Second,
		online: map[string]bool{}, seen: map[string]string{}, activity: map[block]activity{}, watching: map[block]context.CancelFunc{}}
	return r, r.load()
}

func wait(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(d):
		return nil
	}
}

func execute(ctx context.Context, args []string, input string) (string, error) {
	cmd := exec.CommandContext(ctx, "rex", args...)
	cmd.Stdin = strings.NewReader(input)
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		if msg := strings.TrimSpace(cmp.Or(string(exit.Stderr), string(out))); msg != "" {
			return "", errors.New(msg)
		}
	}
	return string(out), err
}

var missing = regexp.MustCompile(`(?i)^(?:error: )?(?:block|session)(?: target)? "[^"\n]+" not found(?:$|: session scope: session "[^"\n]+" not found$)`)
var disconnected = regexp.MustCompile(`(?i)connection refused|connection reset|context deadline exceeded|timed out|etimedout|unreachable|broken pipe|no route to host|dial |eof`)

func absent(err error) bool { return err != nil && missing.MatchString(strings.TrimSpace(err.Error())) }

var privateTransportError = errors.New("Rex transport failure (private details omitted)")

func transport(err error) bool {
	return err != nil && (errors.Is(err, privateTransportError) || disconnected.MatchString(err.Error()))
}

func privateText(text string) bool {
	return strings.Contains(text, "nest_claim_") || strings.Contains(text, "[nest session]") ||
		strings.Contains(text, "Entry context:") || strings.Contains(text, "NEST_TOKEN=")
}

// A Rex error can echo the launch environment or the submitted prompt.
// Preserve uncertain-delivery handling even when hiding the message.
func diagnosticError(err error, args []string, input string) error {
	if err == nil {
		return nil
	}
	msg := err.Error()
	private := privateText(msg) || input != "" && strings.Contains(msg, input)
	for _, arg := range args {
		if token, ok := strings.CutPrefix(arg, "NEST_TOKEN="); ok && token != "" && strings.Contains(msg, token) {
			private = true
		}
	}
	if !private {
		return err
	}
	if transport(err) {
		return privateTransportError
	}
	return errors.New("Rex request failed (private details omitted)")
}

func (r *Runtime) run(ctx context.Context, name string, d time.Duration, input string, args ...string) (string, error) {
	h := r.host(name)
	if !r.enabled {
		return "", errors.New("Rex disabled")
	}
	if h.Name == "" {
		return "", fmt.Errorf("Host %q is not registered (refusing fallback to local)", name)
	}
	if h.Endpoint != "" {
		args = append([]string{"-S", h.Endpoint}, args...)
	}
	ctx, cancel := context.WithTimeout(ctx, d)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	out, err := r.exec(ctx, args, input)
	err = diagnosticError(err, args, input)
	if transport(err) && h.Endpoint != "" {
		r.mark(h.Name, false, err.Error())
	}
	return out, err
}

func (r *Runtime) call(ctx context.Context, name string, args ...string) (string, error) {
	return r.run(ctx, name, 5*time.Second, "", args...)
}

func (r *Runtime) Available() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, v := range r.online {
		if v {
			return true
		}
	}
	return false
}

func (r *Runtime) isOnline(name string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.online[name]
}

func (r *Runtime) mark(name string, ok bool, reason string) bool {
	r.mu.Lock()
	old, known := r.online[name]
	r.online[name] = ok
	if ok {
		r.seen[name] = stamp(time.Now())
	}
	r.mu.Unlock()
	if r.hooks.Host != nil && (!known || old != ok || ok) {
		r.hooks.Host(name, ok, reason)
	}
	return known && ok && !old
}

func (r *Runtime) hostList() []Host { r.mu.Lock(); defer r.mu.Unlock(); return slices.Clone(r.hosts) }

func (r *Runtime) probe(ctx context.Context, name string) string {
	out, err := r.run(ctx, name, 4*time.Second, "", "whoami", "--json")
	if err != nil || out == "" {
		if ctx.Err() == nil {
			r.mark(name, false, fmt.Sprint(err))
		}
		return ""
	}
	var resp struct {
		Version string `json:"rex_version"`
	}
	json.Unmarshal([]byte(out), &resp)
	if r.mark(name, true, "") {
		r.reconcile(ctx, name)
	}
	return resp.Version
}

func (r *Runtime) reconcile(ctx context.Context, name string) {
	for _, s := range r.hooks.Sessions() {
		if s.Host == name && s.RexSessionID != "" && s.State != "retired" && s.State != "stopped" {
			r.watch(name, s.RexSessionID)
			r.syncBlock(ctx, s)
		}
	}
	r.hooks.Ready()
}

func list[T any](out string, k string) ([]T, error) {
	var items []T
	if err := json.Unmarshal([]byte(out), &items); err == nil {
		return items, nil
	}
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal([]byte(out), &envelope); err != nil {
		return nil, err
	}
	raw, ok := envelope[k]
	if !ok {
		raw = envelope["items"]
	}
	err := json.Unmarshal(raw, &items)
	return items, err
}

func (r *Runtime) discover(ctx context.Context) {
	out, err := r.call(ctx, "local", "hosts", "list", "--json")
	if err != nil {
		return
	}
	type entry struct {
		Label, Name, Endpoint string
		Endpoints             []string
	}
	hosts, err := list[entry](out, "hosts")
	if err != nil {
		return
	}
	for _, v := range hosts {
		label := strings.TrimSpace(cmp.Or(v.Label, v.Name))
		name := key(label)
		if name == "" || name == "local" {
			continue
		}
		if len(v.Endpoints) > 0 {
			v.Endpoint = cmp.Or(v.Endpoint, v.Endpoints[0])
		}
		r.mu.Lock()
		if !slices.ContainsFunc(r.hosts, func(h Host) bool { return h.Name == name }) {
			r.hosts = append(r.hosts, Host{Name: name, Endpoint: cmp.Or(v.Endpoint, label)})
		}
		r.mu.Unlock()
	}
}

func (r *Runtime) Start(ctx context.Context, hooks Hooks) {
	r.ctx, r.hooks = ctx, hooks
	if !r.enabled {
		return
	}
	r.discover(ctx)
	for _, h := range r.hostList() {
		r.probe(ctx, h.Name)
		r.watch(h.Name, "")
		if r.isOnline(h.Name) {
			r.reconcile(ctx, h.Name)
		}
	}
}

func (r *Runtime) Wait() { r.wg.Wait() }

func (r *Runtime) watch(host, sid string) {
	if r.ctx == nil || r.ctx.Err() != nil {
		return
	}
	k := block{host, sid, ""}
	r.mu.Lock()
	if r.watching[k] != nil {
		r.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(r.ctx)
	r.watching[k] = cancel
	r.mu.Unlock()
	r.wg.Go(func() {
		defer cancel()
		defer func() { r.mu.Lock(); delete(r.watching, k); r.mu.Unlock() }()
		delay := 3 * time.Second
		for ctx.Err() == nil {
			if !r.isOnline(host) {
				if wait(ctx, delay) != nil {
					return
				}
				delay = min(delay*2, 30*time.Second)
				r.probe(ctx, host)
				continue
			}
			if sid != "" && !slices.ContainsFunc(r.hooks.Sessions(), func(s model.Session) bool {
				return s.Host == host && s.RexSessionID == sid && s.State != "retired" && s.State != "stopped"
			}) {
				return
			}
			args := []string{"events"}
			if h := r.host(host); h.Endpoint != "" {
				args = append([]string{"-S", h.Endpoint}, args...)
			}
			if sid != "" {
				args = append(args, "-s", sid)
			}
			cmd := exec.CommandContext(ctx, "rex", append(args, "--json")...)
			pipe, err := cmd.StdoutPipe()
			if err == nil && cmd.Start() == nil {
				stop := context.AfterFunc(ctx, func() { pipe.Close() })
				scanner := bufio.NewScanner(pipe)
				scanner.Buffer(nil, 4<<20)
				for scanner.Scan() {
					r.event(ctx, k, scanner.Bytes())
				}
				stop()
				pipe.Close()
				if scanner.Err() != nil {
					cmd.Process.Kill()
				}
				cmd.Wait()
			}
			delay = 3 * time.Second
			if wait(ctx, delay) != nil {
				return
			}
			r.probe(ctx, host)
			if sid != "" && r.isOnline(host) {
				r.reconcile(ctx, host)
			}
		}
	})
}

func null(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func stamp(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

func (r *Runtime) Hosts(ctx context.Context) any {
	if r.enabled {
		r.discover(ctx)
	}
	var rows []map[string]any
	for _, h := range r.hostList() {
		version := ""
		if r.enabled {
			version = r.probe(ctx, h.Name)
			r.watch(h.Name, "")
		}
		counts := map[string]int{"idle": 0, "working": 0, "blocked": 0, "unknown": 0, "stopped": 0}
		for _, s := range r.hooks.Sessions() {
			if s.Host == h.Name && s.State != "retired" {
				counts[s.State]++
			}
		}
		hs := h.Harnesses
		if len(hs) == 0 {
			for _, a := range r.harnesses {
				hs = append(hs, a.Name)
			}
		}
		r.mu.Lock()
		seen := r.seen[h.Name]
		r.mu.Unlock()
		data := map[string]any{"name": h.Name, "endpoint": null(h.Endpoint), "rex_version": null(version), "status": "online", "session_counts": counts, "harnesses": hs, "last_seen_at": null(seen)}
		if !r.isOnline(h.Name) {
			data["status"] = "offline"
			data["error"] = "Rex offline"
			if !r.enabled {
				data["error"] = "Rex disabled"
			}
		}
		rows = append(rows, data)
	}
	return rows
}

// CheckHost bypasses probe's state transitions. A diagnostic must not start
// a Rex server, mark hosts offline or resume work after a reconnection.
func (r *Runtime) CheckHost(ctx context.Context, name string) (string, error) {
	if !r.enabled {
		return "", errors.New("Rex disabled. Restart the daemon without --no-rex or NEST_NO_REX=1")
	}
	host := r.host(name)
	if host.Name == "" {
		return "", errors.New("Unknown Rex host")
	}
	args := []string{"whoami", "--json", "--autostart=false"}
	if host.Endpoint != "" {
		args = append([]string{"-S", host.Endpoint}, args...)
	}
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	out, err := r.exec(ctx, args, "")
	var resp struct {
		Version string `json:"rex_version"`
	}
	switch {
	case errors.Is(err, exec.ErrNotFound):
		return "", errors.New("Install rex on the daemon PATH")
	case err != nil:
		return "", errors.New("Rex did not respond. Check rex whoami on the selected host")
	case json.Unmarshal([]byte(out), &resp) != nil || strings.TrimSpace(resp.Version) == "":
		return "", errors.New("Unexpected response from rex whoami --json")
	case !rexVersion.MatchString(resp.Version):
		return "Rex responded", nil
	}
	return "Rex " + resp.Version, nil
}

var rexVersion = regexp.MustCompile(`^v?[0-9]+\.[0-9]+\.[0-9]+([-+][a-zA-Z0-9.+-]{1,40})?$`)

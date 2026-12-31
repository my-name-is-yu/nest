package core

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/my-name-is-yu/nest/internal/dist"
	"github.com/my-name-is-yu/nest/internal/rex"
)

type Check struct {
	ID      string `json:"id"`
	Status  string `json:"status"`
	Message string `json:"message"`
}

// Requests to advertised addresses must never carry operator credentials.
// Report the route and status only. The URL and response can contain secrets.
func probeGET(ctx context.Context, endpoint, route string, limit int64) ([]byte, error) {
	client := http.Client{
		Timeout:       3 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, errors.New("invalid URL")
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("cannot reach %s", route)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s returned HTTP %d", route, res.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil || int64(len(body)) > limit {
		return nil, fmt.Errorf("invalid response from %s", route)
	}
	return body, nil
}

func ProbeHealth(ctx context.Context, base string) error {
	if !dist.ValidBase(base) {
		return errors.New("invalid URL")
	}
	body, err := probeGET(ctx, base+"/api/health", "/api/health", 4096)
	if err != nil {
		return err
	}
	var health struct {
		OK      bool
		Version string
		Rex     *bool
	}
	if json.Unmarshal(body, &health) != nil || !health.OK || health.Version == "" || health.Rex == nil {
		return errors.New("unexpected response from /api/health")
	}
	return nil
}

func directoryCheck(id, path string) Check {
	dir := filepath.Clean(path)
	for {
		info, err := os.Stat(dir)
		if os.IsNotExist(err) && filepath.Dir(dir) != dir {
			dir = filepath.Dir(dir)
			continue
		}
		// Test write and search access without creating a temporary file.
		if err != nil || !info.IsDir() || syscall.Access(dir, 3) != nil {
			return Check{id, "fail", "Directory unavailable. Check NEST_HOME and directory permissions"}
		}
		if dir != filepath.Clean(path) {
			return Check{id, "pass", "Parent directory is writable"}
		}
		if info.Mode().Perm()&0077 != 0 {
			return Check{id, "warn", "Directory accessible to other users. Use a private NEST_HOME"}
		}
		return Check{id, "pass", "Private directory is writable"}
	}
}

func executableCheck(host rex.Host, env rex.Environment, h rex.Harness) Check {
	if host.Endpoint != "" {
		return Check{"cli", "unknown", "Check the harness and Nest executables on the remote Rex host"}
	}
	cmd := h.Start[0]
	if env.Kind != "local" {
		cmd = h.Modes[env.Kind].Start[0]
	}
	if strings.Contains(cmd, "{{") || strings.Contains(cmd, "/") && !filepath.IsAbs(cmd) {
		return Check{"cli", "unknown", "Executable depends on the session workspace"}
	}
	// Local launches prepend the daemon binary's directory to PATH.
	_, err := exec.LookPath(cmd)
	if err != nil && !filepath.IsAbs(cmd) {
		if bin, e := os.Executable(); e == nil {
			_, err = exec.LookPath(filepath.Join(filepath.Dir(bin), cmd))
		}
	}
	if err != nil {
		return Check{"cli", "fail", "Cannot find the harness executable. Check start_cmd and the daemon PATH"}
	}
	return Check{"cli", "pass", "Harness executable found"}
}

func callbackChecks(ctx context.Context, r *rex.Runtime, host rex.Host, env rex.Environment, agent rex.Harness) []Check {
	base, ok := r.CheckCallback(host, env, agent)
	local := env.Kind == "local" && host.Endpoint == ""
	if !ok || !dist.ValidBase(base) {
		hint := "Configure a reachable --public-url or nest_url for this target"
		if local {
			hint = "Check the local NEST_URL and nest_url settings"
		}
		return []Check{
			{"callback_url", "fail", hint},
			{"callback_http", "unknown", "No valid callback URL to test"},
		}
	}
	checks := []Check{{"callback_url", "pass", "Callback URL configured"}}
	if local {
		if err := ProbeHealth(ctx, base); err != nil {
			return append(checks, Check{"callback_http", "fail", err.Error() + ". Check the agent NEST_URL and local nest_url in hosts.json"})
		}
		return append(checks, Check{"callback_http", "pass", "Nest responded at the local agent URL"})
	}
	if env.Kind == "local" {
		return append(checks, Check{"callback_http", "unknown", "Verify the callback from the remote Rex host"})
	}
	// Fetch the exact script advertised to the VM, without executing it or
	// issuing a claim. An unrelated proxy route can still return HTTP 200.
	body, err := probeGET(ctx, dist.BootstrapURL(base), "/cli/bootstrap", 64<<10)
	if err != nil {
		return append(checks, Check{"callback_http", "fail", err.Error() + ". Check the proxy and path prefix"})
	}
	want, err := dist.Bootstrap(base)
	if err != nil {
		return append(checks, Check{"callback_http", "fail", err.Error()})
	}
	if string(body) != want {
		return append(checks, Check{"callback_http", "fail", "Unexpected /cli/bootstrap script. Check the proxy destination and daemon build"})
	}
	return append(checks, Check{"callback_http", "pass", "Fetched the expected bootstrap script from the daemon host"})
}

func CheckHome(home string) Check {
	return directoryCheck("home", home)
}

// Diagnose uses the same in-memory host, environment and harness selection as
// spawn. It never calls Start, spawns a session or exchanges a claim.
func Diagnose(ctx context.Context, r *rex.Runtime, home, host, env, harness string) []Check {
	checks := []Check{CheckHome(home)}
	h, e, agent, err := r.Resolve(host, env, harness)
	if err != nil {
		return append(checks, Check{"target", "fail", err.Error()})
	}
	checks = append(checks, Check{"target", "pass", fmt.Sprintf("host=%q env=%q harness=%q", h.Name, e.Name, agent.Name)})
	if message, err := r.CheckHost(ctx, h.Name); err != nil {
		checks = append(checks, Check{"rex", "fail", err.Error()})
	} else {
		checks = append(checks, Check{"rex", "pass", message})
	}
	checks = append(checks, executableCheck(h, e, agent))
	if h.Endpoint == "" && e.Kind == "local" {
		checks = append(checks, directoryCheck("workspace", filepath.Join(home, "workspaces")))
	}
	n, total := dist.ClientCount()
	clients := Check{"clients", "pass", fmt.Sprintf("%d/%d embedded clients", n, total)}
	if n < total {
		clients.Status = "warn"
		if e.Kind != "local" && n == 0 {
			clients.Status = "fail"
		}
		clients.Message += ". Run make build to include all targets"
	}
	checks = append(checks, clients)
	return append(checks, callbackChecks(ctx, r, h, e, agent)...)
}

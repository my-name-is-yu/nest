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

// ProbeHealth sends no credentials, even through a reverse proxy. Keep the
// URL and any error body out of reports that operators might share.
func ProbeHealth(ctx context.Context, base string) error {
	if !dist.ValidBase(base) {
		return errors.New("invalid URL")
	}
	client := http.Client{
		Timeout:       3 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/health", nil)
	if err != nil {
		return errors.New("invalid health URL")
	}
	res, err := client.Do(req)
	if err != nil {
		return errors.New("cannot reach /api/health")
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("/api/health returned HTTP %d", res.StatusCode)
	}
	var health struct {
		OK      bool
		Version string
		Rex     *bool
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 4096))
	if err != nil || json.Unmarshal(body, &health) != nil || !health.OK || health.Version == "" || health.Rex == nil {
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

func callbackChecks(ctx context.Context, r *rex.Runtime, host rex.Host, env rex.Environment) []Check {
	base, ok := r.CheckCallback(host, env)
	if !ok || !dist.ValidBase(base) {
		return []Check{
			{"callback_url", "fail", "Configure a reachable --public-url or nest_url for this target"},
			{"callback_http", "unknown", "No valid callback URL to test"},
		}
	}
	checks := []Check{{"callback_url", "pass", "Callback URL configured"}}
	if env.Kind == "local" {
		return append(checks, Check{"callback_http", "unknown", "Verify the callback from the remote Rex host"})
	}
	if err := ProbeHealth(ctx, base); err != nil {
		return append(checks, Check{"callback_http", "fail", err.Error() + ". Check the proxy and path prefix"})
	}
	return append(checks, Check{"callback_http", "pass", "Nest health endpoint responded from the daemon host"})
}

// Diagnose uses the same in-memory host, environment and harness selection as
// spawn. It never calls Start, spawns a session or exchanges a claim.
func Diagnose(ctx context.Context, r *rex.Runtime, home, host, env, harness string) []Check {
	checks := []Check{directoryCheck("home", home)}
	if r == nil {
		return append(checks, Check{"target", "fail", "Cannot load Nest configuration. Check hosts, harnesses and environments"})
	}
	h, e, agent, err := r.Resolve(host, env, harness)
	if err != nil {
		return append(checks, Check{"target", "fail", err.Error()})
	}
	checks = append(checks, Check{"target", "pass", fmt.Sprintf("host=%q env=%q harness=%q", h.Name, e.Name, agent.Name)})
	if message, err := r.CheckHost(ctx, h); err != nil {
		checks = append(checks, Check{"rex", "fail", err.Error()})
	} else {
		checks = append(checks, Check{"rex", "pass", message})
	}
	checks = append(checks, executableCheck(h, e, agent), Check{"provider_auth", "unknown", "Verify provider sign-in on the harness host"})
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
	if h.Endpoint != "" || e.Kind != "local" {
		checks = append(checks, callbackChecks(ctx, r, h, e)...)
	}
	if e.Kind != "local" {
		checks = append(checks, Check{"bootstrap", "unknown", "VM claim, client download and init require a real session"})
	}
	return checks
}

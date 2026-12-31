package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/my-name-is-yu/nest/internal/cli"
	"github.com/my-name-is-yu/nest/internal/core"
	"github.com/my-name-is-yu/nest/internal/credentials"
	"github.com/my-name-is-yu/nest/internal/rex"
)

func doctor(f cli.Flags, args []string) error {
	opts, _, err := cli.Parse(args, "host env harness", 0, 0)
	if err != nil {
		return err
	}
	query := url.Values{}
	for key, v := range opts {
		if strings.TrimSpace(v.(string)) == "" {
			return fmt.Errorf("--%s requires a value", key)
		}
		query.Set(key, v.(string))
	}
	checks := diagnose(f, query)
	ok := true
	for _, check := range checks {
		if check.Status == "fail" {
			ok = false
		}
		if !f.JSON {
			fmt.Printf("%-7s  %-14s  %s\n", strings.ToUpper(check.Status), check.ID, check.Message)
		}
	}
	if f.JSON {
		if err := json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": ok, "checks": checks}); err != nil {
			return err
		}
	}
	if !ok {
		return cli.ErrReported
	}
	return nil
}

func diagnose(f cli.Flags, query url.Values) []core.Check {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	port := ""
	local := false
	if u, err := url.Parse(f.URL); err == nil {
		local = strings.EqualFold(u.Hostname(), "localhost") || net.ParseIP(u.Hostname()).IsLoopback()
		if u.Port() != "" {
			port = " on port " + u.Port()
		}
	}
	if err := core.ProbeHealth(ctx, f.URL); err != nil {
		checks := []core.Check{{ID: "daemon", Status: "fail", Message: err.Error() + port + ". Check NEST_URL and nest daemon status"}}
		if !local {
			return checks
		}
		checks[0].Message += ". Checking local settings offline"
		return append(checks, offlineChecks(ctx, f, query)...)
	}
	checks := []core.Check{{ID: "daemon", Status: "pass", Message: "Nest is responding" + port}}
	if f.Token == "" {
		f.Token, _ = credentials.Load(f.Home, f.Session)
	}
	if f.Token == "" {
		return append(checks, core.Check{ID: "admin", Status: "fail", Message: "No operator token. Check NEST_HOME and NEST_ADMIN_TOKEN"})
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.URL+"/api/doctor?"+query.Encode(), nil)
	if err != nil {
		return append(checks, core.Check{ID: "admin", Status: "fail", Message: "Invalid daemon URL"})
	}
	req.Header.Set("Authorization", "Bearer "+f.Token)
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		return append(checks, core.Check{ID: "admin", Status: "fail", Message: "Cannot reach the operator API"})
	}
	defer res.Body.Close()
	if res.StatusCode == 401 || res.StatusCode == 403 {
		return append(checks, core.Check{ID: "admin", Status: "fail", Message: "Operator token rejected. Check NEST_HOME and token settings"})
	}
	var report struct{ Checks []core.Check }
	body, err := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	if res.StatusCode != 200 || err != nil || json.Unmarshal(body, &report) != nil || !validChecks(report.Checks) {
		return append(checks, core.Check{ID: "doctor", Status: "fail", Message: fmt.Sprintf("Unexpected /api/doctor response (HTTP %d). Check the proxy and daemon version", res.StatusCode)})
	}
	checks = append(checks, core.Check{ID: "admin", Status: "pass", Message: "Operator token accepted"})
	return append(checks, report.Checks...)
}

func validChecks(checks []core.Check) bool {
	target := false
	for _, c := range checks {
		if c.ID == "" || c.Message == "" || !slices.Contains([]string{"pass", "fail", "warn", "unknown"}, c.Status) || strings.ContainsAny(c.ID+c.Message, "\r\n\x1b") {
			return false
		}
		target = target || c.ID == "target"
	}
	return target
}

func offlineChecks(ctx context.Context, f cli.Flags, query url.Values) []core.Check {
	db := core.Check{ID: "database", Status: "pass", Message: "Database is compatible or new"}
	switch err := core.CheckStore(f.Home, os.Getenv("NEST_DB")); {
	case errors.Is(err, core.ErrStorePath):
		db.Status, db.Message = "fail", "Check NEST_DB and permissions. Create its parent directory or use the default path under NEST_HOME"
	case errors.Is(err, core.ErrStoreBusy):
		db.Status, db.Message = "unknown", "SQLite journal present. Check after a clean daemon shutdown"
	case err != nil:
		db.Status, db.Message = "fail", `Unreadable or incompatible database. Check NEST_DB or try export NEST_HOME="$(mktemp -d)"`
	}
	bin, _ := os.Executable()
	rt, err := rex.New(f.Home, f.URL, os.Getenv("NEST_PUBLIC_URL"), bin, os.Getenv("NEST_NO_REX") != "1")
	if err != nil {
		return []core.Check{db, core.CheckHome(f.Home), {ID: "target", Status: "fail", Message: rex.ConfigHint(err)}}
	}
	return append([]core.Check{db}, core.Diagnose(ctx, rt, f.Home, query.Get("host"), query.Get("env"), query.Get("harness"))...)
}

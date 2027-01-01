//go:build release

package main

import (
	"database/sql"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/my-name-is-yu/nest/internal/dist"
	"github.com/my-name-is-yu/nest/internal/workspace"
	_ "modernc.org/sqlite"
)

func TestNativeBootstrap(t *testing.T) {
	f := prepare(t)
	f.base = f.start("daemon").URL
	f.run("group", "set", "g", "--brief", "remote")
	f.peer("cloud")
	// Mint a test claim without starting a real remote environment.
	db, err := sql.Open("sqlite", filepath.Join(f.home, "nest.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	const claim = "nest_claim_1234567"
	const secret = "private"
	hash := func(s string) string { return workspace.SHA256([]byte(s)) }
	now := time.Now().UTC()
	_, err = db.Exec("insert into session_claims(code_hash,session_id,env_secret_hash,expires_at,created_at) values(?,?,?,?,?)", hash(claim), "cloud", hash(secret), now.Add(time.Hour).Format(time.RFC3339Nano), now.Format(time.RFC3339Nano))
	if err != nil {
		t.Fatal(err)
	}
	base, err := url.Parse(f.base)
	if err != nil {
		t.Fatal(err)
	}
	proxy := httptest.NewServer(http.StripPrefix("/prefix", httputil.NewSingleHostReverseProxy(base)))
	defer proxy.Close()
	f.base = proxy.URL + "/prefix///"
	download := fmt.Sprintf("%s/cli/nest/%s/%s", strings.TrimRight(f.base, "/"), runtime.GOOS, runtime.GOARCH)
	req, err := http.NewRequest("GET", download, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+claim)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 401 {
		t.Fatalf("unclaimed download: %d", res.StatusCode)
	}
	script, err := dist.Bootstrap(proxy.URL + "/prefix")
	if err != nil {
		t.Fatal(err)
	}
	noArgs := exec.Command("sh", "-s")
	noArgs.Stdin = strings.NewReader(script)
	if out, err := noArgs.CombinedOutput(); err == nil || !strings.Contains(string(out), "Usage:") {
		t.Fatalf("missing claim: %s %v", out, err)
	}
	mustWrite(t, filepath.Join(f.home, "input"), "occupied")
	bootstrap := func(secret string, ok bool) {
		t.Helper()
		c := f.cmd("bootstrap", claim)
		// Remote shells may have no HOME or local Nest installation.
		c.Env = []string{"PATH=/usr/bin:/bin", "NEST_URL=" + f.base, "NEST_ENV_SECRET=" + secret, "NEST_BOOTSTRAP_DIR=" + f.home}
		out, err := c.CombinedOutput()
		if ok && !strings.Contains(string(out), "$NEST_INPUT_DIR=") {
			t.Fatalf("missing input warning: %s", out)
		}
		if (err == nil) != ok {
			t.Fatalf("bootstrap: %s %v", out, err)
		}
	}
	bootstrap("wrong", false)
	started := time.Now()
	bootstrap(secret, true)
	t.Logf("local reverse-proxy bootstrap including download and init took %s", time.Since(started))
	bootstrap(secret, false)
	root := filepath.Join(f.home, "nest-ws-cloud")
	checkMode(t, filepath.Join(root, "client"), 0700)
	checkMode(t, filepath.Join(f.home, ".nest-session-cloud.token"), 0600)
	requireFile(t, filepath.Join(f.home, "input"), "occupied")
	{
		const name = "work"
		link, err := os.Readlink(filepath.Join(f.home, name))
		if err != nil || link != filepath.Join(root, name) {
			t.Fatalf("%s link: %s %v", name, link, err)
		}
	}
	run := func(args ...string) string {
		t.Helper()
		c := exec.Command(filepath.Join(f.home, "nest"), args...)
		c.Dir = f.home
		c.Env = []string{"PATH=/usr/bin:/bin"}
		out, err := c.CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %s %v", args, out, err)
		}
		return string(out)
	}
	if out := run("help"); strings.Contains(out, "spawn") || strings.Contains(out, "daemon") || !strings.Contains(out, "show T") {
		t.Fatal(out)
	}
	if out := run("help", "admin"); !strings.Contains(out, "spawn") || strings.Contains(out, "daemon") {
		t.Fatal(out)
	}
	run("init")
	mustWrite(t, filepath.Join(root, "work", "result"), "one")
	run("emit")
	run("pull", "t1")
	requireFile(t, filepath.Join(root, "work", ".nest", "traces", "t1", "result"), "one")
	mustWrite(t, filepath.Join(root, "work", "result"), "two")
	if out := run("diff"); !strings.Contains(out, "+two") {
		t.Fatalf("private diff %s", out)
	}
	f.run("harvest", "g", "out")
	requireFile(t, filepath.Join(f.home, "out", "latest", "cloud", "result"), "one")
}

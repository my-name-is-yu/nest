package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestLocalSnapshotReview(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("unexpected transfer during review: %s", r.URL.Path)
		http.Error(w, "unexpected request", 500)
	}))
	defer server.Close()
	f := prepare(t)
	f.base = server.URL
	input, work := t.TempDir(), t.TempDir()
	mustWrite(t, filepath.Join(input, "data"), "input")
	mustWrite(t, filepath.Join(work, "result"), "result")
	mustWrite(t, filepath.Join(work, ".gitignore"), ".env\n")
	mustWrite(t, filepath.Join(work, ".env"), "faketoken")
	mustWrite(t, filepath.Join(work, "oversize"), strings.Repeat("x", 40))
	if err := os.Mkdir(filepath.Join(work, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".env", filepath.Join(work, "link")); err != nil {
		t.Fatal(err)
	}
	for _, cmd := range [][]string{{"emit"}, {"group", "seed", "g", "--input", input, "--work", work}} {
		c := f.cmd(append(cmd, "--dry-run", "--json")...)
		c.Env = []string{"NEST_URL=" + server.URL, "NEST_WORK_DIR=" + work, "NEST_MAX_FILE_BYTES=30"}
		out, err := c.CombinedOutput()
		var review struct {
			Ready                        bool
			Included, Sensitive, Blocked []string
			Excluded                     []struct{ Path, Reason string }
		}
		if err != nil || json.Unmarshal(out, &review) != nil || review.Ready || strings.Contains(string(out), "faketoken") {
			t.Fatalf("%s %v", out, err)
		}
		prefix := ""
		if cmd[0] == "group" {
			prefix = "work/"
			if !slices.Contains(review.Included, "input/data") {
				t.Fatal(review)
			}
		}
		if !slices.Contains(review.Included, prefix+"result") || !slices.Equal(review.Blocked, []string{prefix + ".env"}) ||
			!slices.Equal(review.Sensitive, review.Blocked) || slices.Contains(review.Included, prefix+".env") {
			t.Fatal(review)
		}
		excluded := map[string]string{}
		for _, item := range review.Excluded {
			excluded[item.Path] = item.Reason
		}
		if excluded[prefix+".git"] != "ignored" || excluded[prefix+"link"] != "symlink" || excluded[prefix+"oversize"] != "exceeds_max_file_bytes" {
			t.Fatal(review)
		}
		approved := append(slices.Clone(cmd), "--dry-run", "--allow-sensitive", prefix+".env", "--json")
		c = f.cmd(approved...)
		c.Env = append(c.Env, "NEST_WORK_DIR="+work, "NEST_MAX_FILE_BYTES=30")
		out, err = c.CombinedOutput()
		if err != nil || json.Unmarshal(out, &review) != nil || review.Ready != (cmd[0] == "emit") || len(review.Blocked) != 0 ||
			!slices.Contains(review.Included, prefix+".env") {
			t.Fatalf("seed must reject oversize while emit can skip it: %s %v", out, err)
		}
		c = f.cmd(cmd...)
		c.Env = append(c.Env, "NEST_WORK_DIR="+work)
		if out, err := c.CombinedOutput(); err == nil || !strings.Contains(string(out), prefix+".env") || strings.Contains(string(out), "faketoken") {
			t.Fatalf("expected local rejection: %s %v", out, err)
		}
	}
	if _, err := os.Lstat(filepath.Join(work, ".nest")); !os.IsNotExist(err) {
		t.Fatalf("review modified workspace: %v", err)
	}
}

func TestExplicitSnapshotApprovals(t *testing.T) {
	f := prepare(t)
	f.base = f.start("daemon").URL
	input, work := t.TempDir(), t.TempDir()
	mustWrite(t, filepath.Join(input, ".env"), "fake-input")
	mustWrite(t, filepath.Join(work, ".env"), "fake-work")
	seed := []string{"group", "seed", "g", "--input", input, "--work", work, "--allow-sensitive", "input/.env"}
	if out := f.fail(seed...); !strings.Contains(out, "work/.env") {
		t.Fatal(out)
	}
	f.run(append(seed, "--allow-sensitive=work/.env")...)
	f.peer("alice")
	mustWrite(t, filepath.Join(work, ".env"), "edited-work")
	mustWrite(t, filepath.Join(work, "unusual"), "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture")
	run := func(ok bool, args ...string) string {
		t.Helper()
		c := f.cmd(append([]string{"--as", "alice"}, args...)...)
		c.Env = append(c.Env, "NEST_WORK_DIR="+work)
		out, err := c.CombinedOutput()
		if (err == nil) != ok {
			t.Fatalf("%v %s %v", args, out, err)
		}
		return string(out)
	}
	run(false, "emit", "--allow-sensitive", "*")
	if out := run(false, "emit", "--allow-sensitive", ".env"); !strings.Contains(out, "unusual") {
		t.Fatal(out)
	}
	run(true, "diff", "work", "--stat")
	run(true, "emit", "--allow-sensitive", ".env", "--allow-sensitive", "unusual")
	f.run("harvest", "g", "out")
	requireFile(t, filepath.Join(f.home, "out", "latest", "alice", ".env"), "edited-work")
}

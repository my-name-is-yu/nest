package credentials

import (
	"os"
	"path/filepath"
	"testing"
)

func TestScopeAndPriority(t *testing.T) {
	home := t.TempDir()
	for _, k := range []string{"NEST_TOKEN", "NEST_SESSION_TOKEN", "NEST_ADMIN_TOKEN", "NEST_TOKEN_FILE"} {
		t.Setenv(k, "")
	}
	admin, err := Ensure(home, false)
	if err != nil || len(admin) != 48 {
		t.Fatal(err)
	}
	check := func(id, expected string) {
		t.Helper()
		got, err := Load(home, id)
		if err != nil || got != expected {
			t.Fatalf("unexpected credential for %q (%v)", id, err)
		}
	}
	check("", admin)
	check("nobody", "")
	if err := Save(home, "../other", "x"); err == nil {
		t.Fatal("accepted invalid ID")
	}
	if err := Save(home, "alice", "a"); err != nil {
		t.Fatal(err)
	}
	check("alice", "a")
	path := filepath.Join(home, "tokens", "alice.token")
	if st, err := os.Stat(path); err != nil || st.Mode().Perm() != 0600 {
		t.Fatal(st, err)
	}
	t.Setenv("NEST_TOKEN_FILE", path)
	check("", "a")
	t.Setenv("NEST_SESSION_TOKEN", "b")
	check("", "b")
	t.Setenv("NEST_TOKEN", "c")
	check("alice", "c")
}

package core

import (
	"bytes"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestStoreRefusesUnknownDatabaseWithoutMutation(t *testing.T) {
	for _, schema := range []string{
		"CREATE TABLE sessions(id INTEGER)",
		"CREATE TABLE groups(id TEXT); PRAGMA application_id=0x4e455354; PRAGMA user_version=2",
		"CREATE TABLE groups(id TEXT); PRAGMA application_id=0x4e455354; PRAGMA user_version=3",
		"CREATE TABLE groups(id TEXT); PRAGMA application_id=0x4e455354; PRAGMA user_version=4",
		"CREATE TABLE traces(id INTEGER)",
		"CREATE TABLE other(id INTEGER); PRAGMA user_version=999",
		"CREATE TABLE other(id INTEGER); PRAGMA user_version=1",
	} {
		t.Run(schema, func(t *testing.T) {
			home := t.TempDir()
			path := filepath.Join(home, "nest.sqlite")
			db, err := sql.Open("sqlite", path)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = db.Exec(schema); err != nil {
				t.Fatal(err)
			}
			if err = db.Close(); err != nil {
				t.Fatal(err)
			}
			before, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if err := CheckStore(home, ""); err == nil || !strings.Contains(err.Error(), "fresh NEST_HOME") {
				t.Fatal("expected doctor to reject incompatible database", err)
			}
			s, err := OpenStore(home, path)
			if err == nil {
				s.Close()
				t.Fatal("accepted incompatible database")
			}
			if !strings.Contains(err.Error(), "fresh NEST_HOME") {
				t.Fatal(err)
			}
			if after, err := os.ReadFile(path); err != nil || !bytes.Equal(before, after) {
				t.Fatal("database changed on rejected startup", err)
			}
			if _, err := os.Stat(filepath.Join(home, "cas")); !os.IsNotExist(err) {
				t.Fatal("initialized storage on rejected startup")
			}
		})
	}
}

func TestGroupGuidance(t *testing.T) {
	f := newAPI(t, nil)
	const path = "/api/groups/g"
	check := func(patch M, startup, wake any, wantStartup, wantWake string) {
		t.Helper()
		raw := f.post(path, f.admin, patch, 200)["group"].(M)
		for key, want := range (M{"guidance": startup, "wake_guidance": wake}) {
			if got, ok := raw[key]; !ok || got != want {
				t.Fatalf("after %v: %s = %#v (present %t), want %#v", patch, key, got, ok, want)
			}
		}
		g, err := f.s.group("g")
		if err != nil {
			t.Fatal(err)
		}
		if a, b := g.EffectiveGuidance(), g.EffectiveWakeGuidance(); a != wantStartup || b != wantWake {
			t.Fatalf("after %v: got %q, %q, want %q, %q", patch, a, b, wantStartup, wantWake)
		}
	}
	const prefix = DefaultWakeObservationPrefix + " "
	check(M{}, nil, nil, DefaultGuidance, prefix+DefaultGuidance)
	check(M{"guidance": "  test\n  ideas "}, "test\n  ideas", nil, "test ideas", prefix+"test ideas")
	check(M{"wake_guidance": " read\t first "}, "test\n  ideas", "read\t first", "test ideas", "read first")
	check(M{"brief": "study"}, "test\n  ideas", "read\t first", "test ideas", "read first")
	check(M{"guidance": ""}, "", "read\t first", "", "read first")
	check(M{"wake_guidance": nil}, "", nil, "", "")
	check(M{"guidance": nil, "wake_guidance": ""}, nil, "", DefaultGuidance, "")
	check(M{"guidance": " \n", "wake_guidance": "\t "}, "", "", "", "")
	check(M{"brief": "updated"}, "", "", "", "")
	check(M{"guidance": nil, "wake_guidance": nil}, nil, nil, DefaultGuidance, prefix+DefaultGuidance)
	for _, key := range []string{"guidance", "wake_guidance"} {
		if msg := f.post(path, f.admin, M{key: false}, 400)["error"]; msg != "Expected "+key+" text" {
			t.Fatal(msg)
		}
	}
}

func TestCheckStoreOffline(t *testing.T) {
	home := filepath.Join(t.TempDir(), "new")
	if err := CheckStore(home, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(home); !os.IsNotExist(err) {
		t.Fatal("doctor created home")
	}
	path := filepath.Join(t.TempDir(), "custom #1%.sqlite")
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := CheckStore(home, path); err != nil {
		t.Fatal(err)
	}
	s, err := OpenStore(home, path)
	if err != nil {
		t.Fatal(err)
	}
	if err := CheckStore(home, path); !errors.Is(err, ErrStoreBusy) {
		t.Errorf("expected unknown compatibility during WAL writes, got %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := CheckStore(home, path); err != nil {
		t.Fatal(err)
	}
	if after, err := os.ReadFile(path); err != nil || !bytes.Equal(before, after) {
		t.Fatal("doctor changed database", err)
	}
	if files, err := os.ReadDir(filepath.Dir(path)); err != nil || len(files) != 1 {
		t.Fatal("unexpected SQLite sidecars", files, err)
	}
	if err := os.WriteFile(path, []byte("invalid database"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := CheckStore(home, path); err == nil {
		t.Fatal("accepted invalid database")
	}
}

func TestCheckStoreDatabasePath(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "new", "home")
	for _, path := range []string{":memory:", "", filepath.Join(home, "custom.db"), filepath.Join(root, "new", "sibling.db"), filepath.Join(root, "custom.db")} {
		if err := CheckStore(home, path); err != nil {
			t.Errorf("%s: %v", path, err)
		}
	}
	for _, path := range []string{home, root, filepath.Join(root, "absent", "custom.db"), filepath.Join(home, "nested", "custom.db")} {
		if err := CheckStore(home, path); !errors.Is(err, ErrStorePath) {
			t.Errorf("expected path failure for %s, got %v", path, err)
		}
	}
	if files, err := os.ReadDir(root); err != nil || len(files) != 0 {
		t.Fatal("doctor created files or directories", files, err)
	}
	link, target := filepath.Join(root, "link"), filepath.Join(root, "target")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if err := CheckStore(home, link); !errors.Is(err, ErrStorePath) {
		t.Fatal("expected dangling symlink to fail", err)
	}
	if err := os.WriteFile(target, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := CheckStore(home, link); err != nil {
		t.Fatal(err)
	}
	if os.Geteuid() == 0 {
		return // Root may write despite the mode bits.
	}
	if err := os.Chmod(target, 0400); err != nil {
		t.Fatal(err)
	}
	if err := CheckStore(home, link); !errors.Is(err, ErrStorePath) {
		t.Fatal("expected read-only database to fail", err)
	}
	dir := filepath.Join(root, "readonly")
	if err := os.Mkdir(dir, 0500); err != nil {
		t.Fatal(err)
	}
	if err := CheckStore(home, filepath.Join(dir, "db")); !errors.Is(err, ErrStorePath) {
		t.Fatal("expected read-only parent to fail", err)
	}
}

func TestStoreSessionIdentityAndState(t *testing.T) {
	f := newWorkspace(t)
	for _, bad := range []M{{"id": "ALL"}, {"id": "system"}, {"id": "admin"}, {"id": "nest"}, {"id": "../bad"}, {"id": strings.Repeat("a", 49)}, {"id": "worker", "trust_tier": "unknown"}, {"id": "worker", "group_id": "../group"}} {
		if _, _, err := f.register(bad); err == nil {
			t.Fatalf("accepted invalid session %v", bad)
		}
	}
	m, tok, err := f.register(M{"id": " Worker ", "group_id": "g", "host": " REMOTE ", "issue_token": false})
	if err != nil || tok != "" || m.ID != "worker" || m.Host != "remote" || m.TrustTier != "standard" || m.Mode != "passive" || m.Transport != "none" {
		t.Fatal(m, err)
	}
	for _, group := range []string{"g", "elsewhere"} {
		if _, _, err := f.register(M{"id": "worker", "group_id": group}); err == nil {
			t.Fatal("duplicate registered")
		}
	}
	if _, err := f.update("worker", M{"group_id": "elsewhere", "state": "working"}, "test"); err == nil || f.member("worker").State != "idle" {
		t.Fatal("session moved or partially updated")
	}
	blocked, err := f.update("worker", M{"state": "blocked", "state_reason": "needs permission", "blocked_kind": "permission"}, "test")
	if err != nil || blocked.BlockedKind != "permission" {
		t.Fatal(blocked, err)
	}
	ready, err := f.update("worker", M{"state": "working"}, "test")
	if err != nil || ready.BlockedKind != "" || ready.StateReason != "" || ready.StopOutcome != "" {
		t.Fatal(ready, err)
	}
	idle, err := f.update("worker", M{"state": "idle"}, "test")
	if err != nil || idle.LastActivityAt != ready.LastActivityAt || idle.IdleWakeStreak != 0 {
		t.Fatal(idle, err)
	}
	events, err := f.events("g", "", 0, 10)
	if err != nil || len(events) != 4 || events[0].Type != "session.registered" || events[1].Type != "session.state_changed" || events[1].Payload["blocked_kind"] != "permission" {
		t.Fatal(events, err)
	}
}

func TestStoreClaimOnlyConsumedOnSuccessfulExchange(t *testing.T) {
	f := newWorkspace(t)
	_, old, err := f.register(M{"id": "remote"})
	if err != nil {
		t.Fatal(err)
	}
	code, _, err := f.issue("remote", "")
	if err != nil {
		t.Fatal(err)
	}
	// A blocked destination must not consume the claim or invalidate the previous token.
	invalid := filepath.Join(f.home, "invalid")
	if err = os.WriteFile(invalid, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err = f.exchange(invalid, code, ""); err == nil {
		t.Fatal("exchange succeeded without persisting its token")
	}
	if actor, err := f.actor(old); err != nil || actor != "remote" {
		t.Fatal(actor, err)
	}
	type result struct {
		id, token string
		err       error
	}
	results := make(chan result, 2)
	for range 2 {
		go func() {
			id, tok, err := f.exchange(f.home, code, "")
			results <- result{id, tok, err}
		}()
	}
	winners := 0
	for range 2 {
		r := <-results
		if r.err != nil {
			if failure, ok := r.err.(*apiError); !ok || failure.code != 401 {
				t.Error(r.err)
			}
			continue
		}
		winners++
		if r.id != "remote" || r.token == old {
			t.Error("invalid exchanged credential")
		}
		if actor, err := f.actor(r.token); err != nil || actor != r.id {
			t.Error(actor, err)
		}
	}
	if winners != 1 {
		t.Fatal("successful claim exchanges", winners)
	}
	if _, err := f.actor(old); err == nil {
		t.Fatal("old token retained")
	}
	events, err := f.events("", "", 0, 10)
	if err != nil || len(events) != 2 || events[1].Type != "session.claimed" {
		t.Fatal(events, err)
	}
}

func TestStoreRetirementCancelsPendingAndHeld(t *testing.T) {
	f := newWorkspace(t, "worker")
	for _, src := range []string{"untrusted", "standard", "human"} {
		if err := f.target("session.resume", "sender", src, "worker", M{}); err != nil {
			t.Fatal(err)
		}
	}
	for status, want := range map[string]int{"pending": 2, "held": 1} {
		rows, err := f.deliveries("g", "worker", status, 0, 10)
		if err != nil || len(rows) != want {
			t.Fatal(rows, err)
		}
	}
	f.state("worker", "retired")
	if err := f.target("session.resume", "sender", "human", "worker", M{}); err != nil {
		t.Fatal(err)
	}
	rows, err := f.deliveries("g", "worker", "", 0, 10)
	if err != nil || len(rows) != 3 {
		t.Fatal(rows, err)
	}
	for _, row := range rows {
		if row.Status != "cancelled" {
			t.Fatal(row)
		}
	}
}

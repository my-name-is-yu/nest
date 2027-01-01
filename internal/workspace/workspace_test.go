package workspace

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func write(t *testing.T, name string, b []byte, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(name, b, mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(name, mode); err != nil {
		t.Fatal(err)
	}
}

func TestSnapshot(t *testing.T) {
	dir := t.TempDir()
	for _, name := range strings.Fields(".nest .git node_modules .venv __pycache__ a.pyc a.pyo .DS_Store") {
		write(t, filepath.Join(dir, name), []byte("skip"), 0644)
	}
	if err := os.Symlink("/etc", filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(dir, "run"), []byte("hello"), 0755)
	snap, err := Snapshot(dir, false)
	if err != nil || len(snap.Entries) != 1 || snap.Entries[0] != (Entry{"run", SHA256([]byte("hello")), 5, 0755}) {
		t.Fatal(snap, err)
	}
	dest := filepath.Join(t.TempDir(), "copy")
	defer RemoveTree(dest)
	for i := 0; i < 2; i++ {
		if err := Materialize(dest, snap.Entries, func(h string) ([]byte, error) { return snap.Blobs[h], nil }, true); err != nil {
			t.Fatal(err)
		}
		for _, p := range []string{dest, filepath.Join(dest, "run")} {
			st, err := os.Stat(p)
			if err != nil || st.Mode().Perm() != 0555 {
				t.Fatal(st, err)
			}
		}
	}
	if err := Materialize(dest, snap.Entries, func(h string) ([]byte, error) { return nil, nil }, true); err == nil {
		t.Fatal("invalid blob accepted")
	}
	if _, err := os.Stat(filepath.Join(dest, "run")); err != nil {
		t.Fatal("invalid materialization removed existing data", err)
	}
}

func TestSkipOrder(t *testing.T) {
	dir := t.TempDir()
	for path, size := range map[string]int{"a": 1, "b": 4, "c": 4, "d": 9} {
		write(t, filepath.Join(dir, path), make([]byte, size), 0644)
	}
	t.Setenv("NEST_MAX_TREE_FILES", "2")
	t.Setenv("NEST_MAX_TREE_BYTES", "3")
	t.Setenv("NEST_MAX_FILE_BYTES", "8")
	if _, err := Snapshot(dir, false); err == nil {
		t.Fatal("strict mode accepted oversized tree")
	}
	snap, err := Snapshot(dir, true)
	if err != nil || len(snap.Entries) != 1 || snap.Entries[0].Path != "a" || len(snap.Blobs) != 1 || len(snap.Skipped) != 3 {
		t.Fatal(snap, err)
	}
	for i, want := range []SkippedFile{{"b", 4, "exceeds_max_tree_bytes"}, {"c", 4, "exceeds_max_tree_files"}, {"d", 9, "exceeds_max_file_bytes"}} {
		if snap.Skipped[i] != want {
			t.Fatal(snap.Skipped)
		}
	}
}

func TestCanonical(t *testing.T) {
	for _, name := range []string{"../x", "/x", "a/../x", "a//b", ".nest/a", ".NEST/x", ".GIT/config", "a/.git/x", "a\\x", "X:foo", "a\u0000b"} {
		if SafePath(name) {
			t.Errorf("allowed %q", name)
		}
	}
	for _, paths := range [][]string{{"x", "x/foo"}, {"Foo", "foo"}, {"A/b", "a"}} {
		var entries []Entry
		for _, name := range paths {
			entries = append(entries, Entry{name, SHA256(nil), 0, 0644})
		}
		if _, err := Canonical(entries); err == nil {
			t.Error("allowed collision", paths)
		}
	}
	for _, tc := range []struct {
		size  int64
		count int
	}{{8<<20 + 1, 1}, {8 << 20, 5}, {0, 513}} {
		var entries []Entry
		for i := 0; i < tc.count; i++ {
			entries = append(entries, Entry{"bad" + strings.Repeat("x", i), SHA256(nil), tc.size, 0644})
		}
		if _, err := Canonical(entries); err == nil {
			t.Error("allowed oversize", tc)
		}
	}
}

func TestUnicodePathCase(t *testing.T) {
	for _, tc := range []struct {
		a, b    string
		collide bool
	}{
		{"İ.txt", "i.txt", false},
		{"İ.txt", "i\u0307.txt", true},
		{"ΟΣ", "ος", true},
	} {
		entries := []Entry{{tc.a, SHA256(nil), 0, 0644}, {tc.b, SHA256(nil), 0, 0644}}
		if _, err := Canonical(entries); (err != nil) != tc.collide {
			t.Errorf("canonical %q and %q: %v", tc.a, tc.b, err)
		}
		if PathFilter(tc.a, true)(tc.b) != tc.collide {
			t.Errorf("case-insensitive path match %q and %q", tc.a, tc.b)
		}
		match, err := Matcher(tc.a, true, true)
		if err != nil || (match(tc.b) >= 0) != tc.collide {
			t.Errorf("case-insensitive literal match %q and %q: %v", tc.a, tc.b, err)
		}
	}
}

func TestCAS(t *testing.T) {
	root := t.TempDir()
	cas, err := NewCAS(root)
	if err != nil {
		t.Fatal(err)
	}
	if entries, err := cas.Tree(EmptyTreeHash); err != nil || entries == nil || len(entries) != 0 || EmptyTreeHash != SHA256([]byte("[]")) {
		t.Fatal(entries, err)
	}
	var tree []Entry
	for _, name := range []string{"a&b", "😄", "\uE000", "q\"z", "\u2028<>"} {
		h, err := cas.PutBlob([]byte(name), "")
		if err != nil {
			t.Fatal(err)
		}
		tree = append(tree, Entry{name, h, int64(len(name)), 0644})
	}
	h, err := cas.PutTree(tree)
	if err != nil || h != "4df2d424933608c04f4fd193ae1b5b299f561499fa82079446e9bef9662ff097" {
		t.Fatal(h, err)
	}
	if entries, err := cas.Tree(h); err != nil || len(entries) != len(tree) {
		t.Fatal(entries, err)
	}
	if _, err := cas.PutBlob(nil, tree[0].SHA256); err == nil {
		t.Fatal("wrong blob hash")
	}
	write(t, filepath.Join(root, "trees", h+".json"), []byte("[]"), 0600)
	if _, err := cas.Tree(h); err == nil {
		t.Fatal("corrupt tree")
	}
	h = tree[0].SHA256
	write(t, filepath.Join(root, "blobs", h[:2], h), nil, 0600)
	if _, err := cas.Read(h); err == nil {
		t.Fatal("corrupt blob")
	}
}

func TestDiff(t *testing.T) {
	one := func(s string) []Entry { return []Entry{{"x", s, int64(len(s)), 0644}} }
	read := func(h string) ([]byte, error) { return []byte(h), nil }
	for _, tc := range []struct{ a, b, want string }{
		{"before", "after", "@@ -1,1 +1,1 @@\n-before\n\\ No newline at end of file\n+after\n\\ No newline at end of file\n"},
		{"a\nb\n", "b\na\n", "@@ -1,2 +1,2 @@\n-a\n b\n+a\n"},
		{"x\ny\nx\n", "x\nx\ny\n", "@@ -1,3 +1,3 @@\n x\n-y\n x\n+y\n"},
		{"a\r\nx\r", "a\r\nb\r\n", "@@ -1,2 +1,2 @@\n a\r\n-x\r\n\\ No newline at end of file\n+b\r\n"},
	} {
		d, err := DiffSummary(one(tc.a), one(tc.b), read, "t2", false)
		if err != nil || d.Diff != "--- a/x\n+++ b/x\n"+tc.want || d.Stat != "x | +1 -1" || d.Files != 1 || d.Removed != 1 || d.Added != 1 {
			t.Error(tc, d, err)
		}
	}
	for _, s := range []string{"x\x00secret", strings.Repeat("x", 256<<10+1), "\xff"} {
		d, err := DiffSummary(nil, one(s), read, "t2", false)
		if err != nil || !strings.Contains(d.Stat, "Binary/large") {
			t.Error(d, err)
		}
	}
	d, err := DiffSummary(nil, one(string(bytes.Repeat([]byte(strings.Repeat("x", 240)+"\n"), 500))), read, "t2", false)
	if err != nil || len(d.Omitted) != 1 || len(d.Diff) > 65536 || d.Added != 500 {
		t.Error(len(d.Diff), d.Added, err)
	}
}

func TestPatterns(t *testing.T) {
	for _, tc := range []struct {
		path, pattern string
		ignore, want  bool
	}{
		{"src", "src", false, true}, {"src/a.ts", "src", false, true}, {"src2/a.ts", "src", false, false}, {"a/b/c.ts", "a/*.ts", false, false},
		{"a/b/c.ts", "a/**", false, true}, {"A/ab.TS", "a/[a-c]?.ts", true, true}, {"a/b/c.ts", "**/*.ts", false, true}, {"c.ts", "**/*.ts", false, true},
	} {
		if got := PathFilter(tc.pattern, tc.ignore)(tc.path); got != tc.want {
			t.Error(tc)
		}
	}
	for _, re := range []string{"(a+)+", "(x{1,3})*", "(a)\\1", "(a)\\9", "["} {
		if _, err := Matcher(re, false, false); err == nil {
			t.Error(re)
		}
		if m, err := Matcher(re, true, false); err != nil || m(re) < 0 {
			t.Error(re, err)
		}
	}
}

func TestLargeDiffRetainsInteriorMatches(t *testing.T) {
	before := "A\nshared\n" + strings.Repeat("B\n", 1050)
	after := "C\nshared\n" + strings.Repeat("D\n", 1050)
	one := func(text string) []Entry { return []Entry{{"x", text, int64(len(text)), 0644}} }
	got, err := DiffSummary(one(before), one(after), func(h string) ([]byte, error) { return []byte(h), nil }, "t2", false)
	if err != nil {
		t.Fatal(err)
	}
	want := "--- a/x\n+++ b/x\n@@ -1,1052 +1,1052 @@\n-A\n+C\n shared\n" + strings.Repeat("-B\n", 294) + "... (file diff truncated at 300/2106 lines; use 'nest show t2:x')\n"
	if got.Diff != want || got.Added != 1051 || got.Removed != 1051 || got.Stat != "x | +1051 -1051" {
		t.Errorf("unexpected diff %q (%s)", got.Diff, got.Stat)
	}
}

func TestTreeCanonicalOrderAndValidation(t *testing.T) {
	cas, err := NewCAS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	h, err := cas.PutBlob([]byte("abc"), "")
	if err != nil {
		t.Fatal(err)
	}
	a, b := Entry{"a", h, 3, 0644}, Entry{"b", h, 3, 0755}
	h1, err := cas.PutTree([]Entry{b, a})
	if err != nil {
		t.Fatal(err)
	}
	h2, err := cas.PutTree([]Entry{a, b})
	if err != nil || h1 != h2 {
		t.Fatal(h1, h2, err)
	}
	for _, e := range []Entry{{"a", h, 4, 0644}, {"a", SHA256(nil), 0, 0644}, {"a", h, 3, 0600}, {"a", h, -1, 0644}} {
		if _, err := cas.PutTree([]Entry{e}); err == nil {
			t.Errorf("accepted invalid entry %+v", e)
		}
	}
}

func TestDefaultSeedAndEmitLimits(t *testing.T) {
	for _, k := range []string{"NEST_MAX_FILE_BYTES", "NEST_HARD_MAX_FILE_BYTES", "NEST_MAX_TREE_BYTES", "NEST_MAX_TREE_FILES"} {
		t.Setenv(k, "")
	}
	dir := t.TempDir()
	large := make([]byte, 3<<20)
	write(t, filepath.Join(dir, "large"), large, 0644)
	seed, err := Snapshot(dir, false)
	if err != nil || len(seed.Entries) != 1 || len(seed.Skipped) != 0 {
		t.Fatal(seed.Entries, seed.Skipped, err)
	}
	emit, err := Snapshot(dir, true)
	if err != nil || emit.Entries == nil || len(emit.Entries) != 0 || len(emit.Skipped) != 1 || emit.Skipped[0] != (SkippedFile{"large", int64(len(large)), "exceeds_max_file_bytes"}) {
		t.Fatal(emit.Entries, emit.Skipped, err)
	}
}

func TestPatchBudgets(t *testing.T) {
	entry := func(name, data string) Entry {
		return Entry{Path: name, Size: int64(len(data)), SHA256: data, Mode: 0644}
	}
	read := func(s string) ([]byte, error) { return []byte(s), nil }
	last := entry("zz_important_fix.go", "fix\n")
	for _, tc := range []struct{ data, note string }{
		{strings.Repeat("界", 80000), "line truncated: 240000 bytes"},
		{strings.Repeat("change\n", 480), "file diff truncated at 300/"},
	} {
		tree := []Entry{entry("a", tc.data), last}
		d, err := DiffSummary(nil, tree, read, "t7", false)
		if err != nil || !strings.Contains(d.Diff, tc.note) || !strings.Contains(d.Diff, "+fix\n") || !utf8.ValidString(d.Diff) {
			t.Fatal(err, len(d.Diff))
		}
	}
	d, err := DiffSummary(nil, []Entry{entry("a", strings.Repeat(strings.Repeat("x", 1000)+"\n", 100)), last}, read, "t8", false)
	if err != nil || len(d.Diff) > 64<<10 || len(d.Omitted) != 2 || d.Omitted[1] != "zz_important_fix.go (+1 -0)" {
		t.Fatal(err, d.Omitted)
	}
	big := entry("large", strings.Repeat("a", MaxDiffFile+1))
	d, err = DiffSummary(nil, []Entry{big}, func(string) ([]byte, error) { t.Fatal("oversize read"); return nil, nil }, "t8", true)
	if err != nil || d.Diff != "" || d.Files != 1 {
		t.Fatal(err, d)
	}
}

func TestCheckoutPreflight(t *testing.T) {
	work := t.TempDir()
	write(t, filepath.Join(work, "a"), []byte("old"), 0644)
	data := []byte("new")
	read := func(string) ([]byte, error) { return data, nil }
	a := Entry{"a", SHA256(data), 3, 0644}
	unchanged := func() {
		t.Helper()
		files, err := os.ReadDir(work)
		if err != nil || len(files) != 1 {
			t.Fatal(files, err)
		}
		if got, err := os.ReadFile(filepath.Join(work, "a")); err != nil || string(got) != "old" {
			t.Fatal(string(got), err)
		}
	}
	for _, apply := range []func(string, []Entry, func(string) ([]byte, error)) error{MaterializeCheckout, Overlay} {
		for _, bad := range []Entry{
			{"z", SHA256([]byte("bad")), 3, 0644},
			{"z", a.SHA256, 2, 0644},
			{"a/b", a.SHA256, 3, 0644},
			{".Nest/state.json", a.SHA256, 3, 0644},
		} {
			if err := apply(work, []Entry{a, bad}, read); err == nil {
				t.Fatal("accepted", bad)
			}
			unchanged()
		}
	}
	long := Entry{strings.Repeat("z", 1024), a.SHA256, 3, 0644}
	if err := MaterializeCheckout(work, []Entry{a, long}, read); err == nil {
		t.Fatal("expected staging failure")
	}
	unchanged()
}

func TestOverlaySymlinks(t *testing.T) {
	work := t.TempDir()
	write(t, filepath.Join(work, "a"), []byte("old"), 0644)
	if err := os.Mkdir(filepath.Join(work, "dir"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("..", filepath.Join(work, "dir", "link")); err != nil {
		t.Fatal(err)
	}
	data := []byte("new")
	for _, path := range []string{"dir/link", "dir/link/a", "dir/link/sub/file"} {
		tree := []Entry{{"a", SHA256(data), 3, 0644}, {path, SHA256(data), 3, 0644}}
		if err := Overlay(work, tree, func(string) ([]byte, error) { return data, nil }); err == nil {
			t.Fatal("accepted symlink", path)
		}
		if got, err := os.ReadFile(filepath.Join(work, "a")); err != nil || string(got) != "old" {
			t.Fatal(string(got), err)
		}
		if _, err := os.Readlink(filepath.Join(work, "dir", "link")); err != nil {
			t.Fatal(err)
		}
	}
}

func TestOverlayCollisions(t *testing.T) {
	work := t.TempDir()
	if err := os.MkdirAll(filepath.Join(work, "dir/tofile"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"dir/tofile/old", "dir/todir", "dir/replace"} {
		write(t, filepath.Join(work, path), []byte("old"), 0644)
	}
	if err := os.Link(filepath.Join(work, "dir/replace"), filepath.Join(work, "dir/sibling")); err != nil {
		t.Fatal(err)
	}
	data := []byte("new")
	tree := []Entry{
		{"dir/tofile", SHA256(data), 3, 0644},
		{"dir/todir/sub/run", SHA256(data), 3, 0755},
		{"dir/todir/other", SHA256(data), 3, 0644},
		{"dir/replace", SHA256(data), 3, 0755},
	}
	if err := Overlay(work, tree, func(string) ([]byte, error) { return data, nil }); err != nil {
		t.Fatal(err)
	}
	tree = append(tree, Entry{"dir/sibling", SHA256([]byte("old")), 3, 0644})
	snap, err := Snapshot(work, true)
	if err != nil || len(ChangedPaths(tree, snap.Entries)) != 0 {
		t.Fatal(snap, err)
	}
	for _, e := range tree {
		if st, err := os.Stat(filepath.Join(work, e.Path)); err != nil || st.Mode().Perm() != os.FileMode(e.Mode) {
			t.Fatal(e.Path, st, err)
		}
	}
}

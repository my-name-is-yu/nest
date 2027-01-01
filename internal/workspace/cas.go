// Package workspace implements immutable trees shared by the daemon and the CLI.
package workspace

import (
	"bytes"
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

type Entry struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
	Mode   int    `json:"mode"`
}
type SkippedFile struct {
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	Reason string `json:"reason"`
}

const (
	tooLarge = "exceeds_max_file_bytes"
	tooMany  = "exceeds_max_tree_files"
	tooBig   = "exceeds_max_tree_bytes"
)

// Missing and null sizes cannot be inferred as zero. A zero-length file is valid.
func (e *Entry) UnmarshalJSON(data []byte) error {
	var wire struct {
		Path, SHA256 string
		Size         *int64
		Mode         int
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	if wire.Size == nil {
		return errors.New("Missing entry size")
	}
	*e = Entry{wire.Path, wire.SHA256, *wire.Size, wire.Mode}
	return nil
}

func (f *SkippedFile) UnmarshalJSON(data []byte) error {
	var wire struct {
		Path   string
		Size   *int64
		Reason string
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	if wire.Size == nil {
		return errors.New("Missing skipped file size")
	}
	*f = SkippedFile{wire.Path, *wire.Size, wire.Reason}
	return nil
}

func (f SkippedFile) Valid() bool {
	return SafePath(f.Path) && f.Size >= 0 && f.Size < 1<<53 && (f.Reason == tooLarge || f.Reason == tooMany || f.Reason == tooBig)
}

func SHA256(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

var EmptyTreeHash = SHA256([]byte("[]"))

func ValidDigest(h string) bool {
	if len(h) != 64 {
		return false
	}
	for _, c := range h {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// Full Unicode lowercasing handles expanding and contextual mappings, such as
// dotted I and Greek final sigma, for both path collisions and literal search.
func lower(s string) string {
	// Avoid allocating a transform buffer for each ASCII line in a search.
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			return cases.Lower(language.Und).String(s)
		}
	}
	return strings.ToLower(s)
}

func ignored(name string) bool {
	name = lower(name)
	switch name {
	case ".git", "node_modules", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv", "venv", ".ds_store":
		return true
	}
	return strings.HasSuffix(name, ".pyc") || strings.HasSuffix(name, ".pyo")
}

func SafePath(name string) bool {
	if !fs.ValidPath(name) || name == "." {
		return false
	}
	name = lower(name)
	if name == ".nest" || strings.HasPrefix(name, ".nest/") || len(name) > 1 && name[1] == ':' && name[0] >= 'a' && name[0] <= 'z' {
		return false
	}
	for _, r := range name {
		if r < 32 || r == '\\' {
			return false
		}
	}
	for part := range strings.SplitSeq(name, "/") {
		if ignored(part) {
			return false
		}
	}
	return true
}

type limits struct{ file, bytes, count int64 }

func limitEnv(key string, def int64) int64 {
	if n, err := strconv.ParseInt(os.Getenv("NEST_"+key), 10, 64); err == nil && n >= 0 {
		return n
	}
	return def
}

func treeLimits() limits {
	return limits{limitEnv("HARD_MAX_FILE_BYTES", max(8<<20, limitEnv("MAX_FILE_BYTES", 0))), limitEnv("MAX_TREE_BYTES", 32<<20), limitEnv("MAX_TREE_FILES", 512)}
}

func (l limits) check(path string, size, total int64, n int) error {
	var key string
	switch {
	case size > l.file:
		key = "FILE_BYTES"
	case total < 0 || total > l.bytes:
		key = "TREE_BYTES"
	case int64(n) > l.count:
		key = "TREE_FILES"
	default:
		return nil
	}
	return fmt.Errorf("%s exceeds NEST_MAX_%s", path, key)
}

// Tree identities use UTF-16 code unit ordering, including supplementary characters.
func comparePath(a, b string) int {
	for i := 0; i < min(len(a), len(b)); i++ {
		if a[i] != b[i] {
			if a[i] >= 0xf0 || b[i] >= 0xf0 {
				return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
			}
			return cmp.Compare(a[i], b[i])
		}
	}
	return cmp.Compare(len(a), len(b))
}
func Canonical(tree []Entry) ([]Entry, error) {
	l := treeLimits()
	seen := make(map[string]bool, len(tree))
	var total int64
	for i, e := range tree {
		p := lower(e.Path)
		if !SafePath(e.Path) || seen[p] || e.Mode != 0644 && e.Mode != 0755 || e.Size < 0 || e.Size >= 1<<53 {
			return nil, fmt.Errorf("Invalid entry %s", e.Path)
		}
		if !ValidDigest(e.SHA256) {
			return nil, errors.New("Invalid sha256")
		}
		seen[p] = true
		total += e.Size
		if err := l.check(e.Path, e.Size, total, i+1); err != nil {
			return nil, err
		}
	}
	for p := range seen {
		for i, c := range p {
			if c == '/' && seen[p[:i]] {
				return nil, fmt.Errorf("Path collision %s", p)
			}
		}
	}
	entries := append([]Entry{}, tree...)
	slices.SortFunc(entries, func(a, b Entry) int { return comparePath(a.Path, b.Path) })
	return entries, nil
}

// Exclusion records a local omission for previews only. Ignored paths must
// never be copied to the public skipped-file metadata.
type Exclusion struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

type Snap struct {
	Excluded []Exclusion
	Entries  []Entry
	Blobs    map[string][]byte
	Skipped  []SkippedFile
}

func Snapshot(root string, autoSkip bool) (Snap, error) {
	return snapshot(root, autoSkip, false)
}

// Preview applies the same selection as Snapshot but reports ignored paths
// and all size-limit omissions, even for a seed that would be rejected.
func Preview(root string, autoSkip bool) (Snap, error) {
	return snapshot(root, autoSkip, true)
}

func snapshot(root string, autoSkip, preview bool) (Snap, error) {
	l := treeLimits()
	maxFile := int64(8 << 20)
	if autoSkip {
		maxFile = 2 << 20
	}
	maxFile = limitEnv("MAX_FILE_BYTES", maxFile)
	if preview && !autoSkip {
		maxFile = min(maxFile, l.file)
	}
	reportLimits := autoSkip || preview
	var total int64
	var files []Entry
	result := Snap{Blobs: map[string][]byte{}, Skipped: []SkippedFile{}}
	info, err := os.Lstat(root)
	if err != nil {
		return Snap{}, err
	}
	if !info.IsDir() {
		return Snap{}, fmt.Errorf("Expected directory %s", root)
	}
	dir, err := os.OpenRoot(root)
	if err != nil {
		return Snap{}, err
	}
	defer dir.Close()
	err = fs.WalkDir(dir.FS(), ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if ignored(d.Name()) || lower(p) == ".nest" {
			if preview {
				result.Excluded = append(result.Excluded, Exclusion{p, "ignored"})
			}
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			if preview && !d.IsDir() {
				reason := "not_regular"
				if d.Type()&fs.ModeSymlink != 0 {
					reason = "symlink"
				}
				result.Excluded = append(result.Excluded, Exclusion{p, reason})
			}
			return nil
		}
		if !SafePath(p) {
			return fmt.Errorf("Invalid entry %s", p)
		}
		st, err := d.Info()
		if err != nil {
			return err
		}
		if st.Size() > maxFile {
			if !reportLimits {
				return fmt.Errorf("%s exceeds NEST_MAX_FILE_BYTES", p)
			}
			result.Skipped = append(result.Skipped, SkippedFile{p, st.Size(), tooLarge})
			return nil
		}
		mode := 0644
		if st.Mode()&0111 != 0 {
			mode = 0755
		}
		files = append(files, Entry{Path: p, Size: st.Size(), Mode: mode})
		total += st.Size()
		if !reportLimits {
			return l.check(p, st.Size(), total, len(files))
		}
		return nil
	})
	if err != nil {
		return Snap{}, err
	}
	if reportLimits {
		slices.SortFunc(files, func(a, b Entry) int {
			if a.Size != b.Size {
				return cmp.Compare(a.Size, b.Size)
			}
			return comparePath(a.Path, b.Path)
		})
		for total > l.bytes || int64(len(files)) > l.count {
			reason := tooBig
			if int64(len(files)) > l.count {
				reason = tooMany
			}
			i := len(files) - 1
			e := files[i]
			files = files[:i]
			result.Skipped = append(result.Skipped, SkippedFile{e.Path, e.Size, reason})
			total -= e.Size
		}
		slices.SortFunc(result.Skipped, func(a, b SkippedFile) int { return comparePath(a.Path, b.Path) })
	}
	for i, e := range files {
		data, err := dir.ReadFile(e.Path)
		if err != nil {
			return Snap{}, err
		}
		if int64(len(data)) != e.Size {
			return Snap{}, fmt.Errorf("File changed during snapshot: %s", e.Path)
		}
		h := SHA256(data)
		files[i].SHA256 = h
		result.Blobs[h] = data
	}
	result.Entries, err = Canonical(files)
	return result, err
}

type CAS struct{ root string }

func NewCAS(root string) (*CAS, error) {
	c := &CAS{root}
	if err := Directory(filepath.Join(root, "trees")); err != nil {
		return nil, err
	}
	_, err := c.PutTree(nil)
	return c, err
}

func publish(path string, b []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".object-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(b)
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), path)
}

func (c *CAS) blob(h string) string { return filepath.Join(c.root, "blobs", h[:2], h) }
func (c *CAS) Has(h string) bool {
	if !ValidDigest(h) {
		return false
	}
	st, err := os.Lstat(c.blob(h))
	return err == nil && st.Mode().IsRegular()
}

func (c *CAS) PutBlob(data []byte, h string) (string, error) {
	size := int64(len(data))
	if err := treeLimits().check(h, size, size, 1); err != nil {
		return "", err
	}
	sum := SHA256(data)
	if h != "" && h != sum {
		return "", errors.New("Blob hash mismatch")
	}
	if c.Has(sum) {
		return sum, nil
	}
	p := c.blob(sum)
	if err := Directory(filepath.Dir(p)); err != nil {
		return "", err
	}
	return sum, publish(p, data)
}

func (c *CAS) Read(h string) ([]byte, error) {
	if !ValidDigest(h) {
		return nil, errors.New("Invalid sha256")
	}
	b, err := os.ReadFile(c.blob(h))
	if err != nil {
		return nil, err
	}
	if SHA256(b) != h {
		return nil, errors.New("Corrupt blob")
	}
	return b, nil
}
func (c *CAS) PutTree(entries []Entry) (string, error) {
	tree, err := Canonical(entries)
	if err != nil {
		return "", err
	}
	data, err := treeBytes(tree)
	if err != nil {
		return "", err
	}
	h := SHA256(data)
	p := filepath.Join(c.root, "trees", h+".json")
	if _, err := os.Stat(p); err == nil {
		return h, nil
	}
	for _, e := range tree {
		b, err := c.Read(e.SHA256)
		if err != nil || int64(len(b)) != e.Size {
			return "", fmt.Errorf("Missing or invalid blob for %s", e.Path)
		}
	}
	return h, publish(p, data)
}
func (c *CAS) Tree(h string) ([]Entry, error) {
	if !ValidDigest(h) {
		return nil, errors.New("Invalid sha256")
	}
	b, err := os.ReadFile(filepath.Join(c.root, "trees", h+".json"))
	if err != nil {
		return nil, err
	}
	if SHA256(b) != h {
		return nil, errors.New("Corrupt tree")
	}
	var tree []Entry
	err = json.Unmarshal(b, &tree)
	return tree, err
}

func Directory(p string) error {
	if err := os.MkdirAll(p, 0700); err != nil {
		return err
	}
	d, err := os.Lstat(p)
	if err != nil {
		return err
	}
	if !d.IsDir() {
		return fmt.Errorf("Unsafe directory %s", p)
	}
	return nil
}

func RemoveTree(p string) error {
	abs, err := filepath.Abs(p)
	if err != nil {
		return err
	}
	if abs == filepath.Dir(abs) {
		return errors.New("Cannot replace filesystem root")
	}
	err = filepath.WalkDir(abs, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return os.Chmod(path, 0700)
		}
		return nil
	})
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	return os.RemoveAll(abs)
}

func Materialize(root string, entries []Entry, read func(string) ([]byte, error), ro bool) error {
	return materialize(root, entries, read, ro, 0555)
}
func MaterializePull(root string, entries []Entry, read func(string) ([]byte, error)) error {
	return materialize(root, entries, read, true, 0755)
}
func materialize(root string, entries []Entry, read func(string) ([]byte, error), ro bool, dirMode os.FileMode) error {
	tree, err := Canonical(entries)
	if err != nil {
		return err
	}
	data := map[string][]byte{}
	for _, e := range tree {
		b, ok := data[e.SHA256]
		if !ok {
			b, err = read(e.SHA256)
			if err != nil {
				return err
			}
			if SHA256(b) != e.SHA256 {
				return fmt.Errorf("Invalid contents %s", e.Path)
			}
			data[e.SHA256] = b
		}
		if int64(len(b)) != e.Size {
			return fmt.Errorf("Invalid contents %s", e.Path)
		}
	}
	if err := RemoveTree(root); err != nil {
		return err
	}
	if err := Directory(root); err != nil {
		return err
	}
	dir, err := os.OpenRoot(root)
	if err != nil {
		return err
	}
	defer dir.Close()
	for _, e := range tree {
		if err := dir.MkdirAll(filepath.Dir(e.Path), 0700); err != nil {
			return err
		}
		f, err := dir.OpenFile(e.Path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		mode := os.FileMode(e.Mode)
		if ro {
			mode &= 0555
		}
		if _, err = f.Write(data[e.SHA256]); err == nil {
			err = f.Chmod(mode)
		}
		closeErr := f.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
	}
	if ro {
		return fs.WalkDir(dir.FS(), ".", func(path string, d fs.DirEntry, err error) error {
			if err == nil && d.IsDir() {
				return dir.Chmod(path, dirMode)
			}
			return err
		})
	}
	return nil
}

func Text(data []byte, max int) (string, bool) {
	if len(data) > max || bytes.IndexByte(data, 0) >= 0 || !utf8.Valid(data) {
		return "", false
	}
	return strings.TrimPrefix(string(data), "\uFEFF"), true
}

func treeBytes(tree []Entry) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(tree); err != nil {
		return nil, err
	}
	// Tree hashes use compact JSON with literal line separators. Paths forbid backslashes.
	data := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	for _, sep := range []rune{'\u2028', '\u2029'} {
		data = bytes.ReplaceAll(data, []byte(fmt.Sprintf("\\u%04x", sep)), []byte(string(sep)))
	}
	return data, nil
}
func TreeHash(entries []Entry) (string, error) {
	tree, err := Canonical(entries)
	if err != nil {
		return "", err
	}
	data, err := treeBytes(tree)
	if err != nil {
		return "", err
	}
	return SHA256(data), nil
}

func Metadata(dir string) error {
	if err := Directory(dir); err != nil {
		return err
	}
	for _, name := range []string{".ignore", ".gitignore"} {
		f, err := os.CreateTemp(dir, ".ignore-")
		if err != nil {
			return err
		}
		_, err = f.WriteString("*\n")
		if e := f.Close(); err == nil {
			err = e
		}
		if err == nil {
			err = os.Rename(f.Name(), filepath.Join(dir, name))
		}
		if err != nil {
			os.Remove(f.Name())
			return err
		}
	}
	return nil
}

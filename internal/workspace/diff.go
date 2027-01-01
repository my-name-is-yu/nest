package workspace

import (
	"cmp"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"
)

type Summary struct {
	Omitted []string   `json:"omitted_files,omitempty"`
	Changes []FileStat `json:"-"`
	Diff    string     `json:"diff,omitempty"`
	Stat    string     `json:"stat"`
	Files   int        `json:"files"`
	Added   int        `json:"added"`
	Removed int        `json:"removed"`
}

// edit records a common line or a line from either side of the comparison.
type edit struct {
	op   byte
	line string
}

func lines(s string) []string {
	parts := strings.SplitAfter(s, "\n")
	if parts[len(parts)-1] == "" {
		parts = parts[:len(parts)-1]
	}
	return parts
}

// Myers' shortest edit path in linear space. A frontier entry is indexed
// by its deletion count. After d edits it has d-i insertions and reaches
// (x, x+d-2*i). On powers of two remember a point on each candidate path.
// The first path to the opposite corner carries a split point on that exact
// path, so we can reconstruct both halves without keeping earlier frontiers.
func splitEdits(a, b []string) (x, y int) {
	type path struct{ x, splitX, splitY int }
	frontier := make([]path, len(a)+1)
	lo, hi := 0, 1
	for d := 1; ; d++ {
		nextLo, nextHi := lo, hi+1
		for i := hi; i >= lo; i-- {
			// Iterate backwards so the predecessor entries are still untouched.
			p := frontier[i]
			if i > 0 && (i == d || frontier[i-1].x >= p.x) {
				p = frontier[i-1]
				p.x++
			}
			j := p.x + d - 2*i
			for p.x < len(a) && j < len(b) && a[p.x] == b[j] {
				p.x++
				j++
			}
			if p.x == len(a) && j == len(b) {
				if d == 1 {
					// The common prefix was consumed before this search.
					return i, 1 - i
				}
				return p.splitX, p.splitY
			}
			// After reaching an edge only paths on the other diagonals can win.
			if p.x == len(a) {
				nextHi = min(nextHi, i)
			}
			if j == len(b) {
				nextLo = max(nextLo, i+1)
			}
			if d&(d-1) == 0 {
				p.splitX, p.splitY = p.x, j
			}
			frontier[i] = p
		}
		lo, hi = nextLo, nextHi
	}
}

func edits(a, b []string) []edit {
	result := make([]edit, 0, len(a)+len(b))
	var visit func([]string, []string)
	visit = func(a, b []string) {
		for len(a) > 0 && len(b) > 0 && a[0] == b[0] {
			result = append(result, edit{' ', a[0]})
			a, b = a[1:], b[1:]
		}
		if len(a) > 0 && len(b) > 0 && canMatch(a, b) {
			x, y := splitEdits(a, b)
			visit(a[:x], b[:y])
			visit(a[x:], b[y:])
			return
		}
		for _, s := range a {
			result = append(result, edit{'-', s})
		}
		for _, s := range b {
			result = append(result, edit{'+', s})
		}
	}
	visit(a, b)
	return result
}

// Avoid a quadratic search for a completely disjoint rewrite.
func canMatch(a, b []string) bool {
	if len(a)+len(b) < 1024 {
		return true
	}
	if len(a) > len(b) {
		a, b = b, a
	}
	set := make(map[string]bool, len(a))
	for _, line := range a {
		set[line] = true
	}
	for _, line := range b {
		if set[line] {
			return true
		}
	}
	return false
}

func writeHunks(changes []edit, write func(string)) (added, removed int) {
	const context = 3
	oldLine, newLine := 1, 1
	for i := 0; i < len(changes); {
		start := i
		for i < len(changes) && changes[i].op == ' ' {
			i++
		}
		if i == len(changes) {
			break
		}
		left := max(start, i-context)
		oldLine += left - start
		newLine += left - start
		last := i
		for i < len(changes) && i <= last+2*context+1 {
			if changes[i].op != ' ' {
				last = i
			}
			i++
		}
		i = min(len(changes), last+1+context)
		hunk := changes[left:i]
		plus, minus := 0, 0
		for _, e := range hunk {
			switch e.op {
			case '+':
				plus++
			case '-':
				minus++
			}
		}
		x, y := oldLine, newLine
		nx, ny := len(hunk)-plus, len(hunk)-minus
		if nx == 0 {
			x--
		}
		if ny == 0 {
			y--
		}
		write(fmt.Sprintf("@@ -%d,%d +%d,%d @@", x, nx, y, ny))
		for _, e := range hunk {
			write(string(e.op) + ClipLine(strings.TrimSuffix(e.line, "\n"), ""))
			if !strings.HasSuffix(e.line, "\n") {
				write("\\ No newline at end of file")
			}
		}
		oldLine += nx
		newLine += ny
		added += plus
		removed += minus
	}
	return
}

type FileStat struct {
	Path           string
	Added, Removed int
	Text           string
}

func (s Summary) ByChurn() []FileStat {
	files := slices.Clone(s.Changes)
	slices.SortFunc(files, func(a, b FileStat) int {
		if c := cmp.Compare(b.Added+b.Removed, a.Added+a.Removed); c != 0 {
			return c
		}
		return comparePath(a.Path, b.Path)
	})
	return files
}

func ClipLine(line, hint string) string {
	if len(line) <= 1024 {
		return line
	}
	end := 1024
	for !utf8.RuneStart(line[end]) {
		end--
	}
	return fmt.Sprintf("%s ... [line truncated: %d bytes%s]", line[:end], len(line), hint)
}

type change struct{ before, after Entry }

func changes(before, after []Entry) []change {
	pairs := map[string]change{}
	for _, e := range before {
		pairs[e.Path] = change{before: e}
	}
	for _, e := range after {
		pairs[e.Path] = change{before: pairs[e.Path].before, after: e}
	}
	result := make([]change, 0, len(pairs))
	for _, pair := range pairs {
		if pair.before.SHA256 != pair.after.SHA256 || pair.before.Mode != pair.after.Mode {
			result = append(result, pair)
		}
	}
	slices.SortFunc(result, func(a, b change) int { return comparePath(a.path(), b.path()) })
	return result
}

func (c change) path() string {
	if c.after.Path != "" {
		return c.after.Path
	}
	return c.before.Path
}

func ChangedPaths(before, after []Entry) []string {
	var names []string
	for _, c := range changes(before, after) {
		names = append(names, c.path())
	}
	return names
}

const MaxDiffFile = 256 << 10
const maxDiffBytes = 64 << 10

func DiffSummary(before, after []Entry, read func(string) ([]byte, error), to string, statOnly bool) (Summary, error) {
	var result Summary
	var patch strings.Builder
	var stats []string
	exhausted := false
	for _, pair := range changes(before, after) {
		a, b, p := pair.before, pair.after, pair.path()
		file := FileStat{Path: p}
		count := 0
		appendLine := func(line string) {
			if patch.Len()+len(line)+1 > maxDiffBytes {
				exhausted = true
				return
			}
			patch.WriteString(line)
			patch.WriteByte('\n')
		}
		write := func(line string) {
			count++
			if count <= 300 && !exhausted {
				appendLine(line)
			}
		}
		var data [2]string
		binary := a.Size > MaxDiffFile || b.Size > MaxDiffFile
		for i, e := range []Entry{a, b} {
			if binary || e.SHA256 == "" {
				continue
			}
			buf, err := read(e.SHA256)
			if err != nil {
				return Summary{}, err
			}
			value, ok := Text(buf, MaxDiffFile)
			binary = !ok
			data[i] = value
		}
		if binary {
			file.Text = fmt.Sprintf("Binary/large file %s (%dB -> %dB)", p, a.Size, b.Size)
			if !statOnly {
				write(file.Text)
			}
		} else {
			script := edits(lines(data[0]), lines(data[1]))
			if statOnly || exhausted {
				for _, e := range script {
					switch e.op {
					case '+':
						file.Added++
					case '-':
						file.Removed++
					}
				}
			} else {
				mode := func(m int) string {
					if m == 0 {
						return "-"
					}
					return fmt.Sprintf("%o", m)
				}
				if a.Mode != b.Mode {
					write("mode " + mode(a.Mode) + " -> " + mode(b.Mode))
				}
				write("--- a/" + p)
				write("+++ b/" + p)
				file.Added, file.Removed = writeHunks(script, write)
				if count > 300 && !exhausted {
					hint := "use 'nest show " + to + ":" + p + "'"
					if to == "work" {
						hint = "inspect $NEST_WORK_DIR/" + p
					}
					appendLine(fmt.Sprintf("... (file diff truncated at 300/%d lines; %s)", count, hint))
				}
			}
			file.Text = fmt.Sprintf("%s | +%d -%d", p, file.Added, file.Removed)
		}
		if exhausted {
			result.Omitted = append(result.Omitted, fmt.Sprintf("%s (+%d -%d)", p, file.Added, file.Removed))
		}
		result.Added += file.Added
		result.Removed += file.Removed
		result.Changes = append(result.Changes, file)
		stats = append(stats, file.Text)
	}
	result.Diff = patch.String()
	result.Stat = strings.Join(stats, "\n")
	result.Files = len(stats)
	return result, nil
}

package core

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/my-name-is-yu/nest/internal/workspace"
)

func (s *Store) workspaceShow(m Session, g Group, b M) (any, error) {
	limit, err := resultLimit(b["limit"], 80, 500)
	if err != nil {
		return nil, err
	}
	t, err := s.resolveTrace(m, b["ref"])
	if err != nil {
		return nil, err
	}
	label, hash := snapshot(t, g)
	entries, err := s.cas.Tree(hash)
	if err != nil {
		return nil, err
	}
	out := M{"ref": label, "trace": t}
	var ids []int
	if t != nil {
		ids = []int{t.ID}
	}
	target := str(b["target"])
	finish := func(kind string) (any, error) {
		return out, s.recordAccess(m, kind, ids, M{"ref": label, "target": target}, nil)
	}
	dir := strings.TrimRight(target, "/")
	found := target == ""
	var size int64
	tree := []workspace.Entry{}
	match := workspace.PathFilter(str(b["path"]), false)
	for _, e := range entries {
		if e.Path == target {
			out["file"] = e
			if e.Size <= 512<<10 {
				data, err := s.cas.Read(e.SHA256)
				if err != nil {
					return nil, err
				}
				if text, ok := workspace.Text(data, 512<<10); ok {
					if err := showLines(out, text, b["lines"]); err != nil {
						return nil, err
					}
					return finish("show")
				}
			}
			out["unavailable"] = true
			return finish("show_meta")
		}
		size += e.Size
		if dir == "" || strings.HasPrefix(e.Path, dir+"/") {
			found = true
			if match(e.Path) {
				tree = append(tree, e)
			}
		}
	}
	if !found {
		return nil, fail(404, "Unknown path "+target)
	}
	if b["lines"] != nil {
		return nil, fail(400, "--lines requires a file")
	}
	out["files_count"], out["total_bytes"] = len(entries), size
	out["tree"], out["omitted_files"] = tree[:min(len(tree), limit)], max(0, len(tree)-limit)
	if t != nil {
		var head, leaf bool
		err = s.db.QueryRow(`SELECT NOT EXISTS(SELECT 1 FROM traces WHERE group_id=? AND author=? AND id>? AND id<=?),
 NOT EXISTS(SELECT 1 FROM traces WHERE parent_id=? AND id<=?)`, g.ID, t.Author, t.ID, g.LastTraceID, t.ID, g.LastTraceID).Scan(&head, &leaf)
		if err != nil {
			return nil, err
		}
		out["head"], out["leaf"] = head, leaf
		parent := g.SeedWorkTreeHash
		if t.ParentID != nil {
			p, err := s.trace(*t.ParentID)
			if err != nil {
				return nil, err
			}
			parent = p.TreeHash
		}
		out["stat"], err = s.stats(parent, hash, dir, 40)
		if err != nil {
			return nil, err
		}
	}
	return finish("show_meta")
}

func showLines(out M, text string, window any) error {
	start, end := 1, 200
	if window != nil {
		a, b, ok := strings.Cut(str(window), ":")
		x, e1 := strconv.Atoi(a)
		y, e2 := strconv.Atoi(b)
		if !ok || e1 != nil || e2 != nil || x <= 0 || y < x {
			return fail(400, "--lines expects A:B with 1 <= A <= B")
		}
		start, end = x, y
	}
	total := strings.Count(text, "\n")
	if text != "" && !strings.HasSuffix(text, "\n") {
		total++
	}
	if start > max(1, total) {
		return fail(400, fmt.Sprintf("File has %d lines", total))
	}
	lines := []string{}
	size := 0
	i := 0
	for line := range strings.SplitSeq(text, "\n") {
		i++
		if i > total {
			break
		}
		if i < start {
			continue
		}
		if i > end || len(lines) >= 400 {
			break
		}
		line = workspace.ClipLine(strings.TrimSuffix(line, "\r"), "; use nest pull")
		if size+len(line)+10 > 32<<10-512 {
			break
		}
		lines = append(lines, line)
		size += len(line) + 10
	}
	end = start + len(lines) - 1
	if total == 0 {
		start, end = 0, 0
	}
	out["lines"], out["start_line"], out["end_line"], out["total_lines"] = lines, start, end, total
	return nil
}

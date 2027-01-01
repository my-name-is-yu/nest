package core

import (
	"cmp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/my-name-is-yu/nest/internal/workspace"
)

func (s *Store) workspaceSearch(m Session, g Group, b M) (any, error) {
	return s.searchBefore(m, g, b, time.Now().Add(250*time.Millisecond))
}

type revision struct {
	entry          workspace.Entry
	hits           []lineHit
	origin, latest *logEntry
}

func (s *Store) searchBefore(m Session, g Group, b M, deadline time.Time) (any, error) {
	limit, err := resultLimit(b["limit"], 40, 200)
	if err != nil {
		return nil, err
	}
	offset := 0
	if v, ok := b["offset"]; ok {
		offset, err = strconv.Atoi(workspaceArg(v))
		if err != nil || offset < 0 || offset >= 1<<53 {
			return nil, fail(400, "Expected nonnegative offset")
		}
	}
	pattern, ok := b["pattern"].(string)
	if !ok {
		return nil, fail(400, "Expected pattern")
	}
	ignore := b["ignore_case"] == true
	match, err := workspace.Matcher(pattern, b["fixed"] == true, ignore)
	if err != nil {
		return nil, fail(400, err.Error())
	}
	path := str(b["path"])
	filter := workspace.PathFilter(path, ignore)
	h, err := s.bounds(m, g, b)
	if err != nil {
		return nil, err
	}
	var rows []logEntry
	ref, explicit := b["trace"]
	if explicit {
		t, err := s.resolveTrace(m, ref)
		if err != nil {
			return nil, err
		}
		if t == nil {
			rows = []logEntry{{Author: "seed", hash: g.SeedWorkTreeHash, Head: true, Leaf: true}}
			if b["after"] == nil {
				h.after = -1
			}
		} else {
			h.before = min(h.before, t.ID+1)
			h.after = max(h.after, t.ID-1)
		}
	}
	if rows == nil {
		rows, err = collect(s.db, func(r scanner) (t logEntry, err error) {
			err = r.Scan(&t.ID, &t.Author, &t.hash, &t.Head, &t.Leaf)
			return
		}, `SELECT t.id,t.author,t.tree_hash,`+headExpr+","+leafExpr+` FROM traces t WHERE group_id=? AND id<? ORDER BY id`, g.LastTraceID, g.LastTraceID, g.ID, h.before)
		if err != nil {
			return nil, err
		}
	}
	scan := searchScan{match: match, deadline: deadline}
	versions := map[string]*revision{}
	var selected []*revision
	scanned, total := 0, 0
	// A version is read at its first eligible occurrence. Later copies
	// update the attribution without spending the scan budget again.
historyLoop:
	for i := range rows {
		t := &rows[i]
		if t.ID >= h.before || scan.expired() {
			break
		}
		active := t.ID > h.after && (b["heads"] != true || t.Head) && (b["leaves"] != true || t.Leaf)
		if active {
			scanned++
		}
		tree, err := s.cas.Tree(t.hash)
		if err != nil {
			return nil, err
		}
		for _, e := range tree {
			if scan.expired() {
				break historyLoop
			}
			if !filter(e.Path) {
				continue
			}
			key := e.SHA256 + e.Path
			v := versions[key]
			if v == nil {
				v = &revision{entry: e, origin: t}
				versions[key] = v
			}
			if !active {
				continue
			}
			first := v.latest == nil
			v.latest = t
			if !first {
				continue
			}
			capHits := 3
			if explicit && path != "" && !strings.ContainsAny(path, "*?[") && (path == e.Path || ignore && strings.EqualFold(path, e.Path)) {
				capHits = offset + limit
			}
			if err := scan.read(s.cas, v, capHits); err != nil {
				return nil, err
			}
			if len(v.hits) > 0 {
				selected = append(selected, v)
				total += len(v.hits)
			}
		}
	}
	slices.SortFunc(selected, func(a, b *revision) int {
		if c := cmp.Compare(b.latest.ID, a.latest.ID); c != 0 {
			return c
		}
		return strings.Compare(a.entry.Path, b.entry.Path)
	})
	type hit struct {
		*revision
		lineHit
	}
	paths := []string{}
	queues := map[string][]hit{}
	for _, v := range selected {
		name := v.entry.Path
		if len(queues[name]) == 0 {
			paths = append(paths, name)
		}
		for _, line := range v.hits {
			queues[name] = append(queues[name], hit{v, line})
		}
	}
	matches := []M{}
	ids := []int{}
	for rank, seen := 0, 0; seen < total && len(matches) < limit; rank++ {
		for _, p := range paths {
			if rank >= len(queues[p]) {
				continue
			}
			hit := queues[p][rank]
			seen++
			if seen <= offset {
				continue
			}
			matches = append(matches, M{"origin_trace_id": hit.origin.ID, "origin_author": hit.origin.Author, "latest_trace_id": hit.latest.ID, "author": hit.latest.Author, "path": p, "line": nullable(hit.line), "text": hit.text})
			if id := hit.origin.ID; id > 0 {
				ids = append(ids, id)
			}
			if explicit && hit.latest.ID > 0 {
				ids = append(ids, hit.latest.ID)
			}
			if len(matches) == limit {
				break
			}
		}
	}
	out := M{"matches": matches, "offset": offset, "hits": total,
		"scanned_traces": scanned, "scanned_blobs": scan.blobs, "skipped_large": scan.skipped,
		"timed_out": scan.timed, "per_file_capped": scan.capped,
		"truncated": scan.timed || scan.capped || scan.skipped > 0 || total > offset+len(matches)}
	return out, s.recordAccess(m, "search", ids, M{"pattern": pattern, "hits": len(matches), "path": path, "trace": ref}, nil)
}

func snippet(line string, at int) string {
	start, end := at, at
	for i := 0; i < 60 && start > 0; i++ {
		_, n := utf8.DecodeLastRuneInString(line[:start])
		start -= n
	}
	for i := 0; i < 140 && end < len(line); i++ {
		_, n := utf8.DecodeRuneInString(line[end:])
		end += n
	}
	s := line[start:end]
	if start > 0 {
		s = "..." + s
	}
	if end < len(line) {
		s += "..."
	}
	return strings.Clone(s)
}

type lineHit struct {
	line int
	text string
}

type searchScan struct {
	match          func(string) int
	deadline       time.Time
	blobs, skipped int
	capped, timed  bool
}

func (scan *searchScan) expired() bool {
	scan.timed = time.Now().After(scan.deadline)
	return scan.timed
}

func (scan *searchScan) read(cas *workspace.CAS, v *revision, limit int) error {
	e := v.entry
	if scan.match(e.Path) >= 0 {
		v.hits = append(v.hits, lineHit{0, "[path match]"})
	}
	if e.Size > 512<<10 {
		scan.skipped++
		return nil
	}
	buf, err := cas.Read(e.SHA256)
	if err != nil {
		return err
	}
	scan.blobs++
	text, ok := workspace.Text(buf, 512<<10)
	if !ok {
		return nil
	}
	for i := 1; text != "" && !scan.expired(); i++ {
		line, rest, _ := strings.Cut(text, "\n")
		text = rest
		line = strings.TrimSuffix(line, "\r")
		if loc := scan.match(line); loc >= 0 {
			if len(v.hits) == limit {
				scan.capped = true
				break
			}
			v.hits = append(v.hits, lineHit{i, snippet(line, loc)})
		}
	}
	return nil
}

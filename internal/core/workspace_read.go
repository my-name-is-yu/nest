package core

import (
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/my-name-is-yu/nest/internal/workspace"
)

func resultLimit(value any, fallback, ceiling int) (int, error) {
	if value == nil {
		return fallback, nil
	}
	n, err := strconv.Atoi(workspaceArg(value))
	if err != nil || n <= 0 || n >= 1<<53 {
		return 0, fail(400, "Expected positive limit")
	}
	return min(n, ceiling), nil
}

func traceParents(traces []Trace) map[int]bool {
	parents := map[int]bool{}
	for _, trace := range traces {
		if trace.ParentID != nil {
			parents[*trace.ParentID] = true
		}
	}
	return parents
}

func (s *Store) workspaceLog(m Session, g Group, body M) (any, error) {
	limit, err := resultLimit(body["limit"], 50, 500)
	if err != nil {
		return nil, err
	}
	all, err := s.groupTraces(g.ID)
	if err != nil {
		return nil, err
	}
	byID := map[int]Trace{}
	for _, t := range all {
		byID[t.ID] = t
	}
	since := 0
	if v, ok := body["since"]; ok {
		t, err := s.workspaceTrace(m.ID, v)
		if err != nil {
			return nil, err
		}
		since = t.ID
	}
	ancestors := map[int]bool{}
	if v, ok := body["ancestors"]; ok {
		t, err := s.workspaceTrace(m.ID, v)
		if err != nil {
			return nil, err
		}
		for {
			ancestors[t.ID] = true
			if t.ParentID == nil {
				break
			}
			t = byID[*t.ParentID]
		}
	}
	seen := map[int]bool{}
	if body["unaccessed"] == true {
		ids, err := s.contentIDs(m.ID)
		if err != nil {
			return nil, err
		}
		for _, id := range ids {
			seen[id] = true
		}
	}
	parents := traceParents(all)
	show := []Trace{}
	for _, t := range all {
		if t.ID <= since || body["author"] != nil && body["author"] != t.Author || len(ancestors) > 0 && !ancestors[t.ID] || body["leaves"] == true && parents[t.ID] || body["unaccessed"] == true && (t.Author == m.ID || seen[t.ID]) {
			continue
		}
		show = append(show, t)
	}
	show = show[max(0, len(show)-limit):]
	ids := make([]int, len(show))
	for i, t := range show {
		ids[i] = t.ID
		if body["stat"] != true {
			continue
		}
		parent := g.SeedWorkTreeHash
		if t.ParentID != nil {
			parent = byID[*t.ParentID].TreeHash
		}
		before, err := s.cas.Tree(parent)
		if err != nil {
			return nil, err
		}
		after, err := s.cas.Tree(t.TreeHash)
		if err != nil {
			return nil, err
		}
		summary, err := workspace.DiffSummary(before, after, s.cas.Read)
		if err != nil {
			return nil, err
		}
		show[i].Stat = &summary.Stat
	}
	err = s.tx(func(tx *Store) error {
		if err := tx.recordAccess(m, "log", ids, M{"filters": body, "count": len(ids)}, nil); err != nil {
			return err
		}
		unseen, err := tx.hasUnseenPeer(m.ID)
		if err != nil || unseen {
			return err
		}
		_, err = tx.db.Exec("UPDATE sessions SET env_cursor_trace_id=max(env_cursor_trace_id,?) WHERE id=?", g.LastTraceID, m.ID)
		return err
	})
	return M{"group": g.ID, "total": len(all), "latest_trace_id": g.LastTraceID, "traces": show}, err
}

func (s *Store) workspaceDiff(m Session, g Group, body M, local bool) (any, error) {
	ids := []int{}
	endpoint := func(value any) (string, []workspace.Entry, error) {
		if value == "work" && local {
			return "work", nil, nil
		}
		t, err := s.resolveTrace(m, value)
		if err != nil {
			return "", nil, err
		}
		hash, label := g.SeedWorkTreeHash, "seed"
		if t != nil {
			ids = append(ids, t.ID)
			hash = t.TreeHash
			label = fmt.Sprintf("t%d", t.ID)
		}
		entries, err := s.cas.Tree(hash)
		return label, workspace.FilterTree(entries, str(body["path"])), err
	}
	from, a, err := endpoint(body["from"])
	if err != nil {
		return nil, err
	}
	to, b, err := endpoint(body["to"])
	if err != nil {
		return nil, err
	}
	result := M{"from": from, "to": to}
	var grants []workspace.Entry
	if local {
		if (a == nil) == (b == nil) {
			return nil, fail(400, "Expected one work endpoint")
		}
		grants = a
		if grants == nil {
			grants = b
		}
		result["tree"] = grants
	} else {
		d, err := workspace.DiffSummary(a, b, s.cas.Read)
		if err != nil {
			return nil, err
		}
		result["diff"], result["stat"], result["files"], result["added"], result["removed"] = d.Diff, d.Stat, d.Files, d.Added, d.Removed
	}
	event := M{"from": from, "to": to, "stat_only": body["stat"] == true}
	if path, ok := body["path"]; ok {
		event["path"] = path
	}
	return result, s.recordAccess(m, "diff", ids, event, grants)
}

func (s *Store) workspaceSearch(m Session, body M) (any, error) {
	return s.searchBefore(m, body, time.Now().Add(250*time.Millisecond))
}

func (s *Store) searchBefore(m Session, body M, deadline time.Time) (any, error) {
	limit, err := resultLimit(body["limit"], 40, 200)
	if err != nil {
		return nil, err
	}
	pattern, ok := body["pattern"].(string)
	if !ok {
		return nil, fail(400, "Expected pattern")
	}
	ignoreCase := body["ignore_case"] == true
	match, err := workspace.Matcher(pattern, body["fixed"] == true, ignoreCase)
	if err != nil {
		return nil, fail(400, err.Error())
	}
	pathMatch := workspace.PathFilter(str(body["path"]), ignoreCase)
	var explicit *Trace
	if v, ok := body["trace"]; ok {
		t, err := s.workspaceTrace(m.ID, v)
		if err != nil {
			return nil, err
		}
		explicit = &t
	}
	all, err := s.groupTraces(m.GroupID)
	if err != nil {
		return nil, err
	}
	parents := traceParents(all)
	heads := map[string]int{}
	for _, t := range all {
		heads[t.Author] = t.ID
	}
	if explicit != nil {
		all = []Trace{*explicit}
	}

	// Keep insertion order while coalescing identical revisions at the same path.
	type version struct {
		entry       workspace.Entry
		first, last *Trace
	}
	versions := []*version{}
	byKey := map[string]*version{}
	timeout := fail(400, "Search timed out; narrow --path/--trace or use --fixed")
	for i := range all {
		if time.Now().After(deadline) {
			return nil, timeout
		}
		t := &all[i]
		if body["leaves"] == true && parents[t.ID] || body["heads"] == true && heads[t.Author] != t.ID {
			continue
		}
		entries, err := s.cas.Tree(t.TreeHash)
		if err != nil {
			return nil, err
		}
		for _, e := range entries {
			if time.Now().After(deadline) {
				return nil, timeout
			}
			if !pathMatch(e.Path) {
				continue
			}
			key := e.SHA256 + e.Path
			if v, ok := byKey[key]; ok {
				v.last = t
				continue
			}
			v := &version{entry: e, first: t, last: t}
			byKey[key] = v
			versions = append(versions, v)
		}
	}
	matches := []M{}
	ids := []int{}
	seen := map[int]bool{}
	if explicit != nil {
		ids = append(ids, explicit.ID)
		seen[explicit.ID] = true
	}
	for _, v := range versions {
		if time.Now().After(deadline) {
			return nil, timeout
		}
		hit := func(line any, text string) {
			for _, id := range []int{v.first.ID, v.last.ID} {
				if !seen[id] {
					ids = append(ids, id)
					seen[id] = true
				}
			}
			matches = append(matches, M{"origin_trace_id": v.first.ID, "origin_author": v.first.Author,
				"latest_trace_id": v.last.ID, "author": v.last.Author, "path": v.entry.Path, "line": line, "text": preview(text)})
		}
		if match(v.entry.Path) {
			hit(nil, "[path match]")
			if len(matches) == limit {
				break
			}
		}
		if v.entry.Size > 512<<10 {
			continue
		}
		buf, err := s.cas.Read(v.entry.SHA256)
		if err != nil {
			return nil, err
		}
		text, ok := workspace.Text(buf, 512<<10)
		if !ok {
			continue
		}
		for i := 1; text != ""; i++ {
			if time.Now().After(deadline) {
				return nil, timeout
			}
			line, rest, newline := strings.Cut(text, "\n")
			text = rest
			if newline {
				line = strings.TrimSuffix(line, "\r")
			}
			if match(line) {
				hit(i, line)
				if len(matches) == limit {
					break
				}
			}
		}
		if len(matches) == limit {
			break
		}
	}
	if time.Now().After(deadline) {
		return nil, timeout
	}
	event := M{"pattern": pattern, "hits": len(matches), "trace_ids": ids}
	for _, k := range []string{"path", "trace"} {
		if v, ok := body[k]; ok {
			event[k] = v
		}
	}
	return M{"matches": matches}, s.recordAccess(m, "search", ids, event, nil)
}

func preview(s string) string {
	n := 0
	for i, r := range s {
		n += utf16.RuneLen(r)
		if n > 200 {
			return s[:i]
		}
	}
	return s
}

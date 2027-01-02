package core

import (
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"time"

	"github.com/my-name-is-yu/nest/internal/model"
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

type logEntry struct {
	ID         int    `json:"id"`
	Author     string `json:"author"`
	Seq        int    `json:"seq"`
	ParentID   *int   `json:"parent_id"`
	Files      int    `json:"files_count"`
	Bytes      int64  `json:"total_bytes"`
	Changed    int    `json:"changed_files_count"`
	Skipped    int    `json:"skipped_total"`
	Reads      int    `json:"reads"`
	Created    string `json:"created_at"`
	Head       bool   `json:"head"`
	Leaf       bool   `json:"leaf"`
	New        bool   `json:"new"`
	Stat       string `json:"stat,omitempty"`
	hash, base string
}

type traceRange struct{ after, before int }

var timestamp = regexp.MustCompile(`^(\d{4}[-/]\d|\d{9,}|\d\d:)`)

func (s *Store) bounds(m Session, g Group, b M) (traceRange, error) {
	h := traceRange{before: g.LastTraceID + 1}
	for _, key := range []string{"after", "before"} {
		v, ok := b[key]
		if !ok {
			continue
		}
		if timestamp.MatchString(workspaceArg(v)) {
			return h, fail(400, "--after/--before expects a trace ref (e.g. t12, self), not a timestamp")
		}
		t, err := s.resolveTrace(m, v)
		if err != nil {
			return h, err
		}
		id := 0
		if t != nil {
			id = t.ID
		}
		if key == "after" {
			h.after = id
		} else {
			h.before = min(h.before, id)
		}
	}
	return h, nil
}

// Both classifications refer to the entire group at the snapshot boundary.
const headExpr = `NOT EXISTS(SELECT 1 FROM traces h WHERE h.group_id=t.group_id AND h.author=t.author AND h.id>t.id AND h.id<=?)`
const leafExpr = `NOT EXISTS(SELECT 1 FROM traces c WHERE c.parent_id=t.id AND c.id<=?)`

func (s *Store) stats(from, to, path string, n int) ([]string, error) {
	a, err := s.cas.Tree(from)
	if err != nil {
		return nil, err
	}
	b, err := s.cas.Tree(to)
	if err != nil {
		return nil, err
	}
	summary, err := workspace.DiffSummary(workspace.FilterTree(a, path), workspace.FilterTree(b, path), s.cas.Read, "", true)
	if err != nil {
		return nil, err
	}
	files := summary.ByChurn()
	out := []string{}
	for _, f := range files[:min(n, len(files))] {
		out = append(out, f.Text)
	}
	if len(files) > n {
		out = append(out, fmt.Sprintf("... +%d more files", len(files)-n))
	}
	return out, nil
}

func (s *Store) logPopulation(m Session, g Group) (M, []model.Peer, []model.Peer, error) {
	l := g.configuredLimits()
	var working, idle, blocked, hibernated, retired, active, waiting int
	err := s.db.QueryRow(`SELECT count(*) FILTER (WHERE `+activeSession+`),
		count(*) FILTER (WHERE mode!='passive'),
		count(*) FILTER (WHERE transport='rex' AND state='working'),
		count(*) FILTER (WHERE transport='rex' AND state='idle'),
		count(*) FILTER (WHERE transport='rex' AND state='blocked'),
		count(*) FILTER (WHERE transport='rex' AND state='stopped' AND stop_outcome='hibernated'),
		count(*) FILTER (WHERE mode!='passive' AND state='retired'),
		count(*) FILTER (WHERE transport='rex' AND state NOT IN ('retired','stopped') AND lifecycle='active'),
		count(*) FILTER (WHERE transport='rex' AND state NOT IN ('retired','stopped') AND lifecycle='waiting')
		FROM sessions WHERE group_id=?`, m.GroupID).Scan(&l.Active, &l.Registered, &working, &idle, &blocked, &hibernated, &retired, &active, &waiting)
	if err != nil {
		return nil, nil, nil, err
	}
	population := M{
		"active_sessions": l.Active, "session_cap": l.SessionCap, "fork_limit": l.ForkLimit, "forks_remaining": l.remaining(),
		"active": active, "waiting": waiting, "working": working, "idle": idle, "blocked": blocked, "hibernated": hibernated, "retired": retired, "other_active": l.Active - working - idle - blocked,
	}
	scanPeer := func(r scanner) (p model.Peer, err error) {
		err = r.Scan(&p.ID, &p.State, &p.Lifecycle, &p.EmitSeq, &p.LatestTraceID, &p.CreatedAt, &p.AgeSeconds)
		return
	}
	peers, err := collect(s.db, scanPeer, `SELECT id,CASE WHEN state='stopped' THEN 'hibernated' ELSE state END,
		lifecycle,emit_seq,latest_trace_id,created_at,
		max(0,cast(unixepoch('subsec')-unixepoch(created_at,'subsec') AS INTEGER))
		FROM sessions WHERE group_id=? AND id!=? AND mode!='passive'
		AND (state NOT IN ('stopped','retired') OR (state='stopped' AND stop_outcome='hibernated'))
		ORDER BY created_at,id`, m.GroupID, m.ID)
	if err != nil {
		return nil, nil, nil, err
	}
	retiredPeers, err := collect(s.db, scanPeer, `SELECT id,'retired',lifecycle,emit_seq,latest_trace_id,created_at,
		max(0,cast(unixepoch('subsec')-unixepoch(created_at,'subsec') AS INTEGER))
		FROM sessions WHERE group_id=? AND id!=? AND mode!='passive' AND state='retired'
		ORDER BY updated_at DESC,id`, m.GroupID, m.ID)
	return population, peers, retiredPeers, err
}

func (s *Store) workspaceLog(m Session, g Group, b M, population M, peers, retiredPeers []model.Peer) (any, error) {
	limit, err := resultLimit(b["limit"], 20, 200)
	if err != nil {
		return nil, err
	}
	bounds, err := s.bounds(m, g, b)
	if err != nil {
		return nil, err
	}
	ancestor := -1
	if v, ok := b["ancestors"]; ok {
		t, err := s.resolveTrace(m, v)
		if err != nil {
			return nil, err
		}
		ancestor = 0
		if t != nil {
			ancestor = t.ID
		}
	}
	var total int
	if err := s.db.QueryRow("SELECT count(*) FROM traces WHERE group_id=? AND id<=?", g.ID, g.LastTraceID).Scan(&total); err != nil {
		return nil, err
	}
	rows, err := collect(s.db, func(r scanner) (t logEntry, err error) {
		err = r.Scan(&t.ID, &t.Author, &t.Seq, &t.ParentID, &t.hash, &t.base, &t.Files, &t.Bytes, &t.Changed, &t.Skipped, &t.Reads, &t.Created, &t.Head, &t.Leaf, &t.New)
		return
	}, `WITH RECURSIVE lineage(id) AS (
 VALUES(?) UNION ALL SELECT t.parent_id FROM traces t JOIN lineage l ON t.id=l.id WHERE t.parent_id IS NOT NULL
 ), page AS (
 SELECT t.id,t.author,t.seq,t.parent_id,t.tree_hash,coalesce(p.tree_hash,?) AS base,
 t.files_count,t.total_bytes,t.changed_files_count,t.skipped_total,json_array_length(t.accessed_trace_ids_json),t.created_at,
 `+headExpr+` AS head,`+leafExpr+` AS leaf,
 t.author<>? AND NOT EXISTS(SELECT 1 FROM session_trace_access WHERE session_id=? AND trace_id=t.id AND kind IN ('show','diff','pull','seed')) AS unread
 FROM traces t LEFT JOIN traces p ON p.id=t.parent_id
 WHERE t.group_id=? AND t.id>? AND t.id<? AND (?='' OR t.author=?) AND (?=-1 OR t.id IN lineage)
 )
 SELECT * FROM page WHERE (? OR head) AND (? OR leaf) AND (? OR unread) ORDER BY id DESC LIMIT ?`,
		ancestor, g.SeedWorkTreeHash, g.LastTraceID, g.LastTraceID, m.ID, m.ID, g.ID, bounds.after, bounds.before, str(b["author"]), str(b["author"]), ancestor,
		b["heads"] != true, b["leaves"] != true, b["unaccessed"] != true, limit)
	if err != nil {
		return nil, err
	}
	result := M{"group": g.ID, "session_id": m.ID, "population": population, "peers": peers, "retired_peers": retiredPeers,
		"lifecycle": m.Lifecycle, "unattended": g.Unattended, "deadline_at": g.DeadlineAt,
		"total": total, "latest_trace_id": g.LastTraceID, "traces": rows, "showing": len(rows)}
	if g.DeadlineAt != nil {
		result["time_remaining_seconds"] = int(g.remaining(time.Now()) / time.Second)
	}
	if len(rows) > 0 {
		low := rows[len(rows)-1].ID
		var count, first, last int
		err = s.db.QueryRow(`SELECT count(*),coalesce(min(t.id),0),coalesce(max(t.id),0)
 FROM sessions s JOIN traces t ON t.group_id=s.group_id WHERE s.id=? AND t.id<? AND `+unseenCondition, m.ID, low).Scan(&count, &first, &last)
		if err != nil {
			return nil, err
		}
		if count > 0 {
			result["unseen_older"], result["unseen_first"], result["unseen_last"], result["cursor"] = count, first, last, m.WakeCursorTraceID
		}
	}
	if b["reverse"] == true {
		slices.Reverse(rows)
	}
	ids := make([]int, len(rows))
	lines, size := 0, 0
	for i, t := range rows {
		ids[i] = t.ID
		if b["stat"] != true || result["stat_truncated"] == true {
			continue
		}
		stats, err := s.stats(t.base, t.hash, "", 8)
		if err != nil {
			return nil, err
		}
		for j, line := range stats {
			if j == 8 {
				line += fmt.Sprintf(" (use 'nest show t%d')", t.ID)
			}
			if lines >= 199 || size+len(line)+3 > 16<<10-80 {
				result["stat_truncated"] = true
				break
			}
			rows[i].Stat += "  " + line + "\n"
			lines++
			size += len(line) + 3
		}
	}
	return result, s.recordAccess(m, "log", ids, M{"filters": b, "count": len(ids)}, nil)
}

func snapshot(t *Trace, g Group) (string, string) {
	if t == nil {
		return "seed", g.SeedWorkTreeHash
	}
	return fmt.Sprintf("t%d", t.ID), t.TreeHash
}

func (s *Store) workspaceDiff(m Session, g Group, b M, tree bool) (any, error) {
	var ids []int
	var trees [2][]workspace.Entry
	result := M{}
	local := b["from"] == "work" || b["to"] == "work"
	if tree && !local || b["from"] == "work" && b["to"] == "work" {
		return nil, fail(400, "Expected one work endpoint")
	}
	for i, k := range []string{"from", "to"} {
		if b[k] == "work" {
			result[k] = "work"
			continue
		}
		t, err := s.resolveTrace(m, b[k])
		if err != nil {
			return nil, err
		}
		if t != nil {
			ids = append(ids, t.ID)
		}
		label, hash := snapshot(t, g)
		result[k] = label
		if local && !tree {
			continue
		}
		entries, err := s.cas.Tree(hash)
		if err != nil {
			return nil, err
		}
		trees[i] = workspace.FilterTree(entries, str(b["path"]))
		if tree {
			result["tree"] = trees[i]
			grants := trees[i]
			if b["stat"] == true {
				grants = slices.DeleteFunc(slices.Clone(grants), func(e workspace.Entry) bool { return e.Size > workspace.MaxDiffFile })
			}
			if err := s.tx(func(tx *Store) error { return tx.grantTree(m.ID, grants) }); err != nil {
				return nil, err
			}
		}
	}
	if tree {
		return result, nil
	}
	stat := b["stat"] == true
	var files int
	if local {
		// The client reports only the count and resolved endpoints, never private entries.
		n, err := strconv.Atoi(workspaceArg(b["files"]))
		if err != nil || n < 0 {
			return nil, fail(400, "Expected changed file count")
		}
		files = n
	} else {
		d, err := workspace.DiffSummary(trees[0], trees[1], s.cas.Read, str(result["to"]), stat)
		if err != nil {
			return nil, err
		}
		files = d.Files
		result["stat"], result["added"], result["removed"] = d.Stat, d.Added, d.Removed
		if !stat {
			result["diff"] = d.Diff
		}
		if len(d.Omitted) > 0 {
			result["omitted_files"] = d.Omitted
		}
	}
	result["files"] = files
	kind := "diff"
	if stat || files == 0 {
		kind = "diff_stat"
	}
	return result, s.recordAccess(m, kind, ids, M{"from": result["from"], "to": result["to"], "path": b["path"], "files": files}, nil)
}

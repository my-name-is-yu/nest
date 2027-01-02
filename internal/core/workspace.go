package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/my-name-is-yu/nest/internal/model"
	"github.com/my-name-is-yu/nest/internal/workspace"
)

type Trace struct {
	ID                int                     `json:"id"`
	GroupID           string                  `json:"group_id"`
	Author            string                  `json:"author"`
	Seq               int                     `json:"seq"`
	TreeHash          string                  `json:"tree_hash"`
	ParentID          *int                    `json:"parent_id"`
	AccessedTraceIDs  []int                   `json:"accessed_trace_ids"`
	SearchedTraceIDs  []int                   `json:"searched_trace_ids"`
	ChangedFilesCount int                     `json:"changed_files_count"`
	SkippedTotal      int                     `json:"skipped_total"`
	Skipped           []workspace.SkippedFile `json:"skipped"`
	FilesCount        int                     `json:"files_count"`
	TotalBytes        int64                   `json:"total_bytes"`
	CreatedAt         string                  `json:"created_at"`
}

func (s *Store) grant(id, hash string) error {
	_, err := s.db.Exec("INSERT OR IGNORE INTO session_allowed_blobs(session_id,sha256) VALUES(?,?)", id, hash)
	return err
}

func (s *Store) allowed(id, hash string) (bool, error) {
	var yes bool
	err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM session_allowed_blobs WHERE session_id=? AND sha256=?)", id, hash).Scan(&yes)
	return yes, err
}

func (s *Store) grantTree(id string, tree []workspace.Entry) error {
	for _, e := range tree {
		if err := s.grant(id, e.SHA256); err != nil {
			return err
		}
	}
	return nil
}

const selectTraces = "SELECT id,group_id,author,seq,tree_hash,parent_id,accessed_trace_ids_json,searched_trace_ids_json,changed_files_count,skipped_total,skipped_json,files_count,total_bytes,created_at FROM traces"

func scanTrace(r scanner) (Trace, error) {
	var t Trace
	var access, searched, skipped string
	err := r.Scan(&t.ID, &t.GroupID, &t.Author, &t.Seq, &t.TreeHash, &t.ParentID, &access, &searched, &t.ChangedFilesCount, &t.SkippedTotal, &skipped, &t.FilesCount, &t.TotalBytes, &t.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Trace{}, fail(404, "Unknown trace")
	}
	if err != nil {
		return Trace{}, err
	}
	if err := json.Unmarshal([]byte(access), &t.AccessedTraceIDs); err != nil {
		return Trace{}, err
	}
	if err := json.Unmarshal([]byte(searched), &t.SearchedTraceIDs); err != nil {
		return Trace{}, err
	}
	if err := json.Unmarshal([]byte(skipped), &t.Skipped); err != nil {
		return Trace{}, err
	}
	return t, nil
}

func (s *Store) trace(id int) (Trace, error) {
	return scanTrace(s.db.QueryRow(selectTraces+" WHERE id=?", id))
}

func currentParent(member Session) *int {
	if member.LatestTraceID != 0 {
		return &member.LatestTraceID
	}
	if member.SeedTraceID != 0 {
		return &member.SeedTraceID
	}
	return nil
}

// JSON numbers arrive as float64. Keep large IDs and limits in decimal form
// without rounding fractional inputs to integers.
func workspaceArg(value any) string {
	if n, ok := value.(float64); ok {
		return strconv.FormatFloat(n, 'f', -1, 64)
	}
	return fmt.Sprint(value)
}

// A nil result denotes the group seed, including the parent of a root trace.
func (s *Store) resolveTrace(member Session, ref any) (*Trace, error) {
	name, parent, ok := workspace.ParseRef(workspaceArg(ref))
	if !ok {
		return nil, fail(404, "Unknown trace")
	}
	var id *int
	switch name {
	case "self":
		id = currentParent(member)
	case "seed":
		return nil, nil
	default:
		n, err := strconv.Atoi(strings.TrimPrefix(name, "t"))
		if err != nil {
			return nil, fail(404, "Unknown trace")
		}
		id = &n
	}
	if id == nil {
		if parent {
			return nil, fail(400, "seed has no parent")
		}
		return nil, nil
	}
	t, err := s.trace(*id)
	if err != nil {
		return nil, err
	}
	if t.GroupID != member.GroupID {
		return nil, fail(404, "Unknown trace")
	}
	if parent {
		if t.ParentID == nil {
			return nil, nil
		}
		t, err = s.trace(*t.ParentID)
		if err != nil {
			return nil, err
		}
	}
	return &t, nil
}

func (s *Store) provenance(id string, search bool) ([]int, error) {
	kinds := "kind IN ('show','diff','pull')"
	if search {
		kinds = "kind='search'"
	}
	return collect(s.db, func(r scanner) (id int, err error) { err = r.Scan(&id); return },
		"SELECT DISTINCT trace_id FROM session_trace_access WHERE session_id=? AND "+kinds+" ORDER BY trace_id", id)
}

func (s *Store) recordAccess(member Session, kind string, ids []int, payload M, grants []workspace.Entry) error {
	accessKind := kind
	if kind == "checkout" {
		accessKind = "pull"
	}
	return s.tx(func(t *Store) error {
		if err := t.grantTree(member.ID, grants); err != nil {
			return err
		}
		if _, err := t.db.Exec("UPDATE sessions SET read_seq=read_seq+1 WHERE id=?", member.ID); err != nil {
			return err
		}
		at := now()
		seen := map[int]bool{}
		peerIDs := []int{}
		for _, tid := range ids {
			if seen[tid] {
				continue
			}
			seen[tid] = true
			res, err := t.db.Exec(`INSERT INTO session_trace_access(session_id,trace_id,kind,first_accessed_at,last_accessed_at,access_count)
 SELECT ?,id,?,?,?,1 FROM traces WHERE id=? AND author<>? AND group_id=? ON CONFLICT(session_id,trace_id,kind) DO UPDATE SET
 last_accessed_at=excluded.last_accessed_at,access_count=access_count+1`, member.ID, accessKind, at, at, tid, member.ID, member.GroupID)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n > 0 {
				peerIDs = append(peerIDs, tid)
			}
		}
		if payload != nil && payload["trace_ids"] == nil {
			payload["trace_ids"] = peerIDs
		}
		switch accessKind {
		case "log", "show", "diff", "pull", "seed":
			_, err := t.db.Exec(`WITH gap AS (
 SELECT min(t.id) AS first_missing FROM sessions s JOIN traces t ON t.group_id=s.group_id
 WHERE s.id=? AND `+unseenCondition+`)
 UPDATE sessions SET wake_cursor_trace_id=max(wake_cursor_trace_id,coalesce((
 SELECT max(t.id) FROM traces t,gap WHERE t.group_id=sessions.group_id AND
 (gap.first_missing IS NULL OR t.id<gap.first_missing)),0)) WHERE id=?`, member.ID, member.ID)
			if err != nil {
				return err
			}
		}
		_, err := t.event("workspace."+kind, member.ID, member.GroupID, payload)
		return err
	})
}

func (s *Store) workspace(op, id string, body M) (any, error) {
	// The single SQLite connection serializes snapshots and access writes.
	// Immutable manifests and blobs are read with the connection released.
	var member Session
	var group Group
	var population M
	var peers, retiredPeers []model.Peer
	err := s.tx(func(t *Store) error {
		var err error
		member, err = t.session(id)
		if err != nil {
			return err
		}
		group, err = t.group(member.GroupID)
		if err == nil && op == "log" {
			population, peers, retiredPeers, err = t.logPopulation(member, group)
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	switch op {
	case "init":
		input, err := s.cas.Tree(group.InputTreeHash)
		if err != nil {
			return nil, err
		}
		seed, err := s.cas.Tree(member.SeedTreeHash)
		if err != nil {
			return nil, err
		}
		err = s.tx(func(t *Store) error {
			if err := t.grantTree(id, input); err != nil {
				return err
			}
			return t.grantTree(id, seed)
		})
		return M{"session_id": id, "group_id": group.ID, "emit_seq": member.EmitSeq, "parent_trace_id": currentParent(member),
			"input_tree_hash": group.InputTreeHash, "input_tree": input, "work_seed_tree": seed}, err
	case "emit":
		return s.emitTrace(id, body)
	case "pull":
		t, err := s.resolveTrace(member, body["trace"])
		if err != nil {
			return nil, err
		}
		if t == nil {
			return nil, fail(400, "pull requires a trace")
		}
		tree, err := s.cas.Tree(t.TreeHash)
		if err != nil {
			return nil, err
		}
		err = s.recordAccess(member, "pull", []int{t.ID}, M{"trace_id": t.ID}, tree)
		return M{"trace": *t, "tree": tree}, err
	case "checkout":
		return s.workspaceCheckout(member, group, body)
	case "show":
		return s.workspaceShow(member, group, body)
	case "log":
		return s.workspaceLog(member, group, body, population, peers, retiredPeers)
	case "search":
		return s.workspaceSearch(member, group, body)
	case "diff", "tree":
		return s.workspaceDiff(member, group, body, op == "tree")
	default:
		return nil, fail(404, "Not found")
	}
}

func (s *Store) workspaceCheckout(member Session, group Group, body M) (any, error) {
	t, err := s.resolveTrace(member, body["trace"])
	if err != nil {
		return nil, err
	}
	label, hash := snapshot(t, group)
	paths := []string{}
	if v, ok := body["paths"]; ok && (decode(v, &paths) != nil || paths == nil) {
		return nil, fail(400, "Invalid paths")
	}
	for i, p := range paths {
		clean, ok := workspace.CleanPath(p)
		if !ok {
			return nil, fail(400, "Invalid path: "+p)
		}
		paths[i] = clean
	}
	force, ok := body["force"].(bool)
	if _, present := body["force"]; present && !ok {
		return nil, fail(400, "Invalid force")
	}
	if len(paths) == 0 && !force {
		selfHash := or(member.SeedTreeHash, group.SeedWorkTreeHash)
		if parent := currentParent(member); parent != nil {
			self, err := s.trace(*parent)
			if err != nil {
				return nil, err
			}
			selfHash = self.TreeHash
		}
		if str(body["work_tree_hash"]) != selfHash {
			return nil, fail(409, "Work has unemitted local edits; run 'nest emit' to save, 'nest diff' to inspect, or pass --force")
		}
	}
	tree, err := s.cas.Tree(hash)
	if err != nil {
		return nil, err
	}
	mode := "full"
	if len(paths) > 0 {
		mode = "selective"
		var missing string
		tree, missing = workspace.SelectPaths(tree, paths)
		if missing != "" {
			return nil, fail(404, "Path not found in "+label+": "+missing)
		}
	}
	var tid any
	var ids []int
	if t != nil {
		tid, ids = t.ID, []int{t.ID}
	}
	var total int64
	for _, e := range tree {
		total += e.Size
	}
	payload := M{"ref": label, "trace_id": tid, "mode": mode, "paths": paths, "files": len(tree), "force": force}
	if err := s.recordAccess(member, "checkout", ids, payload, tree); err != nil {
		return nil, err
	}
	return M{"ref": label, "trace": t, "trace_id": tid, "mode": mode, "paths": paths,
		"tree": tree, "files": len(tree), "total_bytes": total, "force": force}, nil
}

func (s *Store) emitTrace(id string, body M) (any, error) {
	var entries []workspace.Entry
	raw, err := json.Marshal(body["entries"])
	if err != nil || json.Unmarshal(raw, &entries) != nil || entries == nil {
		return nil, fail(400, "Invalid entries")
	}
	skipped := []workspace.SkippedFile{}
	if value, ok := body["skipped"]; ok {
		raw, err := json.Marshal(value)
		if err != nil || json.Unmarshal(raw, &skipped) != nil || skipped == nil || len(skipped) > 64 {
			return nil, fail(400, "Invalid skipped files (maximum 64)")
		}
		for _, f := range skipped {
			if !f.Valid() {
				return nil, fail(400, "Invalid skipped files (maximum 64)")
			}
		}
	}
	skippedTotal := len(skipped)
	if v, ok := body["skipped_total"]; ok {
		n, err := strconv.Atoi(workspaceArg(v))
		if err != nil || n < len(skipped) {
			return nil, fail(400, "Invalid skipped_total")
		}
		skippedTotal = n
	}
	var trace Trace
	err = s.tx(func(t *Store) error {
		m, err := t.session(id)
		if err != nil {
			return err
		}
		g, err := t.group(m.GroupID)
		if err != nil {
			return err
		}
		if g.Stopped {
			return fail(409, "Group stopped")
		}
		var total int64
		for _, e := range entries {
			ok, err := t.allowed(id, e.SHA256)
			if err != nil {
				return err
			}
			if !ok || !t.cas.Has(e.SHA256) {
				return fail(403, "Upload blobs before emitting")
			}
			total += e.Size
		}
		hash, err := t.cas.PutTree(entries)
		if err != nil {
			return fail(400, err.Error())
		}
		previous := m.SeedTreeHash
		if m.LatestTraceID != 0 {
			prior, err := t.trace(m.LatestTraceID)
			if err != nil {
				return err
			}
			previous = prior.TreeHash
		}
		if hash == previous {
			msg := "Empty diff"
			if skippedTotal > 0 {
				msg += fmt.Sprintf(" (skipped %d oversized files)", skippedTotal)
			}
			return fail(409, msg)
		}
		before, err := t.cas.Tree(previous)
		if err != nil {
			return err
		}
		changed := len(workspace.ChangedPaths(before, entries))
		searches, err := t.provenance(id, true)
		if err != nil {
			return err
		}
		searchJSON, _ := json.Marshal(searches)
		ids, err := t.provenance(id, false)
		if err != nil {
			return err
		}
		accessJSON, _ := json.Marshal(ids)
		skippedJSON, _ := json.Marshal(skipped)
		at := now()
		var tid int
		err = t.db.QueryRow(`INSERT INTO traces(group_id,author,seq,tree_hash,parent_id,accessed_trace_ids_json,searched_trace_ids_json,changed_files_count,skipped_total,skipped_json,files_count,total_bytes,created_at)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`, g.ID, id, m.EmitSeq+1, hash, currentParent(m), string(accessJSON), string(searchJSON), changed, skippedTotal, string(skippedJSON), len(entries), total, at).Scan(&tid)
		if err != nil {
			return err
		}
		if _, err = t.db.Exec(`UPDATE sessions SET latest_trace_id=?,emit_seq=emit_seq+1,idle_wake_streak=0,read_wake_streak=0,last_activity_at=? WHERE id=?`, tid, at, id); err != nil {
			return err
		}
		if _, err = t.db.Exec("UPDATE groups SET last_trace_id=?,updated_at=? WHERE id=?", tid, at, g.ID); err != nil {
			return err
		}
		if _, err = t.event("workspace.emit", id, g.ID, M{"trace_id": tid}); err != nil {
			return err
		}
		trace, err = t.trace(tid)
		return err
	})
	return M{"trace": trace}, err
}

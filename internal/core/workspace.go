package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/my-name-is-yu/nest/internal/workspace"
)

type Trace struct {
	ID               int                     `json:"id"`
	GroupID          string                  `json:"group_id"`
	Author           string                  `json:"author"`
	Seq              int                     `json:"seq"`
	TreeHash         string                  `json:"tree_hash"`
	ParentID         *int                    `json:"parent_id"`
	AccessedTraceIDs []int                   `json:"accessed_trace_ids"`
	Skipped          []workspace.SkippedFile `json:"skipped"`
	FilesCount       int                     `json:"files_count"`
	TotalBytes       int64                   `json:"total_bytes"`
	CreatedAt        string                  `json:"created_at"`
	Stat             *string                 `json:"stat,omitempty"`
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

const selectTraces = "SELECT id,group_id,author,seq,tree_hash,parent_id,accessed_trace_ids_json,skipped_json,files_count,total_bytes,created_at FROM traces"

func scanTrace(r scanner) (Trace, error) {
	var t Trace
	var access, skipped string
	err := r.Scan(&t.ID, &t.GroupID, &t.Author, &t.Seq, &t.TreeHash, &t.ParentID, &access, &skipped, &t.FilesCount, &t.TotalBytes, &t.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Trace{}, fail(404, "Unknown trace")
	}
	if err != nil {
		return Trace{}, err
	}
	if err := json.Unmarshal([]byte(access), &t.AccessedTraceIDs); err != nil {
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

func (s *Store) groupTraces(group string) ([]Trace, error) {
	return collect(s.db, scanTrace, selectTraces+" WHERE group_id=? ORDER BY id", group)
}

func (s *Store) dag(group string) (any, error) {
	g, err := s.group(group)
	if err != nil {
		return nil, err
	}
	sessions, err := s.sessions(group, true)
	if err != nil {
		return nil, err
	}
	traces, err := s.groupTraces(group)
	if err != nil {
		return nil, err
	}
	accesses, err := collect(s.db, func(r scanner) (M, error) {
		var id, kind, first, last string
		var tid, count int
		if err := r.Scan(&id, &tid, &kind, &first, &last, &count); err != nil {
			return nil, err
		}
		return M{"session_id": id, "trace_id": tid, "kind": kind, "first_accessed_at": first, "last_accessed_at": last, "access_count": count}, nil
	}, `SELECT a.session_id, trace_id, kind, first_accessed_at, last_accessed_at, access_count
 FROM session_trace_access a JOIN sessions s ON s.id=a.session_id
 WHERE s.group_id=? ORDER BY a.session_id,trace_id,kind`, group)
	return M{"group": g, "sessions": sessions, "traces": traces, "accesses": accesses}, err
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

var refForm = regexp.MustCompile(`^(t?[0-9]+|seed|parent|self)(\^*)$`)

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
	match := refForm.FindStringSubmatch(workspaceArg(ref))
	if match == nil {
		return nil, fail(404, "Unknown trace")
	}
	var id *int
	switch match[1] {
	case "self":
		if member.LatestTraceID == 0 {
			return nil, fail(409, "No emission yet")
		}
		id = &member.LatestTraceID
	case "parent":
		id = currentParent(member)
	case "seed":
	default:
		value, err := strconv.Atoi(strings.TrimPrefix(match[1], "t"))
		if err != nil {
			return nil, fail(404, "Unknown trace")
		}
		id = &value
	}
	for n := len(match[2]); ; n-- {
		if id == nil {
			if n == 0 {
				return nil, nil
			}
			return nil, fail(404, "Unknown trace")
		}
		t, err := s.trace(*id)
		if err != nil {
			return nil, err
		}
		if t.GroupID != member.GroupID {
			return nil, fail(404, "Unknown trace")
		}
		if n == 0 {
			return &t, nil
		}
		id = t.ParentID
	}
}

func (s *Store) workspaceTrace(id string, ref any) (Trace, error) {
	member, err := s.session(id)
	if err != nil {
		return Trace{}, err
	}
	t, err := s.resolveTrace(member, ref)
	if err != nil {
		return Trace{}, err
	}
	if t == nil {
		return Trace{}, fail(404, "Unknown trace")
	}
	return *t, nil
}

func (s *Store) contentIDs(id string) ([]int, error) {
	return collect(s.db, func(r scanner) (id int, err error) {
		err = r.Scan(&id)
		return id, err
	}, `SELECT DISTINCT trace_id FROM session_trace_access WHERE session_id=?
 AND kind IN ('search','diff','pull') ORDER BY trace_id`, id)
}

// Access to metadata suppresses wakes. Only returned file contents confer blob access.
func (s *Store) recordAccess(member Session, kind string, ids []int, payload M, grants []workspace.Entry) error {
	return s.tx(func(t *Store) error {
		if err := t.grantTree(member.ID, grants); err != nil {
			return err
		}
		at := now()
		seen := map[int]bool{}
		for _, tid := range ids {
			if seen[tid] {
				continue
			}
			seen[tid] = true
			_, err := t.db.Exec(`INSERT INTO session_trace_access(session_id,trace_id,kind,first_accessed_at,last_accessed_at,access_count)
 VALUES(?,?,?,?,?,1) ON CONFLICT(session_id,trace_id,kind) DO UPDATE SET
 last_accessed_at=excluded.last_accessed_at,access_count=access_count+1`, member.ID, tid, kind, at, at)
			if err != nil {
				return err
			}
		}
		_, err := t.event("workspace."+kind, member.ID, member.GroupID, payload)
		return err
	})
}

func (s *Store) workspace(op, id string, body M) (any, error) {
	member, err := s.session(id)
	if err != nil {
		return nil, err
	}
	group, err := s.group(member.GroupID)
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
		t, err := s.workspaceTrace(id, body["trace"])
		if err != nil {
			return nil, err
		}
		tree, err := s.cas.Tree(t.TreeHash)
		if err != nil {
			return nil, err
		}
		err = s.recordAccess(member, "pull", []int{t.ID}, M{"trace_id": t.ID}, tree)
		return M{"trace": t, "tree": tree}, err
	case "log":
		return s.workspaceLog(member, group, body)
	case "search":
		return s.workspaceSearch(member, body)
	case "diff", "tree":
		return s.workspaceDiff(member, group, body, op == "tree")
	default:
		return nil, fail(404, "Not found")
	}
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
		if err != nil || json.Unmarshal(raw, &skipped) != nil || skipped == nil || len(skipped) > 256 {
			return nil, fail(400, "Invalid skipped files (maximum 256)")
		}
		for _, f := range skipped {
			if !f.Valid() {
				return nil, fail(400, "Invalid skipped files (maximum 256)")
			}
		}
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
			if len(skipped) > 0 {
				msg += fmt.Sprintf(" (skipped %d oversized files)", len(skipped))
			}
			return fail(409, msg)
		}
		ids, err := t.contentIDs(id)
		if err != nil {
			return err
		}
		accessJSON, _ := json.Marshal(ids)
		skippedJSON, _ := json.Marshal(skipped)
		at := now()
		var tid int
		err = t.db.QueryRow(`INSERT INTO traces(group_id,author,seq,tree_hash,parent_id,accessed_trace_ids_json,skipped_json,files_count,total_bytes,created_at)
 VALUES(?,?,?,?,?,?,?,?,?,?) RETURNING id`, g.ID, id, m.EmitSeq+1, hash, currentParent(m), string(accessJSON), string(skippedJSON), len(entries), total, at).Scan(&tid)
		if err != nil {
			return err
		}
		if _, err = t.db.Exec(`UPDATE sessions SET latest_trace_id=?,emit_seq=emit_seq+1,empty_wake_streak=0,
 emitted_in_current_turn=1,last_activity_at=? WHERE id=?`, tid, at, id); err != nil {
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
	return M{"trace": trace, "skipped": skipped, "skipped_files": skipped}, err
}

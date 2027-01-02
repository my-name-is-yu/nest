package core

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/my-name-is-yu/nest/internal/model"
	"github.com/my-name-is-yu/nest/internal/workspace"
	_ "modernc.org/sqlite"
)

type Session = model.Session
type M = map[string]any
type Group struct {
	ID               string  `json:"id"`
	Stopped          bool    `json:"stopped"`
	SessionCap       *int    `json:"session_cap"`
	MaxForks         *limit  `json:"max_forks"`
	DurationSeconds  *int    `json:"duration_seconds"`
	DeadlineAt       *string `json:"deadline_at"`
	Unattended       bool    `json:"unattended"`
	InitialLifecycle string  `json:"initial_lifecycle"`
	LastTraceID      int     `json:"last_trace_id"`
	InputTreeHash    string  `json:"input_tree_hash"`
	SeedWorkTreeHash string  `json:"seed_work_tree_hash"`
	Brief            *string `json:"brief"`
	Authorization    *string `json:"authorization"`
	Guidance         *string `json:"guidance"`
	WakeGuidance     *string `json:"wake_guidance"`
	DefaultEnv       *string `json:"default_env"`
	UpdatedAt        string  `json:"updated_at"`
}

const DefaultGuidance = "Optimize for substantive progress on the underlying problem, prioritizing its highest-leverage unsolved bottlenecks over easy-to-verify peripheral refinements, rather than producing a satisfactory-looking deliverable. Evaluate research opportunities by their expected contribution to the underlying problem, including the value of information gained through experimentation."
const DefaultWakeObservationPrefix = "Environmental changes are observations, not assignments."

func (g Group) EffectiveGuidance() string {
	if g.Guidance == nil {
		return DefaultGuidance
	}
	return strings.Join(strings.Fields(*g.Guidance), " ")
}

func (g Group) EffectiveWakeGuidance() string {
	if g.WakeGuidance != nil {
		return strings.Join(strings.Fields(*g.WakeGuidance), " ")
	}
	if eg := g.EffectiveGuidance(); eg != "" {
		return DefaultWakeObservationPrefix + " " + eg
	}
	return ""
}

type apiError struct {
	code    int
	msg     string
	details M
}

func (e *apiError) Error() string     { return e.msg }
func fail(code int, msg string) error { return &apiError{code, msg, nil} }

const timeLayout = "2006-01-02T15:04:05.000Z"

func now() string      { return time.Now().UTC().Format(timeLayout) }
func str(x any) string { s, _ := x.(string); return s }
func or(x, d string) string {
	if x == "" {
		return d
	}
	return x
}
func nullable[T comparable](v T) any {
	var z T
	if z == v {
		return nil
	}
	return v
}
func token(n int) string     { b := make([]byte, n); rand.Read(b); return hex.EncodeToString(b) }
func digest(s string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(s))) }

type DB interface {
	Query(string, ...any) (*sql.Rows, error)
	QueryRow(string, ...any) *sql.Row
	Exec(string, ...any) (sql.Result, error)
}
type Store struct {
	db  DB
	cas *workspace.CAS
}

//go:embed schema.sql
var schema string

func checkSchema(db *sql.DB) (fresh bool, err error) {
	var version, count, appID int
	if err = db.QueryRow("PRAGMA application_id").Scan(&appID); err != nil {
		return false, err
	}
	if err = db.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return false, err
	}
	if err = db.QueryRow("SELECT count(*) FROM sqlite_schema").Scan(&count); err != nil {
		return false, err
	}
	fresh = count == 0 && version == 0 && appID == 0
	if !fresh && (count == 0 || appID != 0x4e455354 || version != 5) {
		return false, errors.New("unrecognized database; use a fresh NEST_HOME")
	}
	return fresh, nil
}

var ErrStoreBusy = errors.New("cannot verify database with pending SQLite journal")
var ErrStorePath = errors.New("database or its parent directory is not writable")

// OpenStore creates NEST_HOME and its ancestors. SQLite needs write and
// search access beside an existing database to create its WAL.
func storeParentWritable(home, path string) bool {
	home, err := filepath.Abs(home)
	if err != nil || path == home || strings.HasPrefix(home, path+"/") {
		return false
	}
	dir := filepath.Dir(path)
	for dir == home || strings.HasPrefix(home, dir+"/") {
		if _, err := os.Lstat(dir); !os.IsNotExist(err) {
			break
		}
		dir = filepath.Dir(dir)
	}
	info, err := os.Stat(dir)
	return err == nil && info.IsDir() && syscall.Access(dir, 3) == nil
}

// CheckStore checks offline compatibility without creating a database or SQLite
// sidecars. Immutable reads ignore journals, so skip potentially stale data.
func CheckStore(home, dbPath string) error {
	if dbPath == ":memory:" {
		return nil
	}
	path, err := filepath.Abs(or(dbPath, filepath.Join(home, "nest.sqlite")))
	if err != nil || strings.HasSuffix(dbPath, "/") {
		return ErrStorePath
	}
	// Lstat distinguishes an absent file from a dangling symlink.
	if _, err := os.Lstat(path); os.IsNotExist(err) {
		if !storeParentWritable(home, path) {
			return ErrStorePath
		}
		return nil
	}
	path, err = filepath.EvalSymlinks(path)
	if err != nil || !storeParentWritable(home, path) {
		return ErrStorePath
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || syscall.Access(path, 6) != nil {
		return ErrStorePath
	}
	for _, suffix := range []string{"-wal", "-journal"} {
		info, err := os.Stat(path + suffix)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		if info.Size() > 0 {
			return ErrStoreBusy
		}
	}
	uri := url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro&immutable=1"}
	db, err := sql.Open("sqlite", uri.String())
	if err != nil {
		return err
	}
	defer db.Close()
	_, err = checkSchema(db)
	return err
}

func OpenStore(home, dbPath string) (*Store, error) {
	dbPath = or(dbPath, filepath.Join(home, "nest.sqlite"))
	if err := os.MkdirAll(home, 0700); err != nil {
		return nil, err
	}
	if dbPath != ":memory:" {
		f, err := os.OpenFile(dbPath, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		if err == nil {
			f.Close()
		} else if !os.IsExist(err) {
			return nil, err
		}
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	ok := false
	defer func() {
		if !ok {
			db.Close()
		}
	}()
	fresh, err := checkSchema(db)
	if err != nil {
		return nil, err
	}
	if _, err = db.Exec("PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON;PRAGMA busy_timeout=5000"); err != nil {
		return nil, err
	}
	s := &Store{db: db}
	if fresh {
		if err = s.tx(func(t *Store) error { _, err := t.db.Exec(schema); return err }); err != nil {
			return nil, err
		}
	}
	s.cas, err = workspace.NewCAS(filepath.Join(home, "cas"))
	if err != nil {
		return nil, err
	}
	ok = true
	return s, nil
}
func (s *Store) Close() error { return s.db.(*sql.DB).Close() }
func (s *Store) tx(fn func(*Store) error) error {
	db, outer := s.db.(*sql.DB)
	if !outer {
		return fn(s)
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	t := *s
	t.db = tx
	if err := fn(&t); err != nil {
		return err
	}
	return tx.Commit()
}

type scanner interface{ Scan(...any) error }

func scanID(r scanner) (id string, err error) {
	err = r.Scan(&id)
	return
}

func collect[T any](db DB, scan func(scanner) (T, error), query string, args ...any) ([]T, error) {
	rows, err := db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []T{}
	for rows.Next() {
		item, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

const groupSelect = "SELECT id,stopped,session_cap,max_forks,duration_seconds,deadline_at,unattended,initial_lifecycle,last_trace_id,input_tree_hash,seed_work_tree_hash,brief,authorization,guidance,wake_guidance,default_env,updated_at FROM groups"

func scanGroup(r scanner) (g Group, e error) {
	e = r.Scan(&g.ID, &g.Stopped, &g.SessionCap, &g.MaxForks, &g.DurationSeconds, &g.DeadlineAt, &g.Unattended, &g.InitialLifecycle, &g.LastTraceID, &g.InputTreeHash, &g.SeedWorkTreeHash, &g.Brief, &g.Authorization, &g.Guidance, &g.WakeGuidance, &g.DefaultEnv, &g.UpdatedAt)
	return
}
func (s *Store) group(id string) (Group, error) {
	g, e := scanGroup(s.db.QueryRow(groupSelect+" WHERE id=?", id))
	if errors.Is(e, sql.ErrNoRows) {
		e = fail(404, "Unknown group")
	}
	return g, e
}
func (s *Store) groups() ([]Group, error) {
	return collect(s.db, scanGroup, groupSelect+" ORDER BY id")
}

var groupRE = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$")
var handleRE = regexp.MustCompile("^[a-z0-9][a-z0-9._-]{0,47}$")

func validID(id string) bool {
	return handleRE.MatchString(id) && id != "system" && id != "all" && id != "admin" && id != "nest"
}
func (s *Store) ensure(id string) (Group, error) {
	if !groupRE.MatchString(id) {
		return Group{}, fail(400, "Invalid group ID")
	}
	if _, err := s.db.Exec("INSERT OR IGNORE INTO groups(id,updated_at) VALUES(?,?)", id, now()); err != nil {
		return Group{}, err
	}
	return s.group(id)
}
func (s *Store) setGroup(id string, b M) (Group, error) {
	err := s.tx(func(t *Store) error {
		g, e := t.ensure(id)
		if e != nil {
			return e
		}
		if e = t.configureLifecycle(&g, b); e != nil {
			return e
		}
		patch := M{}
		for _, key := range []string{"session_cap", "max_forks", "brief", "default_env", "stopped", "input_tree_hash", "seed_work_tree_hash"} {
			if v, ok := b[key]; ok {
				patch[key] = v
			}
		}
		if v, ok := b["authorization"]; ok {
			text, valid := v.(string)
			if !valid && v != nil {
				return fail(400, "Expected authorization text")
			}
			patch["authorization"] = nullable(strings.TrimSpace(text))
		}
		for _, key := range []string{"guidance", "wake_guidance"} {
			if v, ok := b[key]; ok {
				switch text := v.(type) {
				case nil:
					patch[key] = nil
				case string:
					patch[key] = strings.TrimSpace(text)
				default:
					return fail(400, "Expected "+key+" text")
				}
			}
		}
		raw, e := json.Marshal(patch)
		if e != nil {
			return e
		}
		if json.Unmarshal(raw, &g) != nil || g.SessionCap != nil && *g.SessionCap < 0 {
			return fail(400, "Expected nonnegative integer limits (max_forks also accepts unlimited)")
		}
		for _, key := range []string{"input_tree_hash", "seed_work_tree_hash"} {
			if h := str(b[key]); h != "" {
				if g.LastTraceID != 0 {
					return fail(409, "Cannot change baseline after first trace")
				}
				tree, e := s.cas.Tree(h)
				if e != nil {
					return e
				}
				members, e := t.sessions(id, true)
				if e != nil {
					return e
				}
				if key == "seed_work_tree_hash" {
					if _, e = t.db.Exec("UPDATE sessions SET seed_tree_hash=? WHERE group_id=? AND seed_trace_id IS NULL", h, id); e != nil {
						return e
					}
				}
				for _, m := range members {
					if e = t.grantTree(m.ID, tree); e != nil {
						return e
					}
				}
			}
		}
		_, e = t.db.Exec(`UPDATE groups SET stopped=?,session_cap=?,max_forks=?,
 duration_seconds=?,deadline_at=?,unattended=?,initial_lifecycle=?,brief=?,authorization=?,
 guidance=?,wake_guidance=?,default_env=?,input_tree_hash=?,seed_work_tree_hash=?,updated_at=? WHERE id=?`,
			g.Stopped, g.SessionCap, g.MaxForks, g.DurationSeconds, g.DeadlineAt, g.Unattended, g.InitialLifecycle, g.Brief, g.Authorization,
			g.Guidance, g.WakeGuidance, g.DefaultEnv, g.InputTreeHash, g.SeedWorkTreeHash, now(), id)
		return e
	})
	if err != nil {
		return Group{}, err
	}
	return s.group(id)
}

const sessionSelect = `SELECT coalesce(id,''),
coalesce(group_id,''),
coalesce(host,''),
CASE WHEN COALESCE((SELECT online FROM host_states WHERE name=s.host),1) THEN 'online' ELSE 'offline' END,
coalesce(environment,''),
coalesce(harness,''),
coalesce(provider,''),
coalesce(mode,''),
coalesce(transport,''),
coalesce(native_id,''),
coalesce(resume_command_json,'null'),
coalesce(rex_session_id,''),
coalesce(rex_block_id,''),
coalesce(cwd,''),
coalesce(model,''),
coalesce(description,''),
coalesce(state,''),lifecycle,
coalesce(blocked_kind,''),
coalesce(state_reason,''),
coalesce(stop_outcome,''),
coalesce(trust_tier,''),
coalesce(created_by,''),
coalesce(latest_trace_id,0),
coalesce(seed_trace_id,0),
coalesce(emit_seq,0),
read_seq,read_wake_streak,idle_wake_streak,
coalesce(wake_cursor_trace_id,0),
coalesce(last_wake_at,0),
coalesce(seed_tree_hash,''),
coalesce(last_activity_at,''),
coalesce(created_at,''),
coalesce(updated_at,'') FROM sessions s`

func scanSession(r scanner) (s Session, err error) {
	var cmd string
	err = r.Scan(&s.ID, &s.GroupID, &s.Host, &s.HostStatus, &s.Environment, &s.Harness, &s.Provider, &s.Mode, &s.Transport, &s.NativeID, &cmd, &s.RexSessionID, &s.RexBlockID, &s.CWD, &s.Model, &s.Description, &s.State, &s.Lifecycle, &s.BlockedKind, &s.StateReason, &s.StopOutcome, &s.TrustTier, &s.CreatedBy, &s.LatestTraceID, &s.SeedTraceID, &s.EmitSeq, &s.ReadSeq, &s.ReadWakeStreak, &s.IdleWakeStreak, &s.WakeCursorTraceID, &s.LastWakeAt, &s.SeedTreeHash, &s.LastActivityAt, &s.CreatedAt, &s.UpdatedAt)
	if err == nil {
		err = json.Unmarshal([]byte(cmd), &s.ResumeCommand)
	}
	return
}
func (s *Store) session(id string) (Session, error) {
	a, e := scanSession(s.db.QueryRow(sessionSelect+" WHERE id=?", id))
	if errors.Is(e, sql.ErrNoRows) {
		e = fail(404, "Unknown session")
	}
	return a, e
}
func (s *Store) sessions(group string, retired bool) ([]Session, error) {
	return collect(s.db, scanSession, sessionSelect+" WHERE (?='' OR group_id=?) AND (? OR state!='retired') ORDER BY updated_at DESC,id", group, group, retired)
}
func commandJSON(v any) (any, error) {
	if v == nil {
		return nil, nil
	}
	data, e := json.Marshal(v)
	if e != nil {
		return nil, e
	}
	var args []string
	if e = json.Unmarshal(data, &args); e != nil {
		return nil, fail(400, "Invalid resume command")
	}
	if args == nil {
		return nil, nil
	}
	return string(data), nil
}

var trust = map[string]int{"human": 3, "standard": 2, "untrusted": 1}

func (s *Store) register(b M) (a Session, tok string, err error) {
	id := strings.ToLower(strings.TrimSpace(str(b["id"])))
	if !validID(id) {
		return a, "", fail(400, "Invalid handle "+id)
	}
	if _, ok := b["trust_tier"]; ok && trust[str(b["trust_tier"])] == 0 {
		return a, "", fail(400, "Invalid trust tier")
	}
	raw, e := json.Marshal(b)
	if e != nil {
		return a, "", e
	}
	if e = json.Unmarshal(raw, &a); e != nil {
		return a, "", fail(400, "Invalid session")
	}
	a.ID = id
	a.GroupID = or(strings.TrimSpace(a.GroupID), "default")
	a.Host = or(strings.ToLower(strings.TrimSpace(a.Host)), "local")
	a.Environment = or(strings.TrimSpace(a.Environment), "local")
	a.Mode = or(a.Mode, "passive")
	a.Transport = or(a.Transport, "none")
	a.Harness = or(a.Harness, "manual")
	a.TrustTier = or(a.TrustTier, "standard")
	a.State = or(a.State, "idle")
	cmd, e := commandJSON(b["resume_command"])
	if e != nil {
		return a, "", e
	}
	err = s.tx(func(t *Store) error {
		g, e := t.ensure(a.GroupID)
		if e != nil {
			return e
		}
		switch v, ok := b["lifecycle"]; {
		case ok:
			if !validLifecycle(v) {
				return fail(400, "Expected lifecycle active or waiting")
			}
			a.Lifecycle = str(v)
		case a.Mode != "managed" || a.Transport != "rex":
			a.Lifecycle = "waiting"
		default:
			a.Lifecycle = or(g.InitialLifecycle, "active")
		}
		if old, e := t.session(id); e == nil {
			if old.GroupID != a.GroupID {
				return fail(409, "Workspace group is immutable")
			}
			return fail(409, fmt.Sprintf("Session %q already exists", id))
		}
		if a.SeedTraceID != 0 {
			tr, e := t.trace(a.SeedTraceID)
			if e != nil || tr.GroupID != g.ID {
				return fail(404, "Unknown trace")
			}
		}
		var hash any
		if b["issue_token"] != false {
			tok = token(24)
			hash = digest(tok)
		}
		at := now()
		if a.Mode != "passive" && g.DurationSeconds != nil && *g.DurationSeconds > 0 && g.DeadlineAt == nil {
			if _, e = t.db.Exec("UPDATE groups SET deadline_at=?,updated_at=? WHERE id=?", deadlineAfter(*g.DurationSeconds), at, g.ID); e != nil {
				return e
			}
		}
		_, e = t.db.Exec(`INSERT INTO sessions(id,group_id,host,environment,harness,provider,mode,transport,native_id,resume_command_json,rex_session_id,rex_block_id,cwd,model,description,state,lifecycle,blocked_kind,state_reason,trust_tier,created_by,seed_tree_hash,seed_trace_id,wake_cursor_trace_id,auth_token_hash,last_activity_at,created_at,updated_at)
 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, g.ID, a.Host, a.Environment, a.Harness, nullable(a.Provider), a.Mode, a.Transport, nullable(a.NativeID), cmd, nullable(a.RexSessionID), nullable(a.RexBlockID), a.CWD, nullable(a.Model), a.Description, a.State, a.Lifecycle, nullable(a.BlockedKind), nullable(a.StateReason), a.TrustTier, or(a.CreatedBy, "human"), or(a.SeedTreeHash, g.SeedWorkTreeHash), nullable(a.SeedTraceID), g.LastTraceID, hash, at, at, at)
		if e != nil {
			return e
		}
		if a.SeedTraceID != 0 {
			_, e = t.db.Exec(`WITH RECURSIVE lineage(id) AS (
 VALUES(?) UNION ALL SELECT t.parent_id FROM traces t JOIN lineage l ON t.id=l.id WHERE t.parent_id IS NOT NULL)
 INSERT INTO session_trace_access(session_id,trace_id,kind,first_accessed_at,last_accessed_at)
 SELECT ?,id,'seed',?,? FROM lineage`, a.SeedTraceID, id, at, at)
			if e != nil {
				return e
			}
		}
		if _, e = t.workspace("init", id, M{}); e != nil {
			return e
		}
		payload := M{
			"session_id": id, "host": a.Host, "environment": a.Environment, "harness": a.Harness,
			"provider": nullable(a.Provider), "mode": a.Mode, "transport": a.Transport, "cwd": a.CWD,
			"created_by": or(a.CreatedBy, "human"),
		}
		if callerTraceID, _ := b["caller_trace_id"].(int); callerTraceID > 0 {
			payload["caller_trace_id"] = callerTraceID
		}
		_, e = t.event("session.registered", or(a.CreatedBy, id), g.ID, payload)
		return e
	})
	if err == nil {
		a, err = s.session(id)
	}
	return
}

func (s *Store) update(id string, b M, source string) (Session, error) {
	err := s.tx(func(t *Store) error {
		a, e := t.session(id)
		if e != nil {
			return e
		}
		if g, ok := b["group_id"]; ok && g != a.GroupID {
			return fail(409, "Workspace group is immutable")
		}
		old, kind, desc := a.State, a.BlockedKind, a.Description
		switching := str(b["state"]) != ""
		if switching {
			a.State = str(b["state"])
			if a.State != "blocked" {
				a.BlockedKind = ""
			}
			if a.State == "working" || a.State == "idle" {
				a.StopOutcome = ""
				if old == "working" || a.State == "working" {
					a.StateReason = ""
				}
			}
		}
		for k, p := range map[string]*string{"cwd": &a.CWD, "native_id": &a.NativeID, "provider": &a.Provider, "description": &a.Description, "mode": &a.Mode, "transport": &a.Transport, "model": &a.Model, "blocked_kind": &a.BlockedKind, "state_reason": &a.StateReason, "stop_outcome": &a.StopOutcome, "rex_session_id": &a.RexSessionID, "rex_block_id": &a.RexBlockID} {
			if v, ok := b[k]; ok {
				*p = str(v)
			}
		}
		cmd, ok := b["resume_command"]
		if !ok {
			cmd = a.ResumeCommand
		}
		raw, e := commandJSON(cmd)
		if e != nil {
			return e
		}
		idle := old == "working" && a.State == "idle"
		at := now()
		if b["touch_activity"] == true || a.Description != desc || a.State != old && a.State != "retired" && !idle {
			a.LastActivityAt = at
		}
		_, e = t.db.Exec(`UPDATE sessions SET description=?,state=?,provider=?,blocked_kind=?,state_reason=?,stop_outcome=?,native_id=?,resume_command_json=?,rex_session_id=?,rex_block_id=?,cwd=?,model=?,transport=?,mode=?,last_activity_at=?,updated_at=? WHERE id=?`, a.Description, a.State, nullable(a.Provider), nullable(a.BlockedKind), nullable(a.StateReason), nullable(a.StopOutcome), nullable(a.NativeID), raw, nullable(a.RexSessionID), nullable(a.RexBlockID), a.CWD, nullable(a.Model), a.Transport, a.Mode, a.LastActivityAt, at, id)
		if e != nil {
			return e
		}
		if old == "working" && (idle || a.State == "stopped" || a.State == "retired") {
			if e = t.closeWake(id, idle || a.StopOutcome == "hibernated"); e != nil {
				return e
			}
		}
		if a.State == "retired" || switching && a.State == "stopped" && a.StopOutcome != "hibernated" {
			if _, e = t.db.Exec("UPDATE deliveries SET status='cancelled',last_error=? WHERE target_session=? AND status IN ('pending','held')", "Session "+a.State, id); e != nil {
				return e
			}
		}
		if old != a.State || a.State == "blocked" && a.BlockedKind != kind {
			p := M{"session_id": id, "from": old, "to": a.State}
			if a.BlockedKind != "" {
				p["blocked_kind"] = a.BlockedKind
			}
			if a.StateReason != "" {
				p["reason"] = a.StateReason
			}
			_, e = t.event("session.state_changed", or(source, id), a.GroupID, p)
		}
		return e
	})
	if err != nil {
		return Session{}, err
	}
	return s.session(id)
}

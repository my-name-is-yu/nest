package core

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/my-name-is-yu/nest/internal/credentials"
	"github.com/my-name-is-yu/nest/internal/rex"
	"github.com/my-name-is-yu/nest/internal/workspace"
)

type forkSpec struct {
	caller, seed, source string
	parent               int
	explicit             bool
}

func (s *Store) forkLimit(g Group, reserved int) error {
	n := g.MaxForks
	if n == nil {
		n = g.SessionCap
	}
	if n == nil {
		return nil
	}
	var count int
	if err := s.db.QueryRow("SELECT count(*) FROM sessions WHERE group_id=? AND mode!='passive'", g.ID).Scan(&count); err != nil {
		return err
	}
	if count+reserved >= *n {
		return fail(429, "Fork limit reached")
	}
	return nil
}
func (d *dispatcher) fork(id, source string) (any, error) {
	a, e := d.s.session(id)
	if e != nil {
		return nil, e
	}
	g, e := d.s.group(a.GroupID)
	if e != nil {
		return nil, e
	}
	if e = d.s.forkLimit(g, 0); e != nil {
		return nil, e
	}
	f := &forkSpec{caller: id, seed: g.SeedWorkTreeHash, source: source}
	switch source {
	case "clean":
	case "self":
		f.seed = a.SeedTreeHash
		f.parent = a.SeedTraceID
		if a.LatestTraceID != 0 {
			t, e := d.s.trace(a.LatestTraceID)
			if e != nil {
				return nil, e
			}
			f.seed = t.TreeHash
			f.parent = t.ID
		}
	default:
		t, e := d.s.workspaceTrace(id, source)
		if e != nil {
			return nil, e
		}
		f.explicit = true
		f.seed = t.TreeHash
		f.parent = t.ID
	}
	tier := "standard"
	if a.TrustTier == "untrusted" {
		tier = "untrusted"
	}
	_, e = d.spawn(M{"group_id": a.GroupID, "host": a.Host, "harness": a.Harness, "environment": a.Environment, "model": a.Model, "trust_tier": tier}, f)
	if e != nil {
		return nil, e
	}
	return M{"forked": true, "source": source}, nil
}

var safeCommand = regexp.MustCompile("^[a-zA-Z0-9_./-]+$")

func quote(x string) string { return "'" + strings.ReplaceAll(x, "'", "'\\''") + "'" }
func (d *dispatcher) cli(a Session) (cmd, ctx, base string, ok bool, note string) {
	bin, base, ok, note := d.r.CLI(a)
	cmd = bin
	if !safeCommand.MatchString(bin) {
		cmd = quote(bin)
	}
	ctx = "cli=" + quote(bin) + " --as " + a.ID
	if _, env, _, err := d.r.Resolve(a.Host, a.Environment, a.Harness); err == nil && env.Kind != "local" && base != "" {
		ctx += " url=" + base
	}
	return
}

func (d *dispatcher) setup(root string, g Group, id, seed string, parent int) error {
	work, input := filepath.Join(root, "work"), filepath.Join(root, "input")
	if e := workspace.Directory(root); e != nil {
		return e
	}
	for _, p := range []string{work, input} {
		if _, e := os.Lstat(p); !os.IsNotExist(e) {
			return fail(409, "Workspace already exists")
		}
	}
	for _, x := range []struct {
		path, hash string
		ro         bool
	}{{input, g.InputTreeHash, true}, {work, seed, false}} {
		tree, e := d.s.cas.Tree(x.hash)
		if e != nil {
			return e
		}
		if e = os.Mkdir(x.path, 0700); e != nil {
			return e
		}
		if e = workspace.Materialize(x.path, tree, d.s.cas.Read, x.ro); e != nil {
			return e
		}
	}
	meta := filepath.Join(work, ".nest")
	if e := workspace.Directory(meta); e != nil {
		return e
	}
	raw, e := json.Marshal(M{"session_id": id, "group_id": g.ID, "parent_trace_id": nullable(parent), "seq": 0, "input_tree_hash": g.InputTreeHash, "input_dir": input})
	if e != nil {
		return e
	}
	return os.WriteFile(filepath.Join(meta, "state.json"), raw, 0600)
}

// Reserve the fork budget before hibernating a peer or copying a tree.
// Other launches count this operation until registration or cancellation.
func (d *dispatcher) beginSpawn(id string, g Group, fork bool) (*operation, error) {
	if fork {
		reserved := 0
		for _, other := range d.busy {
			if other.group == g.ID && other.fork {
				reserved++
			}
		}
		if err := d.s.forkLimit(g, reserved); err != nil {
			return nil, err
		}
	}
	op, err := d.begin(id, g.ID)
	if err != nil {
		return nil, err
	}
	op.fork = fork
	return op, nil
}

func (d *dispatcher) spawn(b M, f *forkSpec) (any, error) {
	group := or(strings.TrimSpace(str(b["group_id"])), "default")
	tier := or(str(b["trust_tier"]), "standard")
	if !groupRE.MatchString(group) {
		return nil, fail(400, "Invalid group ID")
	}
	if trust[tier] == 0 {
		return nil, fail(400, "Invalid trust tier")
	}
	var g Group
	var host rex.Host
	var env rex.Environment
	var h rex.Harness
	var op *operation
	var id string
	e := d.do(func() error {
		var err error
		g, err = d.s.group(group)
		if x, ok := err.(*apiError); err != nil && (!ok || x.code != 404) {
			return err
		}
		envName := str(b["environment"])
		if envName == "" && g.DefaultEnv != nil {
			envName = *g.DefaultEnv
		}
		host, env, h, err = d.r.Resolve(or(str(b["host"]), "local"), or(envName, "local"), str(b["harness"]))
		if err != nil {
			return err
		}
		id = strings.ToLower(strings.TrimSpace(or(str(b["id"]), h.Name+"-"+token(3))))
		if !validID(id) {
			return fail(400, "Invalid handle "+id)
		}
		if _, err := d.s.session(id); err == nil {
			return fail(409, fmt.Sprintf("Session %q already exists", id))
		}
		if g.Stopped {
			return fail(429, fmt.Sprintf("Group %q is stopped", group))
		}
		if !d.r.Available() {
			return fail(503, "Rex is not available. Start Rex to spawn managed agents.")
		}
		if g.ID == "" {
			g, err = d.s.ensure(group)
			if err != nil {
				return err
			}
		}
		op, err = d.beginSpawn(id, g, f != nil)
		return err
	})
	if e != nil {
		return nil, e
	}
	creator, seed, parent := "human", g.SeedWorkTreeHash, 0
	if f != nil {
		creator, seed, parent = f.caller, f.seed, f.parent
	}
	defer d.schedule()
	defer func() {
		d.do(func() error {
			if d.busy[id] == op {
				d.abort(id)
			}
			return nil
		})
	}()
	if e = d.capacity(op); e != nil {
		return nil, e
	}
	registered := false
	cwd := str(b["cwd"])
	if host.Endpoint == "" && env.Kind == "local" {
		root, e := filepath.Abs(or(cwd, filepath.Join(d.home, "workspaces", group, id)))
		if e != nil {
			return nil, e
		}
		if f != nil {
			// Only roll back a private directory created by this fork. A
			// concurrent group edit can invalidate it during materialization.
			if e = workspace.Directory(filepath.Dir(root)); e != nil {
				return nil, e
			}
			if e = os.Mkdir(root, 0700); e != nil {
				return nil, e
			}
			defer func() {
				if !registered {
					report(workspace.RemoveTree(root))
				}
			}()
		}
		if e = d.setup(root, g, id, seed, parent); e != nil {
			return nil, e
		}
		cwd = filepath.Join(root, "work")
	} else {
		cwd = or(cwd, host.DefaultCWD)
	}
	var a Session
	var tok string
	e = d.do(func() error {
		if d.busy[id] != op {
			return context.Canceled
		}
		current, err := d.s.group(group)
		if err != nil {
			return err
		}
		if current.Stopped || current.InputTreeHash != g.InputTreeHash || current.SeedWorkTreeHash != g.SeedWorkTreeHash {
			return fail(409, "Group changed during launch")
		}
		if f != nil {
			if err = d.s.forkLimit(current, 0); err != nil {
				return err
			}
		}
		a, tok, err = d.s.register(M{"id": id, "group_id": group, "host": host.Name, "environment": env.Name, "harness": h.Name, "provider": h.Provider, "mode": "managed", "transport": "rex", "cwd": cwd, "model": b["model"], "description": strings.TrimSpace(str(b["description"])), "trust_tier": tier, "created_by": creator, "seed_tree_hash": seed, "seed_trace_id": parent})
		op.slot = false
		op.fork = false
		registered = err == nil
		return err
	})
	if e != nil {
		return nil, e
	}
	cmd, ctx, base, reachable, note := d.cli(a)
	header := "[nest session] id=" + id + " group=" + group
	if a.Host != "local" {
		header += " host=" + a.Host
	}
	if a.Environment != "local" {
		header += " env=" + a.Environment
	}
	header += " " + ctx
	result := M{"token": tok, "callback_reachable": reachable}
	if note != "" {
		result["callback_note"] = note
	}
	boot := ""
	e = credentials.Save(d.home, id, tok)
	if e == nil && env.Kind != "local" && reachable {
		var code, expiry string
		code, expiry, e = d.s.issue(id, env.EnvSecret)
		header += " claim=" + code
		result["claim_expires_at"] = expiry
		boot = "Bootstrap: curl -fsSL " + quote(strings.TrimRight(base, "/")+"/cli/bootstrap?url="+url.QueryEscape(base)) + " | sh -s -- " + code + " | "
	}
	if g.Brief != nil && *g.Brief != "" {
		header += " | Shared objective: " + strings.Join(strings.Fields(*g.Brief), " ")
	}
	prompt := header + " | " + boot + fmt.Sprintf("Workspace: input/ (read-only), work/ (private). Use %[1]s emit to publish a snapshot, %[1]s log to inspect history, search to find files, diff to compare, pull t<ID> to read under .nest/traces/, or fork [self|t<ID>|--clean] to start a peer. Resting sessions can wake on unseen peer changes.", cmd)
	if text := strings.TrimSpace(str(b["prompt"])); f == nil && text != "" {
		prompt += " | Entry context: " + text
	}
	if e != nil {
		report(d.finishOp(op, func() error {
			_, err := d.s.update(id, M{"state": "stopped", "state_reason": "Setup failed"}, "system")
			return err
		}))
		return nil, e
	}
	res, launchErr := d.r.Spawn(op.ctx, a, tok, prompt, str(b["rex_session"]), d.peers(a))
	e = d.finishOp(op, func() error {
		cur, err := d.s.session(id)
		if err != nil {
			return err
		}
		if cur.State == "retired" || cur.State == "stopped" {
			return fail(409, "Session closed during launch")
		}
		if launchErr != nil {
			state := "stopped"
			if cur.RexBlockID != "" || res.Uncertain {
				state = "unknown"
			}
			if _, err = d.s.update(id, M{"state": state, "state_reason": "Spawn failed"}, "system"); err != nil {
				return err
			}
			return fail(502, "Spawn failed: "+launchErr.Error())
		}
		patch := M{}
		if res.NativeID != "" {
			patch["native_id"] = res.NativeID
		}
		if res.State != "" && (cur.State == "unknown" || cur.State == "working" && res.State == "blocked") {
			patch["state"] = res.State
			patch["blocked_kind"] = res.BlockedKind
			patch["state_reason"] = res.Reason
		}
		if len(patch) > 0 {
			cur, err = d.s.update(id, patch, creator)
			if err != nil {
				return err
			}
		}
		if res.State == "blocked" && !res.Submitted {
			if err = d.s.target("session.init", creator, tier, id, M{"prompt": prompt, "reason": or(res.Reason, "blocked on startup")}); err != nil {
				return err
			}
		}
		if res.Reason != "" && res.State == "blocked" {
			result["blocked_reason"] = res.Reason
		}
		if len(res.Warnings) > 0 {
			result["warnings"] = res.Warnings
		}
		result["session"] = cur
		if f != nil && f.explicit {
			_, err = d.s.workspace("pull", f.caller, M{"trace": f.parent})
		}
		return err
	})
	if errors.Is(e, context.Canceled) {
		e = fail(409, "Launch cancelled")
	}
	return result, e
}

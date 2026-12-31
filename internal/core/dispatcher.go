package core

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"sync"
	"time"

	"github.com/my-name-is-yu/nest/internal/rex"
)

// Only the coordinator mutates lifecycle state. Rex calls run outside it;
// completion is conditional on the same operation still owning the session.
type dispatcher struct {
	s        *Store
	r        *rex.Runtime
	home     string
	ctx      context.Context
	cancel   context.CancelFunc
	wg       sync.WaitGroup
	jobs     chan func()
	ready    chan struct{}
	busy     map[string]*operation
	stopping map[string]bool
	retiring map[string]bool
	grace    time.Duration
	clock    func() time.Time
}
type operation struct {
	ctx       context.Context
	cancel    context.CancelFunc
	id, group string
	slot      bool
	fork      bool
}

func start(s *Store, r *rex.Runtime, home string) (*dispatcher, error) {
	if _, e := s.db.Exec("UPDATE deliveries SET status='pending' WHERE status='delivering'"); e != nil {
		return nil, e
	}
	ctx, cancel := context.WithCancel(context.Background())
	d := &dispatcher{s: s, r: r, home: home, ctx: ctx, cancel: cancel, jobs: make(chan func()), ready: make(chan struct{}, 1), busy: map[string]*operation{}, stopping: map[string]bool{}, retiring: map[string]bool{}, grace: 45 * time.Second, clock: time.Now}
	d.wg.Go(func() {
		for {
			select {
			case <-ctx.Done():
				return
			case fn := <-d.jobs:
				fn()
			}
		}
	})
	r.Start(ctx, d.hooks())
	d.wg.Go(d.drainLoop)
	d.schedule()
	return d, nil
}
func (d *dispatcher) close() { d.cancel(); d.wg.Wait(); d.r.Wait() }
func (d *dispatcher) do(fn func() error) error {
	done := make(chan error, 1)
	select {
	case <-d.ctx.Done():
		return d.ctx.Err()
	case d.jobs <- func() { done <- fn() }:
		return <-done
	}
}
func (d *dispatcher) schedule() {
	select {
	case d.ready <- struct{}{}:
	default:
	}
}
func (d *dispatcher) begin(id, group string) (*operation, error) {
	if d.busy[id] != nil || d.stopping[group] {
		return nil, fail(409, "Session launch or delivery in progress")
	}
	ctx, cancel := context.WithCancel(d.ctx)
	op := &operation{ctx: ctx, cancel: cancel, id: id, group: group}
	d.busy[id] = op
	return op, nil
}
func (d *dispatcher) abort(id string) {
	if o := d.busy[id]; o != nil {
		o.cancel()
		delete(d.busy, id)
	}
}
func (d *dispatcher) finishOp(o *operation, fn func() error) error {
	return d.do(func() error {
		if d.busy[o.id] != o {
			return fail(409, "Session operation cancelled")
		}
		defer d.abort(o.id)
		return fn()
	})
}
func (d *dispatcher) peers(a Session) int {
	if a.CWD == "" {
		return 0
	}
	target, e := filepath.Abs(a.CWD)
	if e != nil {
		return 1 // An ambiguous path cannot safely use the last thread.
	}
	all, e := d.s.sessions("", false)
	if e != nil {
		return 1
	}
	n := 0
	for _, v := range all {
		if v.ID == a.ID || v.Host != a.Host || v.Harness != a.Harness || v.CWD == "" {
			continue
		}
		if path, err := filepath.Abs(v.CWD); err != nil || path == target {
			n++
		}
	}
	return n
}
func report(err error) {
	if err != nil && !errors.Is(err, context.Canceled) {
		log.Printf("nest: %v", err)
	}
}
func (d *dispatcher) hooks() rex.Hooks {
	change := func(a Session, fn func(Session) error) {
		report(d.do(func() error {
			cur, e := d.s.session(a.ID)
			if e != nil {
				return e
			}
			if cur.Host != a.Host || cur.RexSessionID != a.RexSessionID || cur.RexBlockID != a.RexBlockID || cur.State == "retired" {
				return nil
			}
			return fn(cur)
		}))
	}
	return rex.Hooks{
		Sessions: func() []Session { a, e := d.s.sessions("", false); report(e); return a },
		Host: func(name string, on bool, reason string) {
			report(d.do(func() error {
				var old bool
				err := d.s.db.QueryRow("SELECT online FROM host_states WHERE name=?", name).Scan(&old)
				if errors.Is(err, sql.ErrNoRows) {
					old = true
				} else if err != nil {
					return err
				}
				var at any
				if on {
					at = now()
				}
				_, err = d.s.db.Exec(`INSERT INTO host_states VALUES(?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET online=excluded.online,last_seen_at=coalesce(excluded.last_seen_at,last_seen_at),last_error=excluded.last_error,updated_at=excluded.updated_at`, name, on, at, nullable(reason), now())
				if err == nil && old != on {
					kind := "host.online"
					p := M{"host": name}
					if !on {
						kind = "host.offline"
						p["error"] = reason
					}
					_, err = d.s.event(kind, "system", "", p)
				}
				return err
			}))
		},
		Mapped: func(ctx context.Context, a Session) error {
			return d.do(func() error {
				op := d.busy[a.ID]
				if op == nil || op.ctx != ctx || ctx.Err() != nil {
					return context.Canceled
				}
				op.slot = false
				_, err := d.s.update(a.ID, M{"state": "unknown", "stop_outcome": nil, "rex_session_id": a.RexSessionID, "rex_block_id": a.RexBlockID}, "rex_spawn")
				return err
			})
		},
		Status: func(a Session, st rex.Status) {
			change(a, func(cur Session) error {
				if cur.State == "stopped" || d.stopping[cur.GroupID] || st.State == "" {
					return nil
				}
				// A late readiness event or restart probe cannot confirm a stop.
				if unresolved(cur) && st.Outcome == "" && st.State != "stopped" {
					g, e := d.s.group(cur.GroupID)
					if e != nil || g.Stopped {
						return e
					}
				}
				if st.State == cur.State && st.BlockedKind == cur.BlockedKind && st.Reason == cur.StateReason && st.Outcome == cur.StopOutcome {
					return nil
				}
				p := M{"state": st.State, "state_reason": st.Reason, "blocked_kind": st.BlockedKind, "stop_outcome": st.Outcome}
				if st.Outcome != "" && st.State == "unknown" {
					p["rex_block_id"] = nil
					p["rex_session_id"] = nil
				}
				_, e := d.s.update(a.ID, p, "rex")
				if e != nil {
					return e
				}
				if st.State == "blocked" {
					_, e = d.s.event("session.blocked", "rex", cur.GroupID, M{"session_id": a.ID, "blocked_kind": st.BlockedKind, "reason": st.Reason})
				}
				if st.Outcome != "" || st.State == "stopped" {
					_, e = d.s.event("rex_block_exit", "system", "", M{"host": a.Host, "rex_block_id": a.RexBlockID, "exit_code": st.ExitCode})
				}
				if st.State == "idle" || st.State == "stopped" {
					d.schedule()
				}
				return e
			})
		},
		Native: func(a Session, id string) {
			change(a, func(cur Session) error {
				// A history read can finish just after stop. Only fill an
				// empty identity for the exact block that supplied it.
				if id == "" || cur.NativeID != "" || a.RexSessionID == "" || a.RexBlockID == "" {
					return nil
				}
				_, e := d.s.update(a.ID, M{"native_id": id}, "rex")
				return e
			})
		},
		Resume: func(a Session, cmd []string) {
			change(a, func(cur Session) error {
				if cur.State == "stopped" {
					return nil
				}
				_, e := d.s.update(a.ID, M{"resume_command": cmd}, "rex")
				return e
			})
		},
		Attach: func(a Session) error {
			return d.do(func() error {
				var retired bool
				if err := d.s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM sessions WHERE state='retired' AND host=? AND rex_session_id=? AND rex_block_id=?)", a.Host, a.RexSessionID, a.RexBlockID).Scan(&retired); err != nil {
					return err
				}
				if retired {
					return fail(409, "Block belongs to a retired session")
				}
				_, _, e := d.s.register(M{
					"id": a.ID, "group_id": a.GroupID, "host": a.Host, "environment": a.Environment,
					"harness": a.Harness, "provider": a.Provider, "mode": "attached", "transport": "rex",
					"rex_session_id": a.RexSessionID, "rex_block_id": a.RexBlockID, "cwd": a.CWD,
					"state": a.State, "blocked_kind": a.BlockedKind, "state_reason": a.StateReason,
					"description": a.Description, "created_by": "rex", "trust_tier": or(a.TrustTier, "standard"),
					"issue_token": false, "resume_command": a.ResumeCommand, "native_id": a.NativeID,
				})
				return e
			})
		},
		Ready: d.schedule,
	}
}

// A reserved slot is counted until the session is registered or rebound.
// Only a confirmed stop can free capacity for another process.
func (d *dispatcher) capacity(op *operation) error {
	skipped := map[string]bool{}
	for {
		var victim Session
		var hold *operation
		err := d.do(func() error {
			if d.busy[op.id] != op {
				return context.Canceled
			}
			g, e := d.s.group(op.group)
			if e != nil {
				return e
			}
			if g.Stopped {
				return fail(409, "Group stopped")
			}
			if g.SessionCap == nil || *g.SessionCap == 0 {
				op.slot = true
				return nil
			}
			members, e := d.s.sessions(op.group, false)
			if e != nil {
				return e
			}
			active := 0
			for _, a := range members {
				if a.Transport == "rex" && a.State != "stopped" {
					active++
				}
			}
			for _, b := range d.busy {
				if b.group == op.group && b.slot {
					active++
				}
			}
			if active < *g.SessionCap {
				op.slot = true
				return nil
			}
			for _, a := range members {
				if skipped[a.ID] || d.busy[a.ID] != nil || a.Mode != "managed" || a.Transport != "rex" || a.State != "idle" || a.HostStatus != "online" || a.NativeID == "" && len(a.ResumeCommand) == 0 {
					continue
				}
				updated, e := time.Parse(time.RFC3339Nano, a.UpdatedAt)
				if e != nil || d.clock().Sub(updated) < d.grace {
					continue
				}
				var pending bool
				e = d.s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM deliveries WHERE target_session=? AND status IN ('pending','delivering'))", a.ID).Scan(&pending)
				if e != nil {
					return e
				}
				if pending || !d.r.CanResume(a, d.peers(a)) {
					continue
				}
				if victim.ID == "" || a.UpdatedAt < victim.UpdatedAt {
					victim = a
				}
			}
			if victim.ID == "" {
				return fail(429, fmt.Sprintf("Group %q reached session cap (%d/%d)", op.group, active, *g.SessionCap))
			}
			hold, e = d.begin(victim.ID, victim.GroupID)
			return e
		})
		if err != nil || hold == nil {
			return err
		}
		outcome, _ := d.r.Stop(hold.ctx, victim, false)
		skipped[victim.ID] = true
		err = d.finishOp(hold, func() error {
			if outcome != "stopped" {
				return nil
			}
			reason := "hibernated (LRU idle) to free capacity for " + op.id
			if _, e := d.s.update(victim.ID, M{"state": "stopped", "stop_outcome": "hibernated", "rex_block_id": nil, "rex_session_id": nil, "state_reason": reason}, "system"); e != nil {
				return e
			}
			_, e := d.s.event("session.hibernated", "system", op.group, M{"session_id": victim.ID, "reason": reason})
			return e
		})
		if err != nil {
			return err
		}
	}
}

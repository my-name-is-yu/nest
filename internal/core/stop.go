package core

import (
	"strings"
	"sync"
)

type stopped struct {
	ID           string `json:"session_id"`
	Group        string `json:"group_id"`
	Host         string `json:"host"`
	Environment  string `json:"environment"`
	RexSessionID string `json:"rex_session_id,omitempty"`
	RexBlockID   string `json:"rex_block_id,omitempty"`
	Outcome      string `json:"outcome"`
	Reason       string `json:"reason,omitempty"`
}

func stopResult(a Session, outcome, reason string) stopped {
	return stopped{
		ID: a.ID, Group: a.GroupID, Host: a.Host, Environment: a.Environment,
		RexSessionID: a.RexSessionID, RexBlockID: a.RexBlockID,
		Outcome: outcome, Reason: reason,
	}
}

func unresolved(a Session) bool {
	switch a.StopOutcome {
	case "stop_failed", "stop_unconfirmed", "status_unavailable", "detached":
		return true
	}
	return false
}

type groupStop struct {
	Group       Group     `json:"group"`
	Cancelled   int64     `json:"cancelled_deliveries"`
	Results     []stopped `json:"stop_results"`
	Stopped     []string  `json:"stopped_sessions"`
	Detached    []string  `json:"detached_sessions"`
	Unconfirmed []M       `json:"unconfirmed_sessions"`
	Unavailable []M       `json:"status_unavailable_sessions"`
	Failed      []M       `json:"failed_sessions"`
}

func (d *dispatcher) stopGroup(group, reason string, detach bool) (groupStop, error) {
	reason = or(reason, "manual")
	out := groupStop{Stopped: []string{}, Detached: []string{}, Unconfirmed: []M{}, Unavailable: []M{}, Failed: []M{}, Results: []stopped{}}
	var members []Session
	err := d.do(func() error {
		if d.stopping[group] {
			return fail(409, "Group stop in progress")
		}
		e := d.s.tx(func(t *Store) error {
			if _, e := t.db.Exec("UPDATE groups SET stopped=1,updated_at=? WHERE id=?", now(), group); e != nil {
				return e
			}
			g, e := t.group(group)
			if e != nil {
				return e
			}
			out.Group = g
			res, e := t.db.Exec(`UPDATE deliveries SET status='cancelled',last_error=? WHERE status IN ('pending','held') AND target_session IN (SELECT id FROM sessions WHERE group_id=?)`, "group stopped: "+reason, group)
			if e != nil {
				return e
			}
			out.Cancelled, e = res.RowsAffected()
			if e != nil {
				return e
			}
			if _, e = t.event("group.stopped", "system", group, M{"group_id": group, "reason": reason}); e != nil {
				return e
			}
			members, e = t.sessions(group, true)
			if e != nil {
				return e
			}
			// A crash before the Rex results arrive cannot count as success.
			// Keep the original member snapshots for the actual stop attempts.
			_, e = t.db.Exec(`UPDATE sessions SET stop_outcome='stop_unconfirmed',state_reason='Awaiting stop confirmation'
				WHERE group_id=? AND mode='managed' AND transport='rex' AND state NOT IN ('retired','stopped') AND stop_outcome IS NULL`, group)
			return e
		})
		if e != nil {
			return e
		}
		d.stopping[group] = true
		for id, op := range d.busy {
			if op.group == group {
				d.abort(id)
			}
		}
		return nil
	})
	if err != nil {
		return out, err
	}
	var wg sync.WaitGroup
	results := make([]stopped, len(members))
	for i, a := range members {
		if a.Mode != "managed" {
			continue
		}
		if a.State == "retired" {
			// Never drive a retired block again. Outstanding stops must
			// still be visible to the operator stopping the entire group.
			if unresolved(a) {
				results[i] = stopResult(a, a.StopOutcome, a.StateReason)
			}
			continue
		}
		wg.Go(func() {
			outcome, msg := "stopped", ""
			if a.Transport == "rex" {
				outcome, msg = d.r.Stop(d.ctx, a, detach)
			}
			results[i] = stopResult(a, outcome, msg)
		})
	}
	wg.Wait()
	err = d.do(func() error {
		defer delete(d.stopping, group)
		return d.s.tx(func(t *Store) error {
			for _, v := range results {
				if v.ID == "" {
					continue
				}
				patch := M{"stop_outcome": v.Outcome}
				var kind string
				info := M{
					"session_id": v.ID, "host": v.Host, "environment": v.Environment,
					"rex_session_id": nullable(v.RexSessionID), "rex_block_id": nullable(v.RexBlockID),
				}
				switch v.Outcome {
				case "stopped":
					out.Stopped = append(out.Stopped, v.ID)
					patch["state"] = "stopped"
					patch["state_reason"] = "group stopped: " + reason
				case "stop_failed":
					v.Reason = or(v.Reason, "stop failed")
					info["error"] = v.Reason
					out.Failed = append(out.Failed, info)
					patch["state_reason"] = "stop_failed: " + v.Reason
					kind = "session.stop_failed"
				default:
					if !strings.HasPrefix(v.Reason, v.Outcome+":") {
						v.Reason = v.Outcome + ": " + or(v.Reason, reason)
					}
					patch["state"] = "unknown"
					patch["state_reason"] = v.Reason
					patch["rex_session_id"] = nil
					patch["rex_block_id"] = nil
					info["reason"] = v.Reason
					switch v.Outcome {
					case "detached":
						out.Detached = append(out.Detached, v.ID)
					case "status_unavailable":
						kind = "session.stop_status_unavailable"
						out.Unavailable = append(out.Unavailable, info)
					default:
						kind = "session.stop_unconfirmed"
						out.Unconfirmed = append(out.Unconfirmed, info)
					}
				}
				out.Results = append(out.Results, v)
				cur, e := t.session(v.ID)
				if e != nil {
					return e
				}
				if cur.State == "retired" {
					continue
				}
				if _, e = t.update(v.ID, patch, "system"); e != nil {
					return e
				}
				if kind != "" {
					if _, e = t.event(kind, "system", group, info); e != nil {
						return e
					}
				}
			}
			return nil
		})
	})
	d.schedule()
	return out, err
}
func (d *dispatcher) stopAll(reason string) (any, error) {
	reason = or(reason, "stop-all")
	gs, e := d.s.groups()
	if e != nil {
		return nil, e
	}
	var wg sync.WaitGroup
	results := make([]groupStop, len(gs))
	errs := make([]error, len(gs))
	for i, g := range gs {
		wg.Go(func() { results[i], errs[i] = d.stopGroup(g.ID, reason, false) })
	}
	wg.Wait()
	groups := []string{}
	stops := []stopped{}
	summary := map[string][]M{"detached_sessions": {}, "unconfirmed_sessions": {}, "status_unavailable_sessions": {}, "failed_sessions": {}}
	for i, r := range results {
		if errs[i] != nil {
			return nil, errs[i]
		}
		id := r.Group.ID
		groups = append(groups, id)
		stops = append(stops, r.Results...)
		for _, a := range r.Detached {
			summary["detached_sessions"] = append(summary["detached_sessions"], M{"group_id": id, "session_id": a})
		}
		for k, items := range map[string][]M{"unconfirmed_sessions": r.Unconfirmed, "status_unavailable_sessions": r.Unavailable, "failed_sessions": r.Failed} {
			for _, m := range items {
				m["group_id"] = id
				summary[k] = append(summary[k], m)
			}
		}
	}
	result := M{"stopped_groups": groups, "stop_results": stops}
	for k, v := range summary {
		result[k] = v
	}
	return result, nil
}

func retirement(a Session) M {
	results := []stopped{}
	if a.Mode == "managed" && a.StopOutcome != "" {
		results = append(results, stopResult(a, a.StopOutcome, a.StateReason))
	}
	return M{"session": a, "stop_results": results}
}

func (d *dispatcher) retireWithSource(id, reason, source string) (any, error) {
	reason = or(strings.TrimSpace(reason), "retired")
	var prev, a Session
	var stop bool
	e := d.do(func() error {
		var err error
		prev, err = d.s.session(id)
		if err != nil {
			return err
		}
		if d.retiring[id] {
			return fail(409, "Session retirement in progress")
		}
		if prev.State == "retired" {
			a = prev
			return nil
		}
		if source == id && reason == "left" && !d.canLeave(prev) {
			a = prev
			return nil
		}
		if d.stopping[prev.GroupID] {
			return fail(409, "Group stop in progress")
		}
		d.abort(id)
		patch := M{"state": "retired", "rex_session_id": nil, "rex_block_id": nil, "state_reason": reason, "stop_outcome": nil}
		if prev.Mode == "managed" {
			patch["stop_outcome"] = "stopped"
			stop = prev.Transport == "rex" && !(prev.State == "stopped" && (prev.StopOutcome == "stopped" || prev.StopOutcome == "hibernated"))
		}
		if stop {
			// Even a daemon crash during the Rex call must leave a
			// non-resumable session with a visible, unresolved stop.
			patch["stop_outcome"] = "stop_unconfirmed"
			patch["state_reason"] = "Retired, awaiting stop confirmation"
			patch["rex_session_id"] = nullable(prev.RexSessionID)
			patch["rex_block_id"] = nullable(prev.RexBlockID)
		}
		err = d.s.tx(func(t *Store) error {
			a, err = t.update(id, patch, source)
			if err != nil {
				return err
			}
			_, err = t.event("session.retired", source, a.GroupID, M{
				"session_id": id, "reason": reason, "host": prev.Host, "environment": prev.Environment,
				"rex_session_id": nullable(prev.RexSessionID), "rex_block_id": nullable(prev.RexBlockID),
			})
			return err
		})
		if err == nil && stop {
			d.retiring[id] = true
		}
		return err
	})
	if e != nil {
		return nil, e
	}
	defer d.schedule()
	if stop {
		outcome, msg := d.r.Stop(d.ctx, prev, false)
		e = d.do(func() error {
			defer delete(d.retiring, id)
			patch := M{"stop_outcome": outcome, "state_reason": or(msg, reason)}
			if outcome == "stopped" {
				patch["rex_session_id"], patch["rex_block_id"] = nil, nil
			}
			var err error
			a, err = d.s.update(id, patch, "system")
			return err
		})
		if e != nil {
			return nil, e
		}
	}
	return retirement(a), nil
}

// Only the operator can resolve an outstanding retirement after checking
// the host/provider. This never sends input or changes the retired state.
func (d *dispatcher) confirmStopped(id string) (any, error) {
	var a Session
	err := d.do(func() error {
		return d.s.tx(func(t *Store) error {
			prev, err := t.session(id)
			if err != nil {
				return err
			}
			if d.retiring[id] || d.stopping[prev.GroupID] || prev.State != "retired" || !unresolved(prev) {
				return fail(409, "Expected a retired session with an unresolved stop")
			}
			if _, err = t.event("session.stop_confirmed", "human", prev.GroupID, M{"session_id": id, "previous_outcome": prev.StopOutcome, "reason": prev.StateReason}); err != nil {
				return err
			}
			a, err = t.update(id, M{"stop_outcome": "stopped", "state_reason": "Stop confirmed by operator", "rex_session_id": nil, "rex_block_id": nil}, "human")
			return err
		})
	})
	if err != nil {
		return nil, err
	}
	d.schedule()
	return retirement(a), nil
}

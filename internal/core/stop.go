package core

import (
	"strings"
	"sync"
)

type stopped struct {
	ID      string `json:"session_id"`
	Outcome string `json:"outcome"`
	Reason  string `json:"reason,omitempty"`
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
			members, e = t.sessions(group, false)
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
		wg.Go(func() {
			outcome, msg := "stopped", ""
			if a.Transport == "rex" {
				outcome, msg = d.r.Stop(d.ctx, a, detach)
			}
			results[i] = stopped{a.ID, outcome, msg}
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
				info := M{"session_id": v.ID}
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
				if cur.State != "retired" {
					if _, e = t.update(v.ID, patch, "system"); e != nil {
						return e
					}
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
	summary := map[string][]M{"detached_sessions": {}, "unconfirmed_sessions": {}, "status_unavailable_sessions": {}, "failed_sessions": {}}
	for i, r := range results {
		if errs[i] != nil {
			return nil, errs[i]
		}
		id := r.Group.ID
		groups = append(groups, id)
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
	result := M{"stopped_groups": groups}
	for k, v := range summary {
		result[k] = v
	}
	return result, nil
}
func (d *dispatcher) retire(id, reason string) (any, error) {
	reason = or(strings.TrimSpace(reason), "retired")
	var prev, a Session
	e := d.do(func() error {
		var err error
		prev, err = d.s.session(id)
		if err != nil {
			return err
		}
		d.abort(id)
		a, err = d.s.update(id, M{"state": "retired", "rex_session_id": nil, "rex_block_id": nil, "state_reason": reason}, "human")
		if err == nil {
			_, err = d.s.event("session.retired", "human", a.GroupID, M{"session_id": id, "reason": reason})
		}
		return err
	})
	if e != nil {
		return nil, e
	}
	if prev.Mode == "managed" && prev.RexBlockID != "" {
		d.r.Stop(d.ctx, prev, false)
	}
	d.schedule()
	return M{"session": a}, nil
}

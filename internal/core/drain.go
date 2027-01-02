package core

import (
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/my-name-is-yu/nest/internal/rex"
)

func (d *dispatcher) canLeave(a Session) bool {
	return a.Lifecycle == "leaving" && a.State != "retired" && d.busy[a.ID] == nil && !d.retiring[a.ID] && !d.stopping[a.GroupID] &&
		(a.Transport == "none" || a.Mode == "managed" && (a.State == "idle" || a.State == "stopped"))
}

func (d *dispatcher) drainLoop() {
	var retry <-chan time.Time
	for {
		select {
		case <-d.ctx.Done():
			return
		case <-retry:
		case <-d.ready:
		}
		// A pass triggered by a completion shares the original wake budget.
		counts := map[string]int{}
		failed := map[string]bool{}
		var after time.Duration
		for pass := 0; pass < 5; pass++ {
			var targets, expired, leaving []string
			var clock time.Time
			err := d.do(func() error {
				busy := map[string]bool{}
				for id := range d.busy {
					busy[id] = true
				}
				for id := range failed {
					busy[id] = true
				}
				clock = d.clock()
				groups, e := collect(d.s.db, scanGroup, groupSelect+" WHERE NOT stopped AND deadline_at IS NOT NULL")
				if e != nil {
					return e
				}
				members, e := collect(d.s.db, scanSession, sessionSelect+" WHERE lifecycle='leaving' AND state!='retired'")
				if e != nil {
					return e
				}
				for _, a := range members {
					if d.canLeave(a) {
						leaving = append(leaving, a.ID)
					}
				}
				after, e = d.s.stageWakes(busy, counts, clock)
				if e != nil {
					return e
				}
				for _, g := range groups {
					if d.stopping[g.ID] {
						continue
					}
					if wait := g.remaining(clock); wait == 0 {
						expired = append(expired, g.ID)
					} else if after < 0 || wait < after {
						after = wait
					}
				}
				targets, e = collect(d.s.db, scanID, "SELECT target_session FROM deliveries WHERE status='pending' GROUP BY target_session ORDER BY min(id)")
				return e
			})
			if err != nil {
				report(err)
				after = 2 * time.Second
				break
			}
			var wg sync.WaitGroup
			for _, group := range expired {
				wg.Go(func() {
					_, err := d.stopGroup(group, "deadline", false)
					report(err)
				})
			}
			for _, id := range leaving {
				wg.Go(func() {
					_, err := d.retireWithSource(id, "left", id)
					report(err)
				})
			}
			sem := make(chan struct{}, 8)
			requeue := make(chan string, len(targets))
			for _, id := range targets {
				if failed[id] {
					continue
				}
				sem <- struct{}{}
				wg.Go(func() {
					defer func() { <-sem }()
					if d.deliverQueued(id, false) {
						requeue <- id
					}
				})
			}
			wg.Wait()
			if after >= 0 {
				after = max(0, clock.Add(after).Sub(d.clock()))
			}
			close(requeue)
			for id := range requeue {
				failed[id] = true
			}
			if len(failed) > 0 && (after < 0 || after > 2*time.Second) {
				after = 2 * time.Second
			}
			if pass == 4 {
				break
			}
			select {
			case <-d.ready:
				continue
			default:
			}
			break
		}
		retry = nil
		if after >= 0 {
			retry = time.After(after)
		}
	}
}
func (d *dispatcher) message(a Session, g Group, batch []Delivery) (text, override string, resume bool, err error) {
	if len(batch) == 1 && batch[0].Event.Type == "session.init" {
		return str(batch[0].Event.Payload["prompt"]), "", false, nil
	}
	var prompts []string
	queue := len(batch) > 0
	for _, v := range batch {
		switch v.Event.Type {
		case "session.resume":
			resume = true
			if p := str(v.Event.Payload["prompt"]); p != "" {
				prompts = append(prompts, p)
			}
		case "workspace.wake":
			prompts = append(prompts, d.s.wakeText(a.WakeCursorTraceID, v.delta, g, d.clock()))
		case "workspace.continue":
			err = d.do(func() error {
				limits, e := d.limits(g, nil)
				if e != nil {
					return e
				}
				unseen, e := d.s.unseenCount(a.ID)
				if e != nil {
					return e
				}
				prompts = append(prompts, fmt.Sprintf("[nest] lifecycle=active %s%s unseen_traces=%d", limits.summary(), g.timing(d.clock()), unseen))
				return nil
			})
			if err != nil {
				return "", "", false, err
			}
		}
		m := str(v.Event.Payload["delivery_mode"])
		if m == "steer" {
			override = "steer"
		}
		queue = queue && m == "queue"
	}
	if queue {
		override = "queue"
	}
	if len(prompts) == 0 {
		_, ctx, _, _, _ := d.cli(a)
		prompts = append(prompts, "[nest] session resumed ("+a.ID+" "+ctx+")")
	}
	return strings.Join(prompts, "\n"), override, resume, nil
}
func (d *dispatcher) deliverQueued(id string, retryQuota bool) bool {
	var batch []Delivery
	var a Session
	var g Group
	var op *operation
	err := d.do(func() error {
		if d.busy[id] != nil {
			return nil
		}
		var e error
		a, e = d.s.session(id)
		if e != nil {
			return e
		}
		if d.stopping[a.GroupID] || a.State == "retired" || a.Transport == "none" || a.BlockedKind == "quota" && !retryQuota {
			return nil
		}
		g, e = d.s.group(a.GroupID)
		if e != nil {
			return e
		}
		batch, e = d.s.claimBatch(id, d.clock())
		if e == nil && len(batch) == 0 {
			d.schedule()
		}
		if e != nil || len(batch) == 0 {
			return e
		}
		op, e = d.begin(id, a.GroupID)
		return e
	})
	if err != nil || op == nil {
		report(err)
		return false
	}
	a.Guidance = g.EffectiveGuidance()
	text, override, resume, err := d.message(a, g, batch)
	hibernated := a.State == "stopped" && a.StopOutcome == "hibernated"
	resume = resume || hibernated
	var res rex.Result
	if err == nil && resume && a.State == "stopped" {
		err = d.capacity(op)
		res.Deferred = err != nil
	}
	if err == nil {
		res, err = d.r.Deliver(op.ctx, a, text, retryQuota, resume, override, d.peers(a))
	}
	retry := false
	report(d.do(func() error {
		if d.busy[id] != op {
			return d.s.finish(batch, "cancelled", "Session operation cancelled", d.clock())
		}
		defer d.abort(id)
		cur, e := d.s.session(id)
		if e != nil {
			return e
		}
		state, reason := "delivered", res.Reason
		if err != nil {
			reason = err.Error()
		}
		switch {
		case res.Uncertain:
			state = "failed"
			reason = "Delivery uncertain: " + reason
		case cur.State == "retired" || cur.State == "stopped" && cur.StopOutcome != "hibernated" && !res.Submitted:
			state = "cancelled"
		case res.Deferred:
			state = "defer"
		case err != nil:
			state = "retry"
			if res.Permanent {
				state = "failed"
			}
		default:
			reason = ""
			if hibernated {
				if _, e = d.s.event("session.resumed", "system", a.GroupID, M{"session_id": id, "auto_resumed": true}); e != nil {
					return e
				}
			}
		}
		retry = (state == "retry" || state == "defer") && cur.BlockedKind != "quota"
		if e = d.s.finishTurn(batch, state, reason, d.clock(), &a); e != nil {
			return e
		}
		if state == "delivered" && len(batch) == 10 {
			d.schedule()
		}
		return nil
	}))
	return retry
}

func (d *dispatcher) resume(id, prompt string) (any, error) {
	var a Session
	var g Group
	var op *operation
	queued := false
	err := d.do(func() error {
		var e error
		a, e = d.s.session(id)
		if e != nil {
			return e
		}
		if a.State == "retired" {
			return fail(400, "Session is retired")
		}
		g, e = d.s.group(a.GroupID)
		if e != nil {
			return e
		}
		if g.Stopped {
			return fail(409, "Group is stopped")
		}
		if d.busy[id] != nil {
			return fail(409, "Session launch or delivery in progress")
		}
		if a.Transport == "none" {
			a, e = d.s.update(id, M{"state": "idle"}, "human")
			return e
		}
		if a.BlockedKind == "quota" && prompt == "" {
			ds, e := d.s.deliveries("", id, "pending", 0, 1)
			if e != nil {
				return e
			}
			if len(ds) > 0 {
				queued = true
				return nil
			}
		}
		op, e = d.begin(id, a.GroupID)
		return e
	})
	if err != nil {
		return nil, err
	}
	if queued {
		d.deliverQueued(id, true)
		a, err = d.s.session(id)
		return M{"session": a, "queued": true}, err
	}
	if op == nil {
		return M{"session": a}, nil
	}
	defer d.schedule()
	if a.State == "stopped" {
		err = d.capacity(op)
	}
	if err != nil {
		return nil, d.finishOp(op, func() error { return err })
	}
	a.Guidance = g.EffectiveGuidance()
	if prompt == "" {
		prompt, _, _, _ = d.message(a, g, nil)
	}
	res, deliveryErr := d.r.Deliver(op.ctx, a, prompt, a.BlockedKind == "quota", true, "", d.peers(a))
	err = d.finishOp(op, func() error {
		if res.PendingInit {
			queued = true
			return d.s.target("session.init", "human", "human", id, M{"prompt": prompt})
		}
		if deliveryErr != nil {
			if strings.Contains(deliveryErr.Error(), "resume_unavailable") {
				return fail(409, deliveryErr.Error())
			}
			return fail(502, "Resume failed: "+deliveryErr.Error())
		}
		if res.Deferred {
			return fail(409, "Resume deferred: "+res.Reason)
		}
		_, e := d.s.event("session.resumed", "human", a.GroupID, M{"session_id": id})
		return e
	})
	if err != nil {
		return nil, err
	}
	a, err = d.s.session(id)
	out := M{"session": a}
	if queued {
		out["queued"] = true
	}
	return out, err
}

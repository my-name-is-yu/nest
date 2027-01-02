package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"maps"
	"time"
)

type Event struct {
	Seq     int64   `json:"seq"`
	Type    string  `json:"type"`
	Source  string  `json:"source"`
	Group   *string `json:"group_id"`
	Payload M       `json:"payload"`
	Created string  `json:"created_at"`
}

// Queued startup prompts can contain both private instructions and a bootstrap
// claim. Keep them available to the dispatcher but out of all operator views.
func (e Event) MarshalJSON() ([]byte, error) {
	type wire Event
	if _, ok := e.Payload["prompt"]; ok {
		e.Payload = maps.Clone(e.Payload)
		delete(e.Payload, "prompt")
	}
	return json.Marshal(wire(e))
}

type Delivery struct {
	delta     []wakeTrace
	cutoff    int
	ID        int     `json:"id"`
	Seq       int64   `json:"event_seq"`
	Target    string  `json:"target_session"`
	Status    string  `json:"status"`
	Attempts  int     `json:"attempts"`
	LastError *string `json:"last_error"`
	Created   string  `json:"created_at"`
	Delivered *string `json:"delivered_at"`
	Event     Event   `json:"event"`
}

func (s *Store) event(kind, source, group string, payload any) (int64, error) {
	data, e := json.Marshal(payload)
	if e != nil {
		return 0, e
	}
	res, e := s.db.Exec("INSERT INTO events(type,source,group_id,payload_json,created_at) VALUES(?,?,?,?,?)", kind, source, nullable(group), string(data), now())
	if e != nil {
		return 0, e
	}
	return res.LastInsertId()
}
func (s *Store) target(kind, source, tier, target string, payload any) error {
	return s.tx(func(t *Store) error {
		a, e := t.session(target)
		if e != nil {
			return e
		}
		seq, e := t.event(kind, source, a.GroupID, payload)
		if e != nil {
			return e
		}
		if a.State == "retired" || a.Transport == "none" || kind == "workspace.wake" && a.State == "stopped" && a.StopOutcome != "hibernated" {
			return nil
		}
		status := "pending"
		if trust[tier] < trust[a.TrustTier] {
			status = "held"
		}
		_, e = t.db.Exec("INSERT INTO deliveries(event_seq,target_session,status,created_at) VALUES(?,?,?,?)", seq, target, status, now())
		return e
	})
}

func (s *Store) events(group, host string, since, limit int) ([]Event, error) {
	return collect(s.db, func(r scanner) (v Event, e error) {
		var raw string
		e = r.Scan(&v.Seq, &v.Type, &v.Source, &v.Group, &raw, &v.Created)
		if e == nil {
			e = json.Unmarshal([]byte(raw), &v.Payload)
		}
		return
	}, "SELECT seq,type,source,group_id,payload_json,created_at FROM events WHERE seq>? AND (?='' OR group_id=?) AND (?='' OR EXISTS(SELECT 1 FROM sessions WHERE host=? AND id=coalesce(json_extract(payload_json,'$.session_id'),source)) OR EXISTS(SELECT 1 FROM deliveries d JOIN sessions s ON s.id=d.target_session WHERE d.event_seq=events.seq AND s.host=?)) ORDER BY seq LIMIT ?", since, group, group, host, host, host, limit)
}
func (s *Store) deliveries(group, target, status string, id, limit int) ([]Delivery, error) {
	return s.deliveryPage(group, target, status, "", id, 0, limit)
}
func (s *Store) deliveryPage(group, target, status, host string, id, since, limit int) ([]Delivery, error) {
	return collect(s.db, func(r scanner) (v Delivery, e error) {
		var raw string
		ev := &v.Event
		e = r.Scan(&v.ID, &v.Seq, &v.Target, &v.Status, &v.Attempts, &v.LastError, &v.Created, &v.Delivered, &ev.Type, &ev.Source, &ev.Group, &raw, &ev.Created)
		ev.Seq = v.Seq
		if e == nil {
			e = json.Unmarshal([]byte(raw), &ev.Payload)
		}
		return
	}, `SELECT d.id,d.event_seq,d.target_session,d.status,d.attempts,d.last_error,d.created_at,d.delivered_at,e.type,e.source,e.group_id,e.payload_json,e.created_at
 FROM deliveries d JOIN events e ON d.event_seq=e.seq WHERE (?='' OR e.group_id=?) AND (?='' OR d.target_session=?) AND (?='' OR d.status=?) AND (?=0 OR d.id=?) AND d.id>? AND (?='' OR d.target_session IN (SELECT id FROM sessions WHERE host=?)) ORDER BY d.id LIMIT ?`, group, group, target, target, status, status, id, id, since, host, host, limit)
}
func (s *Store) review(id int, approve bool) (any, error) {
	var result any = M{"ok": true}
	err := s.tx(func(t *Store) error {
		if !approve {
			var matched int
			e := t.db.QueryRow("UPDATE deliveries SET status='cancelled',last_error='rejected by human' WHERE status='held' AND id=? RETURNING id", id).Scan(&matched)
			if errors.Is(e, sql.ErrNoRows) {
				return fail(404, "Held delivery not found")
			}
			return e
		}
		rows, e := t.deliveries("", "", "", id, 1)
		if e != nil {
			return e
		}
		if len(rows) == 0 {
			return fail(404, "Unknown delivery")
		}
		d := rows[0]
		if d.Status != "held" {
			return fail(400, "Delivery is not held")
		}
		if _, e = t.db.Exec("UPDATE deliveries SET status='pending' WHERE id=?", id); e != nil {
			return e
		}
		d.Status = "pending"
		result = d
		_, e = t.event("delivery.approved", "human", "", M{"delivery_id": id})
		return e
	})
	return result, err
}
func (s *Store) claimBatch(id string, clock time.Time) (batch []Delivery, err error) {
	err = s.tx(func(t *Store) error {
		a, e := t.session(id)
		if e != nil {
			return e
		}
		g, e := t.group(a.GroupID)
		if e != nil {
			return e
		}
		ds, e := t.deliveries("", id, "pending", 0, 10)
		if e != nil {
			return e
		}
		expired := g.DeadlineAt != nil && g.remaining(clock) == 0
		turn := false
		for _, v := range ds {
			wake, cont := v.Event.Type == "workspace.wake", v.Event.Type == "workspace.continue"
			reason := ""
			switch {
			case g.Stopped || a.State == "retired":
				reason = "group stopped"
			case a.Lifecycle == "leaving":
				reason = "session leaving"
			case (wake || cont) && expired:
				reason = "deadline expired"
			case cont && (a.Lifecycle != "active" || a.State != "idle" || a.Mode != "managed" || a.Transport != "rex"):
				reason = "session not active and idle"
			case wake && a.Lifecycle != "waiting":
				reason = "session not waiting"
			case (wake || cont) && turn:
				reason = "duplicate turn"
			}
			if reason != "" {
				if _, e = t.db.Exec("UPDATE deliveries SET status='cancelled',last_error=? WHERE id=?", reason, v.ID); e != nil {
					return e
				}
				continue
			}
			if wake {
				v.delta, e = t.wakeTraces(id)
				if e == nil && len(v.delta) > 0 {
					v.cutoff = v.delta[len(v.delta)-1].id
					if v.Event.Payload["trace_id"] != float64(v.cutoff) {
						v.Event.Payload["trace_id"] = float64(v.cutoff)
						_, e = t.db.Exec("UPDATE events SET payload_json=json_set(payload_json,'$.trace_id',?) WHERE seq=?", v.cutoff, v.Seq)
					}
				}
				if e != nil {
					return e
				}
				if len(v.delta) == 0 {
					if _, e = t.db.Exec("UPDATE deliveries SET status='cancelled',last_error='Peer changes already observed' WHERE id=?", v.ID); e != nil {
						return e
					}
					continue
				}
			}
			if _, e = t.db.Exec("UPDATE deliveries SET status='delivering',attempts=attempts+1 WHERE id=?", v.ID); e != nil {
				return e
			}
			turn = turn || wake || cont
			batch = append(batch, v)
		}
		return nil
	})
	return
}

// A wake only consumes the current cursor when its delivery is acknowledged.
// Duplicated or late acknowledgements cannot start another turn.
func (s *Store) finish(batch []Delivery, status, reason string, when time.Time) error {
	return s.finishTurn(batch, status, reason, when, nil)
}

// The harness can emit or return to idle before Rex confirms the submit key.
// Use the pre-submit sequence to count a fast turn exactly once.
func (s *Store) finishTurn(batch []Delivery, status, reason string, when time.Time, before *Session) error {
	return s.tx(func(t *Store) error {
		for _, v := range batch {
			next := status
			refund := 0
			switch status {
			case "defer":
				refund = 1
				next = "pending"
			case "retry":
				next = "pending"
				if v.Attempts+1 >= 5 {
					next = "failed"
				}
			}
			var at any
			if next == "delivered" {
				at = now()
			}
			var target string
			e := t.db.QueryRow(`UPDATE deliveries SET status=?,attempts=MAX(0,attempts-?),last_error=?,delivered_at=? WHERE id=? AND status='delivering' RETURNING target_session`, next, refund, nullable(reason), at, v.ID).Scan(&target)
			if errors.Is(e, sql.ErrNoRows) {
				continue
			}
			if e != nil {
				return e
			}
			if next == "delivered" && v.Event.Type == "workspace.wake" {
				current, err := t.session(target)
				if err != nil {
					return err
				}
				closed := before != nil && (current.State == "idle" || current.State == "retired" || current.State == "stopped")
				base := current
				if before != nil {
					base = *before
				}
				if _, e = t.db.Exec(`UPDATE sessions SET wake_cursor_trace_id=max(wake_cursor_trace_id,?),
 lifecycle=CASE WHEN lifecycle='leaving' THEN lifecycle ELSE 'active' END,
 last_wake_at=?,wake_emit_seq=?,wake_read_seq=?,updated_at=? WHERE id=?`, v.cutoff, when.UnixMilli(), base.EmitSeq, base.ReadSeq, at, target); e != nil {
					return e
				}
				if closed {
					if e = t.closeWake(target, current.State == "idle" || current.StopOutcome == "hibernated"); e != nil {
						return e
					}
				}
			}
		}
		return nil
	})
}

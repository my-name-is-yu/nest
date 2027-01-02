package core

import (
	"strconv"
	"time"

	"github.com/my-name-is-yu/nest/internal/model"
)

func validLifecycle(v any) bool {
	return v == "active" || v == "waiting"
}

func durationSeconds(v any) (int, error) {
	if v == nil || v == "" {
		return 0, nil
	}
	text := workspaceArg(v)
	if n, err := strconv.ParseUint(text, 10, 64); err == nil && n <= (1<<63-1)/uint64(time.Second) {
		return int(n), nil
	}
	if d, err := time.ParseDuration(text); err == nil && d > 0 && d%time.Second == 0 {
		return int(d / time.Second), nil
	}
	return 0, fail(400, "Expected duration in whole positive seconds")
}

func deadlineAfter(seconds int) string {
	return time.Now().UTC().Add(time.Duration(seconds) * time.Second).Format(timeLayout)
}

func (s *Store) configureLifecycle(g *Group, b M) error {
	if v, ok := b["initial_lifecycle"]; ok {
		if !validLifecycle(v) {
			return fail(400, "Expected initial_lifecycle active or waiting")
		}
		g.InitialLifecycle = str(v)
	}
	if v, ok := b["unattended"]; ok {
		enabled, ok := v.(bool)
		if !ok {
			return fail(400, "Expected unattended boolean")
		}
		g.Unattended = enabled
	}
	duration, relative := b["duration"]
	if v, ok := b["duration_seconds"]; ok {
		if relative {
			return fail(400, "Specify only one duration")
		}
		duration, relative = v, true
	}
	if v, ok := b["deadline_at"]; ok {
		if relative {
			return fail(400, "Cannot combine duration and deadline_at")
		}
		g.DurationSeconds, g.DeadlineAt = nil, nil
		if v == nil || v == "" {
			return nil
		}
		deadline, err := time.Parse(time.RFC3339Nano, str(v))
		if err != nil {
			return fail(400, "Expected RFC3339 deadline_at")
		}
		g.DeadlineAt = new(deadline.UTC().Format(timeLayout))
		return nil
	}
	if !relative {
		return nil
	}
	seconds, err := durationSeconds(duration)
	if err != nil {
		return err
	}
	g.DurationSeconds, g.DeadlineAt = nil, nil
	if seconds == 0 {
		return nil
	}
	g.DurationSeconds = &seconds
	var started bool
	if err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM sessions WHERE group_id=? AND mode!='passive')", g.ID).Scan(&started); err != nil {
		return err
	}
	if started {
		g.DeadlineAt = new(deadlineAfter(seconds))
	}
	return nil
}

func (g Group) remaining(clock time.Time) time.Duration {
	deadline, _ := time.Parse(time.RFC3339Nano, *g.DeadlineAt)
	return max(0, deadline.Sub(clock))
}

func (g Group) timing(clock time.Time) string {
	var text string
	if g.DeadlineAt != nil {
		text = " time_remaining=" + model.CompactDuration(int(g.remaining(clock)/time.Second))
	}
	if g.Unattended {
		text += " unattended=true"
	}
	return text
}

func (s *Store) unseenCount(id string) (int, error) {
	var n int
	err := s.db.QueryRow("SELECT count(*) FROM sessions s JOIN traces t ON "+unseenCondition+" WHERE s.id=?", id).Scan(&n)
	return n, err
}

func (s *Store) changeLifecycle(id, op string, clock time.Time) (M, error) {
	result := M{"session_id": id}
	err := s.tx(func(t *Store) error {
		a, err := t.session(id)
		if err != nil {
			return err
		}
		if a.State == "retired" {
			return errRetired
		}
		g, err := t.group(a.GroupID)
		if err != nil {
			return err
		}
		if op != "leave" {
			if a.State == "stopped" {
				return fail(409, "Session is stopped")
			}
			if g.Stopped {
				return fail(409, "Group is stopped")
			}
		}
		payload := M{"session_id": id, "from": a.Lifecycle}
		at := now()
		var next string
		var peers int
		if op == "wait" || op == "leave" {
			if err := t.db.QueryRow("SELECT count(*) FROM sessions WHERE group_id=? AND id<>? AND "+activeSession, g.ID, id).Scan(&peers); err != nil {
				return err
			}
			result["other_active_peers"] = peers
		}
		switch op {
		case "wait":
			next = "waiting"
			unseen, err := t.unseenCount(id)
			if err != nil {
				return err
			}
			a.WakeCursorTraceID = max(a.WakeCursorTraceID, g.LastTraceID)
			result["unseen_traces"] = unseen
			payload["other_active_peers"], payload["unseen_traces"], payload["wake_cursor_trace_id"] = peers, unseen, a.WakeCursorTraceID
			if _, err = t.db.Exec(`UPDATE deliveries SET status='cancelled',last_error='session entered waiting'
 WHERE target_session=? AND status='pending' AND EXISTS (SELECT 1 FROM events WHERE seq=deliveries.event_seq AND type='workspace.continue')`, id); err != nil {
				return err
			}
		case "continue":
			next = "active"
		case "leave":
			next = "leaving"
			limits := g.configuredLimits()
			if err := t.db.QueryRow("SELECT count(*) FROM sessions WHERE group_id=? AND mode!='passive'", g.ID).Scan(&limits.Registered); err != nil {
				return err
			}
			result["fork_limit"], result["forks_remaining"] = limits.ForkLimit, limits.remaining()
			if g.DeadlineAt != nil {
				result["time_remaining_seconds"] = int(g.remaining(clock) / time.Second)
			}
			if _, err = t.db.Exec("UPDATE deliveries SET status='cancelled',last_error='session leaving' WHERE target_session=? AND status IN ('pending','held')", id); err != nil {
				return err
			}
		default:
			return fail(400, "Invalid lifecycle command")
		}
		if _, err = t.db.Exec("UPDATE sessions SET lifecycle=?,wake_cursor_trace_id=?,updated_at=? WHERE id=?", next, a.WakeCursorTraceID, at, id); err != nil {
			return err
		}
		result["lifecycle"], payload["to"] = next, next
		_, err = t.event("session.lifecycle_changed", id, g.ID, payload)
		return err
	})
	return result, err
}

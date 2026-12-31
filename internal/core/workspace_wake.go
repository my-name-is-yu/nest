package core

import "time"

const unseenPeer = `EXISTS (
 SELECT 1 FROM traces t WHERE t.group_id=s.group_id AND t.id>s.env_cursor_trace_id AND t.author<>s.id
 AND NOT EXISTS (SELECT 1 FROM session_trace_access WHERE session_id=s.id AND trace_id=t.id))`

func (s *Store) hasUnseenPeer(id string) (bool, error) {
	var unseen bool
	err := s.db.QueryRow("SELECT "+unseenPeer+" FROM sessions s WHERE s.id=?", id).Scan(&unseen)
	return unseen, err
}

type wakeCandidate struct {
	id, group     string
	trace, streak int
	last          int64
}

// An uncertain submission may already have reached Rex. Do not stage it
// again until the group has a newer trace.
const wakeCandidates = `SELECT s.id,s.group_id,g.last_trace_id,s.empty_wake_streak,s.last_wake_at
 FROM sessions s JOIN groups g ON g.id=s.group_id
 WHERE NOT g.stopped AND s.transport='rex'
 AND (s.state='idle' OR (s.state='stopped' AND s.stop_outcome='hibernated'))
 AND s.env_cursor_trace_id < g.last_trace_id AND s.empty_wake_streak < 3
 AND NOT EXISTS (SELECT 1 FROM deliveries WHERE target_session=s.id AND status IN ('pending','delivering'))
 AND NOT EXISTS (
 SELECT 1 FROM deliveries d JOIN events e ON e.seq=d.event_seq
 WHERE d.target_session=s.id AND d.status='failed' AND e.type='workspace.wake'
 AND d.last_error LIKE 'Delivery uncertain%' AND json_extract(e.payload_json,'$.trace_id')=g.last_trace_id)
 AND ` + unseenPeer + " ORDER BY s.last_wake_at,s.id"

func (s *Store) stageWakes(busy map[string]bool, counts map[string]int, clock time.Time) (time.Duration, error) {
	delay := time.Duration(-1)
	retry := func(wait time.Duration) {
		if delay < 0 || wait < delay {
			delay = wait
		}
	}
	staged := map[string]int{}
	err := s.tx(func(t *Store) error {
		candidates, err := collect(t.db, func(r scanner) (v wakeCandidate, e error) {
			e = r.Scan(&v.id, &v.group, &v.trace, &v.streak, &v.last)
			return v, e
		}, wakeCandidates)
		if err != nil {
			return err
		}
		for _, v := range candidates {
			if busy[v.id] {
				continue
			}
			if v.streak > 0 {
				until := time.UnixMilli(v.last).Add(30 * time.Second << (v.streak - 1))
				if clock.Before(until) {
					retry(until.Sub(clock))
					continue
				}
			}
			if counts[v.group]+staged[v.group] >= 2 {
				retry(250 * time.Millisecond)
				continue
			}
			if err := t.target("workspace.wake", "system", "human", v.id, M{"delivery_mode": "queue", "trace_id": v.trace}); err != nil {
				return err
			}
			staged[v.group]++
		}
		return nil
	})
	if err == nil && counts != nil {
		for group, count := range staged {
			counts[group] += count
		}
	}
	return delay, err
}

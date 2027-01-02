package core

import (
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/my-name-is-yu/nest/internal/workspace"
)

const unseenCondition = ` t.group_id=s.group_id AND t.id>s.wake_cursor_trace_id AND t.author<>s.id
 AND NOT EXISTS (SELECT 1 FROM session_trace_access WHERE session_id=s.id AND trace_id=t.id AND kind IN ('log','show','diff','pull','seed'))`

type wakeCandidate struct {
	id, group          string
	trace, reads, idle int
	last               int64
}

const eligibleTurn = `NOT g.stopped AND (g.deadline_at IS NULL OR g.deadline_at>?) AND s.transport='rex'
 AND COALESCE((SELECT online FROM host_states WHERE name=s.host),1)
 AND NOT EXISTS (SELECT 1 FROM deliveries WHERE target_session=s.id AND status IN ('pending','delivering'))`

const continueCandidates = `SELECT s.id FROM sessions s JOIN groups g ON g.id=s.group_id
 WHERE s.mode='managed' AND s.lifecycle='active' AND s.state='idle' AND ` + eligibleTurn + `
 AND NOT EXISTS (
 SELECT 1 FROM deliveries d JOIN events e ON e.seq=d.event_seq
 WHERE d.target_session=s.id AND d.status='failed' AND e.type='workspace.continue'
 AND d.last_error LIKE 'Delivery uncertain%' AND NOT EXISTS (
 SELECT 1 FROM events newer WHERE newer.seq>e.seq AND newer.group_id=s.group_id
 AND newer.type IN ('session.state_changed','session.lifecycle_changed')
 AND json_extract(newer.payload_json,'$.session_id')=s.id))`

// An uncertain submission may already have reached Rex. Only a newer
// unseen peer trace can trigger another wake.
const wakeCandidates = `WITH candidates AS MATERIALIZED (
 SELECT s.id,s.group_id,(SELECT max(t.id) FROM traces t WHERE ` + unseenCondition + `) AS peer_trace,
 s.read_wake_streak,s.idle_wake_streak,s.last_wake_at
 FROM sessions s JOIN groups g ON g.id=s.group_id
 WHERE s.lifecycle='waiting' AND ` + eligibleTurn + `
 AND (s.state='idle' OR (s.state='stopped' AND s.stop_outcome='hibernated'))
 AND s.wake_cursor_trace_id < g.last_trace_id
 )
 SELECT * FROM candidates c WHERE c.peer_trace IS NOT NULL AND NOT EXISTS (
 SELECT 1 FROM deliveries d JOIN events e ON e.seq=d.event_seq
 WHERE d.target_session=c.id AND d.status='failed' AND e.type='workspace.wake'
 AND d.last_error LIKE 'Delivery uncertain%' AND json_extract(e.payload_json,'$.trace_id')>=c.peer_trace)
 ORDER BY c.last_wake_at,c.id`

func (s *Store) stageWakes(busy map[string]bool, counts map[string]int, clock time.Time) (time.Duration, error) {
	delay := time.Duration(-1)
	retry := func(wait time.Duration) {
		if delay < 0 || wait < delay {
			delay = wait
		}
	}
	staged := map[string]int{}
	err := s.tx(func(t *Store) error {
		at := clock.UTC().Format(timeLayout)
		active, err := collect(t.db, scanID, continueCandidates, at)
		if err != nil {
			return err
		}
		for _, id := range active {
			if busy[id] {
				continue
			}
			if err := t.target("workspace.continue", "system", "human", id, M{"delivery_mode": "queue"}); err != nil {
				return err
			}
		}
		candidates, err := collect(t.db, func(r scanner) (v wakeCandidate, e error) {
			e = r.Scan(&v.id, &v.group, &v.trace, &v.reads, &v.idle, &v.last)
			return v, e
		}, wakeCandidates, at)
		if err != nil {
			return err
		}
		for _, v := range candidates {
			if busy[v.id] {
				continue
			}
			if wait := wakeDelay(v.reads, v.idle); wait > 0 {
				until := time.UnixMilli(v.last).Add(wait)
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

func wakeDelay(reads, idle int) time.Duration {
	if idle > 0 {
		return time.Second * []time.Duration{60, 180, 300, 600}[min(idle-1, 3)]
	}
	if reads > 0 {
		return 30 * time.Second << min(reads-1, 3)
	}
	return 0
}

func (s *Store) closeWake(id string, count bool) error {
	_, err := s.db.Exec(`UPDATE sessions SET
 read_wake_streak=CASE WHEN emit_seq>wake_emit_seq THEN 0 WHEN ? AND read_seq>wake_read_seq THEN read_wake_streak+1 ELSE read_wake_streak END,
 idle_wake_streak=CASE WHEN emit_seq>wake_emit_seq OR read_seq>wake_read_seq THEN 0 WHEN ? THEN idle_wake_streak+1 ELSE idle_wake_streak END,
 wake_emit_seq=NULL,wake_read_seq=NULL WHERE id=? AND wake_emit_seq IS NOT NULL`, count, count, id)
	return err
}

type wakeTrace struct {
	id                 int
	author, base, tree string
}

func (s *Store) wakeTraces(id string) ([]wakeTrace, error) {
	return collect(s.db, func(r scanner) (v wakeTrace, err error) {
		err = r.Scan(&v.id, &v.author, &v.base, &v.tree)
		return
	}, `SELECT t.id,t.author,coalesce(p.tree_hash,g.seed_work_tree_hash),t.tree_hash FROM sessions s
 JOIN groups g ON g.id=s.group_id JOIN traces t ON t.group_id=g.id LEFT JOIN traces p ON t.parent_id=p.id
 WHERE s.id=? AND `+unseenCondition+" ORDER BY t.id", id)
}

func (s *Store) wakeText(prev int, rows []wakeTrace, g Group, clock time.Time) string {
	first, last := rows[0].id, rows[len(rows)-1].id
	span := fmt.Sprintf("t%d", first)
	if first != last {
		span += fmt.Sprintf("..t%d", last)
	}
	prefix := fmt.Sprintf("[nest] wake: %s (+%d", span, len(rows))
	if prev > 0 {
		prefix += fmt.Sprintf(" since t%d", prev)
	}
	authors, paths := map[string]bool{}, map[string]bool{}
	complete := true
	for _, v := range rows {
		authors[v.author] = true
		a, err := s.cas.Tree(v.base)
		if err != nil {
			complete = false
			continue
		}
		b, err := s.cas.Tree(v.tree)
		if err != nil {
			complete = false
			continue
		}
		for _, p := range workspace.ChangedPaths(a, b) {
			paths[p] = true
		}
	}
	if len(authors) == 1 {
		prefix += "; author="
	} else {
		prefix += "; authors="
	}
	names, files := slices.Sorted(maps.Keys(authors)), slices.Sorted(maps.Keys(paths))
	clean := strings.NewReplacer("\u2028", " ", "\u2029", " ", "\u0085", " ")
	for i, p := range files[:min(3, len(files))] {
		files[i] = clean.Replace(p)
	}
	list := func(items []string, n int, sep string) string {
		shown := slices.Clone(items[:n])
		if n < len(items) {
			shown = append(shown, fmt.Sprintf("+%d", len(items)-n))
		}
		return strings.Join(shown, sep)
	}
	for i, j := min(4, len(names)), min(3, len(files)); ; {
		text := prefix + list(names, i, ",")
		if complete {
			text += fmt.Sprintf("; files=%d", len(files))
			if len(files) > 0 {
				text += ": " + list(files, j, ", ")
			}
		} else {
			text += "; files=unknown"
		}
		if len(text) < 239 {
			text += ") lifecycle=active" + g.timing(clock)
			if guidance := g.EffectiveWakeGuidance(); guidance != "" {
				text += " | " + guidance
			}
			return text
		}
		if j > 0 {
			j--
		} else {
			i--
		}
	}
}

package core

import (
	"net/url"
	"strconv"
	"strings"
)

func (s *Store) observe(path string, q url.Values) (any, error) {
	group, host := q.Get("group"), strings.ToLower(q.Get("host"))
	since, err := strconv.Atoi(or(q.Get("since"), "0"))
	if err != nil || since < 0 {
		return nil, fail(400, "Expected nonnegative since")
	}
	n, maxN := -1, 500
	if path == "/api/events" || path == "/api/deliveries" {
		n, maxN = 50, 200
	}
	if q.Has("limit") {
		n, err = resultLimit(q.Get("limit"), n, maxN)
		if err != nil {
			return nil, err
		}
	}
	switch path {
	case "/api/sessions":
		retired, _ := strconv.ParseBool(q.Get("include_retired"))
		rows, err := collect(s.db, scanSession, sessionSelect+` WHERE (?='' OR group_id=?) AND (?='' OR host=?) AND (? OR state!='retired')
 AND (?=0 OR EXISTS(SELECT 1 FROM events WHERE seq>? AND coalesce(json_extract(payload_json,'$.session_id'),source)=s.id))
 ORDER BY updated_at DESC,id LIMIT ?`, group, group, host, host, retired, since, since, n)
		return M{"sessions": rows}, err
	case "/api/events":
		rows, err := s.events(group, host, since, n)
		return M{"events": rows}, err
	case "/api/deliveries":
		rows, err := s.deliveryPage(group, "", q.Get("status"), host, 0, since, n)
		return M{"deliveries": rows}, err
	}
	if group != "" {
		access, _ := strconv.ParseBool(q.Get("include_accesses"))
		return s.dag(group, host, since, n, access)
	}
	rows, err := collect(s.db, func(r scanner) (M, error) {
		var id string
		var sessions, traces, last int
		var stopped bool
		if err := r.Scan(&id, &sessions, &traces, &last, &stopped); err != nil {
			return nil, err
		}
		status := "active"
		if stopped {
			status = "stopped"
		}
		return M{"group_id": id, "session_count": sessions, "trace_count": traces, "last_trace_id": last, "status": status}, nil
	}, `SELECT g.id,count(DISTINCT s.id),count(t.id),coalesce(max(t.id),0),g.stopped FROM groups g
 LEFT JOIN sessions s ON s.group_id=g.id LEFT JOIN traces t ON t.author=s.id
 WHERE (?='' OR s.host=?) GROUP BY g.id HAVING ?=0 OR max(t.id)>? ORDER BY g.id LIMIT ?`, host, host, since, since, n)
	return M{"groups": rows}, err
}

func (s *Store) dag(group, host string, since, n int, include bool) (any, error) {
	g, err := s.group(group)
	if err != nil {
		return nil, err
	}
	sessions, err := collect(s.db, scanSession, sessionSelect+" WHERE group_id=? AND (?='' OR host=?) ORDER BY updated_at DESC,id", group, host, host)
	if err != nil {
		return nil, err
	}
	const page = ` WHERE group_id=? AND id>? AND id<=? AND (?='' OR author IN (SELECT id FROM sessions WHERE host=?)) ORDER BY id LIMIT ?`
	args := []any{group, since, g.LastTraceID, host, host, n}
	traces, err := collect(s.db, scanTrace, selectTraces+page, args...)
	if err != nil {
		return nil, err
	}
	out := M{"group": g, "sessions": sessions, "traces": traces}
	if !include {
		return out, nil
	}
	out["accesses"], err = collect(s.db, func(r scanner) (M, error) {
		var id, kind, first, last string
		var tid, count int
		if err := r.Scan(&id, &tid, &kind, &first, &last, &count); err != nil {
			return nil, err
		}
		return M{"session_id": id, "trace_id": tid, "kind": kind, "first_accessed_at": first, "last_accessed_at": last, "access_count": count}, nil
	}, `SELECT session_id,trace_id,kind,first_accessed_at,last_accessed_at,access_count FROM session_trace_access WHERE trace_id IN (SELECT id FROM traces`+page+") ORDER BY session_id,trace_id,kind", args...)
	return out, err
}

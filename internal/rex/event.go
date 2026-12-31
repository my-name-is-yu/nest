package rex

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/my-name-is-yu/nest/internal/model"
)

type process struct {
	LastExit   any `json:"last_exit"`
	Foreground struct{ Name, CWD string }
}

type record struct {
	State, App, Msg, Kind string
	Updated               string `json:"updated_at"`
}

func (v record) idle() bool { return v.State == "idle" || v.State == "done" || v.failed() }

func (v record) failed() bool { return v.State == "error" || v.State == "failed" }

func (r *Runtime) readBlock(ctx context.Context, k block, method string, v any) error {
	out, err := r.call(ctx, k.host, "block", "call", "-s", k.sid, "-b", k.bid, method, "{}")
	if err != nil {
		return err
	}
	if err = json.Unmarshal([]byte(out), v); err != nil {
		return fmt.Errorf("invalid %s response from Rex", method)
	}
	return nil
}

func (r *Runtime) program(ctx context.Context, k block) (record, error) {
	var v struct{ Records []record }
	err := r.readBlock(ctx, k, "program_status", &v)
	if len(v.Records) > 0 {
		return v.Records[0], err
	}
	return record{}, err
}

func (r *Runtime) alive(ctx context.Context, k block) (process, bool, error) {
	var p process
	if k.bid == "" || k.sid == "" {
		return p, false, nil
	}
	err := r.readBlock(ctx, k, "process", &p)
	if absent(err) {
		return p, false, nil
	}
	return p, err == nil && p.LastExit == nil, err
}

func (r *Runtime) resumeCommand(ctx context.Context, k block) []string {
	type resume struct {
		Source          string
		Chosen, Trusted bool
		Command         []string
		Reported        []string `json:"reported_command"`
	}
	var v struct{ Records []resume }
	if r.readBlock(ctx, k, "program_resume_records", &v) != nil {
		return nil
	}
	var sel resume
	for _, rec := range v.Records {
		if rec.Source != "detected" {
			sel = rec
			if rec.Chosen {
				break
			}
		}
	}
	cmd := sel.Command
	if len(sel.Reported) > 0 && (!sel.Trusted || len(cmd) == 0) {
		cmd = sel.Reported
	}
	if slices.Contains(cmd, "") {
		return nil
	}
	return cmd
}

func tail(s string, n int) string {
	lines := strings.Split(s, "\n")
	return strings.Join(lines[max(0, len(lines)-n):], "\n")
}

func (r *Runtime) capture(ctx context.Context, k block, n int) string {
	out, _ := r.call(ctx, k.host, "capture", "-s", k.sid, "-b", k.bid)
	return tail(out, n)
}

func (h Harness) quotaReason(text string) string {
	if h.quota == nil {
		return ""
	}
	lines := strings.Split(text, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if line != "" && h.quota.MatchString(line) {
			if privateText(line) {
				return "quota"
			}
			rs := []rune(line)
			return string(rs[:min(len(rs), 220)])
		}
	}
	return ""
}

var authBlocked = regexp.MustCompile(`(?i)sign\s*in|log\s*in|auth`)

func (h Harness) classify(v record) Status {
	q := h.quotaReason(v.Msg)
	if privateText(v.Msg) {
		v.Msg = ""
	}
	if v.Kind == "quota" || q != "" {
		return Status{State: "blocked", BlockedKind: "quota", Reason: cmp.Or(q, v.Msg, "quota")}
	}
	if v.State == "blocked" {
		kind := v.Kind
		msg := key(v.Msg)
		switch kind {
		case "error", "permission", "question", "auth":
		default:
			switch {
			case authBlocked.MatchString(msg):
				kind = "auth"
			case strings.Contains(msg, "trust") || strings.Contains(msg, "approve") || strings.Contains(msg, "allow") || strings.Contains(msg, "permission"):
				kind = "permission"
			case strings.Contains(msg, "error") || strings.Contains(msg, "fail"):
				kind = "error"
			default:
				kind = "other"
			}
		}
		return Status{State: "blocked", BlockedKind: kind, Reason: cmp.Or(v.Msg, v.Kind, "blocked")}
	}
	if v.idle() {
		st := Status{State: "idle"}
		if v.failed() {
			st.Reason = cmp.Or(v.Msg, v.State)
		}
		return st
	}
	if v.State == "working" {
		return Status{State: "working"}
	}
	return Status{}
}

func (r *Runtime) info(k block) activity { r.mu.Lock(); defer r.mu.Unlock(); return r.activity[k] }

func (r *Runtime) observe(ctx context.Context, s model.Session, v record, syncing bool) {
	k := ref(s)
	_, e, h, _ := r.Resolve(s.Host, s.Environment, s.Harness)
	st := h.classify(v)
	if st.State == "" {
		return
	}
	if st.State == "idle" {
		if syncing && s.State == "blocked" && (s.BlockedKind == "quota" || s.BlockedKind == "error") {
			return
		}
		if s.State == "working" && !syncing {
			if current, err := r.program(ctx, k); err == nil && current.State == "working" {
				return
			}
		}
		if v.failed() || s.State == "working" {
			n := 8
			if v.failed() {
				n = 12
			}
			if reason := h.quotaReason(r.capture(ctx, k, n)); reason != "" {
				st = Status{State: "blocked", BlockedKind: "quota", Reason: reason}
			}
		}
	}
	if ctx.Err() != nil {
		return
	}
	r.mu.Lock()
	a := r.activity[k]
	a.epoch++
	a.observed = st
	if e.Kind != "local" && st.State == "idle" {
		a.idle = time.Now()
	}
	r.activity[k] = a
	r.mu.Unlock()
	// A cloud idle immediately after paste may still be the previous turn.
	if !syncing && st.State == "idle" && e.Kind != "local" && !v.failed() && time.Since(a.submitted) < r.debounce {
		r.recheckIdle(ctx, s, a)
		return
	}
	r.hooks.Status(s, st)
	if st.State == "idle" && a.history != nil {
		r.wg.Go(func() { r.retryHistory(ctx, s) })
	}
}

// Only the turn that scheduled the check may become idle from this poll.
func (r *Runtime) recheckIdle(ctx context.Context, s model.Session, a activity) {
	k := ref(s)
	current := func() bool {
		cur := r.info(k)
		return cur.epoch == a.epoch && cur.submitted == a.submitted
	}
	r.wg.Go(func() {
		if wait(ctx, r.debounce-time.Since(a.submitted)) != nil || !current() {
			return
		}
		if v, err := r.program(ctx, k); err == nil && current() {
			r.observe(ctx, s, v, true)
		}
	})
}

func (r *Runtime) closed(s model.Session, exitCode json.RawMessage) {
	outcome, reason := "stopped", "exited"
	if len(exitCode) > 0 && string(exitCode) != "null" {
		reason = fmt.Sprintf("exited (code %s)", exitCode)
	}
	state := "stopped"
	if env := r.environment(s.Environment); env.Kind != "local" {
		state = "unknown"
		outcome = "stop_unconfirmed"
		if s.State == "idle" {
			outcome = "detached"
		}
		if s.StopOutcome != "" {
			outcome = s.StopOutcome
		}
		if outcome == "detached" {
			reason = "detached: local CLI " + reason + " while idle; remote status not re-verified"
		} else {
			reason = outcome + ": local CLI " + reason + " before remote " + env.Name + " confirmed stop"
		}
	}
	r.hooks.Status(s, Status{State: state, Outcome: outcome, Reason: reason, ExitCode: exitCode})
}

func (r *Runtime) syncBlock(ctx context.Context, s model.Session) {
	k := ref(s)
	_, alive, err := r.alive(ctx, k)
	if err != nil {
		return
	}
	if !alive {
		r.closed(s, nil)
		return
	}
	if cmd := r.resumeCommand(ctx, k); len(cmd) > 0 {
		r.hooks.Resume(s, cmd)
	}
	if v, err := r.program(ctx, k); err == nil {
		r.observe(ctx, s, v, true)
	}
}

type event struct {
	Type    string
	Payload struct {
		SessionID            string `json:"session_id"`
		BlockID              string `json:"block_id"`
		Type, Name           string
		EventType            string `json:"event_type"`
		Event, Payload, Data json.RawMessage
	}
}

func (r *Runtime) event(ctx context.Context, stream block, line []byte) {
	var ev event
	if json.Unmarshal(line, &ev) != nil {
		return
	}
	sid := cmp.Or(ev.Payload.SessionID, stream.sid)
	if stream.sid != "" && sid != stream.sid {
		return
	}
	if ev.Type == "session_removed" && sid != "" {
		for _, s := range r.hooks.Sessions() {
			if s.Host == stream.host && s.RexSessionID == sid && s.State != "stopped" && s.State != "retired" {
				r.closed(s, nil)
			}
		}
		return
	}
	if stream.sid == "" {
		return
	}
	if ev.Payload.BlockID == "" {
		var inner event
		if json.Unmarshal(ev.Payload.Event, &inner) != nil {
			return
		}
		ev = inner
	}
	p := ev.Payload
	if p.BlockID == "" {
		return
	}
	kind := cmp.Or(p.Name, p.EventType, p.Type, ev.Type)
	var data struct {
		Record  *record
		Records []record
		Reason  string
		Exit    json.RawMessage `json:"exit_code"`
	}
	for _, raw := range []json.RawMessage{p.Payload, p.Event, p.Data} {
		if len(raw) > 0 {
			json.Unmarshal(raw, &data)
			break
		}
	}
	if data.Record == nil && len(data.Records) > 0 {
		data.Record = &data.Records[0]
	}
	for _, s := range r.hooks.Sessions() {
		k := ref(s)
		if k.host != stream.host || k.sid != sid || k.bid != p.BlockID || s.State == "retired" || s.State == "stopped" {
			continue
		}
		switch {
		case strings.HasSuffix(kind, "program_resume_changed"):
			if data.Reason != "owner_exited" {
				if cmd := r.resumeCommand(ctx, k); len(cmd) > 0 {
					r.hooks.Resume(s, cmd)
				}
			}
		case data.Record != nil:
			r.observe(ctx, s, *data.Record, false)
		case ev.Type == "block_closed" || strings.Contains(kind, "exited") || len(data.Exit) > 0:
			r.closed(s, data.Exit)
		}
	}
}

type sessionInfo struct {
	ID, Label string
	SessionID string `json:"session_id"`
}

func (r *Runtime) sessions(ctx context.Context, host string) ([]sessionInfo, error) {
	out, err := r.call(ctx, host, "ls", "--json")
	if err != nil {
		return nil, err
	}
	return list[sessionInfo](out, "sessions")
}

func (r *Runtime) blocks(ctx context.Context, host, sid string) ([]string, error) {
	out, err := r.call(ctx, host, "block", "ls", "-s", sid, "--json")
	if err != nil {
		return nil, err
	}
	rows, err := list[struct {
		ID string `json:"block_id"`
	}](out, "blocks")
	var ids []string
	for _, v := range rows {
		if v.ID != "" {
			ids = append(ids, v.ID)
		}
	}
	return ids, err
}

func (r *Runtime) Refresh(ctx context.Context, host string, importNew bool, group string) any {
	imported, offline := []string{}, []string{}
	synced := 0
	if host == "" && r.enabled {
		r.discover(ctx)
	}
	hosts := r.hostList()
	if host != "" {
		hosts = []Host{{Name: key(host)}}
	}
	for _, h := range hosts {
		if !r.enabled {
			break
		}
		sessions, err := r.sessions(ctx, h.Name)
		if err != nil {
			offline = append(offline, h.Name)
			continue
		}
		for _, session := range sessions {
			sid := cmp.Or(session.SessionID, session.ID)
			blocks, err := r.blocks(ctx, h.Name, sid)
			if err != nil {
				continue
			}
			for _, bid := range blocks {
				k := block{h.Name, sid, bid}
				active := r.hooks.Sessions()
				if i := slices.IndexFunc(active, func(s model.Session) bool { return ref(s) == k }); i >= 0 {
					if s := active[i]; s.State != "retired" && s.State != "stopped" {
						r.watch(h.Name, sid)
						r.syncBlock(ctx, s)
						synced++
					}
					continue
				}
				if !importNew {
					continue
				}
				p, alive, err := r.alive(ctx, k)
				if err != nil || !alive {
					continue
				}
				v, _ := r.program(ctx, k)
				for _, cfg := range r.harnesses {
					if !cfg.matches(v.App) && !cfg.matches(p.Foreground.Name) {
						continue
					}
					tag := h.Name
					if tag == "local" {
						tag = "rex"
					}
					short := strings.TrimPrefix(bid, "block:")
					id := cfg.Name + "-" + tag + "-" + short[max(0, len(short)-6):]
					st := cfg.classify(v)
					if st.State == "" {
						st.State = "unknown"
						if cfg.OSC {
							st.State = "idle"
						}
					}
					s := model.Session{ID: id, GroupID: cmp.Or(group, "default"), Host: h.Name, Harness: cfg.Name, Provider: cfg.Provider, Environment: "local", Mode: "attached", Transport: "rex", ResumeCommand: r.resumeCommand(ctx, k), RexSessionID: sid, RexBlockID: bid, CWD: p.Foreground.CWD, Description: cmp.Or(v.Msg, cfg.Name+" in Rex ("+h.Name+")"), State: st.State, BlockedKind: st.BlockedKind, StateReason: st.Reason, TrustTier: "standard", CreatedBy: "rex"}
					if r.hooks.Attach(s) == nil {
						r.watch(h.Name, sid)
						imported = append(imported, id)
						synced++
					}
					break
				}
			}
		}
	}
	return map[string]any{"rex": map[string]any{"synced": synced, "imported": imported, "offline_hosts": offline}}
}

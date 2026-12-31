package rex

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/my-name-is-yu/nest/internal/model"
)

// Rex returns a window, not a block ID. Scope the before/after listing to
// one host and session so concurrent launches cannot acquire each other's pane.
func (r *Runtime) reserve(ctx context.Context, k block) (func(), error) {
	val, _ := r.locks.LoadOrStore(k, make(chan struct{}, 1))
	ch := val.(chan struct{})
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case ch <- struct{}{}:
		return func() { <-ch }, nil
	}
}

func (r *Runtime) open(ctx context.Context, s model.Session, host Host, label string, cmd []string) (model.Session, error) {
	label = cmp.Or(label, "nest-"+s.GroupID)
	release, err := r.reserve(ctx, block{s.Host, "", label})
	if err != nil {
		return s, err
	}
	defer release()
	sessions, err := r.sessions(ctx, s.Host)
	if err != nil {
		return s, err
	}
	var sid string
	for _, v := range sessions {
		id := cmp.Or(v.SessionID, v.ID)
		if id != "" && id == s.RexSessionID {
			sid = id
			break
		}
		if v.Label == label {
			sid = id
		}
	}
	var prev []string
	fresh := sid == ""
	args := []string{"new", label}
	if !fresh {
		unlock, err := r.reserve(ctx, block{s.Host, sid, ""})
		if err != nil {
			return s, err
		}
		defer unlock()
		prev, err = r.blocks(ctx, s.Host, sid)
		if err != nil {
			return s, err
		}
		args = []string{"window", "new", s.ID, "-s", sid}
	}
	if s.CWD != "" {
		args = append(args, "--cwd", s.CWD)
	}
	if host.Endpoint != "" {
		args = append(args, "--interactive")
		if !fresh {
			args = append(args, "--focus=false")
		}
	}
	args = append(args, "--json", "--")
	if err := ctx.Err(); err != nil {
		return s, err
	}
	// Once the creation starts we need its resulting ID for cleanup even on cancellation.
	create, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
	defer cancel()
	out, err := r.run(create, s.Host, 10*time.Second, "", append(args, cmd...)...)
	if err != nil {
		return s, fmt.Errorf("rex %s failed on host %q: %w", args[0], host.Name, err)
	}
	if fresh {
		var v sessionInfo
		if json.Unmarshal([]byte(out), &v) != nil || cmp.Or(v.SessionID, v.ID) == "" {
			return s, errors.New("rex new returned no session_id")
		}
		sid = cmp.Or(v.SessionID, v.ID)
	}
	after, err := r.blocks(create, s.Host, sid)
	if err != nil {
		return s, err
	}
	added := slices.DeleteFunc(after, func(id string) bool { return slices.Contains(prev, id) })
	if len(added) != 1 {
		return s, errors.New("failed to uniquely identify new Rex block")
	}
	s.RexSessionID, s.RexBlockID = sid, added[0]
	if err := r.hooks.Mapped(ctx, s); err != nil {
		r.call(create, s.Host, "block", "close", s.RexBlockID, "-s", sid)
		return s, err
	}
	r.watch(s.Host, sid)
	return s, nil
}

func (r *Runtime) Spawn(ctx context.Context, s model.Session, token, prompt, label string, peers int) (Result, error) {
	return r.spawn(ctx, s, token, prompt, label, peers, false)
}

func (r *Runtime) spawn(ctx context.Context, s model.Session, token, prompt, label string, peers int, resume bool) (res Result, err error) {
	host, e, h, err := r.Resolve(s.Host, s.Environment, s.Harness)
	if err != nil {
		return Result{Permanent: true}, err
	}
	if !r.isOnline(host.Name) {
		r.probe(ctx, host.Name)
		if !r.isOnline(host.Name) {
			return res, fmt.Errorf("Rex host %q offline", host.Name)
		}
	}
	cmd, warnings, err := r.launch(s, host, e, h, token, resume, peers)
	if err != nil {
		return Result{Permanent: true}, err
	}
	s, err = r.open(ctx, s, host, label, cmd)
	if err != nil {
		return res, err
	}
	k := ref(s)
	defer func() { res.RexSessionID = k.sid; res.RexBlockID = k.bid; res.Warnings = warnings }()
	r.call(ctx, k.host, "block", "rename", k.bid, s.ID, "-s", k.sid)
	timeout := h.Timeout
	if e.Kind != "local" {
		timeout = cmp.Or(h.Modes[e.Kind].Timeout, max(30000, timeout))
	}
	deadline := time.Now().Add(time.Duration(timeout) * time.Millisecond)
	var pre record
	var blocked Status
	ready := false
	if !h.OSC {
		if err := wait(ctx, time.Duration(h.Delay)*time.Millisecond); err != nil {
			return res, err
		}
	}
	for {
		_, live, err := r.alive(ctx, k)
		if err != nil {
			return res, err
		}
		if !live {
			r.closed(s, nil)
			return res, errors.New("process exited during startup")
		}
		if !h.OSC {
			break
		}
		pre, _ = r.program(ctx, k)
		if st := h.classify(pre); st.State == "blocked" {
			if st.BlockedKind == "quota" {
				return Result{Status: st}, nil
			}
			blocked = st
		}
		// A failure ends a turn but does not dismiss a startup modal.
		ready = pre.State == "idle" || pre.State == "done"
		if ready || time.Now().After(deadline) {
			break
		}
		if err := wait(ctx, 250*time.Millisecond); err != nil {
			return res, err
		}
	}
	if !ready {
		text := r.capture(ctx, k, 25)
		if q := h.quotaReason(text); q != "" {
			return Result{Status: Status{State: "blocked", BlockedKind: "quota", Reason: q}}, nil
		}
		if blocked.State != "" {
			return Result{Status: blocked}, nil
		}
		if h.blocked != nil && h.blocked.MatchString(text) {
			reason := "Screen matched blocked prompt (" + h.blocked.FindString(text) + ")"
			return Result{Status: h.classify(record{State: "blocked", Msg: reason})}, nil
		}
	}
	if h.OSC {
		if err := wait(ctx, r.submitDelay); err != nil {
			return res, err
		}
	}
	start := time.Now()
	res, err = r.send(ctx, s, prompt, h, e, pre, !resume, true)
	if err == nil && res.Submitted && !resume && h.codex() && e.Kind == "cloud" {
		res.NativeID = r.captureID(ctx, s, prompt, start)
	}
	return res, err
}

var unsafePaste = regexp.MustCompile(`[\x00-\x08\x0b-\x1f\x7f]`)
var newlines = regexp.MustCompile(`[\r\n]+`)

func (r *Runtime) pasteMode(ctx context.Context, k block) bool {
	var data struct {
		Modes []struct {
			Number int
			Set    bool
		}
	}
	if r.readBlock(ctx, k, "modes", &data) != nil {
		return false
	}
	return slices.ContainsFunc(data.Modes, func(m struct {
		Number int
		Set    bool
	}) bool {
		return m.Number == 2004 && m.Set
	})
}

func (r *Runtime) send(ctx context.Context, s model.Session, text string, h Harness, e Environment, pre record, initial, launch bool) (Result, error) {
	k := ref(s)
	osc := pre.State != ""
	cloud := e.Kind != "local" && osc
	line := strings.TrimSpace(newlines.ReplaceAllString(text, " "))
	framed := initial && osc && h.codex() && s.Host == "local" && len(line) >= 1024
	if framed {
		if unsafePaste.MatchString(line) || !r.pasteMode(ctx, k) {
			return Result{Permanent: true}, errors.New("cannot safely paste long Codex prompt")
		}
		line = "\x1b[200~" + line + "\x1b[201~"
	}
	before := r.info(k)
	if _, err := r.run(ctx, k.host, 5*time.Second, line, "send", "-s", k.sid, "-b", k.bid); err != nil {
		return Result{Uncertain: transport(err), Permanent: transport(err)}, fmt.Errorf("rex send failed: %w", err)
	}
	delay := r.submitDelay
	if delay > 0 && (osc || len(line) > 80) {
		delay = max(delay, 450*time.Millisecond)
	}
	if err := wait(ctx, delay); err != nil {
		return Result{}, err
	}
	if osc {
		r.mu.Lock()
		a := r.activity[k]
		a.submitted = time.Now()
		r.activity[k] = a
		r.mu.Unlock()
		r.hooks.Status(s, Status{State: "working"})
	}
	submit := func() error {
		_, err := r.call(ctx, k.host, "send-key", "-s", k.sid, "-b", k.bid, h.Submit)
		return err
	}
	fail := func(err error) (Result, error) {
		uncertain := transport(err)
		if osc && ctx.Err() == nil && r.info(k).epoch == before.epoch {
			prev := Status{State: s.State, Reason: s.StateReason, BlockedKind: s.BlockedKind}
			if launch {
				prev = Status{State: "idle", Reason: "submit key failed"}
			}
			if uncertain {
				prev = Status{State: "unknown", Reason: "Rex submit uncertain, not auto-resending"}
			}
			r.hooks.Status(s, prev)
		}
		return Result{Uncertain: uncertain, Permanent: uncertain}, fmt.Errorf("rex submit failed: %w", err)
	}
	if err := submit(); err != nil {
		return fail(err)
	}
	r.mu.Lock()
	a := r.activity[k]
	a.sent = time.Now()
	r.activity[k] = a
	r.mu.Unlock()
	res := Result{Submitted: true, Status: Status{State: "working"}}
	if !osc {
		res.State = "unknown"
		r.hooks.Status(s, res.Status)
		return res, nil
	}
	if r.verifyDelay <= 0 {
		return res, nil
	}
	if err := wait(ctx, r.verifyDelay); err != nil {
		return res, err
	}
	post, postErr := r.program(ctx, k)
	now := r.info(k)
	moved := func(v record) bool {
		return v.Updated != "" && v.Updated != pre.Updated || v.failed() || v.State == "working" || v.State == "blocked"
	}
	changed := now.epoch != before.epoch || moved(post)
	if !framed && !changed && post.idle() && r.info(k).epoch == before.epoch {
		if err := submit(); err != nil {
			return fail(err)
		}
	}
	// A timestamp change confirms delivery now. Only the transition to
	// idle waits for the Cloud debounce, beyond the delivery's lifetime.
	if cloud && changed && now.epoch == before.epoch && post.idle() && !post.failed() && r.debounce > 0 && h.classify(post).State == "idle" {
		r.recheckIdle(cmp.Or(r.ctx, ctx), s, now)
		return res, nil
	}
	if cloud && !changed {
		if err := wait(ctx, r.debounce-time.Since(a.submitted)); err != nil {
			return res, err
		}
		next, err := r.program(ctx, k)
		now = r.info(k)
		accepted := now.epoch != before.epoch || moved(next)
		if !accepted && (postErr != nil || post.State == "" || err != nil || next.State == "") {
			return Result{Uncertain: true, Permanent: true}, errors.New("cloud submit confirmation unavailable")
		}
		if err == nil && next.State != "" {
			post = next
		}
		if post.idle() && !accepted && !launch {
			if _, err := r.call(ctx, k.host, "send-key", "-s", k.sid, "-b", k.bid, "ctrl+u"); err != nil {
				return fail(err)
			}
			r.hooks.Status(s, Status{State: "idle"})
			return Result{}, errors.New("cloud TUI did not accept submit, cleared prompt")
		}
		if post.idle() {
			r.mu.Lock()
			a := r.activity[k]
			a.idle = time.Now()
			r.activity[k] = a
			r.mu.Unlock()
		}
	}
	if now.epoch != before.epoch {
		res.Status = now.observed
	} else if st := h.classify(post); st.State != "" && (changed || cloud) {
		res.Status = st
		r.hooks.Status(s, st)
	}
	return res, nil
}

func (r *Runtime) Deliver(ctx context.Context, s model.Session, text string, retryQuota, explicitResume bool, override string, peers int) (Result, error) {
	deferInput := func(reason string) (Result, error) {
		return Result{Deferred: true, Status: Status{Reason: reason}}, nil
	}
	if s.State == "blocked" && s.BlockedKind == "quota" && !retryQuota {
		return deferInput("Waiting for quota recovery")
	}
	host, e, h, err := r.Resolve(s.Host, s.Environment, s.Harness)
	if err != nil {
		return deferInput(err.Error())
	}
	if !r.isOnline(host.Name) {
		r.probe(ctx, host.Name)
		if !r.isOnline(host.Name) {
			return deferInput("Rex host offline")
		}
	}
	k := ref(s)
	_, live, err := r.alive(ctx, k)
	if err != nil {
		return deferInput("Rex process query failed: " + err.Error())
	}
	if !live {
		// A vanished pane can be recovered by a wake only before its exit
		// has been recorded. Codex always requires an explicit resume.
		recoverable := k.sid != "" && k.bid != "" && !h.codex() && s.StopOutcome == "" && s.State != "stopped" && s.State != "retired"
		if s.Mode != "managed" || !explicitResume && !recoverable {
			if k.bid != "" {
				r.closed(s, nil)
			}
			return Result{Permanent: true}, errors.New("Block unavailable; explicit resume required")
		}
		token, _ := os.ReadFile(filepath.Join(r.home, "tokens", s.ID+".token"))
		res, err := r.spawn(ctx, s, strings.TrimSpace(string(token)), text, "", peers, true)
		if err != nil {
			return res, fmt.Errorf("Rex reopen failed: %w", err)
		}
		if !res.Submitted && res.State == "blocked" {
			r.hooks.Status(modelWithBlock(s, res), res.Status)
			res.Deferred = true
			res.PendingInit = true
		}
		return res, nil
	}
	a := r.info(k)
	if e.Kind != "local" && !explicitResume && time.Since(a.idle) < r.settle {
		return deferInput("Waiting for cloud post-idle settle")
	}
	pre, err := r.program(ctx, k)
	if pre.State == "blocked" {
		st := h.classify(pre)
		r.hooks.Status(s, st)
		return deferInput(st.Reason)
	}
	if h.codex() && (err != nil || (!pre.idle() && pre.State != "working")) {
		return deferInput("Waiting for Codex activity status")
	}
	if pre.State == "working" && override != "steer" && (override == "queue" || h.Working != "send") {
		r.hooks.Status(s, Status{State: "working"})
		return deferInput("Session is actively working")
	}
	recent := r.capture(ctx, k, 25)
	if h.blocked != nil && h.blocked.MatchString(recent) {
		st := h.classify(record{State: "blocked", Msg: h.blocked.FindString(recent)})
		r.hooks.Status(s, st)
		return deferInput(st.Reason)
	}
	if s.State == "blocked" && s.BlockedKind == "error" {
		return deferInput("Session is blocked")
	}
	if s.Mode == "attached" && h.empty != nil && !h.empty.MatchString(tail(recent, 12)) {
		return deferInput("Attached Rex pane prompt appears non-empty")
	}
	if pre.State == "" && time.Since(a.sent) < time.Duration(h.Cooldown)*time.Millisecond {
		return deferInput("Non-OSC harness cooldown")
	}
	return r.send(ctx, s, text, h, e, pre, false, false)
}

func modelWithBlock(s model.Session, res Result) model.Session {
	s.RexSessionID, s.RexBlockID = res.RexSessionID, res.RexBlockID
	return s
}

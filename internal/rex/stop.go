package rex

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/my-name-is-yu/nest/internal/model"
)

// A closed Rex block only confirms a local stop. A remote turn must
// independently report idle after any outstanding submission.
func (r *Runtime) Stop(ctx context.Context, s model.Session, detachOnly bool) (string, string) {
	if s.Mode != "managed" {
		return "stopped", ""
	}
	k := ref(s)
	e := r.environment(s.Environment)
	remote := e.Kind != "local"
	if k.sid == "" || k.bid == "" {
		for _, prior := range []string{"detached", "status_unavailable", "stop_unconfirmed", "stop_failed"} {
			if s.StopOutcome == prior || strings.HasPrefix(s.StateReason, prior+":") {
				return prior, s.StateReason
			}
		}
		if remote && !(s.State == "stopped" && (s.StopOutcome == "stopped" || s.StopOutcome == "hibernated")) {
			return "stop_unconfirmed", "No Rex block attached, remote stop cannot be confirmed"
		}
		return "stopped", ""
	}
	if cmd := r.resumeCommand(ctx, k); len(cmd) > 0 {
		r.hooks.Resume(s, cmd)
	}
	if e.Kind == "cloud" {
		r.retryHistory(ctx, s)
	}
	closeBlock := func() (string, string) {
		_, err := r.call(ctx, k.host, "block", "close", k.bid, "-s", k.sid)
		if err != nil && !absent(err) {
			if _, live, check := r.alive(ctx, k); check != nil || live {
				return "stop_failed", err.Error()
			}
		}
		if detachOnly {
			return "detached", "local Rex block closed"
		}
		return "stopped", ""
	}
	if detachOnly {
		return closeBlock()
	}
	_, _, h, _ := r.Resolve(s.Host, s.Environment, s.Harness)
	keys := h.Interrupt
	if keys == nil {
		keys = []string{"escape", "ctrl+c"}
	}
	var before record
	var statusErr error
	fresh := s.State == "working"
	if remote {
		before, statusErr = r.program(ctx, k)
		if absent(statusErr) {
			return "stop_unconfirmed", "local Rex block disappeared before stop confirmation"
		}
		if before.idle() && !fresh {
			return closeBlock()
		}
		if before.State == "working" {
			fresh = false
		}
		keys = append([]string{"escape", "escape"}, slices.DeleteFunc(slices.Clone(keys), func(k string) bool { return k == "escape" })...)
	}
	sent := false
	var failure error
	for _, key := range keys {
		_, err := r.run(ctx, k.host, 3*time.Second, "", "send-key", "-s", k.sid, "-b", k.bid, key)
		if err == nil {
			sent = true
		} else if !absent(err) {
			failure = err
		}
	}
	if !remote {
		wait(ctx, 150*time.Millisecond)
		return closeBlock()
	}
	if !sent && failure != nil {
		closeBlock()
		return "stop_failed", fmt.Sprintf("Interrupt delivery failed (%v)", failure)
	}
	end := time.Now().Add(time.Duration(e.InterruptWait) * time.Millisecond)
	for time.Now().Before(end) {
		if wait(ctx, 250*time.Millisecond) != nil {
			break
		}
		v, err := r.program(ctx, k)
		if absent(err) {
			break
		}
		if err != nil {
			statusErr = err
			continue
		}
		if v.State == "working" {
			fresh = false
		}
		if v.idle() && (!fresh || newer(v.Updated, before.Updated)) {
			return closeBlock()
		}
		_, live, err := r.alive(ctx, k)
		if err != nil {
			statusErr = err
			continue
		}
		if !live {
			break
		}
	}
	if outcome, reason := closeBlock(); outcome == "stop_failed" {
		return outcome, reason
	}
	if statusErr != nil {
		return "status_unavailable", fmt.Sprintf("remote stop status could not be observed (%v)", statusErr)
	}
	return "stop_unconfirmed", "local Rex block closed without remote stop confirmation"
}

func newer(a, b string) bool {
	x, ex := time.Parse(time.RFC3339Nano, a)
	y, ey := time.Parse(time.RFC3339Nano, b)
	return ex == nil && ey == nil && x.After(y)
}

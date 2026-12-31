package rex

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/my-name-is-yu/nest/internal/model"
)

func (f *terminal) programReplies(replies ...string) {
	other := f.exec
	f.exec = func(ctx context.Context, args []string, input string) (string, error) {
		if len(args) > 6 && args[6] == "program_status" && len(replies) > 0 {
			next := replies[0]
			replies = replies[1:]
			if next == "" {
				return "", errors.New("status unavailable")
			}
			return `{"records":[` + next + `]}`, nil
		}
		return other(ctx, args, input)
	}
}

func TestStartupRetainsApprovalUntilReady(t *testing.T) {
	for _, state := range []string{"error", "failed"} {
		t.Run(state, func(t *testing.T) {
			f := setupTerm(t)
			f.programReplies(fmt.Sprintf(`{"state":%q}`, state))
			f.screen = "Do you trust the contents of this directory?"
			res, err := f.Spawn(t.Context(), f.s, "token", "prompt", "", 0)
			if err != nil || res.Submitted || res.State != "blocked" || res.BlockedKind != "permission" || len(f.inputs)+len(f.keys) != 0 {
				t.Fatal(res, err, f.inputs, f.keys)
			}
		})
	}
	for _, ready := range []bool{false, true} {
		t.Run(fmt.Sprintf("ready=%t", ready), func(t *testing.T) {
			f := setupTerm(t)
			f.verifyDelay = 0
			for i, h := range f.harnesses {
				if h.Name == f.s.Harness {
					f.harnesses[i].Timeout = 100
				}
			}
			second := ""
			if ready {
				second = `{"state":"done"}`
			}
			f.programReplies(`{"state":"blocked","kind":"permission","msg":"Trust project?"}`, second)
			res, err := f.Spawn(t.Context(), f.s, "token", "prompt", "", 0)
			if err != nil || res.Submitted != ready {
				t.Fatal(res, err)
			}
			if ready {
				if !slices.Equal(f.inputs, []string{"prompt"}) || !slices.Equal(f.keys, []string{"enter"}) {
					t.Fatal(f.inputs, f.keys)
				}
			} else if res.BlockedKind != "permission" || res.Reason != "Trust project?" || len(f.inputs)+len(f.keys) != 0 {
				t.Fatal(res, f.inputs, f.keys)
			}
		})
	}
}

func TestCloudDeliveryRetainsAcknowledgement(t *testing.T) {
	const idle = `{"state":"idle","updated_at":"2026-01-01T00:00:00Z"}`
	const done = `{"state":"done","updated_at":"2026-01-01T00:00:03Z"}`
	for _, tc := range []struct {
		name, pre, first, last string
		events, uncertain      bool
	}{
		{"first timestamp", `{"state":"idle"}`, done, done, false, false},
		{"stale recheck", idle, done, idle, false, false},
		{"lost recheck", idle, done, "", false, false},
		{"fast events", idle, idle, idle, true, false},
		{"events with poll error", idle, "", "", true, false},
		{"no confirmation", idle, "", "", false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := setupTerm(t)
			f.s.Environment = "cloud"
			f.debounce = 0
			f.programReplies(tc.pre, tc.first, tc.last)
			if tc.events {
				f.onKey = func(k string) {
					if k == "enter" {
						f.notify(t.Context(), `{"state":"working"}`)
						f.notify(t.Context(), done)
					}
				}
			}
			res, err := f.deliver(t)
			if !slices.Equal(f.inputs, []string{"input"}) || !slices.Equal(f.keys, []string{"enter"}) {
				t.Fatal(res, err, f.keys, f.inputs)
			}
			if tc.uncertain {
				if err == nil || !res.Permanent || !res.Uncertain {
					t.Fatal(res, err)
				}
			} else if err != nil || !res.Submitted || res.Uncertain {
				t.Fatal(res, err)
			}
		})
	}
}

func TestWakeRecoversMissingManagedPaneInOriginalSession(t *testing.T) {
	f := setupTerm(t)
	f.s.Harness = "claude"
	f.s.State = "unknown"
	f.process = `{"last_exit":{"code":1}}`
	f.program = "{}"
	other := f.exec
	var window []string
	f.exec = func(ctx context.Context, args []string, input string) (string, error) {
		switch args[0] {
		case "ls":
			return `[{"session_id":"other","label":"nest-test"},{"session_id":"s","label":"custom"}]`, nil
		case "window":
			if window != nil {
				t.Fatal("opened twice")
			}
			window = args
			f.process = "{}"
			return "{}", nil
		case "block":
			if args[1] == "ls" {
				if window == nil {
					return `[{"block_id":"peer"}]`, nil
				}
				return `[{"block_id":"peer"},{"block_id":"replacement"}]`, nil
			}
		case "send", "send-key":
			if !slices.Equal(args[1:5], []string{"-s", "s", "-b", "replacement"}) {
				t.Fatal(args)
			}
		}
		return other(ctx, args, input)
	}
	res, err := f.deliver(t)
	if err != nil || !res.Submitted || res.RexSessionID != "s" || res.RexBlockID != "replacement" ||
		len(window) < 5 || !slices.Equal(window[:5], []string{"window", "new", f.s.ID, "-s", "s"}) ||
		!slices.Equal(window[len(window)-2:], []string{"claude", "--continue"}) ||
		!slices.Equal(f.inputs, []string{"input"}) || !slices.Equal(f.keys, []string{"enter"}) {
		t.Fatal(res, err, window, f.inputs, f.keys)
	}
}

func TestWakeCannotReopenProtectedSessions(t *testing.T) {
	for _, tc := range []struct{ harness, mode, state, outcome string }{
		{"codex-low", "managed", "idle", ""},
		{"claude", "attached", "idle", ""},
		{"claude", "managed", "stopped", ""},
		{"claude", "managed", "unknown", "detached"},
		{"claude", "managed", "idle", "stop_failed"},
	} {
		f := setupTerm(t)
		f.s.Harness, f.s.Mode, f.s.State, f.s.StopOutcome = tc.harness, tc.mode, tc.state, tc.outcome
		f.process = `{"last_exit":{"code":0}}`
		res, err := f.deliver(t)
		if err == nil || !res.Permanent || f.launches != 0 || len(f.inputs)+len(f.keys) != 0 {
			t.Fatal(tc, res, err, f.launches, f.inputs, f.keys)
		}
	}
}

func TestCloudHistoryAfterTimedProbes(t *testing.T) {
	for _, trigger := range []string{"idle", "stop", "detach"} {
		t.Run(trigger, func(t *testing.T) {
			f := setupTerm(t)
			f.s.Environment = "cloud"
			f.ctx = t.Context()
			home := t.TempDir()
			t.Setenv("CODEX_HOME", home)
			start := time.Now().Add(-time.Minute)
			prompt := "[nest session] id=alpha group=test"
			saved := 0
			f.hooks.Native = func(s model.Session, id string) {
				if ref(s) != ref(f.s) {
					t.Errorf("wrong pane %v", ref(s))
				}
				f.s.NativeID = id
				saved++
			}
			if id := f.captureID(f.ctx, f.s, prompt, start); id != "" {
				t.Fatal(id)
			}
			f.Wait()
			if saved != 0 || f.CanResume(f.s, 0) {
				t.Fatal("resumed without identity")
			}
			row := fmt.Sprintf(`{"session_id":%q,"text":%q,"ts":%d}`, validID, prompt, time.Now().Unix())
			if err := os.WriteFile(filepath.Join(home, "history.jsonl"), []byte(row), 0600); err != nil {
				t.Fatal(err)
			}
			if trigger == "idle" {
				f.notify(f.ctx, `{"state":"done"}`)
				f.Wait()
				if saved != 1 {
					t.Fatal("no idle lookup")
				}
			}
			if outcome, reason := f.Stop(f.ctx, f.s, trigger == "detach"); outcome != "stopped" && outcome != "detached" {
				t.Fatal(outcome, reason)
			}
			if saved != 1 || f.s.NativeID != validID || !f.CanResume(f.s, 0) {
				t.Fatal(saved, f.s)
			}
		})
	}
}

func TestConfirmedCloudTurnDefersOnlyIdle(t *testing.T) {
	f := setupTerm(t)
	f.ctx = t.Context()
	f.s.Environment = "cloud"
	f.debounce = 30 * time.Millisecond
	f.programReplies(`{"state":"idle"}`, `{"state":"done","updated_at":"2026-01-01T00:00:03Z"}`, `{"state":"done"}`)
	ctx, cancel := context.WithCancel(f.ctx)
	res, err := f.Deliver(ctx, f.s, "wake", false, false, "queue", 0)
	cancel() // The dispatcher releases the delivery once submission succeeds.
	f.Wait()
	if err != nil || !res.Submitted || res.State != "working" || f.s.State != "idle" || !slices.Equal(f.keys, []string{"enter"}) {
		t.Fatal(res, err, f.s, f.keys)
	}
}

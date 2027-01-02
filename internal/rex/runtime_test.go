package rex

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/my-name-is-yu/nest/internal/model"
)

// Drive the same transport boundary in launch, wake, resume and stop.
type terminal struct {
	*Runtime
	s                                        model.Session
	inputs, keys                             []string
	screen, modes, records, program, process string
	programErr, processErr, closeErr, keyErr error
	onKey                                    func(string)
	launches, calls                          int
}

func setupTerm(t *testing.T) *terminal {
	r := setup(t, map[string]string{"harnesses": `{"codex":{"startup_timeout_ms":0},"codex-low":{"start_cmd":["codex"],"osc7501":true},"claude":{"startup_delay_ms":0}}`, "environments": `{"cloud":{"interrupt_wait_ms":1}}`})
	f := &terminal{Runtime: r, s: worker(), program: `{"records":[{"state":"idle","updated_at":"2026-01-01T00:00:00Z"}]}`, process: "{}", records: "{}", modes: `{"modes":[{"number":2004,"set":true}]}`}
	r.hooks = Hooks{
		Mapped:   func(ctx context.Context, s model.Session) error { f.s = s; f.s.State = "unknown"; return ctx.Err() },
		Sessions: func() []model.Session { return []model.Session{f.s} },
		Status: func(_ model.Session, v Status) {
			f.s.State = v.State
			f.s.StateReason = v.Reason
			f.s.BlockedKind = v.BlockedKind
			f.s.StopOutcome = v.Outcome
		},
		Resume: func(_ model.Session, v []string) { f.s.ResumeCommand = v },
		Ready:  func() {},
	}
	r.online["local"] = true
	r.exec = func(ctx context.Context, args []string, input string) (string, error) {
		f.calls++
		switch args[0] {
		case "ls":
			return "[]", nil
		case "new":
			f.launches++
			return `{"session_id":"s"}`, nil
		case "block":
			switch args[1] {
			case "ls":
				return `{"blocks":[{"block_id":"b"}]}`, nil
			case "close":
				return "", f.closeErr
			case "rename":
				return "", nil
			case "call":
				switch args[6] {
				case "program_status":
					return f.program, f.programErr
				case "process":
					return f.process, f.processErr
				case "modes":
					return f.modes, nil
				case "program_resume_records":
					return f.records, nil
				}
			}
		case "capture":
			return f.screen, nil
		case "send":
			f.inputs = append(f.inputs, input)
			return "", nil
		case "send-key":
			k := args[len(args)-1]
			f.keys = append(f.keys, k)
			if f.onKey != nil {
				f.onKey(k)
			}
			return "", f.keyErr
		}
		return "", fmt.Errorf("unexpected args %v", args)
	}
	return f
}

func (f *terminal) notify(ctx context.Context, record string) {
	raw := `{"payload":{"session_id":"s","event":{"type":"program_status_changed","payload":{"block_id":"b","data":{"record":` + record + `}}}}}`
	f.event(ctx, block{"local", "s", ""}, []byte(raw))
}

func (f *terminal) deliver(t *testing.T) (Result, error) {
	return f.Deliver(t.Context(), f.s, "input", false, false, "queue", 0)
}

func TestPromptFraming(t *testing.T) {
	for _, name := range []string{"codex", "codex-low"} {
		t.Run(name, func(t *testing.T) {
			f := setupTerm(t)
			f.s.Harness = name
			text := strings.Repeat("x", 1024)
			res, err := f.Spawn(t.Context(), f.s, "token", text, "", 0)
			if err != nil || !res.Submitted || !slices.Equal(f.keys, []string{"enter"}) || !slices.Equal(f.inputs, []string{"\x1b[200~" + text + "\x1b[201~"}) {
				t.Fatalf("%+v %v %v", res, err, f.keys)
			}
			for _, modes := range []string{"bad", "{}", `{"modes":[{"number":2004,"set":false}]}`} {
				f.modes = modes
				if _, err := f.Spawn(t.Context(), f.s, "token", text, "", 0); err == nil || len(f.inputs) != 1 {
					t.Fatal("unsafe paste")
				}
			}
		})
	}
}

func TestLongWakeFraming(t *testing.T) {
	f := setupTerm(t)
	const prefix = "[nest] wake: t1 | "
	text := prefix + strings.Repeat("x", 1024-len(prefix))
	deliver := func() (Result, error) {
		return f.Deliver(t.Context(), f.s, text, false, false, "queue", 0)
	}
	res, err := deliver()
	if err != nil || !res.Submitted || !slices.Equal(f.keys, []string{"enter"}) || !slices.Equal(f.inputs, []string{"\x1b[200~" + text + "\x1b[201~"}) {
		t.Fatalf("%+v %v %v", res, err, f.keys)
	}
	f.modes = "{}"
	if res, err := deliver(); err == nil || !res.Permanent || len(f.inputs) != 1 {
		t.Fatal("unsafe wake paste", res, err)
	}
}

func TestWorkingQueueAndHumanInputGuard(t *testing.T) {
	f := setupTerm(t)
	f.s.Mode = "attached"
	f.screen = "› still typing"
	if res, err := f.deliver(t); err != nil || !res.Deferred {
		t.Fatal(res, err)
	}
	f.s.Mode = "managed"
	for _, state := range []string{"working", "blocked", "pending", ""} {
		f.program = fmt.Sprintf(`{"records":[{"state":%q}]}`, state)
		if res, err := f.deliver(t); err != nil || !res.Deferred {
			t.Fatal(res, err)
		}
	}
	if len(f.inputs) > 0 {
		t.Fatal(f.inputs)
	}
	f.program = `{"records":[{"state":"working"}]}`
	if res, err := f.Deliver(t.Context(), f.s, "text", false, false, "steer", 0); err != nil || !res.Submitted {
		t.Fatal(res, err)
	}
	f.s.Harness = "claude"
	f.program = "{}"
	if res, err := f.deliver(t); err != nil || !res.Deferred {
		t.Fatal(res, err)
	}
}

func TestRapidTurnNeverRetriesSubmit(t *testing.T) {
	for _, ev := range []string{"idle", "quota", "failed"} {
		t.Run(ev, func(t *testing.T) {
			f := setupTerm(t)
			f.onKey = func(k string) {
				if f.s.State != "working" {
					t.Fatal("working missing before enter")
				}
				status := `{"state":"idle","msg":"discussion of a rate limit"}`
				if ev == "quota" {
					status = `{"state":"blocked","kind":"quota","msg":"usage limit reached"}`
				}
				if ev == "failed" {
					status = `{"state":"failed","msg":"quota","kind":"quota"}`
				}
				f.notify(t.Context(), status)
			}
			res, err := f.deliver(t)
			if err != nil || !res.Submitted || len(f.keys) != 1 {
				t.Fatal(res, err, f.keys)
			}
			if ev == "idle" {
				if res.State != "idle" || f.s.State != "idle" {
					t.Fatal(res, f.s)
				}
			} else {
				if f.s.BlockedKind != "quota" || res.BlockedKind != "quota" {
					t.Fatal(res, f.s)
				}
				calls := f.calls
				if res, err := f.deliver(t); err != nil || !res.Deferred || f.calls != calls {
					t.Fatal(res, err)
				}
			}
		})
	}
}

func TestAmbiguousRexResponses(t *testing.T) {
	f := setupTerm(t)
	for _, msg := range []string{"process timed out", "method not found", "broken pipe"} {
		f.processErr = errors.New(msg)
		if res, err := f.deliver(t); err != nil || !res.Deferred || f.launches != 0 {
			t.Fatal(res, err)
		}
	}
	f.processErr = errors.New(`Error: block target "b" not found`)
	if res, err := f.deliver(t); err == nil || !res.Permanent || f.s.State != "stopped" || f.launches != 0 {
		t.Fatal(res, err)
	}
	f = setupTerm(t)
	f.keyErr = errors.New("timed out")
	res, err := f.deliver(t)
	if err == nil || !res.Permanent || !res.Uncertain || len(f.keys) != 1 {
		t.Fatal(res, err)
	}
	f = setupTerm(t)
	f.keyErr = errors.New("rejected")
	res, err = f.deliver(t)
	if err == nil || res.Uncertain || f.s.State != "idle" {
		t.Fatal(res, err, f.s)
	}
	f = setupTerm(t)
	f.onKey = func(k string) {
		if len(f.keys) > 1 {
			f.keyErr = errors.New("retry failed")
		}
	}
	res, err = f.deliver(t)
	if err == nil || len(f.keys) != 2 || f.s.State != "idle" {
		t.Fatal(res, err, f.keys, f.s.State)
	}
}

func TestCancellationStopsRetry(t *testing.T) {
	f := setupTerm(t)
	ctx, cancel := context.WithCancel(t.Context())
	f.onKey = func(_ string) { cancel() }
	if _, err := f.Deliver(ctx, f.s, "wake", false, false, "", 0); !errors.Is(err, context.Canceled) || len(f.keys) != 1 {
		t.Fatal(err, f.keys)
	}
}

func TestReopenAndInitialModal(t *testing.T) {
	f := setupTerm(t)
	f.s.State = "stopped"
	f.s.RexBlockID = ""
	f.s.NativeID = validID
	f.program = `{"records":[{"state":"blocked","kind":"permission"}]}`
	res, err := f.Deliver(t.Context(), f.s, "prompt", false, true, "", 0)
	if err != nil || !res.PendingInit || !res.Deferred || res.Submitted || len(f.inputs) != 0 || f.launches != 1 {
		t.Fatal(res, err)
	}
	f.program = `{"records":[{"state":"idle"}]}`
	f.onKey = func(k string) { f.notify(t.Context(), `{"state":"blocked","kind":"quota"}`) }
	if res, err = f.deliver(t); err != nil || !res.Submitted || res.PendingInit || len(f.keys) != 1 || f.launches != 1 {
		t.Fatal(res, err)
	}
	f = setupTerm(t)
	f.program = `{"records":[{"state":"error","kind":"quota"}]}`
	if res, err = f.Spawn(t.Context(), f.s, "token", "prompt", "", 0); err != nil || res.Submitted || res.BlockedKind != "quota" || len(f.inputs) != 0 {
		t.Fatal(res, err)
	}
}

func TestStopOutcomesAndCloudConfirmation(t *testing.T) {
	for _, outcome := range []string{"detached", "stop_unconfirmed", "status_unavailable", "stop_failed", "stopped"} {
		t.Run(outcome, func(t *testing.T) {
			f := setupTerm(t)
			f.s.Environment = "cloud"
			f.s.State = "working"
			switch outcome {
			case "status_unavailable":
				f.programErr = errors.New("timed out")
			case "stop_failed":
				f.closeErr = errors.New("denied")
				f.s.State = "idle"
			case "stopped":
				f.onKey = func(k string) { f.program = `{"records":[{"state":"idle","updated_at":"2026-01-01T00:00:02Z"}]}` }
			}
			got, reason := f.Stop(t.Context(), f.s, outcome == "detached")
			if got != outcome {
				t.Fatal(got, reason)
			}
			if outcome == "stopped" && !slices.Equal(f.keys, []string{"escape", "escape", "ctrl+c"}) {
				t.Fatal(f.keys)
			}
			if outcome != "stop_failed" {
				f.s.StopOutcome = got
				f.s.RexBlockID = ""
				if got == "stopped" {
					f.s.State = "stopped"
				}
				if again, _ := f.Stop(t.Context(), f.s, false); again != got {
					t.Fatal("lost stop outcome", again)
				}
			}
		})
	}
	f := setupTerm(t)
	f.s.Environment = "cloud"
	if res, err := f.deliver(t); err == nil || res.Submitted || !slices.Contains(f.keys, "ctrl+u") {
		t.Fatal(res, err, f.keys)
	}
	f = setupTerm(t)
	f.s.Environment = "cloud"
	f.onKey = func(string) { f.program = `{"records":[{"state":"working"}]}` }
	if res, err := f.deliver(t); err != nil || !res.Submitted {
		t.Fatal(res, err)
	}
	f.closed(f.s, nil)
	if f.s.StopOutcome != "stop_unconfirmed" || f.s.State != "unknown" {
		t.Fatal(f.s)
	}
}

func TestEventAndRestart(t *testing.T) {
	f := setupTerm(t)
	f.records = `{"records":[{"command":["ignore"],"source":"detected"},{"reported_command":["codex","resume","thread"]}]}`
	f.program = `{"records":[{"state":"failed","msg":"usage limit reached"}]}`
	f.syncBlock(t.Context(), f.s)
	if f.s.BlockedKind != "quota" || !slices.Equal(f.s.ResumeCommand, []string{"codex", "resume", "thread"}) {
		t.Fatal(f.s)
	}
	f.program = `{"records":[{"state":"idle"}]}`
	f.syncBlock(t.Context(), f.s)
	if f.s.BlockedKind != "quota" {
		t.Fatal("lost quota")
	}
	raw := []byte(`{"type":"block_closed","payload":{"block_id":"b"}}`)
	for _, stream := range []block{{"other", "s", ""}, {"local", "bad", ""}} {
		f.event(t.Context(), stream, raw)
		if f.s.State != "blocked" {
			t.Fatal("stopped wrong worker")
		}
	}
	f.event(t.Context(), block{"local", "s", ""}, raw)
	f.notify(t.Context(), `{"state":"working"}`)
	if f.s.State != "stopped" {
		t.Fatal(f.s)
	}
	f = setupTerm(t)
	f.s.State = "working"
	f.program = `{"records":[{"state":"working"}]}`
	f.notify(t.Context(), `{"state":"idle"}`)
	if f.s.State != "working" {
		t.Fatal("accepted stale idle")
	}
}

func TestVanishedHostNeverFallsBack(t *testing.T) {
	f := setupTerm(t)
	f.s.Host = "gone"
	if res, err := f.deliver(t); err != nil || !res.Deferred {
		t.Fatal(res, err)
	}
	if outcome, _ := f.Stop(t.Context(), f.s, false); outcome != "stop_failed" {
		t.Fatal(outcome)
	}
	if _, err := f.Spawn(t.Context(), f.s, "", "", "", 0); err == nil {
		t.Fatal("spawn used missing host")
	}
	if f.calls != 0 {
		t.Fatal("called local Rex")
	}
}

func TestWindowCreationSerialized(t *testing.T) {
	r := setup(t, nil)
	var mu sync.Mutex
	blocks := []map[string]string{}
	r.exec = func(_ context.Context, args []string, _ string) (string, error) {
		mu.Lock()
		defer mu.Unlock()
		switch args[0] {
		case "ls":
			return `{"sessions":[{"session_id":"s","label":"nest-test"}]}`, nil
		case "window":
			blocks = append(blocks, map[string]string{"block_id": args[2]})
			return "{}", nil
		case "block":
			data, _ := json.Marshal(blocks)
			return string(data), nil
		}
		return "", errors.New("unexpected")
	}
	r.hooks.Mapped = func(_ context.Context, s model.Session) error {
		if s.RexBlockID != s.ID {
			return fmt.Errorf("%s attached to %s", s.ID, s.RexBlockID)
		}
		return nil
	}
	var wg sync.WaitGroup
	for i := range 20 {
		wg.Go(func() {
			s := worker()
			s.ID = fmt.Sprint(i)
			if _, err := r.open(t.Context(), s, Host{}, "", nil); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
}

func TestHistoryIdentity(t *testing.T) {
	start := time.Unix(100, 0)
	text := fmt.Sprintf(`{"session_id":"%s","text":"[nest session] id=alpha scope","ts":100}`, validID)
	if historyID(text, "alpha", "", start) != validID || historyID(text, "alp", "", start) != "" || historyID(text, "alpha", "", start.Add(time.Minute)) != "" {
		t.Fatal(text)
	}
}

func TestHostDiscoveryDisconnectAndReconnect(t *testing.T) {
	f := setupTerm(t)
	f.s.Host = "macbook"
	old := f.exec
	offline := false
	f.exec = func(ctx context.Context, args []string, input string) (string, error) {
		if args[0] == "hosts" {
			return `{"hosts":[{"label":"macbook","endpoint":"https://remote.test"}]}`, nil
		}
		if args[0] != "-S" || args[1] != "https://remote.test" {
			t.Fatalf("fell back to local: %v", args)
		}
		if offline {
			return "", errors.New("connection refused")
		}
		if args[2] == "whoami" {
			return `{"rex_version":"1.0.1"}`, nil
		}
		return old(ctx, args[2:], input)
	}
	f.discover(t.Context())
	if v := f.probe(t.Context(), "macbook"); v != "1.0.1" {
		t.Fatal(v)
	}
	offline = true
	if res, err := f.deliver(t); err != nil || !res.Deferred || f.s.State != "idle" || f.isOnline("macbook") {
		t.Fatal(res, err, f.s)
	}
	offline = false
	f.program = `{"records":[{"state":"working"}]}`
	f.probe(t.Context(), "macbook")
	if f.s.State != "working" || !f.isOnline("macbook") {
		t.Fatal(f.s)
	}
	f.keyErr = errors.New("broken pipe")
	f.program = `{"records":[{"state":"idle"}]}`
	if res, err := f.deliver(t); err == nil || !res.Uncertain || f.isOnline("macbook") || len(f.keys) != 1 {
		t.Fatal(res, err, f.keys)
	}
}

func TestRefreshOnlyImportsMatchingAppsOnRequest(t *testing.T) {
	f := setupTerm(t)
	f.s.RexBlockID = "other"
	f.process = `{"foreground":{"name":"codex","cwd":"/work"}}`
	old := f.exec
	f.exec = func(ctx context.Context, args []string, input string) (string, error) {
		if args[0] == "ls" {
			return `{"items":[{"id":"s"}]}`, nil
		}
		return old(ctx, args, input)
	}
	var attached []model.Session
	f.hooks.Attach = func(s model.Session) error { attached = append(attached, s); return nil }
	f.Refresh(t.Context(), "local", false, "group")
	if len(attached) != 0 {
		t.Fatal("implicit import")
	}
	f.Refresh(t.Context(), "local", true, "group")
	if len(attached) != 1 || attached[0].Mode != "attached" || attached[0].GroupID != "group" || attached[0].CWD != "/work" || attached[0].Harness != "codex" {
		t.Fatal(attached)
	}
}
func TestNonOSCStartupAndCooldown(t *testing.T) {
	f := setupTerm(t)
	f.s.Harness = "claude"
	f.program = "{}"
	f.screen = "Trust this folder"
	if res, err := f.Spawn(t.Context(), f.s, "", "long text", "", 0); err != nil || res.Submitted || res.BlockedKind != "permission" {
		t.Fatal(res, err)
	}
	f.screen = ""
	if res, err := f.deliver(t); err != nil || !res.Submitted || f.s.State != "unknown" {
		t.Fatal(res, err, f.s)
	}
	if res, err := f.deliver(t); err != nil || !res.Deferred || len(f.inputs) != 1 {
		t.Fatal(res, err, f.inputs)
	}
}
func TestCloudIdleAfterWorkingRechecked(t *testing.T) {
	f := setupTerm(t)
	f.s.Environment = "cloud"
	f.s.State = "working"
	f.debounce = 10 * time.Millisecond
	f.activity[ref(f.s)] = activity{submitted: time.Now()}
	f.notify(t.Context(), `{"state":"idle"}`)
	f.Wait()
	if f.s.State != "idle" {
		t.Fatal(f.s)
	}
}

func TestChildExitPreservesCode(t *testing.T) {
	for _, code := range []string{"0", "7"} {
		f := setupTerm(t)
		var got Status
		f.hooks.Status = func(_ model.Session, st Status) { got = st }
		raw := `{"payload":{"session_id":"s","event":{"type":"child_exited","payload":{"block_id":"b","data":{"exit_code":` + code + `}}}}}`
		f.event(t.Context(), block{"local", "s", ""}, []byte(raw))
		if got.State != "stopped" || string(got.ExitCode) != code || got.Reason != "exited (code "+code+")" {
			t.Fatal(got)
		}
	}
}

func TestPrivateDiagnostics(t *testing.T) {
	for _, message := range []string{"invalid NEST_TOKEN=hidden", "timeout nest_claim_hidden", "invalid: hidden", "Entry context: hidden"} {
		err := diagnosticError(errors.New(message), []string{"NEST_TOKEN=hidden"}, "")
		if err == nil || strings.Contains(err.Error(), "hidden") {
			t.Fatal("launch error exposed private data")
		}
	}
	err := diagnosticError(errors.New("connection reset while sending private text"), nil, "private text")
	if !transport(err) || strings.Contains(err.Error(), "private text") {
		t.Fatal("redaction changed delivery certainty or leaked a prompt")
	}
	h := Harness{}
	if st := h.classify(record{State: "blocked", Kind: "permission", Msg: "approve nest_claim_hidden"}); st.BlockedKind != "permission" || strings.Contains(st.Reason, "hidden") {
		t.Fatal("sensitive status message")
	}
}

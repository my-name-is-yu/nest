package rex

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/my-name-is-yu/nest/internal/model"
)

// Use an ephemeral Rex session without opening a visible window.
func (r *Runtime) ephemeral(ctx context.Context, host, script string) (string, error) {
	out, err := r.run(ctx, host, 8*time.Second, fmt.Sprintf(`{"label":"nest-probe-%x"}`, rand.Text()[:6]), "api", "call", "session.create", "-")
	if err != nil {
		return "", err
	}
	var session sessionInfo
	if json.Unmarshal([]byte(out), &session) != nil || session.SessionID == "" {
		return "", errors.New("rex session.create returned no session_id")
	}
	sid := session.SessionID
	destroy, _ := json.Marshal(map[string]string{"session_id": sid})
	defer r.run(context.WithoutCancel(ctx), host, 5*time.Second, string(destroy), "api", "call", "-s", sid, "session.destroy", "-")
	request := map[string]any{"session_id": sid, "flavor": "com.superlogical.terminal.shell", "label": "probe", "options": map[string]any{"interactive": true, "command": []string{"sh", "-c", script}, "exit": map[string]bool{"on_completion": false}, "size": map[string]int{"columns": 240, "rows": 80}}}
	b, _ := json.Marshal(request)
	out, err = r.run(ctx, host, 8*time.Second, string(b), "api", "call", "-s", sid, "session.new_block", "-")
	if err != nil {
		return "", err
	}
	var info struct {
		ID string `json:"block_id"`
	}
	if json.Unmarshal([]byte(out), &info) != nil || info.ID == "" {
		return "", errors.New("rex session.new_block returned no block_id")
	}
	for {
		_, alive, err := r.alive(ctx, block{host, sid, info.ID})
		if err != nil {
			return "", err
		}
		if !alive {
			break
		}
		if err := wait(ctx, 250*time.Millisecond); err != nil {
			return "", err
		}
	}
	return r.call(ctx, host, "capture", "-s", sid, "-b", info.ID, "--unwrap", "--trim")
}

func historyID(text, session, prompt string, start time.Time) string {
	lines := strings.Split(text, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		var entry struct {
			ID   string `json:"session_id"`
			Text string
			TS   *int64
		}
		if json.Unmarshal([]byte(lines[i]), &entry) != nil || !threadID.MatchString(entry.ID) || entry.TS != nil && *entry.TS < start.Unix()-5 {
			continue
		}
		line := strings.TrimSpace(entry.Text)
		if line != "" && (line == strings.TrimSpace(prompt) || strings.HasPrefix(line, "[nest session] id="+session+" ")) {
			return entry.ID
		}
	}
	return ""
}

func (r *Runtime) history(ctx context.Context, s model.Session, prompt string, start time.Time) string {
	h := r.host(s.Host)
	if h.Name == "" {
		return ""
	}
	if h.Endpoint != "" {
		ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
		defer cancel()
		text, err := r.ephemeral(ctx, h.Name, `H="${CODEX_HOME:-$HOME/.codex}/history.jsonl"; [ -f "$H" ] && tail -n 80 "$H" || true`)
		if err != nil {
			return ""
		}
		return historyID(text, s.ID, prompt, start)
	}
	home, _ := os.UserHomeDir()
	f, err := os.Open(filepath.Join(cmp.Or(os.Getenv("CODEX_HOME"), filepath.Join(home, ".codex")), "history.jsonl"))
	if err != nil {
		return ""
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	n := min(info.Size(), 131072)
	data := make([]byte, n)
	f.ReadAt(data, info.Size()-n)
	return historyID(string(data), s.ID, prompt, start)
}

type pendingHistory struct {
	session, prompt string
	start           time.Time
}

func (r *Runtime) captureID(ctx context.Context, s model.Session, prompt string, start time.Time) string {
	if id := r.history(ctx, s, prompt, start); id != "" {
		return id
	}
	// The session prefix is sufficient for Nest prompts. Avoid keeping the
	// full bootstrap command and claim in memory while history is pending.
	if strings.HasPrefix(prompt, "[nest session] id="+s.ID+" ") {
		prompt = ""
	}
	k := ref(s)
	r.mu.Lock()
	a := r.activity[k]
	a.history = &pendingHistory{s.ID, prompt, start}
	r.activity[k] = a
	r.mu.Unlock()
	if r.ctx != nil {
		r.wg.Go(func() {
			for _, ms := range []time.Duration{1200, 3500, 8000, 16000} {
				if wait(r.ctx, ms*time.Millisecond-time.Since(start)) != nil {
					return
				}
				if r.retryHistory(r.ctx, s) {
					return
				}
			}
		})
	}
	return ""
}

// Retry on idle and stop even after the timed probes finish. Serialize
// probes for the same pane so stop waits for an in-flight ID to be saved.
func (r *Runtime) retryHistory(ctx context.Context, s model.Session) bool {
	k := ref(s)
	if s.NativeID != "" || r.info(k).history == nil {
		return true
	}
	release, err := r.reserve(ctx, k)
	if err != nil {
		return false
	}
	defer release()
	p := r.info(k).history
	if p == nil || p.session != s.ID {
		return true
	}
	id := r.history(ctx, s, p.prompt, p.start)
	if id == "" {
		return false
	}
	r.hooks.Native(s, id)
	r.mu.Lock()
	if a := r.activity[k]; a.history == p {
		a.history = nil
		r.activity[k] = a
	}
	r.mu.Unlock()
	return true
}

func codexUsage(ctx context.Context) (json.RawMessage, error) {
	cmd := exec.CommandContext(ctx, "codex", "-c", "mcp_servers={}", "-c", "plugins={}", "app-server", "--listen", "stdio://")
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	stop := context.AfterFunc(ctx, func() { out.Close() })
	defer func() { stop(); in.Close(); cmd.Process.Kill(); cmd.Wait() }()
	if _, err := fmt.Fprintln(in, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"nest","version":"4.0.0"},"capabilities":{}}}`); err != nil {
		return nil, err
	}
	scanner := bufio.NewScanner(out)
	scanner.Buffer(nil, 4<<20)
	for scanner.Scan() {
		var msg struct {
			ID            int
			Error, Result json.RawMessage
		}
		if json.Unmarshal(scanner.Bytes(), &msg) != nil {
			continue
		}
		if msg.ID != 1 && msg.ID != 2 {
			continue
		}
		if len(msg.Error) > 0 && !bytes.Equal(msg.Error, []byte("null")) {
			return nil, errors.New("codex app-server account/rateLimits/read failed")
		}
		if msg.ID == 2 {
			return msg.Result, nil
		}
		if _, err := io.WriteString(in, `{"jsonrpc":"2.0","method":"initialized","params":{}}
{"jsonrpc":"2.0","id":2,"method":"account/rateLimits/read","params":{}}
`); err != nil {
			return nil, err
		}
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return nil, errors.New("codex app-server exited before responding")
}

func ProbeOpenAI() error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	raw, err := codexUsage(ctx)
	if err != nil {
		return err
	}
	data, err := parseOpenAI(raw)
	if err != nil {
		return err
	}
	b, err := json.Marshal(data)
	if err != nil {
		return err
	}
	_, err = fmt.Printf("__NEST_OAI__%s__END__\n", b)
	return err
}

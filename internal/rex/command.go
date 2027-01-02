package rex

import (
	"cmp"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/my-name-is-yu/nest/internal/model"
)

var (
	threadID    = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	placeholder = regexp.MustCompile(`\{\{\w+\}\}`)
	safePath    = regexp.MustCompile(`^/[A-Za-z0-9_./+-]+$`)
	errIdentity = errors.New("resume_unavailable: missing or conflicting exact resume identity")
)

func (h Harness) command(s model.Session, e Environment, bin string, resume bool, peers int) ([]string, []string, error) {
	mode := h.Mode
	if e.Kind != "local" {
		m, ok := h.Modes[e.Kind]
		if !ok {
			return nil, nil, fmt.Errorf("unsupported environment %s", e.Name)
		}
		mode.Start = m.Start
		mode.EnvIDArgs = m.EnvIDArgs
		if m.Resume != nil {
			mode.Resume = m.Resume
		}
		if m.Model != nil {
			mode.Model = m.Model
		}
	}
	tmpl := mode.Start
	recorded := false
	id := s.NativeID
	if resume {
		cmd := s.ResumeCommand
		trusted := len(cmd) > 0 && (h.matches(filepath.Base(cmd[0])) || filepath.Base(cmd[0]) == filepath.Base(h.Start[0]))
		switch {
		case h.codex():
			if trusted && len(cmd) >= 3 && cmd[1] == "resume" {
				rec := cmd[2]
				if rec == "--cloud" && len(cmd) > 3 {
					rec = cmd[3]
				}
				if !strings.HasPrefix(rec, "-") && id != "" && rec != id {
					return nil, nil, errIdentity
				}
				id = cmp.Or(id, rec)
			}
			if !threadID.MatchString(id) || !slices.Contains(mode.Resume, "{{native_id}}") || slices.Contains(mode.Resume, "--last") {
				return nil, nil, errIdentity
			}
			tmpl = mode.Resume
		case trusted && h.Name == "agy" && e.Kind == "local":
			for i := 1; i+1 < len(cmd); i++ {
				if cmd[i] == "-r" || cmd[i] == "--resume" || cmd[i] == "--conversation" {
					id = cmd[i+1]
					break
				}
			}
			if id == "" || strings.HasPrefix(id, "-") || !slices.Contains(mode.Resume, "{{native_id}}") {
				return nil, nil, errIdentity
			}
			tmpl = mode.Resume
		case trusted:
			recorded = true
			tmpl = cmd
		case id != "" && len(mode.Resume) > 0:
			tmpl = mode.Resume
		case e.Kind != "local":
			return nil, nil, errIdentity
		case len(mode.Last) > 0:
			if peers > 0 && !h.AllowShared {
				return nil, nil, fmt.Errorf("Refusing unsafe resume_last_cmd for %q: %d other %s session(s) share cwd %q and no OSC 7577 resume_command or native_id is recorded", s.ID, peers, s.Harness, s.CWD)
			}
			tmpl = mode.Last
		}
	}
	args := slices.Clone(tmpl)
	if !resume && e.EnvID != "" {
		args = append(args, mode.EnvIDArgs...)
	}
	if !recorded && s.Model != "" {
		args = append(args, mode.Model...)
	}
	guidance := strings.Join(strings.Fields(s.Guidance), " ")
	if e.Kind == "local" {
		policy := h.PermissionArgs
		if s.TrustTier == "untrusted" {
			policy = h.UntrustedArgs
		}
		if strings.Contains(strings.Join(policy, " "), "{{nest_bin}}") && !safePath.MatchString(bin) {
			return nil, nil, errors.New("{{nest_bin}} requires an absolute Nest CLI path without spaces or special characters")
		}
		args = append(args, policy...)
		if !recorded && guidance != "" && len(h.InstructionsArgs) > 0 {
			args = append(args, h.InstructionsArgs...)
		}
	}
	var warnings []string
	if !resume && s.Model != "" && !strings.Contains(strings.Join(args, " "), "{{model}}") {
		warnings = append(warnings, fmt.Sprintf("Requested model ignored: %s start command has no {{model}} placeholder", h.Name))
	}
	cwd := s.CWD
	if cwd == "" {
		cwd, _ = os.Getwd()
	}
	vars := map[string]string{
		"nest_bin": bin, "native_id": id, "model": s.Model, "session_id": s.ID, "group_id": s.GroupID,
		"cwd": cwd, "environment": e.Name, "env_id": e.EnvID,
		"guidance": guidance, "guidance_toml": strconv.Quote(guidance),
	}
	for i, a := range args {
		if !recorded || i >= len(tmpl) {
			args[i] = placeholder.ReplaceAllStringFunc(a, func(k string) string { return vars[k[2:len(k)-2]] })
		}
	}
	if s.TrustTier == "untrusted" {
		args = slices.DeleteFunc(args, func(s string) bool {
			return s == "--dangerously-skip-permissions" || s == "--dangerously-bypass-approvals-and-sandbox"
		})
	}
	return args, warnings, nil
}

func (r *Runtime) CanResume(s model.Session, peers int) bool {
	host, e, h, err := r.Resolve(s.Host, s.Environment, s.Harness)
	if err != nil {
		return false
	}
	bin := r.bin
	if host.Endpoint != "" {
		bin = host.NestBin
	}
	_, _, err = h.command(s, e, bin, true, peers)
	return err == nil
}

func quote(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'" }

func (r *Runtime) launch(s model.Session, host Host, e Environment, h Harness, token string, resume bool, peers int) ([]string, []string, error) {
	bin := r.bin
	remote := host.Endpoint != ""
	if remote {
		bin = host.NestBin
	}
	args, warnings, err := h.command(s, e, bin, resume, peers)
	if err != nil {
		return nil, nil, err
	}
	_, u, _, _ := r.CLI(s)
	cmd := []string{"env", "NEST_SESSION_ID=" + s.ID, "NEST_BIN=" + cmp.Or(bin, "nest")}
	if u != "" {
		cmd = append(cmd, "NEST_URL="+u)
	}
	if token != "" {
		cmd = append(cmd, "NEST_TOKEN="+token)
	}
	for _, k := range slices.Sorted(maps.Keys(h.Env)) {
		cmd = append(cmd, k+"="+h.Env[k])
	}
	if remote {
		var prefixes []string
		if strings.Contains(bin, "/") {
			prefixes = append(prefixes, filepath.Dir(bin))
		}
		if host.Path != "" {
			prefixes = append(prefixes, host.Path)
		}
		if len(prefixes) > 0 {
			cmd = append(cmd, "sh", "-c", "export PATH="+quote(strings.Join(prefixes, ":"))+`:"$PATH"; exec "$@"`, "_")
		}
	} else {
		cmd = append(cmd, "NEST_HOME="+r.home, "PATH="+filepath.Dir(bin)+":"+os.Getenv("PATH"))
		if e.Kind == "local" && s.CWD != "" {
			cmd = append(cmd, "NEST_WORK_DIR="+s.CWD, "NEST_INPUT_DIR="+filepath.Join(filepath.Dir(s.CWD), "input"))
		}
	}
	return append(cmd, args...), warnings, nil
}

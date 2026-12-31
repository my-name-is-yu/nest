// Package cli implements the standalone Nest client and the full CLI.
package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/my-name-is-yu/nest/internal/credentials"
)

const help = `Nest v4
  nest init | fork [self|t<ID>|--clean]
  nest emit [--dry-run] [--allow-sensitive PATH]...
  nest log [--since T] [--author ID] [--ancestors T] [--leaves] [--unaccessed] [--stat] [--limit N]
  nest search PATTERN [--path GLOB] [--trace T] [--leaves] [--heads] [--fixed] [--ignore-case] [--limit N]
  nest diff A [B] [--stat] [--path PREFIX_OR_GLOB]   (work, seed, parent, self, t<ID>, t<ID>^)
  nest pull T
  nest claim <code> | bootstrap <code>
  nest group ls | show|resume <id> | stop <id> [--detach-only]
  nest group set <id> [--max-sessions N] [--max-forks N|unlimited] [--default-env E] [--brief B]
  nest group seed <id> [--input DIR] [--work DIR] [--dry-run] [--allow-sensitive PATH]...
    Use exact paths from --dry-run. Seed paths start with input/ or work/.
  nest spawn --group ID [--id H] [--harness H] [--host X] [--env E] [--model M] [--cwd DIR] [--prompt TEXT] [--show-token]
  nest ls [--include-retired] | dag | events | deliveries [--group ID] [--json]
  nest harvest <group_id> <dest_dir> [--all-traces]
  nest resume <id> | stop-all | hosts | environments | harnesses | usage
  nest retire <id> [--reason TEXT | --confirm-stopped]
    Only confirm a retired session after verifying the stop on the host or provider.
  Global options: --url URL --as ID --token TOKEN --home DIR --json`
const serviceHelp = `  nest doctor [--host NAME] [--env ENV] [--harness NAME] [--json]
    Check a spawn target without starting a session. Unknown checks do not fail the command.
  nest daemon start|run|stop|status [--host HOST] [--port PORT] [--public-url URL] [--no-rex]
    Stopping the daemon does not stop managed work. Use group stop or stop-all first.
  nest mcp start|serve|stdio|stop|status [--host HOST] [--port PORT]`

type Flags struct {
	Home, URL, Token, Session string
	JSON                      bool
}
type serviceFunc func(Flags, string, []string) error

var ErrReported = errors.New("operation failed")

type object = map[string]any

func Env(key, fallback string) string {
	if val := os.Getenv(key); val != "" {
		return val
	}
	return fallback
}
func globals(args []string) (Flags, []string, error) {
	f := Flags{
		URL:     Env("NEST_URL", "http://"+net.JoinHostPort(Env("NEST_CONNECT_HOST", "127.0.0.1"), Env("NEST_PORT", "7431"))),
		Session: os.Getenv("NEST_SESSION_ID"), Home: os.Getenv("NEST_HOME"),
	}
	flags := map[string]*string{"--home": &f.Home, "--url": &f.URL, "--token": &f.Token, "--as": &f.Session}
	var rest []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			rest = append(rest, args[i:]...)
			break
		}
		if a == "--json" {
			f.JSON = true
			continue
		}
		dst, ok := flags[a]
		if !ok {
			rest = append(rest, a)
			continue
		}
		if dst == nil {
			return f, nil, fmt.Errorf("duplicate option %s", a)
		}
		i++
		if i == len(args) || strings.TrimSpace(args[i]) == "" || strings.HasPrefix(args[i], "--") || args[i] == "-h" {
			return f, nil, fmt.Errorf("%s requires a value", a)
		}
		*dst = args[i]
		flags[a] = nil
	}
	f.URL = strings.TrimRight(f.URL, "/")
	return f, rest, nil
}

// Parse accepts interleaved options and positionals, including -- for literal patterns.
func Parse(args []string, keys string, min, max int) (object, []string, error) {
	opts := object{}
	var pos []string
	allowed := strings.Fields(keys)
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			pos = append(pos, args[i+1:]...)
			break
		}
		if !strings.HasPrefix(arg, "-") || arg == "-" {
			pos = append(pos, arg)
			continue
		}
		k, v, has := strings.Cut(strings.TrimPrefix(arg, "--"), "=")
		if !slices.Contains(allowed, k) {
			return nil, nil, fmt.Errorf("unknown option %s", arg)
		}
		name := strings.ReplaceAll(k, "-", "_")
		switch k {
		case "stat", "leaves", "heads", "fixed", "unaccessed", "ignore-case", "all-traces", "dry-run", "no-rex", "detach-only", "include-retired", "confirm-stopped", "show-token":
			if has {
				return nil, nil, fmt.Errorf("unexpected value for --%s", k)
			}
			opts[name] = true
		default:
			if !has {
				i++
				if i == len(args) || strings.HasPrefix(args[i], "-") {
					return nil, nil, fmt.Errorf("--%s requires a value", k)
				}
				v = args[i]
			}
			switch k {
			case "allow-sensitive":
				paths, _ := opts[name].([]string)
				opts[name] = append(paths, v)
			case "max-sessions", "max-forks", "limit":
				if k == "max-forks" && v == "unlimited" {
					opts[name] = v
					continue
				}
				n, err := strconv.ParseUint(v, 10, 53)
				if err != nil {
					return nil, nil, fmt.Errorf("invalid --%s", k)
				}
				opts[name] = n
			default:
				opts[name] = v
			}
		}
	}
	if len(pos) < min || len(pos) > max {
		return nil, nil, fmt.Errorf("expected %d positional arguments", max)
	}
	return opts, pos, nil
}

func dispatch(args []string, service serviceFunc) error {
	f, rest, err := globals(args)
	if err != nil {
		return err
	}
	if len(rest) == 0 || rest[0] == "help" || rest[0] == "-h" || slices.Contains(rest, "--help") {
		fmt.Println(help)
		if service != nil {
			fmt.Println(serviceHelp)
		}
		return nil
	}
	switch rest[0] {
	case "daemon", "mcp", "doctor", "claim":
		f.Home, err = credentials.ResolveHome(f.Home)
	case "bootstrap":
		// The bootstrap script exchanges the claim and installs its own token.
	default:
		if (rest[0] == "emit" || rest[0] == "group" && len(rest) > 1 && rest[1] == "seed") && slices.Contains(rest, "--dry-run") {
			break // Local snapshot previews require no home or credentials.
		}
		if f.Token == "" {
			f.Token, err = credentials.Load(f.Home, f.Session)
		}
	}
	if err != nil {
		return err
	}
	if service != nil && (rest[0] == "daemon" || rest[0] == "mcp" || rest[0] == "doctor") {
		return service(f, rest[0], rest[1:])
	}
	return f.run(rest[0], rest[1:])
}

func Main(args []string, service serviceFunc) int {
	err := dispatch(args, service)
	if err == nil {
		return 0
	}
	if !errors.Is(err, ErrReported) {
		fmt.Fprintln(os.Stderr, err)
	}
	return 1
}

func (f Flags) show(data any) error {
	enc := json.NewEncoder(os.Stdout)
	if !f.JSON {
		enc.SetIndent("", "  ")
	}
	enc.SetEscapeHTML(false)
	return enc.Encode(data)
}

func (f Flags) api(path string, body object, out any) error {
	method := "GET"
	var data bytes.Buffer
	if body != nil {
		method = "POST"
		if err := json.NewEncoder(&data).Encode(body); err != nil {
			return err
		}
	}
	req, err := http.NewRequest(method, f.URL+"/api/"+path, &data)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if path == "auth/claim" {
		req.Header.Set("X-Nest-Env-Secret", os.Getenv("NEST_ENV_SECRET"))
	} else {
		req.Header.Set("Authorization", "Bearer "+f.Token)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		return err
	}
	if !json.Valid(raw) {
		return fmt.Errorf("HTTP %d %.200s", res.StatusCode, strings.Join(strings.Fields(string(raw)), " "))
	}
	if res.StatusCode/100 != 2 {
		var e struct {
			Error  string
			Limits json.RawMessage
		}
		_ = json.Unmarshal(raw, &e)
		if f.JSON && res.StatusCode == http.StatusTooManyRequests && len(e.Limits) > 0 {
			if err := f.show(object{"status": res.StatusCode, "error": e.Error, "limits": e.Limits}); err != nil {
				return err
			}
			return ErrReported
		}
		return fmt.Errorf("%d %s", res.StatusCode, e.Error)
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(raw, out)
}
func (f Flags) send(path string, body object) error {
	var result json.RawMessage
	if err := f.api(path, body, &result); err != nil {
		return err
	}
	return f.show(result)
}
func (f Flags) session(body object) object {
	if f.Session != "" {
		body["session_id"] = f.Session
	}
	return body
}
func rename(opts object, key, newKey string) {
	if v, ok := opts[key]; ok {
		opts[newKey] = v
		delete(opts, key)
	}
}

func (f Flags) run(cmd string, args []string) error {
	switch cmd {
	case "claim", "bootstrap":
		_, pos, err := Parse(args, "", 1, 1)
		if err != nil {
			return err
		}
		if cmd == "claim" {
			var r struct {
				ID    string `json:"session_id"`
				Token string
			}
			if err := f.api("auth/claim", object{"code": pos[0]}, &r); err != nil {
				return err
			}
			if err := credentials.Save(f.Home, r.ID, r.Token); err != nil {
				return err
			}
			return f.show(object{"session_id": r.ID})
		}
		res, err := http.Get(f.URL + "/cli/bootstrap?url=" + url.QueryEscape(f.URL))
		if err != nil {
			return err
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			return fmt.Errorf("bootstrap: %s", res.Status)
		}
		script, err := io.ReadAll(res.Body)
		if err != nil {
			return err
		}
		sh := exec.Command("sh", "-s", "--", pos[0])
		sh.Stdin, sh.Stdout, sh.Stderr = bytes.NewReader(script), os.Stdout, os.Stderr
		return sh.Run()
	case "fork":
		source := "self"
		if len(args) > 1 || len(args) == 1 && !regexp.MustCompile(`^(--clean|(self|parent|t?[0-9]+)\^*)$`).MatchString(args[0]) {
			return errors.New("400 fork accepts only self, a trace or --clean")
		}
		if len(args) == 1 {
			source = strings.TrimPrefix(args[0], "--")
		}
		return f.send("workspace/fork", f.session(object{"source": source}))
	case "init", "emit", "pull":
		return f.workspace(cmd, args)
	case "log", "search":
		return f.history(cmd, args)
	case "diff":
		return f.diff(args)
	case "group":
		return f.group(args)
	case "harvest":
		return f.harvest(args)
	case "spawn":
		opts, _, err := Parse(args, "group id harness host env model cwd prompt show-token", 0, 0)
		if err != nil {
			return err
		}
		if opts["group"] == nil || opts["group"] == "" {
			return errors.New("--group required")
		}
		rename(opts, "group", "group_id")
		rename(opts, "env", "environment")
		showToken := opts["show_token"] == true
		delete(opts, "show_token")
		var result map[string]json.RawMessage
		if err := f.api("sessions/spawn", opts, &result); err != nil {
			return err
		}
		if !showToken {
			delete(result, "token")
		}
		return f.show(result)
	case "resume", "retire":
		key := "prompt"
		if cmd == "retire" {
			key = "reason confirm-stopped"
		}
		opts, pos, err := Parse(args, key, 1, 1)
		if err != nil {
			return err
		}
		path := "sessions/" + url.PathEscape(pos[0]) + "/"
		if cmd == "retire" {
			if opts["confirm_stopped"] == true {
				if opts["reason"] != nil {
					return errors.New("--confirm-stopped cannot be combined with --reason")
				}
				return f.stop(path+"confirm-stopped", object{})
			}
			return f.stop(path+cmd, opts)
		}
		return f.send(path+cmd, opts)
	case "stop-all":
		if len(args) != 0 || f.Session != "" {
			return errors.New("stop-all targets every group and accepts no arguments or session selector. Use nest group stop <id> for one group")
		}
		return f.stop(cmd, object{})
	case "dag", "events", "deliveries", "ls", "hosts", "harnesses", "environments", "usage":
		opts := "group host since limit"
		if cmd == "usage" {
			opts = "provider"
		}
		if cmd == "ls" {
			opts += " include-retired"
			cmd = "sessions"
		}
		vals, _, err := Parse(args, opts, 0, 0)
		if err != nil {
			return err
		}
		if vals["include_retired"] == true {
			vals["include_retired"] = 1
		}
		query := url.Values{}
		for k, v := range vals {
			query.Set(k, fmt.Sprint(v))
		}
		return f.send(cmd+"?"+query.Encode(), nil)
	default:
		return fmt.Errorf("unknown command %s", cmd)
	}
}

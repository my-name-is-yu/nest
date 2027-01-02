// This executable doubles as a Rex command and a deterministic harness.
// Each Enter runs the launch argv in a separate process with the real CLI.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

func must(err error) {
	if err != nil {
		panic(err)
	}
}
func write(name, value string) { must(os.WriteFile(name, []byte(value), 0600)) }
func read(name string) string  { data, err := os.ReadFile(name); must(err); return string(data) }

func main() {
	args := os.Args[1:]
	dir := os.Getenv("HOME")
	prefix := ""
	if i := slices.Index(args, "-s"); i >= 0 {
		prefix = filepath.Join(dir, args[i+1])
	}
	switch args[0] {
	case "agent":
		agent()
	case "whoami":
		fmt.Print(`{"rex_version":"1.0.1"}`)
	case "version", "--version":
		fmt.Println("rex 1.0.1")
	case "ls", "hosts":
		fmt.Print("[]")
	case "new":
		cmd := args[slices.Index(args, "--")+1:]
		id := ""
		for _, v := range cmd {
			if s, ok := strings.CutPrefix(v, "NEST_SESSION_ID="); ok {
				id = s
			}
		}
		if id == "" {
			panic("missing session id")
		}
		prefix = filepath.Join(dir, id)
		raw, err := json.Marshal(cmd)
		must(err)
		write(prefix+".argv", string(raw))
		write(prefix+".stamp", time.Now().Format(time.RFC3339Nano))
		fmt.Printf(`{"session_id":%q}`, id)
	case "block":
		switch args[1] {
		case "ls":
			fmt.Print(`{"blocks":[{"block_id":"block"}]}`)
		case "call":
			if args[6] == "program_status" {
				state := "idle"
				if _, err := os.Stat(prefix + ".working"); err == nil {
					state = "working"
				}
				fmt.Printf(`{"records":[{"app":"probe","state":%q,"updated_at":%q}]}`, state, read(prefix+".stamp"))
			} else {
				fmt.Print("{}")
			}
		case "close":
			write(prefix+".closed", "yes")
		case "rename":
		default:
			panic(args[1])
		}
	case "send":
		line, err := io.ReadAll(os.Stdin)
		must(err)
		write(prefix+".input", string(line))
	case "send-key":
		if args[len(args)-1] != "enter" {
			return
		}
		var cmd []string
		must(json.Unmarshal([]byte(read(prefix+".argv")), &cmd))
		c := exec.Command(cmd[0], cmd[1:]...)
		for _, v := range cmd {
			if cwd, ok := strings.CutPrefix(v, "NEST_WORK_DIR="); ok {
				c.Dir = cwd
			}
		}
		if c.Dir == "" {
			panic("missing working directory")
		}
		if out, err := c.CombinedOutput(); err != nil {
			write(prefix+".error", string(out))
			panic(err)
		}
		write(prefix+".stamp", time.Now().Format(time.RFC3339Nano))
	case "events":
		time.Sleep(time.Minute)
	case "capture":
	default:
		panic(args[0])
	}
}

func agent() {
	id := os.Getenv("NEST_SESSION_ID")
	prefix := filepath.Join(os.Getenv("HOME"), id)
	prompt := read(prefix + ".input")
	log, err := os.OpenFile(prefix+".log", os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	must(err)
	defer log.Close()
	fmt.Fprintln(log, prompt)
	if _, err := os.Stat(filepath.Join(os.Getenv("HOME"), "stay-working")); err == nil {
		write(prefix+".working", "yes")
		return
	}
	nest := func(args ...string) []byte {
		cmd := exec.Command(os.Getenv("NEST_BIN"), args...)
		out, e := cmd.CombinedOutput()
		if e != nil {
			panic(fmt.Sprintf("%v: %v %s", args, e, out))
		}
		return out
	}
	switch {
	case id == "runner" && strings.HasPrefix(prompt, "[nest] lifecycle=active"):
		if _, err := os.Stat(prefix + ".wait"); os.IsNotExist(err) {
			write(prefix+".wait", string(nest("wait")))
		} else {
			write(prefix+".leave", string(nest("leave")))
			if _, err := os.Stat(prefix + ".closed"); err == nil {
				panic("closed during leave")
			}
		}
	case id == "alice" && prompt == "publish":
		write("proof", "prime 11")
		nest("emit")
	case id == "bob" && strings.HasPrefix(prompt, "[nest] wake:"):
		if _, err := os.Stat("solution"); err == nil {
			return
		}
		if !bytes.Contains(nest("search", "prime"), []byte("prime 11")) {
			panic("unseen peer trace")
		}
		nest("pull", "t1")
		write("solution", read(".nest/traces/t1/proof")+" + 2")
		nest("emit")
		if result := nest("fork"); !bytes.HasPrefix(result, []byte("forked probe-")) || !bytes.HasSuffix(result, []byte(" (sessions=3/3, forks_remaining=0)\n")) {
			panic("unexpected fork response: " + string(result))
		}
	case strings.HasPrefix(id, "probe-") && strings.HasPrefix(prompt, "[nest session]"):
		if strings.Contains(prompt, "private-note") {
			panic("leaked entry context")
		}
		if _, err := os.Stat("solution"); !os.IsNotExist(err) {
			panic("unexpected solution in initial workspace")
		}
		nest("pull", "t2")
		if read(".nest/traces/t2/solution") != "prime 11 + 2" {
			panic("wrong solution")
		}
		write("result", "13")
		nest("emit")
		write(filepath.Join(os.Getenv("HOME"), "child"), id)
	}
}

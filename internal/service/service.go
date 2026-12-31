// Package service manages daemon and MCP processes using a per-home lock
// and private control socket for each service.
package service

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"github.com/my-name-is-yu/nest/internal/cli"
	"github.com/my-name-is-yu/nest/internal/core"
	"github.com/my-name-is-yu/nest/internal/credentials"
)

type service struct {
	cli.Flags
	name, host, port, public, pid, log, health string
	mcp, noRex                                 bool
}

func Run(f cli.Flags, kind string, args []string) error {
	if kind == "doctor" {
		return doctor(f, args)
	}
	op := "status"
	if len(args) > 0 {
		op, args = args[0], args[1:]
	}
	s := service{Flags: f, mcp: kind == "mcp", name: "nestd", host: cli.Env("NEST_HOST", "127.0.0.1"), port: cli.Env("NEST_PORT", "7431"), health: "/api/health", public: os.Getenv("NEST_PUBLIC_URL"), noRex: os.Getenv("NEST_NO_REX") == "1"}
	keys := ""
	if s.mcp {
		s.name, s.host, s.port, s.health = "nest-mcp", cli.Env("NEST_MCP_HOST", "127.0.0.1"), cli.Env("NEST_MCP_PORT", "7432"), "/healthz"
		if op == "serve" || op == "start" || op == "status" {
			keys = "host port"
		}
	} else if op == "start" || op == "run" {
		keys = "host port public-url no-rex"
	}
	opts, _, err := cli.Parse(args, keys, 0, 0)
	if err != nil {
		return err
	}
	if v, ok := opts["host"].(string); ok {
		s.host = v
	}
	if v, ok := opts["port"].(string); ok {
		s.port = v
	}
	if v, ok := opts["public_url"].(string); ok {
		s.public = v
	}
	s.noRex = s.noRex || opts["no_rex"] == true
	s.pid = filepath.Join(f.Home, s.name+".pid")
	s.log = filepath.Join(f.Home, s.name+".log")
	if err := os.MkdirAll(f.Home, 0700); err != nil {
		return err
	}
	switch op {
	case "status":
		return s.status()
	case "start":
		return s.start(kind, args)
	case "stop":
		return s.stop()
	case "run":
		if !s.mcp {
			return s.serve()
		}
	case "serve":
		if s.mcp {
			return s.serve()
		}
	case "stdio":
		if s.mcp {
			return stdio(f)
		}
	}
	return fmt.Errorf("unknown %s subcommand: %s", kind, op)
}

func (s service) address(port string) string {
	host := s.host
	if host == "0.0.0.0" {
		host = "127.0.0.1"
	}
	if host == "::" {
		host = "::1"
	}
	return "http://" + net.JoinHostPort(host, port)
}

type owner struct {
	PID int    `json:"pid"`
	URL string `json:"url"`
}

func (s service) serve() error {
	lock, err := os.OpenFile(s.pid+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	// Acquire ownership before opening the store. Its recovery step may update in-flight deliveries.
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return fmt.Errorf("service already owns %s: %w", s.pid, err)
	}
	socket := s.pid + ".sock"
	if info, err := os.Lstat(socket); err == nil && info.Mode()&os.ModeSocket != 0 {
		if err = os.Remove(socket); err != nil {
			return err
		}
	}
	control, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	defer control.Close()
	if err = os.Chmod(socket, 0600); err != nil {
		return err
	}
	api, err := net.Listen("tcp", net.JoinHostPort(s.host, s.port))
	if err != nil {
		return err
	}
	defer api.Close()
	info := owner{os.Getpid(), s.address(strconv.Itoa(api.Addr().(*net.TCPAddr).Port))}
	secret, err := credentials.Ensure(s.Home, s.mcp)
	if err != nil {
		return err
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	var h http.Handler
	var stop func()
	var rex bool
	if s.mcp {
		h = mcpHTTP(s.Flags, secret)
	} else {
		exe, err := os.Executable()
		if err != nil {
			return err
		}
		h, stop, rex, err = core.Open(s.Home, cli.Env("NEST_URL", info.URL), s.public, exe, secret, !s.noRex)
		if err != nil {
			return err
		}
	}
	if err = writePID(s.pid, info.PID); err != nil {
		if stop != nil {
			stop()
		}
		return err
	}
	defer os.Remove(s.pid)
	if stop != nil {
		defer stop()
	}

	admin := &http.Server{ReadHeaderTimeout: 2 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Nest-Pid") != strconv.Itoa(info.PID) {
			http.Error(w, "Service owner mismatch", 409)
			return
		}
		if r.Method == "POST" {
			defer cancel()
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(info)
	})}
	server := &http.Server{Handler: h, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 255 * time.Second}
	failed := make(chan error, 2)
	go func() { failed <- server.Serve(api) }()
	go func() { failed <- admin.Serve(control) }()
	if !s.mcp {
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
			"event": "nestd.started", "pid": info.PID, "url": info.URL, "rex": rex,
			"db":               cli.Env("NEST_DB", filepath.Join(s.Home, "nest.sqlite")),
			"harnesses_config": cli.Env("NEST_HARNESSES", filepath.Join(s.Home, "harnesses.json")),
		})
	}
	select {
	case <-ctx.Done():
	case err = <-failed:
	}
	deadline, done := context.WithTimeout(context.Background(), 3*time.Second)
	defer done()
	_ = admin.Shutdown(deadline)
	if server.Shutdown(deadline) != nil {
		_ = server.Close()
	}
	return err
}

func writePID(path string, pid int) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".starting-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = fmt.Fprintln(file, pid)
	if e := file.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

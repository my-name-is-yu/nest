package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/my-name-is-yu/nest/internal/cli"
)

func (s service) readPID() (int, error) {
	b, err := os.ReadFile(s.pid)
	if os.IsNotExist(err) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	raw := strings.TrimSpace(string(b))
	pid, err := strconv.Atoi(raw)
	if err != nil || pid <= 1 || strconv.Itoa(pid) != raw {
		return 0, fmt.Errorf("Invalid %s PID in %s", s.name, s.pid)
	}
	return pid, nil
}

func (s service) control(pid int, method string) (string, error) {
	client := http.Client{
		Timeout:       2 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", s.pid+".sock")
		}},
	}
	req, err := http.NewRequest(method, "http://localhost/", nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("X-Nest-Pid", strconv.Itoa(pid))
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return "", fmt.Errorf("service control failed: %d %s", resp.StatusCode, strings.TrimSpace(string(b)))
	}
	var info owner
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		return "", err
	}
	if info.PID != pid {
		return "", errors.New("service owner mismatch")
	}
	return info.URL, nil
}

func (s service) stop() error {
	pid, err := s.readPID()
	if err != nil {
		return err
	}
	if pid == 0 {
		fmt.Printf("%s is not running (no pid file)\n", s.name)
		return nil
	}
	if _, err := s.control(pid, "POST"); err != nil {
		return err
	}
	for range 100 {
		current, err := s.readPID()
		if err != nil {
			return err
		}
		if current != pid {
			fmt.Printf("%s stopped (pid %d)\n", s.name, pid)
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	return fmt.Errorf("timed out waiting for %s (pid %d) to stop", s.name, pid)
}

func (s service) check(base string) (map[string]any, error) {
	res, err := (&http.Client{Timeout: time.Second}).Get(base + s.health)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, errors.New(res.Status)
	}
	var status map[string]any
	if err := json.NewDecoder(res.Body).Decode(&status); err != nil {
		return nil, err
	}
	if status["ok"] != true {
		return nil, errors.New("invalid status")
	}
	if s.mcp {
		status["mcp_url"] = base + "/mcp"
	} else {
		status["url"] = base
	}
	return status, nil
}

func (s service) status() error {
	base := s.URL
	if s.mcp {
		base = s.address(s.port)
	}
	status, err := s.check(base)
	if err != nil {
		if s.JSON {
			status = map[string]any{"running": false}
			if s.mcp {
				status["mcp_url"] = base + "/mcp"
			} else {
				status["url"] = base
			}
			_ = json.NewEncoder(os.Stdout).Encode(status)
		} else {
			fmt.Printf("not running (%s)\n", base)
		}
		return cli.ErrReported
	}
	if s.JSON {
		status["running"] = true
		return json.NewEncoder(os.Stdout).Encode(status)
	}
	if s.mcp {
		fmt.Printf("running (%s/mcp) nest_url=%v nest_reachable=%v\n", base, status["nest_url"], status["nest_reachable"])
	} else {
		fmt.Printf("running (%s) rex=%v\n", base, status["rex"])
	}
	return nil
}

func (s service) start(kind string, args []string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	cmdline := []string{"--home", s.Home, kind, "run"}
	if s.mcp {
		cmdline = []string{"--home", s.Home, kind, "serve", "--url", s.URL}
	}
	cmd := exec.Command(exe, append(cmdline, args...)...)
	if s.mcp && s.Token != "" {
		cmd.Env = append(os.Environ(), "NEST_ADMIN_TOKEN="+s.Token)
	}
	log, err := os.OpenFile(s.log, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer log.Close()
	cmd.Stdout, cmd.Stderr = log, log
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err = cmd.Start(); err != nil {
		return err
	}
	pid := cmd.Process.Pid
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	for range 60 {
		select {
		case <-exited:
			return fmt.Errorf("%s stopped during startup, check %s", s.name, s.log)
		case <-time.After(100 * time.Millisecond):
		}
		base, err := s.control(pid, "GET")
		if err != nil {
			continue
		}
		status, err := s.check(base)
		if err != nil {
			continue
		}
		if s.JSON {
			status["pid"] = pid
			return json.NewEncoder(os.Stdout).Encode(status)
		}
		detail := fmt.Sprintf("rex=%v", status["rex"])
		if s.mcp {
			base += "/mcp"
			detail = fmt.Sprintf("nest_reachable=%v", status["nest_reachable"])
		}
		fmt.Printf("%s started (pid %d, %s, %s)\nlog: %s\n", s.name, pid, base, detail, s.log)
		return nil
	}
	return fmt.Errorf("%s did not become healthy, check %s", s.name, s.log)
}

package service

import (
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestStopWaitsForOwnerAndReportsDenial(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "nest-stop-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	s := service{name: "nestd", pid: filepath.Join(dir, "nestd.pid")}
	if err := writePID(s.pid, os.Getpid()); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("unix", s.pid+".sock")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	var allowed atomic.Bool
	server := http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !allowed.Load() {
			http.Error(w, "denied", 403)
			return
		}
		fmt.Fprintf(w, `{"pid":%d}`, os.Getpid())
		time.AfterFunc(100*time.Millisecond, func() { _ = os.Remove(s.pid) })
	})}
	go func() { _ = server.Serve(listener) }()
	defer server.Close()
	if err := s.stop(); err == nil || !strings.Contains(err.Error(), "403 denied") {
		t.Fatal(err)
	}
	allowed.Store(true)
	if err := s.stop(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(s.pid); !os.IsNotExist(err) {
		t.Fatal("reported stopped before owner cleanup")
	}
}

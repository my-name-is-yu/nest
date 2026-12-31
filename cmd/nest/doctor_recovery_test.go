package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestDoctorAndSpawnAfterRexRecovery(t *testing.T) {
	f := prepare(t)
	if out, err := exec.Command("go", "build", "-o", filepath.Join(f.home, "fake-rex"), "./testdata/rex").CombinedOutput(); err != nil {
		t.Fatalf("build fake Rex: %v %s", err, out)
	}
	mustWrite(t, filepath.Join(f.home, "harnesses.json"), `{"probe":{"start_cmd":["fake-rex","agent"],"osc7501":true,"startup_timeout_ms":2000}}`)
	// Keep background probes offline until after doctor, regardless of the retry timer.
	const wrapper = `#!/bin/sh
if [ "$1" = whoami ]; then
  case "$*" in
    *--autostart=false*) test -f "$HOME/recovered" || exit 1 ;;
    *) test -f "$HOME/online" || exit 1 ;;
  esac
fi
exec "$HOME/fake-rex" "$@"
`
	if err := os.WriteFile(filepath.Join(f.home, "rex"), []byte(wrapper), 0700); err != nil {
		t.Fatal(err)
	}
	f = startDoctorDaemon(t, f, []string{"NEST_NO_REX=", "PATH=" + f.home + ":/usr/bin:/bin"})
	doctor := []string{"doctor", "--harness", "probe", "--json"}
	spawn := []string{"spawn", "--group", "lab", "--id", "alice", "--harness", "probe"}
	checkDoctor(t, f.fail(doctor...), false, map[string]string{"rex": "fail"})
	if out := f.fail(spawn...); !strings.Contains(out, "503") {
		t.Fatalf("unexpected offline failure: %s", out)
	}
	mustWrite(t, filepath.Join(f.home, "recovered"), "")
	checkDoctor(t, f.run(doctor...), true, map[string]string{"rex": "pass"})
	if out := f.run("daemon", "status", "--json"); !strings.Contains(out, `"rex":false`) {
		t.Fatalf("doctor changed daemon state: %s", out)
	}
	if strings.Contains(f.run("group", "ls", "--json"), "lab") || strings.Contains(f.run("ls", "--include-retired", "--json"), "alice") {
		t.Fatal("offline spawn or doctor created work")
	}
	mustWrite(t, filepath.Join(f.home, "online"), "")
	f.run(spawn...)
	f.run("group", "stop", "lab")
	requireFile(t, filepath.Join(f.home, "alice.closed"), "yes")
}

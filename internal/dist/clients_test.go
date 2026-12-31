package dist

import (
	"runtime"
	"strings"
	"testing"
)

func TestCallbackAndTargetValidation(t *testing.T) {
	for _, base := range []string{"invalid", "ftp://h", "http://u:p@h", "http://host/a?x", "http://host/a#y", "http://h/a'b", "http://h/a\nb"} {
		if _, err := Bootstrap(base); err == nil {
			t.Errorf("accepted %q", base)
		}
	}
	if _, err := Client("../README"); err == nil {
		t.Fatal("accepted invalid target")
	}
	base := "https://service.example.org/prefix"
	script, err := Bootstrap(base + "///")
	if _, missing := Client(runtime.GOOS + "-" + runtime.GOARCH); missing != nil {
		if err == nil || !strings.Contains(err.Error(), "make build") {
			t.Fatalf("no clients: %v", err)
		}
		return
	}
	if err != nil || !strings.Contains(script, "base='"+base+"'") {
		t.Fatalf("lost proxy prefix: %v", err)
	}
}

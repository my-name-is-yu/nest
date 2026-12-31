package rex

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestUsageNormalization(t *testing.T) {
	open, err := parseOpenAI([]byte(`{"accountId":"acct-private","rateLimits":{"limitId":"other"},"rateLimitsByLimitId":{"codex":{"limitId":"codex","primary":{"usedPercent":99.96,"windowDurationMins":10080,"resetsAt":1798591819},"secondary":{"usedPercent":0,"windowDurationMins":300},"credits":{"hasCredits":true,"balance":"7163.5661035000"}}}}`))
	if err != nil || len(open.Pools) != 1 || open.Pools[0]["limit_reached"] != false {
		t.Fatal(open, err)
	}
	windows := open.Pools[0]["windows"].([]map[string]any)
	if windows[0]["remaining_percent"] != 0.04 || windows[0]["window"] != "weekly" || windows[1]["window"] != "5h" {
		t.Fatal(windows)
	}
	google, err := parseGoogle([]byte(`{"command":{"data":{"description":"shared","groups":[{"name":"Gemini","description":"Models within this group: A, B","buckets":[{"window":"weekly","remaining_fraction":0.92472},{"window":"5h","remaining_fraction":0.0004}]},{"name":"Third party","buckets":[{"remaining_fraction":0}]}]}}}`), "Signed in as Example@private.com")
	if err != nil || len(google.Pools) != 2 || google.Pools[0]["limit_reached"] != false || google.Pools[1]["limit_reached"] != true {
		t.Fatal(google, err)
	}
	windows = google.Pools[0]["windows"].([]map[string]any)
	if windows[0]["remaining_percent"] != 92.5 || windows[1]["remaining_percent"] != 0.04 || windows[1]["window_minutes"] != 300 || !slices.Equal(google.Pools[0]["models"].([]string), []string{"A", "B"}) {
		t.Fatal(google)
	}
	b, _ := json.Marshal([]usage{open, google})
	if strings.Contains(string(b), "private") || len(*open.Account) != 8 || len(*google.Account) != 8 {
		t.Fatal(string(b))
	}
}

func TestUsageDeduplication(t *testing.T) {
	rows := []report{}
	for i, name := range []string{"acct", "ACCT", "second", "", "", "acct", "acct"} {
		v := report{Status: "ok", Provider: "openai", Hosts: []string{string(rune('a' + i))}, usage: usage{Account: account(name)}}
		if i == 5 {
			v.Provider = "google"
		}
		if i == 6 {
			v.Status = "unknown"
		}
		rows = append(rows, v)
	}
	got := merge(rows)
	if len(got) != 6 || !slices.Equal(got[0].Hosts, []string{"a", "b"}) {
		t.Fatal(got)
	}
}

func TestUsageIsolatedProviders(t *testing.T) {
	r := setup(t, map[string]string{"hosts": `{"offline":{"harnesses":["codex"]}}`, "harnesses": `{"custom":{"provider":"openai","start_cmd":["other"]}}`})
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	if err := os.WriteFile(filepath.Join(bin, "agy"), []byte(`#!/bin/sh
case "$1" in
 login) echo 'Signed in as example@private.com';;
 usage) echo '{"data":{"groups":[{"name":"Shared","buckets":[]}]}}';;
esac
`), 0700); err != nil {
		t.Fatal(err)
	}
	r.exec = func(context.Context, []string, string) (string, error) { return "", errors.New("connection refused") }
	rows := r.Usage(t.Context(), "").(map[string]any)["providers"].([]report)
	if len(rows) != 3 || rows[0].Status != "error" || rows[1].Status != "unknown" || rows[2].Status != "ok" || !slices.Contains(rows[0].Harnesses, "custom") || rows[2].Account == nil {
		t.Fatal(rows)
	}
	rows = r.Usage(t.Context(), "anthropic").(map[string]any)["providers"].([]report)
	if len(rows) != 1 || rows[0].Status != "unavailable" || rows[0].Harnesses[0] != "claude" {
		t.Fatal(rows)
	}
}

func TestOpenAIProbe(t *testing.T) {
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	if err := os.WriteFile(filepath.Join(bin, "codex"), []byte(`#!/bin/sh
read -r init
echo '{"id":1,"result":{}}'
read -r initialized
read -r limits
case "$limits" in
 *account/rateLimits/read*) echo '{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":100}}}}';;
esac
`), 0700); err != nil {
		t.Fatal(err)
	}
	b, err := codexUsage(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	u, err := parseOpenAI(b)
	if err != nil || len(u.Pools) != 1 || u.Pools[0]["limit_reached"] != true {
		t.Fatal(string(b), err)
	}
}

func TestRemoteProbeDestroysSession(t *testing.T) {
	r := setup(t, map[string]string{"hosts": `{"mb":{"nest_bin":"/opt/nest"}}`})
	destroyed := false
	r.exec = func(_ context.Context, args []string, input string) (string, error) {
		if args[0] != "-S" || args[1] != "mb" {
			t.Fatalf("not remote: %v", args)
		}
		switch {
		case args[2] == "whoami":
			return "{}", nil
		case slices.Contains(args, "session.create"):
			return `{"session_id":"probe"}`, nil
		case slices.Contains(args, "session.new_block"):
			if !strings.Contains(input, "/opt/nest") || !strings.Contains(input, "probe-openai") {
				t.Fatal(input)
			}
			return `{"block_id":"b"}`, nil
		case slices.Contains(args, "process"):
			return `{"last_exit":0}`, nil
		case args[2] == "capture":
			return `__NEST_OAI__{"account_key":"1234abcd","pools":[]}__END__`, nil
		case slices.Contains(args, "session.destroy"):
			destroyed = true
			return "{}", nil
		}
		return "", errors.New("unexpected")
	}
	got, err := r.query(t.Context(), r.host("mb"), "openai")
	if err != nil || !destroyed || got.Account == nil || *got.Account != "1234abcd" {
		t.Fatal(got, err, destroyed)
	}
}

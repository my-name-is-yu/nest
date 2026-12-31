package rex

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

type usage struct {
	Account     *string          `json:"account_key"`
	Description string           `json:"description,omitempty"`
	Pools       []map[string]any `json:"pools"`
}

type report struct {
	usage
	Provider  string   `json:"provider"`
	Harnesses []string `json:"harnesses"`
	Hosts     []string `json:"hosts"`
	Status    string   `json:"status"`
	Fetched   string   `json:"fetched_at"`
	Error     string   `json:"error,omitempty"`
	Source    string   `json:"source,omitempty"`
}

func account(s string) *string {
	if key(s) == "" {
		return nil
	}
	b := sha256.Sum256([]byte(key(s)))
	h := fmt.Sprintf("%x", b[:4])
	return &h
}

func pct(n float64) float64 {
	n = min(100, max(0, n))
	f := 10.0
	if n < 0.1 || n > 99.9 {
		f = 1000
	}
	return math.Round(n*f) / f
}

func minutes(n int) string {
	switch {
	case n == 0:
		return "unknown"
	case n == 10080:
		return "weekly"
	case n%10080 == 0:
		return fmt.Sprintf("%dw", n/10080)
	case n%1440 == 0:
		return fmt.Sprintf("%dd", n/1440)
	case n%60 == 0:
		return fmt.Sprintf("%dh", n/60)
	default:
		return fmt.Sprintf("%dm", n)
	}
}

func parseMinutes(s string) any {
	s = key(s)
	if s == "weekly" || s == "1w" {
		return 10080
	}
	if len(s) < 2 {
		return nil
	}
	n, err := strconv.Atoi(s[:len(s)-1])
	unit := map[byte]int{'d': 1440, 'h': 60, 'm': 1}[s[len(s)-1]]
	if err != nil || unit == 0 {
		return nil
	}
	return n * unit
}

func parseOpenAI(raw []byte) (usage, error) {
	type window struct {
		UsedPercent        *float64
		WindowDurationMins *int
		ResetsAt           int64
	}
	type pool struct {
		LimitID, LimitName, NormalModelSlug, PlanType, RateLimitReachedType string
		SpendControlReached                                                 bool
		Primary, Secondary                                                  *window
		Credits                                                             *struct {
			HasCredits, Unlimited bool
			Balance               any
		}
	}
	var data struct {
		OrdinaryUsageAllowed *bool
		AccountID            string
		RateLimits           *pool
		RateLimitsByLimitID  map[string]*pool
	}
	if err := json.Unmarshal(raw, &data); err != nil {
		return usage{}, err
	}
	entries := data.RateLimitsByLimitID
	if len(entries) == 0 && data.RateLimits != nil {
		entries = map[string]*pool{"codex": data.RateLimits}
	}
	u := usage{Account: account(data.AccountID), Pools: []map[string]any{}}
	for _, name := range slices.Sorted(maps.Keys(entries)) {
		p := entries[name]
		if p == nil {
			continue
		}
		id := cmp.Or(p.LimitID, "codex")
		limit := p.RateLimitReachedType
		if p.SpendControlReached && limit == "" {
			limit = "spend_control"
		}
		reached := limit != "" || data.OrdinaryUsageAllowed != nil && !*data.OrdinaryUsageAllowed
		windows := []map[string]any{}
		for i, w := range []*window{p.Primary, p.Secondary} {
			if w == nil {
				continue
			}
			var remaining, used, reset any
			if w.UsedPercent != nil {
				v := *w.UsedPercent
				remaining = pct(100 - v)
				used = pct(v)
				reached = reached || v >= 100
			}
			if w.ResetsAt > 0 {
				reset = stamp(time.Unix(w.ResetsAt, 0))
			}
			m := 0
			if w.WindowDurationMins != nil {
				m = *w.WindowDurationMins
			}
			label := []string{"Primary", "Secondary"}[i]
			windows = append(windows, map[string]any{"id": id + "-" + strings.ToLower(label), "label": label + " Limit", "window": minutes(m), "window_minutes": w.WindowDurationMins, "resets_at": reset, "remaining_percent": remaining, "used_percent": used})
		}
		row := map[string]any{"id": id, "name": cmp.Or(p.LimitName, id), "plan_type": null(p.PlanType), "ordinary_usage_allowed": data.OrdinaryUsageAllowed, "limit_reached": reached, "limit_reached_type": null(limit), "windows": windows, "credits": nil}
		if p.NormalModelSlug != "" {
			row["models"] = []string{p.NormalModelSlug}
		}
		if c := p.Credits; c != nil {
			if c.Balance != nil {
				c.Balance = fmt.Sprint(c.Balance)
			}
			row["credits"] = map[string]any{"has_credits": c.HasCredits, "unlimited": c.Unlimited, "balance": c.Balance}
		}
		u.Pools = append(u.Pools, row)
	}
	return u, nil
}

var googleAccount = regexp.MustCompile(`(?i)Signed in as\s+([^\s()]+)`)
var googleModels = regexp.MustCompile(`(?i)Models within this group:\s*(.+)$`)
var nonAlnum = regexp.MustCompile(`[^a-z0-9]+`)

func parseGoogle(raw []byte, login string) (usage, error) {
	type groups struct {
		Description string
		Groups      []struct {
			Name, Description string
			Buckets           []struct {
				ID, Name, Window string
				Remaining        *float64 `json:"remaining_fraction"`
				Reset            string   `json:"reset_time"`
			}
		}
	}
	var input struct {
		Command struct{ Data *groups }
		Data    *groups
	}
	if err := json.Unmarshal(raw, &input); err != nil {
		return usage{}, err
	}
	data := cmp.Or(input.Command.Data, input.Data, &groups{})
	u := usage{Description: data.Description, Pools: []map[string]any{}}
	if m := googleAccount.FindStringSubmatch(login); m != nil {
		u.Account = account(m[1])
	}
	for i, g := range data.Groups {
		fallback := fmt.Sprintf("group-%d", i+1)
		id := strings.Trim(nonAlnum.ReplaceAllString(key(g.Name), "-"), "-")
		row := map[string]any{"name": cmp.Or(g.Name, fallback), "id": cmp.Or(id, fallback), "limit_reached": false}
		if g.Description != "" {
			row["description"] = g.Description
		}
		if m := googleModels.FindStringSubmatch(g.Description); m != nil {
			var models []string
			for _, v := range strings.Split(m[1], ",") {
				if v = strings.TrimSpace(v); v != "" {
					models = append(models, v)
				}
			}
			row["models"] = models
		}
		windows := []map[string]any{}
		for j, b := range g.Buckets {
			var used, remaining any
			if b.Remaining != nil {
				v := *b.Remaining * 100
				remaining = pct(v)
				used = pct(100 - v)
				if v <= 0 {
					row["limit_reached"] = true
				}
			}
			win := cmp.Or(b.Window, "unknown")
			windows = append(windows, map[string]any{"id": cmp.Or(b.ID, fmt.Sprintf("bucket-%d", j+1)), "label": cmp.Or(b.Name, win), "window": win, "window_minutes": parseMinutes(win), "used_percent": used, "remaining_percent": remaining, "resets_at": null(b.Reset)})
		}
		row["windows"] = windows
		u.Pools = append(u.Pools, row)
	}
	return u, nil
}

func (r *Runtime) query(ctx context.Context, h Host, provider string) (usage, error) {
	if h.Endpoint == "" {
		if provider == "openai" {
			raw, err := codexUsage(ctx)
			if err != nil {
				return usage{}, err
			}
			return parseOpenAI(raw)
		}
		raw, err := exec.CommandContext(ctx, "agy", "usage", "--json").Output()
		if err != nil {
			return usage{}, err
		}
		loginCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		login, err := exec.CommandContext(loginCtx, "agy", "login", "--status").CombinedOutput()
		if err != nil {
			login = nil
		}
		return parseGoogle(raw, string(login))
	}
	r.probe(ctx, h.Name)
	if !r.isOnline(h.Name) {
		return usage{}, fmt.Errorf("Host %q is offline", h.Name)
	}
	if provider == "openai" {
		script := quote(cmp.Or(h.NestBin, "nest")) + " internal probe-openai"
		if h.Path != "" {
			script = "export PATH=" + quote(h.Path) + `:"$PATH"; ` + script
		}
		text, err := r.ephemeral(ctx, h.Name, script)
		if err != nil {
			return usage{}, err
		}
		_, data, ok := strings.Cut(text, "__NEST_OAI__")
		body, _, end := strings.Cut(data, "__END__")
		var u usage
		if !ok || !end || json.Unmarshal([]byte(body), &u) != nil {
			return usage{}, errors.New("no remote codex usage report")
		}
		return u, nil
	}
	text, err := r.ephemeral(ctx, h.Name, `agy login --status 2>&1 || true; printf '\n__NEST_AGY_USAGE__\n'; agy usage --json`)
	if err != nil {
		return usage{}, err
	}
	login, body, _ := strings.Cut(text, "__NEST_AGY_USAGE__")
	return parseGoogle([]byte(strings.TrimSpace(body)), login)
}

func merge(reports []report) []report {
	indices := map[string]int{}
	out := []report{}
	for _, v := range reports {
		if v.Status == "ok" && v.Account != nil {
			k := v.Provider + ":" + *v.Account
			if i, ok := indices[k]; ok {
				out[i].Hosts = append(out[i].Hosts, v.Hosts...)
				for _, h := range v.Harnesses {
					if !slices.Contains(out[i].Harnesses, h) {
						out[i].Harnesses = append(out[i].Harnesses, h)
					}
				}
				continue
			}
			indices[k] = len(out)
		}
		out = append(out, v)
	}
	return out
}

func (r *Runtime) Usage(ctx context.Context, provider string) any {
	ts := stamp(time.Now())
	targets := []string{"openai", "google"}
	if provider != "" {
		targets = []string{key(provider)}
	}
	var reports []report
	var hosts []Host
	for _, p := range targets {
		known := p == "openai" || p == "google"
		all := r.hostList()
		if !known {
			all = []Host{{}}
		}
		for _, h := range all {
			names := []string{}
			for _, cfg := range r.harnesses {
				if key(cfg.Provider) == p && (len(h.Harnesses) == 0 || slices.Contains(h.Harnesses, cfg.Name)) {
					names = append(names, cfg.Name)
				}
			}
			if h.Endpoint != "" && len(h.Harnesses) > 0 && len(names) == 0 {
				continue
			}
			v := report{Provider: p, Fetched: ts, Harnesses: names, Hosts: []string{h.Name}, usage: usage{Pools: []map[string]any{}}}
			if !known {
				v.Status = "unavailable"
				v.Hosts = []string{}
				v.Error = "No usage probe configured for provider " + p
			}
			reports = append(reports, v)
			hosts = append(hosts, h)
		}
	}
	var wg sync.WaitGroup
	for i, h := range hosts {
		if h.Name == "" {
			continue
		}
		wg.Go(func() {
			ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
			defer cancel()
			v := &reports[i]
			v.Source = "agy usage --json"
			if v.Provider == "openai" {
				v.Source = "codex app-server account/rateLimits/read"
			}
			if h.Endpoint != "" {
				v.Source = "rex(" + h.Name + "): " + v.Source
			}
			u, err := r.query(ctx, h, v.Provider)
			if err != nil {
				v.Error = err.Error()
				v.Status = "error"
				if h.Endpoint != "" {
					v.Status = "unknown"
				}
				return
			}
			v.Status = "ok"
			v.usage = u
		})
	}
	wg.Wait()
	return map[string]any{"providers": merge(reports), "fetched_at": ts}
}

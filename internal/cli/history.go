package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/my-name-is-yu/nest/internal/model"
	"github.com/my-name-is-yu/nest/internal/workspace"
)

func (f Flags) group(args []string) error {
	if len(args) == 0 {
		return errors.New("missing group command")
	}
	sub := args[0]
	keys, ok := map[string]string{"set": "max-sessions max-forks default-env brief authorization guidance wake-guidance duration until unattended no-unattended initial-lifecycle", "show": "", "stop": "detach-only", "resume": "", "seed": "input work dry-run allow-sensitive", "ls": ""}[sub]
	if !ok {
		return errors.New("invalid group command")
	}
	if sub == "ls" {
		return f.send("groups", nil)
	}
	opts, pos, err := Parse(args[1:], keys, 1, 1)
	if err != nil {
		return err
	}
	path := "groups/" + url.PathEscape(pos[0])
	switch sub {
	case "show":
		return f.send(path, nil)
	case "stop":
		return f.stop(path+"/stop", opts)
	case "set":
		if opts["duration"] != nil && opts["until"] != nil {
			return errors.New("--duration cannot be combined with --until")
		}
		if opts["no_unattended"] == true {
			if opts["unattended"] == true {
				return errors.New("--unattended cannot be combined with --no-unattended")
			}
			delete(opts, "no_unattended")
			opts["unattended"] = false
		}
		rename(opts, "until", "deadline_at")
		rename(opts, "max_sessions", "session_cap")
		return f.send(path, opts)
	case "seed":
		snaps, err := f.prepareUpload(opts, false)
		if err != nil || opts["dry_run"] == true {
			return err
		}
		body := object{}
		for _, key := range []string{"input", "work"} {
			snap, ok := snaps[key]
			if !ok {
				continue
			}
			if err := f.upload(snap); err != nil {
				return err
			}
			body[key+"_tree"] = snap.Entries
		}
		opts = body
	}
	return f.send(path+"/"+sub, opts)
}

func (f Flags) harvest(args []string) error {
	opts, pos, err := Parse(args, "all-traces", 2, 2)
	if err != nil {
		return err
	}
	dest := pos[1]
	var raw json.RawMessage
	if err = f.api("dag?include_accesses=1&group="+url.QueryEscape(pos[0]), nil, &raw); err != nil {
		return err
	}
	var dag struct {
		Sessions []struct {
			ID     string
			Latest int `json:"latest_trace_id"`
		}
		Traces []struct {
			ID, Seq int
			Author  string
		}
	}
	if err = json.Unmarshal(raw, &dag); err != nil {
		return err
	}
	if err = workspace.Directory(dest); err != nil {
		return err
	}
	file, err := os.OpenFile(filepath.Join(dest, "dag.json"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	enc := json.NewEncoder(file)
	enc.SetIndent("", "  ")
	err = enc.Encode(raw)
	if e := file.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	safe := regexp.MustCompile(`^[a-z0-9][a-z0-9._-]*$`)
	save := func(folder, name string, id int) error {
		if !safe.MatchString(name) {
			return errors.New("invalid snapshot name")
		}
		dir := filepath.Join(dest, folder)
		if err := workspace.Directory(dir); err != nil {
			return err
		}
		target := filepath.Join(dir, name)
		if _, err := os.Lstat(target); !os.IsNotExist(err) {
			return fmt.Errorf("destination exists %s", target)
		}
		var r struct{ Tree []workspace.Entry }
		if err := f.api(fmt.Sprintf("traces/%d/tree", id), nil, &r); err != nil {
			return err
		}
		return f.download(target, r.Tree, false)
	}
	for _, s := range dag.Sessions {
		if s.Latest != 0 {
			if err := save("latest", s.ID, s.Latest); err != nil {
				return err
			}
		}
	}
	if opts["all_traces"] == true {
		for _, t := range dag.Traces {
			if err := save("traces", fmt.Sprintf("t%d_%s_s%d", t.ID, t.Author, t.Seq), t.ID); err != nil {
				return err
			}
		}
	}
	return f.show(object{"dest": dest})
}

type traceInfo struct {
	ID, Seq, Reads  int
	Author, Stat    string
	Head, Leaf, New bool
	Parent          int    `json:"parent_id"`
	Group           string `json:"group_id"`
	Count           int    `json:"files_count"`
	Changed         int    `json:"changed_files_count"`
	Skipped         int    `json:"skipped_total"`
	Bytes           int64  `json:"total_bytes"`
	Created         string `json:"created_at"`
	Accessed        []int  `json:"accessed_trace_ids"`
	Searched        []int  `json:"searched_trace_ids"`
}

func size(n int64) string {
	if n < 1024 {
		return fmt.Sprintf("%dB", n)
	}
	if n < 1<<20 {
		return fmt.Sprintf("%.1fK", float64(n)/1024)
	}
	return fmt.Sprintf("%.1fM", float64(n)/(1<<20))
}
func refName(id int) string {
	if id == 0 {
		return "seed"
	}
	return "t" + strconv.Itoa(id)
}
func tags(head, leaf, fresh bool) string {
	var labels []string
	if head {
		labels = append(labels, "head")
	}
	if leaf {
		labels = append(labels, "leaf")
	}
	if fresh {
		labels = append(labels, "new")
	}
	if len(labels) == 0 {
		return ""
	}
	return " [" + strings.Join(labels, ",") + "]"
}

func limitText(n any) string {
	if number, ok := n.(float64); ok {
		return strconv.FormatFloat(number, 'f', 0, 64)
	}
	return fmt.Sprint(n)
}

func sessionCount(l object) string {
	text := "sessions=" + limitText(l["active_sessions"])
	if l["session_cap"] != "unlimited" {
		text += "/" + limitText(l["session_cap"])
	}
	return text
}

func peerSummary(self string, peers []model.Peer) string {
	if len(peers) == 0 {
		return "none (only self=" + self + ")"
	}
	var items []string
	for _, p := range peers[:min(len(peers), 12)] {
		latest := ""
		if p.LatestTraceID != nil {
			latest = ", latest=" + refName(*p.LatestTraceID)
		}
		if p.State == "retired" {
			items = append(items, fmt.Sprintf("%s (emits=%d%s)", p.ID, p.EmitSeq, latest))
		} else {
			items = append(items, fmt.Sprintf("%s (%s/%s, emits=%d%s, age=%s)", p.ID, p.State, p.Lifecycle, p.EmitSeq, latest, model.CompactDuration(p.AgeSeconds)))
		}
	}
	if len(peers) > 12 {
		items = append(items, fmt.Sprintf("+%d more", len(peers)-12))
	}
	return strings.Join(items, ", ")
}

func (f Flags) history(cmd string, args []string) error {
	keys, n := "author ancestors unaccessed stat reverse", 0
	if cmd == "search" {
		keys, n = "path trace fixed ignore-case offset", 1
	}
	opts, pos, err := Parse(args, keys+" heads leaves after before limit", n, n)
	if err != nil {
		return err
	}
	if cmd == "search" {
		opts["pattern"] = pos[0]
	}
	if f.JSON {
		return f.send("workspace/"+cmd, f.session(opts))
	}
	if cmd == "search" {
		return f.search(opts)
	}
	var r struct {
		Group, Lifecycle string
		Unattended       bool
		Remaining        *int   `json:"time_remaining_seconds"`
		Session          string `json:"session_id"`
		Population       object
		Peers            []model.Peer
		RetiredPeers     []model.Peer `json:"retired_peers"`
		Total, Cursor    int
		Latest           int  `json:"latest_trace_id"`
		Older            int  `json:"unseen_older"`
		First            int  `json:"unseen_first"`
		Last             int  `json:"unseen_last"`
		Truncated        bool `json:"stat_truncated"`
		Traces           []traceInfo
	}
	if err := f.api("workspace/log", f.session(opts), &r); err != nil {
		return err
	}
	latest := "none"
	if r.Latest > 0 {
		latest = refName(r.Latest)
	}
	n = len(r.Traces)
	p := r.Population
	fmt.Printf("# group=%s lifecycle=%s", r.Group, r.Lifecycle)
	if r.Remaining != nil {
		fmt.Print(" time_remaining=" + model.CompactDuration(*r.Remaining))
	}
	if r.Unattended {
		fmt.Print(" unattended=true")
	}
	fmt.Printf(" %s (working=%v idle=%v", sessionCount(p), p["working"], p["idle"])
	for _, key := range []string{"retired", "hibernated", "blocked"} {
		if count, _ := p[key].(float64); count > 0 {
			fmt.Printf(" %s=%.0f", key, count)
		}
	}
	fmt.Print(")")
	if p["fork_limit"] != 0.0 {
		fmt.Print(" forks_remaining=" + limitText(p["forks_remaining"]))
	}
	fmt.Printf(" total=%d latest=%s showing=%d", r.Total, latest, n)
	if n > 0 {
		low, high := r.Traces[0].ID, r.Traces[n-1].ID
		if low > high {
			low, high = high, low
		}
		fmt.Printf(" (t%d..t%d)", low, high)
		if r.Older > 0 {
			fmt.Printf(" | unseen_older=%d (t%d..t%d; use --before t%d or --after %s)", r.Older, r.First, r.Last, low, refName(r.Cursor))
		}
	}
	fmt.Println()
	fmt.Println("# peers:", peerSummary(r.Session, r.Peers))
	if len(r.RetiredPeers) > 0 {
		fmt.Println("# retired:", peerSummary(r.Session, r.RetiredPeers))
	}
	for _, t := range r.Traces {
		clock := t.Created
		if len(clock) >= 19 {
			clock = clock[11:19] + "Z"
		}
		fmt.Printf("t%d %s#%d <- %s%s Δ%df (%df, %s) reads=%d %s", t.ID, t.Author, t.Seq, refName(t.Parent), tags(t.Head, t.Leaf, t.New), t.Changed, t.Count, size(t.Bytes), t.Reads, clock)
		if t.Skipped > 0 {
			fmt.Printf(" skipped=%d", t.Skipped)
		}
		fmt.Println()
		fmt.Print(t.Stat)
	}
	if r.Truncated {
		fmt.Println("# stat truncated (200 lines / 16 KiB)")
	}
	return nil
}

func (f Flags) search(opts object) error {
	var r struct {
		Matches []struct {
			Latest             int    `json:"latest_trace_id"`
			Origin             int    `json:"origin_trace_id"`
			OriginAuthor       string `json:"origin_author"`
			Author, Path, Text string
			Line               int
		}
		Traces       int  `json:"scanned_traces"`
		Blobs        int  `json:"scanned_blobs"`
		Skipped      int  `json:"skipped_large"`
		Timed        bool `json:"timed_out"`
		Capped       bool `json:"per_file_capped"`
		Truncated    bool
		Hits, Offset int
	}
	if err := f.api("workspace/search", f.session(opts), &r); err != nil {
		return err
	}
	for _, m := range r.Matches {
		author := m.Author
		if m.Origin != m.Latest {
			author += fmt.Sprintf(", origin t%d/%s", m.Origin, m.OriginAuthor)
		}
		line := ""
		if m.Line != 0 {
			line = ":" + strconv.Itoa(m.Line)
		}
		fmt.Printf("%s (%s) %s%s: %s\n", refName(m.Latest), author, m.Path, line, m.Text)
	}
	k := len(r.Matches)
	notes := fmt.Sprintf("scanned %d traces, %d blobs", r.Traces, r.Blobs)
	if r.Skipped > 0 {
		notes += fmt.Sprintf("; %d files >512 KiB skipped", r.Skipped)
	}
	if r.Timed {
		notes += "; 250ms budget reached"
	}
	if k == 0 {
		fmt.Printf("# 0 matches for %q (%s)\n", opts["pattern"], notes)
		return nil
	}
	if r.Truncated {
		if r.Capped {
			notes += "; per-file cap"
		}
		fmt.Printf("# showing %d of %d+ hits (%s; next: --offset %d or narrow with -p/--after/--heads)\n", k, r.Hits, notes, r.Offset+k)
	}
	return nil
}

func (f Flags) inspect(args []string) error {
	opts, pos, err := Parse(args, "path lines limit", 1, 2)
	if err != nil {
		return err
	}
	ref, target, colon := strings.Cut(pos[0], ":")
	if len(pos) == 2 {
		if colon {
			return errors.New("use either T:PATH or T PATH")
		}
		target = pos[1]
	}
	opts["ref"], opts["target"] = ref, target
	if f.JSON {
		return f.send("workspace/show", f.session(opts))
	}
	var r struct {
		Ref                     string
		Trace                   traceInfo
		Head, Leaf, Unavailable bool
		File                    *workspace.Entry
		Tree                    []workspace.Entry
		Stat, Lines             []string
		Start                   int   `json:"start_line"`
		End                     int   `json:"end_line"`
		Total                   int   `json:"total_lines"`
		Count                   int   `json:"files_count"`
		Bytes                   int64 `json:"total_bytes"`
		Omitted                 int   `json:"omitted_files"`
	}
	if err = f.api("workspace/show", f.session(opts), &r); err != nil {
		return err
	}
	t := r.Trace
	if t.Author == "" {
		t.Author = "seed"
	}
	if r.File != nil {
		if r.Unavailable {
			hint := "inspect the seeded files in $NEST_WORK_DIR"
			if r.Ref != "seed" {
				hint = fmt.Sprintf("use 'nest pull %s' to inspect on disk", r.Ref)
			}
			fmt.Printf("# %s:%s is binary or >512 KiB (%s); %s\n", r.Ref, target, size(r.File.Size), hint)
			return nil
		}
		if r.Total == 0 {
			fmt.Printf("# %s:%s (empty, %s, author=%s)\n", r.Ref, target, size(r.File.Size), t.Author)
			return nil
		}
		fmt.Printf("# %s:%s (lines %d-%d of %d, %s, author=%s)\n", r.Ref, target, r.Start, r.End, r.Total, size(r.File.Size), t.Author)
		for i, line := range r.Lines {
			fmt.Printf("%4d: %s\n", r.Start+i, line)
		}
		if r.End < r.Total {
			fmt.Printf("# truncated (showing lines %d-%d of %d; next: --lines %d:%d)\n", r.Start, r.End, r.Total, r.End+1, min(r.Total, r.End+200))
		}
		return nil
	}
	if r.Ref == "seed" {
		fmt.Print("# id=seed")
	} else {
		fmt.Printf("# id=%s author=%s seq=%d parent=%s%s created_at=%s", r.Ref, t.Author, t.Seq, refName(t.Parent), tags(r.Head, r.Leaf, false), t.Created)
	}
	fmt.Printf(" files=%d total_bytes=%d reads=%d searches=%d skipped_total=%d\n", r.Count, r.Bytes, len(t.Accessed), len(t.Searched), t.Skipped)
	for _, line := range r.Stat {
		fmt.Println("  " + line)
	}
	for _, e := range r.Tree {
		fmt.Printf("%8d  %s\n", e.Size, e.Path)
	}
	if r.Omitted > 0 {
		fmt.Printf("... +%d more files; filter with -p GLOB\n", r.Omitted)
	}
	return nil
}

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

	"github.com/my-name-is-yu/nest/internal/workspace"
)

func (f Flags) group(args []string) error {
	if len(args) == 0 {
		return errors.New("missing group command")
	}
	sub := args[0]
	keys, ok := map[string]string{"set": "max-sessions max-forks default-env brief", "show": "", "stop": "detach-only", "resume": "", "seed": "input work dry-run allow-sensitive", "ls": ""}[sub]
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
	if err = f.api("dag?group="+url.QueryEscape(pos[0]), nil, &raw); err != nil {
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

func (f Flags) history(cmd string, args []string) error {
	keys, n := "since author ancestors leaves unaccessed stat limit", 0
	if cmd == "search" {
		keys, n = "path trace leaves heads fixed ignore-case limit", 1
	}
	opts, pos, err := Parse(args, keys, n, n)
	if err != nil {
		return err
	}
	if cmd == "search" {
		opts["pattern"] = pos[0]
	}
	path := "workspace/" + cmd
	if f.JSON {
		return f.send(path, f.session(opts))
	}
	var r struct {
		Group  string
		Total  int
		Latest int `json:"latest_trace_id"`
		Traces []struct {
			ID, Seq      int
			Author, Stat string
			Parent       int    `json:"parent_id"`
			Accessed     []int  `json:"accessed_trace_ids"`
			Count        int    `json:"files_count"`
			Bytes        int    `json:"total_bytes"`
			Created      string `json:"created_at"`
			Skipped      []workspace.SkippedFile
		}
		Matches []struct {
			Latest             int    `json:"latest_trace_id"`
			Origin             int    `json:"origin_trace_id"`
			OriginAuthor       string `json:"origin_author"`
			Author, Path, Text string
			Line               int
		}
	}
	if err := f.api(path, f.session(opts), &r); err != nil {
		return err
	}
	if cmd == "log" {
		latest := "none"
		if r.Latest > 0 {
			latest = "t" + strconv.Itoa(r.Latest)
		}
		fmt.Printf("group=%s total=%d latest=%s showing=%d\n", r.Group, r.Total, latest, len(r.Traces))
		for _, t := range r.Traces {
			parent := "seed"
			if t.Parent != 0 {
				parent = "t" + strconv.Itoa(t.Parent)
			}
			accessed := make([]string, len(t.Accessed))
			for i, id := range t.Accessed {
				accessed[i] = "t" + strconv.Itoa(id)
			}
			fmt.Printf("t%d author=%s seq=%d parent=%s accessed=[%s] files=%d bytes=%d %s", t.ID, t.Author, t.Seq, parent, strings.Join(accessed, ","), t.Count, t.Bytes, t.Created)
			if len(t.Skipped) > 0 {
				paths := make([]string, len(t.Skipped))
				for i, e := range t.Skipped {
					paths[i] = fmt.Sprintf("%s (%dB)", e.Path, e.Size)
				}
				fmt.Printf(" [skipped: %s]", strings.Join(paths, ", "))
			}
			fmt.Println()
			if t.Stat != "" {
				fmt.Println("  " + strings.ReplaceAll(t.Stat, "\n", "\n  "))
			}
		}
	}
	for _, m := range r.Matches {
		line := ""
		if m.Line != 0 {
			line = ":" + strconv.Itoa(m.Line)
		}
		fmt.Printf("t%d (origin t%d, origin_author=%s, author=%s) %s%s: %s\n", m.Latest, m.Origin, m.OriginAuthor, m.Author, m.Path, line, m.Text)
	}
	return nil
}

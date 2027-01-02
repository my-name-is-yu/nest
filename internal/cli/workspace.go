package cli

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/my-name-is-yu/nest/internal/model"
	"github.com/my-name-is-yu/nest/internal/workspace"
)

func (f Flags) upload(s workspace.Snap) error {
	if len(s.Blobs) == 0 {
		return nil
	}
	var r struct{ Missing []string }
	if err := f.api("cas/missing", f.session(object{"sha256s": slices.Sorted(maps.Keys(s.Blobs))}), &r); err != nil {
		return err
	}
	if len(r.Missing) > 0 {
		blobs := map[string][]byte{}
		for _, hash := range r.Missing {
			blobs[hash] = s.Blobs[hash]
		}
		return f.api("cas/put-blobs", f.session(object{"blobs": blobs}), nil)
	}
	return nil
}

func (f Flags) fetch(tree []workspace.Entry, local map[string][]byte) (func(string) ([]byte, error), error) {
	missing := map[string]bool{}
	for _, e := range tree {
		if _, ok := local[e.SHA256]; !ok {
			missing[e.SHA256] = true
		}
	}
	var r struct{ Blobs map[string][]byte }
	if len(missing) > 0 {
		if err := f.api("cas/fetch-blobs", f.session(object{"sha256s": slices.Sorted(maps.Keys(missing))}), &r); err != nil {
			return nil, err
		}
	}
	return func(h string) ([]byte, error) {
		if b, ok := local[h]; ok {
			return b, nil
		}
		if b, ok := r.Blobs[h]; ok && workspace.SHA256(b) == h {
			return b, nil
		}
		return nil, errors.New("missing or invalid blob")
	}, nil
}

func (f Flags) download(dir string, tree []workspace.Entry, ro bool) error {
	if tree == nil {
		return errors.New("missing tree")
	}
	read, err := f.fetch(tree, nil)
	if err != nil {
		return err
	}
	return workspace.Materialize(dir, tree, read, ro)
}

func writeJSON(path string, value any, mode os.FileMode) error {
	b, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".writing-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if _, err = file.Write(b); err == nil {
		err = file.Chmod(mode)
	}
	if e := file.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

type state struct {
	ID        string `json:"session_id"`
	Group     string `json:"group_id"`
	Parent    *int   `json:"parent_trace_id"`
	Seq       int    `json:"seq"`
	InputHash string `json:"input_tree_hash,omitempty"`
	InputDir  string `json:"input_dir,omitempty"`
}

func readState(file string) (state, error) {
	var s state
	info, err := os.Lstat(file)
	if err != nil {
		return s, err
	}
	if !info.Mode().IsRegular() {
		return s, errors.New("expected a regular workspace state file")
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		return s, err
	}
	err = json.Unmarshal(raw, &s)
	return s, err
}

func (f Flags) workspace(cmd string, args []string) error {
	minArgs, maxArgs, keys := 0, 0, ""
	switch cmd {
	case "pull":
		minArgs, maxArgs = 1, 1
	case "checkout":
		minArgs, maxArgs, keys = 1, -1, "force"
	case "emit":
		keys = "dry-run allow-sensitive"
	}
	opts, pos, err := Parse(args, keys, minArgs, maxArgs)
	if err != nil {
		return err
	}
	work, err := filepath.Abs(Env("NEST_WORK_DIR", "."))
	if err != nil {
		return err
	}
	if work == filepath.Dir(work) {
		return errors.New("cannot use filesystem root as workspace")
	}
	if cmd == "checkout" {
		return f.checkout(work, pos[0], pos[1:], opts["force"] == true)
	}
	if cmd == "emit" {
		info, err := os.Lstat(work)
		if err != nil {
			return err
		}
		if !info.IsDir() {
			return fmt.Errorf("expected directory %s", work)
		}
	} else if err := workspace.Directory(work); err != nil {
		return err
	}
	managed := filepath.Join(work, ".nest")
	file := filepath.Join(managed, "state.json")
	if cmd == "init" {
		return f.initWorkspace(work, file)
	}
	if cmd == "pull" {
		if err := workspace.Metadata(managed); err != nil {
			return err
		}
		return f.pull(managed, pos[0])
	}
	opts["work"] = work
	snaps, err := f.prepareUpload(opts, true)
	if err != nil || opts["dry_run"] == true {
		return err
	}
	if err := workspace.Metadata(managed); err != nil {
		return err
	}
	current, err := readState(file)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	snap := snaps["work"]
	if err = f.upload(snap); err != nil {
		return err
	}
	if err = writeJSON(filepath.Join(managed, "skipped"), snap.Skipped, 0444); err != nil {
		return err
	}
	var raw json.RawMessage
	slices.SortStableFunc(snap.Skipped, func(a, b workspace.SkippedFile) int { return cmp.Compare(b.Size, a.Size) })
	total := len(snap.Skipped)
	if err = f.api("workspace/emit", f.session(object{"entries": snap.Entries, "skipped": snap.Skipped[:min(64, total)], "skipped_total": total}), &raw); err != nil {
		return err
	}
	var emitted struct {
		Trace traceInfo
	}
	if err = json.Unmarshal(raw, &emitted); err != nil {
		return err
	}
	t := emitted.Trace
	if current.ID != t.Author || current.Group != t.Group {
		current.InputHash, current.InputDir = "", ""
	}
	current.ID, current.Group, current.Seq, current.Parent = t.Author, t.Group, t.Seq, &t.ID
	if err = writeJSON(file, current, 0600); err != nil {
		return err
	}
	if f.JSON {
		return f.show(raw)
	}
	fmt.Printf("emitted t%d (seq=%d, parent=%s, files=%d, %s, Δ%df%s)\n", t.ID, t.Seq, refName(t.Parent), t.Count, size(t.Bytes), t.Changed, skipNote("skipped", t.Skipped))
	return nil
}

func (f Flags) initWorkspace(work, file string) error {
	input, err := filepath.Abs(Env("NEST_INPUT_DIR", filepath.Join(filepath.Dir(work), "input")))
	if err != nil {
		return err
	}
	if input == filepath.Dir(input) || input == work || strings.HasPrefix(work, input+"/") || strings.HasPrefix(input, work+"/") {
		return errors.New("overlapping directories")
	}
	files, err := os.ReadDir(work)
	if err != nil {
		return err
	}
	if info, err := os.Lstat(filepath.Dir(file)); err == nil && !info.IsDir() {
		return errors.New("unsafe metadata directory")
	}
	var r struct {
		state
		Seq   int               `json:"emit_seq"`
		Input []workspace.Entry `json:"input_tree"`
		Work  []workspace.Entry `json:"work_seed_tree"`
	}
	if err = f.api("workspace/init", f.session(object{}), &r); err != nil {
		return err
	}
	inputFiles, err := os.ReadDir(input)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if len(inputFiles) != 0 {
		// Only a prior init for this session can authorize replacing input.
		// An emit alone creates state without an input tree.
		current, err := readState(file)
		if err != nil || current.ID != r.ID || current.Group != r.Group || current.InputDir != input || !workspace.ValidDigest(current.InputHash) {
			return errors.New("Input directory already in use")
		}
	}
	if len(files) == 0 && len(r.Work) != 0 {
		if err = f.seedEmptyWork(work, r.Work); err != nil {
			return err
		}
	}
	if err = f.download(input, r.Input, true); err != nil {
		return err
	}
	if err = workspace.Metadata(filepath.Dir(file)); err != nil {
		return err
	}
	r.state.Seq = r.Seq
	local := r.state
	local.InputDir = input
	if err = writeJSON(file, local, 0600); err != nil {
		return err
	}
	return f.show(r.state)
}

// Replacing work itself would unlink the caller's current directory. Populate
// a staging tree on the same filesystem and move only its contents into work.
func (f Flags) seedEmptyWork(work string, tree []workspace.Entry) error {
	stage, err := os.MkdirTemp(work, ".seed-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	if err = f.download(stage, tree, false); err != nil {
		return err
	}
	files, err := os.ReadDir(stage)
	if err != nil {
		return err
	}
	for _, e := range files {
		dest := filepath.Join(work, e.Name())
		if _, err := os.Lstat(dest); !os.IsNotExist(err) {
			return errors.New("work directory changed during init")
		}
		if err = os.Rename(filepath.Join(stage, e.Name()), dest); err != nil {
			return err
		}
	}
	return nil
}

func (f Flags) pull(managed, ref string) error {
	dir := filepath.Join(managed, "traces")
	if err := workspace.Directory(dir); err != nil {
		return err
	}
	var r struct {
		Trace object
		Tree  []workspace.Entry
	}
	if err := f.api("workspace/pull", f.session(object{"trace": ref}), &r); err != nil {
		return err
	}
	id, ok := r.Trace["id"].(float64)
	if !ok || id <= 0 {
		return errors.New("invalid trace ID")
	}
	dest := filepath.Join(dir, fmt.Sprintf("t%d", int(id)))
	read, err := f.fetch(r.Tree, nil)
	if err != nil {
		return err
	}
	if r.Tree == nil {
		return errors.New("missing tree")
	}
	if err := workspace.MaterializePull(dest, r.Tree, read); err != nil {
		return err
	}
	if err := writeJSON(dest+".json", r.Trace, 0444); err != nil {
		return err
	}
	if f.JSON {
		r.Trace["path"] = dest
		return f.show(r.Trace)
	}
	fmt.Printf(".nest/traces/t%d (author=%s, %v files, %s; read-only files, rm -rf to clean)\n", int(id), r.Trace["author"], r.Trace["files_count"], size(int64(r.Trace["total_bytes"].(float64))))
	return nil
}

func (f Flags) checkout(work, ref string, paths []string, force bool) error {
	for i, p := range paths {
		clean, ok := workspace.CleanPath(p)
		if !ok {
			return fmt.Errorf("invalid path: %s", p)
		}
		paths[i] = clean
	}
	snap, err := workspace.Snapshot(work, true)
	if err != nil {
		return err
	}
	hash, err := workspace.TreeHash(snap.Entries)
	if err != nil {
		return err
	}
	if len(paths) > 0 && !force {
		var self struct{ Tree []workspace.Entry }
		if err := f.api("workspace/tree", f.session(object{"from": "self", "to": "work"}), &self); err != nil {
			return err
		}
		before, _ := workspace.SelectPaths(self.Tree, paths)
		after, _ := workspace.SelectPaths(snap.Entries, paths)
		if len(workspace.ChangedPaths(before, after)) > 0 {
			return errors.New("Work has unemitted local edits; run 'nest emit' to save, 'nest diff' to inspect, or pass --force")
		}
	}
	var r struct {
		Ref, Mode  string
		TraceID    *int `json:"trace_id"`
		Paths      []string
		Tree       []workspace.Entry
		Files      int
		TotalBytes int64 `json:"total_bytes"`
		Force      bool
	}
	body := object{"trace": ref, "paths": paths, "force": force, "work_tree_hash": hash}
	if err := f.api("workspace/checkout", f.session(body), &r); err != nil {
		return err
	}
	if r.Tree == nil {
		return errors.New("missing tree")
	}
	read, err := f.fetch(r.Tree, snap.Blobs)
	if err != nil {
		return err
	}
	if len(paths) == 0 {
		err = workspace.MaterializeCheckout(work, r.Tree, read)
	} else {
		err = workspace.Overlay(work, r.Tree, read)
	}
	if err != nil {
		return err
	}
	if f.JSON {
		return f.show(object{"ref": r.Ref, "trace_id": r.TraceID, "mode": r.Mode, "paths": r.Paths,
			"files": r.Files, "total_bytes": r.TotalBytes, "force": r.Force})
	}
	fmt.Printf("checked out %s into $NEST_WORK_DIR (%s, %d files, %s)\n", r.Ref, r.Mode, r.Files, size(r.TotalBytes))
	return nil
}

func (f Flags) diff(args []string) error {
	opts, pos, err := Parse(args, "stat path", 0, 2)
	if err != nil {
		return err
	}
	from, to := "self", "work"
	switch len(pos) {
	case 1:
		from = pos[0]
		if from == "work" {
			return errors.New("cannot diff work against itself; run 'nest diff' for self -> work, or 'nest diff work <ref>' for work -> <ref>")
		}
	case 2:
		from, to = pos[0], pos[1]
	}
	stat := opts["stat"] == true
	opts["from"], opts["to"] = from, to
	var r struct {
		From         string `json:"from"`
		To           string `json:"to"`
		LocalSkipped int    `json:"local_skipped,omitempty"`
		workspace.Summary
	}
	if from == "work" || to == "work" {
		// Only public blobs travel over the wire. Private changes stay on disk.
		snap, err := workspace.Snapshot(Env("NEST_WORK_DIR", "."), true)
		if err != nil {
			return err
		}
		var remote struct {
			From, To string
			Tree     []workspace.Entry
		}
		if err = f.api("workspace/tree", f.session(opts), &remote); err != nil {
			return err
		}
		r.LocalSkipped = len(snap.Skipped)
		fetch := slices.DeleteFunc(slices.Clone(remote.Tree), func(e workspace.Entry) bool { return e.Size > workspace.MaxDiffFile })
		read, err := f.fetch(fetch, snap.Blobs)
		if err != nil {
			return err
		}
		path, _ := opts["path"].(string)
		a, b := workspace.FilterTree(snap.Entries, path), remote.Tree
		if to == "work" {
			a, b = b, a
		}
		r.From, r.To = remote.From, remote.To
		r.Summary, err = workspace.DiffSummary(a, b, read, r.To, stat)
		if err != nil {
			return err
		}
		opts["from"], opts["to"], opts["files"] = r.From, r.To, r.Files
		if err = f.api("workspace/diff", f.session(opts), nil); err != nil {
			return err
		}
	} else if err = f.api("workspace/diff", f.session(opts), &r); err != nil {
		return err
	}
	if f.JSON {
		return f.show(r)
	}

	fmt.Printf("# diff %s -> %s (files=%d +%d -%d; +%s / -%s%s)\n", r.From, r.To, r.Files, r.Added, r.Removed, r.To, r.From, skipNote("local_skipped", r.LocalSkipped))
	if stat {
		if r.Stat != "" {
			lines := strings.Split(r.Stat, "\n")
			fmt.Println(strings.Join(lines[:min(100, len(lines))], "\n"))
			if len(lines) > 100 {
				fmt.Printf("... +%d more files\n", len(lines)-100)
			}
		}
		return nil
	}
	fmt.Print(r.Diff)
	if n := len(r.Omitted); n > 0 {
		names := strings.Join(r.Omitted[:min(n, 5)], ", ")
		if n > 5 {
			names += ", ..."
		}
		fmt.Printf("# diff truncated at 64 KiB; %d files omitted: %s (narrow with -p GLOB)\n", n, names)
	}
	return nil
}

func skipNote(label string, n int) string {
	if n == 0 {
		return ""
	}
	return fmt.Sprintf("; %s=%d -> .nest/skipped", label, n)
}

func (f Flags) action(cmd string, args []string) error {
	if len(args) != 0 {
		return errors.New("usage: nest " + cmd)
	}
	var out object
	if err := f.api("workspace/"+cmd, f.session(object{}), &out); err != nil {
		return err
	}
	if f.JSON {
		return f.show(out)
	}
	switch cmd {
	case "wait":
		fmt.Printf("lifecycle=waiting (other_active_peers=%v, unseen_traces=%v", out["other_active_peers"], out["unseen_traces"])
		if out["other_active_peers"] == 0.0 {
			fmt.Print("; no active peer exists to emit unseen traces")
		}
		fmt.Println(")")
		return nil
	case "continue":
		fmt.Println("lifecycle=active")
		return nil
	case "leave":
		fmt.Printf("lifecycle=leaving (other_active_peers=%s", limitText(out["other_active_peers"]))
		if out["fork_limit"] != 0.0 {
			fmt.Print(", forks_remaining=" + limitText(out["forks_remaining"]))
		}
		if n, ok := out["time_remaining_seconds"].(float64); ok {
			fmt.Print(", time_remaining=" + model.CompactDuration(int(n)))
		}
		fmt.Println("; session will close when this turn ends)")
		return nil
	}
	fmt.Print("forked peer")
	if limits, ok := out["limits"].(object); ok {
		fmt.Printf(" (%s, forks_remaining=%s)", sessionCount(limits), limitText(limits["forks_remaining"]))
	}
	fmt.Println()
	return nil
}

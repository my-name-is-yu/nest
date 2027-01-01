package cli

import (
	"bytes"
	"fmt"
	"path"
	"regexp"
	"strings"

	"github.com/my-name-is-yu/nest/internal/workspace"
)

var privateKey = regexp.MustCompile(`(?m)^[ \t]*-----BEGIN ([A-Z0-9-]+ )*PRIVATE KEY( BLOCK)?-----`)

func sensitive(name string, data []byte) bool {
	name = strings.ToLower(name)
	base := path.Base(name)
	switch base {
	case ".env", ".envrc", ".netrc", ".npmrc", ".pypirc", "credentials.json",
		"id_dsa", "id_rsa", "id_ecdsa", "id_ed25519", "id_ecdsa_sk", "id_ed25519_sk":
		return true
	}
	switch path.Ext(base) {
	case ".pem", ".key", ".p12", ".pfx", ".ppk", ".token":
		return true
	}
	return strings.HasPrefix(base, ".env.") || strings.HasSuffix("/"+name, "/.aws/credentials") ||
		strings.HasSuffix("/"+name, "/.docker/config.json") || strings.HasSuffix("/"+name, "/.kube/config") ||
		bytes.Contains(data, []byte("PRIVATE KEY")) && privateKey.Match(data)
}

// Review both seed trees before sending even a list of hashes. The bytes
// inspected here are the same bytes passed to upload, without reopening files.
func (f Flags) prepareUpload(opts object, emit bool) (map[string]workspace.Snap, error) {
	dry := opts["dry_run"] == true
	allowed, _ := opts["allow_sensitive"].([]string)
	allow := map[string]bool{}
	for _, p := range allowed {
		allow[p] = true
	}
	snaps := map[string]workspace.Snap{}
	included, flagged, blocked := []string{}, []string{}, []string{}
	excluded := []workspace.Exclusion{}
	take := workspace.Snapshot
	if dry {
		take = workspace.Preview
	}
	for _, tree := range []string{"input", "work"} {
		root, ok := opts[tree].(string)
		if !ok {
			continue
		}
		prefix := tree + "/"
		if emit {
			prefix = ""
		}
		snap, err := take(root, emit)
		if err != nil {
			return nil, err
		}
		snaps[tree] = snap
		for _, e := range snap.Excluded {
			e.Path = prefix + e.Path
			excluded = append(excluded, e)
		}
		check := func(p string, data []byte) bool {
			if !sensitive(p, data) {
				return true
			}
			name := prefix + p
			flagged = append(flagged, name)
			if allow[name] {
				delete(allow, name)
				return true
			}
			blocked = append(blocked, name)
			return false
		}
		for _, e := range snap.Entries {
			if check(e.Path, snap.Blobs[e.SHA256]) && dry {
				included = append(included, prefix+e.Path)
			}
		}
		for _, e := range snap.Skipped {
			// Emit shares omission paths with peers, even without contents.
			check(e.Path, nil)
			if dry {
				excluded = append(excluded, workspace.Exclusion{Path: prefix + e.Path, Reason: e.Reason})
			}
		}
	}
	for _, p := range allowed {
		if allow[p] {
			return nil, fmt.Errorf("--allow-sensitive %q did not match a sensitive path, check --dry-run", p)
		}
	}
	if dry {
		n := len(snaps["work"].Skipped) + len(snaps["input"].Skipped)
		notes := []string{}
		if len(blocked) > 0 {
			notes = append(notes, "sensitive paths require --allow-sensitive PATH")
		}
		if n > 0 {
			note := "seed exceeds snapshot limits"
			if emit {
				note = fmt.Sprintf("%d files exceed snapshot limits and will be skipped", n)
			}
			notes = append(notes, note)
		}
		ready := len(blocked) == 0 && (emit || n == 0)
		return nil, f.show(object{"dry_run": true, "ready": ready, "reason": strings.Join(notes, "; "), "included": included, "excluded": excluded, "sensitive": flagged, "blocked": blocked})
	}
	if len(blocked) > 0 {
		return nil, fmt.Errorf("sensitive paths %q, nothing sent. Review --dry-run and remove them or explicitly permit each with --allow-sensitive PATH", blocked)
	}
	return snaps, nil
}

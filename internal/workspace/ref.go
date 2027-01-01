package workspace

import (
	"regexp"
	"strings"
)

var snapshotRef = regexp.MustCompile(`^(self|t[1-9][0-9]*)$`)

func ParseRef(ref string) (name string, parent, ok bool) {
	if ref == "seed" {
		return ref, false, true
	}
	name, parent = strings.CutSuffix(ref, "^")
	return name, parent, snapshotRef.MatchString(name)
}

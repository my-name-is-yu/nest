// Package dist serves the authenticated, native clients for remote sessions.
package dist

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"embed"
	"errors"
	"fmt"
	"io"
	"net/url"
	"slices"
	"strings"
	"sync"
)

//go:embed assets
var assets embed.FS

//go:embed bootstrap.sh
var script string

var targets = []string{"linux-amd64", "linux-arm64", "darwin-amd64", "darwin-arm64"}

func Client(target string) ([]byte, error) {
	if !slices.Contains(targets, target) {
		return nil, errors.New("unsupported Nest client target")
	}
	b, err := assets.ReadFile("assets/nest-" + target + ".gz")
	if err != nil {
		return nil, err
	}
	reader, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	return io.ReadAll(reader)
}

var checksums = sync.OnceValue(func() string {
	var cases strings.Builder
	for _, target := range targets {
		if b, err := Client(target); err == nil && len(b) > 0 {
			fmt.Fprintf(&cases, "  %s) expected=%x ;;\n", strings.Replace(target, "-", "/", 1), sha256.Sum256(b))
		}
	}
	return cases.String()
})

func Bootstrap(base string) (string, error) {
	u, err := url.Parse(base)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || strings.ContainsAny(base, "?#'\n\r") {
		return "", errors.New("invalid callback URL")
	}
	if checksums() == "" {
		return "", errors.New("no embedded clients available, rebuild with make build")
	}
	return strings.NewReplacer("@BASE@", strings.TrimRight(base, "/"), "@CHECKSUMS@", checksums()).Replace(script), nil
}

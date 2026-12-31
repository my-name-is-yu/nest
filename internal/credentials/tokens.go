// Package credentials manages Nest's private token files.
package credentials

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

func read(name string) (string, error) {
	b, err := os.ReadFile(name)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	return strings.TrimSpace(string(b)), err
}

func save(dir, name, token string) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".token-")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.WriteString(token + "\n")
	if e := tmp.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), filepath.Join(dir, name))
}

func Save(home, session, token string) error {
	if session == "" || filepath.Base(session) != session {
		return errors.New("invalid session ID")
	}
	return save(filepath.Join(home, "tokens"), session+".token", token)
}

func Ensure(home string, mcp bool) (string, error) {
	name, key := "admin.token", "NEST_ADMIN_TOKEN"
	if mcp {
		name, key = "mcp.token", "NEST_MCP_TOKEN"
	}
	if token := strings.TrimSpace(os.Getenv(key)); token != "" {
		return token, nil
	}
	token, err := read(filepath.Join(home, name))
	if err != nil || len(token) >= 16 {
		return token, err
	}
	var raw [24]byte
	rand.Read(raw[:])
	token = hex.EncodeToString(raw[:])
	return token, save(home, name, token)
}

func Load(home, session string) (string, error) {
	for _, key := range []string{"NEST_TOKEN", "NEST_SESSION_TOKEN"} {
		if value := os.Getenv(key); value != "" {
			return strings.TrimSpace(value), nil
		}
	}
	if file := os.Getenv("NEST_TOKEN_FILE"); file != "" {
		return read(file)
	}
	if session != "" {
		if filepath.Base(session) != session {
			return "", errors.New("invalid session ID")
		}
		token, err := read(filepath.Join(home, "tokens", session+".token"))
		if err != nil || token != "" {
			return token, err
		}
		return read("/tmp/.nest-session-" + session + ".token")
	}
	if token := os.Getenv("NEST_ADMIN_TOKEN"); token != "" {
		return strings.TrimSpace(token), nil
	}
	return read(filepath.Join(home, "admin.token"))
}

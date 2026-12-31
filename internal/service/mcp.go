package service

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/my-name-is-yu/nest/internal/cli"
	"github.com/my-name-is-yu/nest/internal/credentials"
)

type object = map[string]any

var tools = []struct{ name, path, filter string }{
	{"nest_whoami", "groups", ""},
	{"nest_status", "health", ""},
	{"nest_groups", "groups", ""},
	{"nest_sessions", "sessions", "group"},
	{"nest_dag", "dag", "group"},
	{"nest_usage", "usage", "provider"},
}

func toolList() []object {
	var list []object
	for _, tool := range tools {
		props := object{}
		if tool.filter != "" {
			props[tool.filter] = object{"type": "string"}
		}
		list = append(list, object{
			"name": tool.name, "description": "Read Nest " + strings.TrimPrefix(tool.name, "nest_"),
			"inputSchema": object{"type": "object", "additionalProperties": false, "properties": props},
		})
	}
	return list
}

type message struct {
	ID     json.RawMessage
	Method string
	Params struct {
		Name      string
		Arguments map[string]string
	}
}

func rpc(ctx context.Context, f cli.Flags, b []byte) object {
	var msg message
	reply := object{"jsonrpc": "2.0", "id": nil}
	failure := func(code int, reason string) object {
		reply["error"] = object{"code": code, "message": reason}
		return reply
	}
	if err := json.Unmarshal(b, &msg); err != nil {
		return failure(-32700, "Parse error")
	}
	if msg.ID == nil {
		return nil
	}
	reply["id"] = msg.ID
	switch msg.Method {
	case "initialize":
		reply["result"] = object{
			"protocolVersion": "2025-11-25", "serverInfo": object{"name": "nest", "version": "4.0.0"}, "capabilities": object{"tools": object{}},
		}
	case "ping":
		reply["result"] = object{}
	case "tools/list":
		reply["result"] = object{"tools": toolList()}
	case "tools/call":
		for _, tool := range tools {
			if tool.name != msg.Params.Name {
				continue
			}
			query := url.Values{}
			for k, v := range msg.Params.Arguments {
				query.Set(k, v)
			}
			req, err := http.NewRequestWithContext(ctx, "GET", f.URL+"/api/"+tool.path+"?"+query.Encode(), nil)
			if err != nil {
				return failure(-32603, "Daemon unavailable")
			}
			token := cli.Env("NEST_ADMIN_TOKEN", f.Token)
			if token == "" {
				token, err = credentials.Load(f.Home, "")
				if err != nil {
					return failure(-32603, "Daemon unavailable")
				}
			}
			req.Header.Set("Authorization", "Bearer "+token)
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				return failure(-32603, "Daemon unavailable")
			}
			defer res.Body.Close()
			var result json.RawMessage
			if err = json.NewDecoder(res.Body).Decode(&result); err != nil {
				return failure(-32603, "Daemon unavailable")
			}
			failed := res.StatusCode/100 != 2
			if !failed && tool.name == "nest_whoami" {
				result = []byte(`{"kind":"admin"}`)
			}
			reply["result"] = object{"isError": failed, "content": []object{{"type": "text", "text": string(result)}}}
			return reply
		}
		return failure(-32601, "Unknown method or tool")
	default:
		return failure(-32601, "Unknown method or tool")
	}
	return reply
}

const maxMessage = 1 << 20

func stdio(f cli.Flags) error {
	reader := bufio.NewScanner(os.Stdin)
	reader.Buffer(make([]byte, 4096), maxMessage)
	encoder := json.NewEncoder(os.Stdout)
	for reader.Scan() {
		reply := rpc(context.Background(), f, reader.Bytes())
		if reply != nil {
			if err := encoder.Encode(reply); err != nil {
				return err
			}
		}
	}
	return reader.Err()
}

func mcpHTTP(f cli.Flags, secret string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/healthz" {
			res, err := (&http.Client{Timeout: 500 * time.Millisecond}).Get(f.URL + "/api/health")
			if err == nil {
				defer res.Body.Close()
			}
			_ = json.NewEncoder(w).Encode(object{"ok": true, "nest_url": f.URL, "nest_reachable": err == nil && res.StatusCode/100 == 2})
			return
		}
		if r.URL.Path != "/mcp" || r.Method != "POST" {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+secret)) != 1 {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxMessage))
		if err != nil {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			return
		}
		reply := rpc(r.Context(), f, b)
		if reply == nil {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		_ = json.NewEncoder(w).Encode(reply)
	})
}

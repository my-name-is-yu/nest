package service

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/my-name-is-yu/nest/internal/cli"
	"github.com/my-name-is-yu/nest/internal/credentials"
)

type object = map[string]any

type tool struct {
	name, path, description string
	fields                  map[string]string
	maxLimit                int
}

var tools = []tool{
	{"nest_whoami", "health", "Identify the admin connection and check daemon health.", nil, 0},
	{"nest_status", "health", "Check daemon version and Rex availability.", nil, 0},
	{"nest_groups", "groups", "List group objectives, settings and status.", nil, 0},
	{"nest_sessions", "sessions", "List sessions by group or host. Retired sessions are optional.", map[string]string{"group": "string", "host": "string", "include_retired": "boolean"}, 0},
	{"nest_dag", "dag", "Summarize groups or page through one group's traces after a trace ID. Access records are optional.", map[string]string{"group": "string", "since": "integer", "include_accesses": "boolean", "limit": "integer"}, 500},
	{"nest_usage", "usage", "Read provider usage and limits.", map[string]string{"provider": "string"}, 0},
	{"nest_events", "events", "List group events after an event sequence number.", map[string]string{"group": "string", "since": "integer", "limit": "integer"}, 200},
	{"nest_deliveries", "deliveries", "List deliveries by group and status.", map[string]string{"group": "string", "status": "string", "limit": "integer"}, 200},
}

func toolList() []object {
	var list []object
	for _, t := range tools {
		props := object{}
		for k, kind := range t.fields {
			field := object{"type": kind}
			switch k {
			case "limit":
				field["minimum"], field["maximum"], field["default"] = 1, t.maxLimit, 50
			case "since":
				field["minimum"] = 0
			case "include_retired", "include_accesses":
				field["default"] = false
			}
			props[k] = field
		}
		list = append(list, object{"name": t.name, "description": t.description, "annotations": object{"readOnlyHint": true},
			"inputSchema": object{"type": "object", "additionalProperties": false, "properties": props}})
	}
	return list
}

func (t tool) query(args object) (url.Values, bool) {
	q := url.Values{}
	if t.maxLimit > 0 {
		q.Set("limit", "50")
	}
	for key, val := range args {
		switch t.fields[key] {
		case "string":
			v, ok := val.(string)
			if !ok {
				return nil, false
			}
			q.Set(key, v)
		case "integer":
			v, ok := val.(float64)
			if !ok || v != math.Trunc(v) || v < 0 || v >= 1<<53 || key == "limit" && (v < 1 || v > float64(t.maxLimit)) {
				return nil, false
			}
			q.Set(key, strconv.Itoa(int(v)))
		case "boolean":
			v, ok := val.(bool)
			if !ok {
				return nil, false
			}
			q.Set(key, strconv.FormatBool(v))
		default:
			return nil, false
		}
	}
	return q, true
}

type message struct {
	ID     json.RawMessage
	Method string
	Params json.RawMessage
}

var daemonClient = &http.Client{Timeout: 30 * time.Second}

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
		var params struct {
			Name      string
			Arguments json.RawMessage
		}
		if json.Unmarshal(msg.Params, &params) != nil || params.Name == "" {
			return failure(-32602, "Invalid params")
		}
		args := object{}
		if params.Arguments != nil && (json.Unmarshal(params.Arguments, &args) != nil || args == nil) {
			return failure(-32602, "Invalid params")
		}
		for _, tool := range tools {
			if tool.name != params.Name {
				continue
			}
			query, ok := tool.query(args)
			if !ok {
				return failure(-32602, "Invalid params")
			}
			req, err := http.NewRequestWithContext(ctx, "GET", f.URL+"/api/"+tool.path+"?"+query.Encode(), nil)
			if err != nil {
				return failure(-32603, "Daemon unavailable")
			}
			token := f.Token
			if token == "" {
				token = os.Getenv("NEST_ADMIN_TOKEN")
			}
			if token == "" {
				token, err = credentials.Load(f.Home, "")
				if err != nil {
					return failure(-32603, "Daemon unavailable")
				}
			}
			req.Header.Set("Authorization", "Bearer "+token)
			res, err := daemonClient.Do(req)
			if err != nil {
				return failure(-32603, "Daemon unavailable")
			}
			defer res.Body.Close()
			data, err := io.ReadAll(res.Body)
			if err != nil {
				return failure(-32603, "Failed to read daemon response")
			}
			failed := res.StatusCode/100 != 2
			result := string(data)
			if !json.Valid(data) {
				failed = true
				result = fmt.Sprintf("HTTP %s: %.500s", res.Status, strings.Join(strings.Fields(result), " "))
			} else if !failed && tool.name == "nest_whoami" {
				var health object
				if json.Unmarshal(data, &health) != nil || health == nil {
					return failure(-32603, "Invalid health response")
				}
				health["kind"] = "admin"
				raw, _ := json.Marshal(health)
				result = string(raw)
			}
			reply["result"] = object{"isError": failed, "content": []object{{"type": "text", "text": result}}}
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

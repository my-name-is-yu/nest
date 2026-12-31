package core

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"

	"github.com/my-name-is-yu/nest/internal/credentials"
	"github.com/my-name-is-yu/nest/internal/dist"
	"github.com/my-name-is-yu/nest/internal/rex"
	"github.com/my-name-is-yu/nest/internal/workspace"
)

type server struct {
	*dispatcher
	admin string
}

func Open(home, base, public, bin, admin string, enabled bool) (http.Handler, func(), bool, error) {
	r, e := rex.New(home, base, public, bin, enabled)
	if e != nil {
		return nil, nil, false, e
	}
	s, e := OpenStore(home, os.Getenv("NEST_DB"))
	if e != nil {
		return nil, nil, false, e
	}
	d, e := start(s, r, home)
	if e != nil {
		s.Close()
		return nil, nil, false, e
	}
	return &server{d, admin}, func() { d.close(); s.Close() }, r.Available(), nil
}

func (h *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 96<<20)
	w.Header().Set("Cache-Control", "no-store")
	result, e := h.route(r)
	code := 200
	if e != nil {
		code = 400
		body := M{"error": e.Error()}
		if x, ok := e.(*apiError); ok {
			code = x.code
			for k, v := range x.details {
				body[k] = v
			}
		}
		if _, ok := e.(*http.MaxBytesError); ok {
			code = 413
		}
		result = body
	} else if r.Method == "POST" && slices.Contains([]string{"/api/spawn", "/api/sessions/spawn", "/api/sessions/register"}, r.URL.Path) {
		code = 201
	}
	switch data := result.(type) {
	case []byte:
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Write(data)
	case string:
		w.Header().Set("Content-Type", "text/plain")
		io.WriteString(w, data)
	default:
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		json.NewEncoder(w).Encode(result)
	}
}

func (h *server) route(r *http.Request) (any, error) {
	p, q := r.URL.Path, r.URL.Query()
	get, post := r.Method == "GET", r.Method == "POST"
	auth := r.Header.Get("Authorization")
	prefix, bearer, _ := strings.Cut(auth, " ")
	if !strings.EqualFold(prefix, "Bearer") {
		bearer = ""
	}
	admin := bearer != "" && equal(bearer, h.admin)
	actor := ""
	if bearer != "" && !admin {
		var e error
		actor, e = h.s.actor(bearer)
		if e != nil {
			return nil, e
		}
	}
	if actor == "" && get && p == "/api/health" {
		return M{"ok": true, "version": "4.0.0", "rex": h.r.Available()}, nil
	}
	if actor == "" && get && p == "/cli/bootstrap" {
		scheme := "http"
		if r.TLS != nil {
			scheme = "https"
		}
		return dist.Bootstrap(or(q.Get("url"), scheme+"://"+r.Host))
	}
	claim := post && p == "/api/auth/claim" && actor == ""
	if !claim && !admin && actor == "" {
		return nil, fail(401, "Authentication required")
	}
	if get && strings.HasPrefix(p, "/cli/nest/") {
		parts := strings.Split(strings.TrimPrefix(p, "/cli/nest/"), "/")
		if len(parts) != 2 {
			return nil, fail(404, "Unknown client")
		}
		b, e := dist.Client(strings.Join(parts, "-"))
		if e != nil {
			return nil, fail(404, "Unknown client")
		}
		return b, nil
	}
	b := M{}
	if post {
		raw, e := io.ReadAll(r.Body)
		if e != nil {
			return nil, e
		}
		if len(raw) > 0 && (json.Unmarshal(raw, &b) != nil || b == nil) {
			return nil, fail(400, "Expected object")
		}
	}
	if claim {
		id, tok, e := h.s.exchange(h.home, str(b["code"]), r.Header.Get("X-Nest-Env-Secret"))
		if e != nil {
			return nil, e
		}
		if r.Header.Get("Accept") == "text/plain" {
			return id + " " + tok + "\n", nil
		}
		return M{"session_id": id, "token": tok}, nil
	}
	id := str(b["session_id"])
	if actor != "" {
		if _, ok := b["session_id"]; ok && id != actor {
			return nil, fail(403, "Forbidden")
		}
		id = actor
	}
	if r.Method == "PUT" && strings.HasPrefix(p, "/api/cas/blob/") {
		hash := strings.TrimPrefix(p, "/api/cas/blob/")
		if !workspace.ValidDigest(hash) {
			return nil, fail(400, "Invalid sha256")
		}
		data, e := io.ReadAll(r.Body)
		if e != nil {
			return nil, e
		}
		return M{"ok": true}, h.s.put(id, hash, data)
	}
	if post && strings.HasPrefix(p, "/api/cas/") {
		return h.s.blobs(strings.TrimPrefix(p, "/api/cas/"), id, actor != "", b)
	}
	if post && strings.HasPrefix(p, "/api/workspace/") {
		op := strings.TrimPrefix(p, "/api/workspace/")
		if id == "" {
			return nil, fail(400, "session_id required")
		}
		if op == "fork" {
			for k := range b {
				if k != "source" && k != "session_id" {
					return nil, fail(400, "Fork accepts only a snapshot source")
				}
			}
			src := "self"
			if x, ok := b["source"]; ok {
				var valid bool
				src, valid = x.(string)
				if !valid {
					return nil, fail(400, "Fork accepts only a snapshot source")
				}
			}
			return h.fork(id, src)
		}
		if !slices.Contains([]string{"init", "emit", "log", "search", "pull", "tree", "diff"}, op) {
			return nil, fail(403, "Forbidden")
		}
		var result any
		e := h.do(func() error { var err error; result, err = h.s.workspace(op, id, b); return err })
		if op == "emit" && e == nil {
			h.schedule()
		}
		return result, e
	}
	if !admin {
		return nil, fail(403, "Forbidden")
	}
	return h.operator(r, b)
}

func (s *Store) put(id, hash string, data []byte) error {
	if !workspace.ValidDigest(hash) {
		return fail(400, "Invalid sha256")
	}
	if _, e := s.cas.PutBlob(data, hash); e != nil {
		return e
	}
	if id != "" {
		return s.grant(id, hash)
	}
	return nil
}

func decode(v, dst any) error {
	data, e := json.Marshal(v)
	if e != nil {
		return e
	}
	return json.Unmarshal(data, dst)
}
func (s *Store) blobs(op, id string, scoped bool, b M) (any, error) {
	if op == "put-blobs" {
		var blobs map[string][]byte
		if decode(b["blobs"], &blobs) != nil || blobs == nil {
			return nil, fail(400, "Expected blobs")
		}
		for hash, data := range blobs {
			if e := s.put(id, hash, data); e != nil {
				return nil, e
			}
		}
		return M{"ok": true}, nil
	}
	if op != "missing" && op != "fetch-blobs" {
		return nil, fail(403, "Forbidden")
	}
	var hashes []string
	if decode(b["sha256s"], &hashes) != nil || hashes == nil {
		return nil, fail(400, "Expected sha256s")
	}
	missing := []string{}
	for _, hash := range hashes {
		if !workspace.ValidDigest(hash) {
			return nil, fail(400, "Invalid sha256")
		}
		ok := false
		if scoped {
			var e error
			ok, e = s.allowed(id, hash)
			if e != nil {
				return nil, e
			}
		} else {
			ok = s.cas.Has(hash)
		}
		if !ok {
			if scoped && op == "fetch-blobs" {
				return nil, fail(403, "Blob not granted")
			}
			missing = append(missing, hash)
		}
	}
	if op == "missing" {
		return M{"missing": missing}, nil
	}
	blobs := map[string][]byte{}
	for _, hash := range hashes {
		v, e := s.cas.Read(hash)
		if e != nil {
			return nil, e
		}
		blobs[hash] = v
	}
	return M{"blobs": blobs}, nil
}

// A misspelled scope or dry-run option must never broaden a stop request.
func validateStop(r *http.Request, b M, allowDetach bool) error {
	if r.URL.RawQuery != "" {
		return fail(400, "Stop requests do not accept query parameters")
	}
	for k, v := range b {
		if _, ok := v.(string); ok && k == "reason" {
			continue
		}
		if _, ok := v.(bool); ok && k == "detach_only" && allowDetach {
			continue
		}
		return fail(400, "Invalid stop option: "+k)
	}
	return nil
}

func (h *server) operator(r *http.Request, b M) (any, error) {
	s := h.s
	path, q := r.URL.Path, r.URL.Query()
	ctx := r.Context()
	group := q.Get("group")
	if r.Method == "GET" {
		switch path {
		case "/api/doctor":
			checks := Diagnose(ctx, h.r, h.home, q.Get("host"), q.Get("env"), q.Get("harness"))
			return M{"checks": checks}, nil
		case "/api/groups":
			v, e := s.groups()
			return M{"groups": v}, e
		case "/api/sessions":
			a, e := s.sessions(group, q.Get("include_retired") == "1")
			if host := strings.ToLower(q.Get("host")); host != "" {
				a = slices.DeleteFunc(a, func(v Session) bool { return v.Host != host })
			}
			return M{"sessions": a}, e
		case "/api/dag":
			if group != "" {
				return s.dag(group)
			}
			gs, e := s.groups()
			if e != nil {
				return nil, e
			}
			out := []any{}
			for _, g := range gs {
				x, e := s.dag(g.ID)
				if e != nil {
					return nil, e
				}
				out = append(out, x)
			}
			return M{"groups": out}, nil
		case "/api/events":
			since, _ := strconv.Atoi(q.Get("since"))
			limit, _ := strconv.Atoi(or(q.Get("limit"), "100"))
			v, e := s.events(group, since, limit)
			return M{"events": v}, e
		case "/api/deliveries":
			v, e := s.deliveries(group, "", "", 0, 100)
			return M{"deliveries": v}, e
		case "/api/hosts":
			return M{"hosts": h.r.Hosts(ctx)}, nil
		case "/api/environments":
			return M{"environments": h.r.Environments()}, nil
		case "/api/harnesses":
			return M{"harnesses": h.r.Harnesses()}, nil
		case "/api/usage":
			return h.r.Usage(ctx, q.Get("provider")), nil
		}
	}
	if r.Method == "POST" {
		switch path {
		case "/api/stop-all":
			if err := validateStop(r, b, false); err != nil {
				return nil, err
			}
			return h.stopAll(str(b["reason"]))
		case "/api/spawn", "/api/sessions/spawn":
			return h.spawn(b, nil)
		case "/api/sessions/register":
			var m Session
			var tok string
			e := h.do(func() error {
				var e error
				m, tok, e = s.register(b)
				if e == nil && tok != "" {
					e = credentials.Save(h.home, m.ID, tok)
				}
				return e
			})
			out := M{"session": m, "created": true}
			if tok != "" {
				out["token"] = tok
			}
			if e == nil {
				h.schedule()
			}
			return out, e
		case "/api/admin/refresh-rex":
			return h.r.Refresh(ctx, str(b["host"]), b["importRex"] != false, str(b["groupId"])), nil
		}
	}
	key := strings.Split(path, "/")
	if len(key) >= 4 && len(key) <= 5 && key[1] == "api" {
		id := key[3]
		op := ""
		if len(key) == 5 {
			op = key[4]
		}
		n, _ := strconv.Atoi(id)
		if r.Method == "GET" {
			if key[2] == "groups" && op == "" {
				var g Group
				var limits groupLimits
				e := h.do(func() error {
					var err error
					g, err = s.group(id)
					if err == nil {
						limits, err = h.limits(g, nil)
					}
					return err
				})
				if x, ok := e.(*apiError); ok && x.code == 404 {
					return M{"group": nil}, nil
				}
				return M{"group": g, "limits": limits}, e
			}
			if key[2] == "traces" && op == "tree" {
				tr, e := s.trace(n)
				if e != nil {
					return nil, e
				}
				tree, e := s.cas.Tree(tr.TreeHash)
				return M{"tree": tree}, e
			}
		}
		if r.Method == "POST" {
			switch key[2] {
			case "groups":
				switch op {
				case "stop":
					if err := validateStop(r, b, true); err != nil {
						return nil, err
					}
					return h.stopGroup(id, str(b["reason"]), b["detach_only"] == true)
				case "", "seed", "resume":
					var g Group
					e := h.do(func() error {
						if h.stopping[id] {
							return fail(409, "Group stop in progress")
						}
						var e error
						g, e = s.changeGroup(id, op, b)
						return e
					})
					if op == "resume" && e == nil {
						h.schedule()
					}
					return M{"group": g}, e
				}
			case "sessions":
				switch op {
				case "update":
					var a Session
					e := h.do(func() error {
						prev, e := s.session(id)
						if e != nil {
							return e
						}
						if prev.State == "retired" {
							return fail(409, "Session is retired")
						}
						a, e = s.update(id, b, id)
						return e
					})
					if e == nil {
						h.schedule()
					}
					return M{"session": a}, e
				case "resume":
					return h.resume(id, str(b["prompt"]))
				case "confirm-stopped":
					if len(b) != 0 || r.URL.RawQuery != "" {
						return nil, fail(400, "Stop confirmation accepts no parameters")
					}
					return h.confirmStopped(id)
				case "retire":
					if err := validateStop(r, b, false); err != nil {
						return nil, err
					}
					return h.retire(id, str(b["reason"]))
				}
			case "deliveries":
				if n > 0 && (op == "approve" || op == "reject") {
					var out any
					e := h.do(func() error { var e error; out, e = s.review(n, op == "approve"); return e })
					if e == nil {
						h.schedule()
					}
					return out, e
				}
			}
		}
	}
	return nil, fail(404, "Not found")
}
func (s *Store) changeGroup(id, op string, b M) (Group, error) {
	switch op {
	case "resume":
		g, e := s.setGroup(id, M{"stopped": false})
		if e == nil {
			_, e = s.event("group.resumed", "system", id, M{"group_id": id})
		}
		return g, e
	case "seed":
		g, e := s.ensure(id)
		if e != nil {
			return g, e
		}
		if g.LastTraceID != 0 {
			return g, fail(409, "Cannot change baseline after first trace")
		}
		patch := M{}
		for input, output := range map[string]string{"input_tree": "input_tree_hash", "work_tree": "seed_work_tree_hash"} {
			if v := b[input]; v != nil {
				var entries []workspace.Entry
				if e = decode(v, &entries); e != nil {
					return g, fmt.Errorf("invalid tree: %w", e)
				}
				if patch[output], e = s.cas.PutTree(entries); e != nil {
					return g, e
				}
			}
		}
		return s.setGroup(id, patch)
	default:
		for _, key := range []string{"input_tree_hash", "seed_work_tree_hash"} {
			if _, ok := b[key]; ok {
				return Group{}, fail(400, "Use /seed to set group trees")
			}
		}
		return s.setGroup(id, b)
	}
}

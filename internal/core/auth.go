package core

import (
	"crypto/subtle"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/my-name-is-yu/nest/internal/credentials"
)

func equal(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(digest(a)), []byte(digest(b))) == 1
}
func (s *Store) issue(id, secret string) (code, expires string, err error) {
	code = "nest_claim_" + token(18)
	expires = time.Now().UTC().Add(15 * time.Minute).Format(timeLayout)
	var env any
	if secret != "" {
		env = digest(secret)
	}
	_, err = s.db.Exec("INSERT INTO session_claims(code_hash,session_id,env_secret_hash,expires_at,created_at) VALUES(?,?,?,?,?)", digest(code), id, env, expires, now())
	return
}
func (s *Store) exchange(home, code, secret string) (id, tok string, err error) {
	code = strings.TrimSpace(code)
	if code == "" {
		return "", "", fail(401, "Missing claim code")
	}
	err = s.tx(func(t *Store) error {
		var env, used *string
		var expires string
		h := digest(code)
		e := t.db.QueryRow("SELECT session_id,env_secret_hash,used_at,expires_at FROM session_claims WHERE code_hash=?", h).Scan(&id, &env, &used, &expires)
		if errors.Is(e, sql.ErrNoRows) {
			return fail(401, "Invalid claim code")
		}
		if e != nil {
			return e
		}
		if used != nil {
			return fail(401, "Claim code already used")
		}
		if expires <= now() {
			return fail(401, "Claim code expired")
		}
		if env != nil && !equal(*env, digest(strings.TrimSpace(secret))) {
			return fail(401, "Invalid or missing environment secret (X-Nest-Env-Secret)")
		}
		a, e := t.session(id)
		if e != nil || a.State == "retired" {
			return fail(401, "Target session is unavailable")
		}
		if _, e = t.db.Exec("UPDATE session_claims SET used_at=? WHERE code_hash=?", now(), h); e != nil {
			return e
		}
		tok = token(24)
		if _, e = t.db.Exec("UPDATE sessions SET auth_token_hash=?,updated_at=? WHERE id=?", digest(tok), now(), id); e != nil {
			return e
		}
		if _, e = t.event("session.claimed", id, a.GroupID, M{"session_id": id, "environment": a.Environment, "host": a.Host}); e != nil {
			return e
		}
		return credentials.Save(home, id, tok)
	})
	return
}

var errRetired = fail(409, "Session is retired")

func (s *Store) actor(bearer string) (string, error) {
	var id, state string
	err := s.db.QueryRow("SELECT id,state FROM sessions WHERE auth_token_hash=?", digest(bearer)).Scan(&id, &state)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fail(401, "Authentication required")
	}
	if state == "retired" {
		return "", errRetired
	}
	return id, err
}

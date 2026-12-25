import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import { resolve } from "node:path";
import { constantTimeHexEqual, generateToken, hashToken, shouldHoldDelivery } from "./auth.ts";
import type {
  BlockedKind,
  DeliveryRecord,
  DeliveryStatus,
  EventRecord,
  GroupRecord,
  HostStatus,
  LockRecord,
  PostRecord,
  SessionMode,
  SessionRecord,
  SessionState,
  SessionTransport,
  StopOutcomeKind,
  SubscriptionRecord,
  TopicRecord,
  TrustTier,
} from "./types.ts";

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const HANDLE_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const RESERVED_HANDLES = new Set(["all", "system", "admin", "monitor", "nest"]);
const ONE_SHOT_WAIT_EVENTS = new Set(["process.exited", "rex_block_exit"]);

export function validateHandle(id: string): string {
  const clean = id.trim().toLowerCase();
  if (!HANDLE_RE.test(clean) || RESERVED_HANDLES.has(clean)) {
    throw new HttpError(
      400,
      `Invalid handle "${id}". Must match [a-z0-9][a-z0-9._-]{0,47} and not be reserved.`,
    );
  }
  return clean;
}

export function extractMentions(body: string): string[] {
  const found = new Set<string>();
  const re = /(^|[^a-zA-Z0-9_.-])@([a-z0-9][a-z0-9._-]{0,47})/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const handle = m[2].toLowerCase();
    if (!RESERVED_HANDLES.has(handle)) {
      found.add(handle);
    }
  }
  return [...found];
}

function nowIso(): string {
  return new Date().toISOString();
}

type EventListener = (ev: EventRecord) => void;

export class NestStore {
  public db: Database;
  private listeners = new Set<EventListener>();

  constructor(dbPath: string) {
    this.db = new Database(dbPath, { create: true });
    if (dbPath !== ":memory:") {
      try { chmodSync(dbPath, 0o600); } catch {}
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
    this.initSchema();
  }

  close(): void {
    this.db.close();
  }

  onEvent(fn: EventListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notifyListeners(ev: EventRecord): void {
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // Isolate listener failures
      }
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY,
        max_sessions INTEGER NOT NULL DEFAULT 8,
        max_spawn_depth INTEGER NOT NULL DEFAULT 3,
        stopped INTEGER NOT NULL DEFAULT 0,
        monitor_session_id TEXT,
        monitor_enabled INTEGER NOT NULL DEFAULT 0,
        monitor_max_wakes INTEGER NOT NULL DEFAULT 3,
        monitor_wakes_without_work INTEGER NOT NULL DEFAULT 0,
        last_activity_seq INTEGER NOT NULL DEFAULT 0,
        last_monitor_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL REFERENCES groups(id),
        host TEXT NOT NULL DEFAULT 'local',
        environment TEXT NOT NULL DEFAULT 'local',
        harness TEXT NOT NULL,
        provider TEXT,
        mode TEXT NOT NULL,
        transport TEXT NOT NULL,
        native_id TEXT,
        resume_command_json TEXT,
        rex_session_id TEXT,
        rex_block_id TEXT,
        cwd TEXT NOT NULL DEFAULT '',
        model TEXT,
        description TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL DEFAULT 'idle',
        blocked_kind TEXT,
        state_reason TEXT,
        stop_outcome TEXT,
        trust_tier TEXT NOT NULL DEFAULT 'standard',
        created_by TEXT NOT NULL DEFAULT 'human',
        spawn_depth INTEGER NOT NULL DEFAULT 0,
        last_read_seq INTEGER NOT NULL DEFAULT 0,
        auth_token_hash TEXT,
        last_activity_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS host_states (
        name TEXT PRIMARY KEY,
        online INTEGER NOT NULL DEFAULT 1,
        last_seen_at TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_claims (
        code_hash TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        env_secret_hash TEXT,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_group ON sessions(group_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_native ON sessions(harness, native_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_rex_block ON sessions(rex_block_id);

      CREATE TABLE IF NOT EXISTS topics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        author TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic_id INTEGER NOT NULL REFERENCES topics(id),
        author TEXT NOT NULL,
        body TEXT NOT NULL,
        reply_to INTEGER REFERENCES posts(id),
        mentions_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_posts_topic ON posts(topic_id, id);

      CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts USING fts5(
        body,
        content='posts',
        content_rowid='id'
      );

      CREATE TRIGGER IF NOT EXISTS posts_ai AFTER INSERT ON posts BEGIN
        INSERT INTO posts_fts(rowid, body) VALUES (new.id, new.body);
      END;
      CREATE TRIGGER IF NOT EXISTS posts_ad AFTER DELETE ON posts BEGIN
        INSERT INTO posts_fts(posts_fts, rowid, body) VALUES('delete', old.id, old.body);
      END;
      CREATE TRIGGER IF NOT EXISTS posts_au AFTER UPDATE ON posts BEGIN
        INSERT INTO posts_fts(posts_fts, rowid, body) VALUES('delete', old.id, old.body);
        INSERT INTO posts_fts(rowid, body) VALUES (new.id, new.body);
      END;

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        source TEXT NOT NULL,
        group_id TEXT,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_events_group ON events(group_id, seq);

      CREATE TABLE IF NOT EXISTS deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_seq INTEGER NOT NULL REFERENCES events(seq),
        target_session TEXT NOT NULL REFERENCES sessions(id),
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        UNIQUE(event_seq, target_session)
      );

      CREATE INDEX IF NOT EXISTS idx_deliveries_status ON deliveries(status, target_session, id);

      CREATE TABLE IF NOT EXISTS subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        event_type TEXT NOT NULL,
        filter_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(session_id, event_type, filter_key)
      );

      CREATE INDEX IF NOT EXISTS idx_subs_lookup ON subscriptions(event_type, filter_key);

      CREATE TABLE IF NOT EXISTS locks (
        name TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        ttl_seconds INTEGER NOT NULL,
        acquired_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT ''
      );
    `);

    // Non-destructive column migrations for pre-existing Nest SQLite DBs
    const cols = new Set(
      (this.db.query(`PRAGMA table_info(sessions)`).all() as { name: string }[]).map((c) => c.name),
    );
    if (!cols.has("host")) this.db.exec(`ALTER TABLE sessions ADD COLUMN host TEXT NOT NULL DEFAULT 'local'`);
    if (!cols.has("environment")) this.db.exec(`ALTER TABLE sessions ADD COLUMN environment TEXT NOT NULL DEFAULT 'local'`);
    if (!cols.has("resume_command_json")) this.db.exec(`ALTER TABLE sessions ADD COLUMN resume_command_json TEXT`);
    if (!cols.has("stop_outcome")) this.db.exec(`ALTER TABLE sessions ADD COLUMN stop_outcome TEXT`);
    if (!cols.has("provider")) this.db.exec(`ALTER TABLE sessions ADD COLUMN provider TEXT`);
    if (!cols.has("blocked_kind")) this.db.exec(`ALTER TABLE sessions ADD COLUMN blocked_kind TEXT`);
    if (!cols.has("state_reason")) this.db.exec(`ALTER TABLE sessions ADD COLUMN state_reason TEXT`);
    if (!cols.has("last_activity_at")) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN last_activity_at TEXT NOT NULL DEFAULT ''`);
      this.db.exec(`UPDATE sessions SET last_activity_at = updated_at WHERE last_activity_at = ''`);
    }

    this.ensureGroup("default");
  }

  // ---- Host Connectivity State ----

  setHostState(
    name: string,
    online: boolean,
    error?: string | null,
  ): { changed: boolean; online: boolean; last_seen_at: string | null } {
    const key = name.trim().toLowerCase() || "local";
    const now = nowIso();
    let changed = false;
    let lastSeenAt: string | null = online ? now : null;
    const emitted: EventRecord[] = [];

    const tx = this.db.transaction(() => {
      const prev = this.db
        .query(`SELECT online, last_seen_at FROM host_states WHERE name = ?`)
        .get(key) as { online: number; last_seen_at: string | null } | null;

      const prevOnline = prev ? Boolean(prev.online) : true;
      lastSeenAt = online ? now : (prev?.last_seen_at ?? null);
      changed = prev !== null ? prevOnline !== online : !online;

      this.db
        .query(
          `INSERT INTO host_states (name, online, last_seen_at, last_error, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET
             online = excluded.online,
             last_seen_at = COALESCE(excluded.last_seen_at, host_states.last_seen_at),
             last_error = excluded.last_error,
             updated_at = excluded.updated_at`,
        )
        .run(key, online ? 1 : 0, lastSeenAt, online ? null : (error ?? null), now);

      if (changed) {
        const evType = online ? "host.online" : "host.offline";
        const ev = this.insertEventTx(evType, "system", null, {
          host: key,
          ...(error && !online ? { error } : {}),
        });
        emitted.push(ev);

        if (!online) {
          // Bump activity epoch on groups hosting sessions on this offline host so Monitor
          // can observe the connectivity loss once, WITHOUT altering any session's last observed state.
          const groups = this.db
            .query(`SELECT DISTINCT group_id FROM sessions WHERE host = ? AND state != 'retired'`)
            .all(key) as { group_id: string }[];
          for (const g of groups) {
            this.bumpGroupActivityTx(g.group_id, ev.seq, "system");
          }
        }
      }
    });
    tx();
    for (const ev of emitted) this.notifyListeners(ev);
    return { changed, online, last_seen_at: lastSeenAt };
  }

  getHostState(name: string): { online: boolean; last_seen_at: string | null; last_error: string | null } {
    const key = name.trim().toLowerCase() || "local";
    const row = this.db
      .query(`SELECT online, last_seen_at, last_error FROM host_states WHERE name = ?`)
      .get(key) as { online: number; last_seen_at: string | null; last_error: string | null } | null;
    if (!row) return { online: true, last_seen_at: null, last_error: null };
    return { online: Boolean(row.online), last_seen_at: row.last_seen_at, last_error: row.last_error };
  }

  // ---- Groups & Budget ----

  ensureGroup(groupId: string): GroupRecord {
    const clean = groupId.trim() || "default";
    const existing = this.getGroup(clean);
    if (existing) return existing;
    const now = nowIso();
    this.db
      .query(
        `INSERT OR IGNORE INTO groups (id, updated_at) VALUES (?, ?)`,
      )
      .run(clean, now);
    return this.getGroup(clean)!;
  }

  getGroup(groupId: string): GroupRecord | null {
    const row = this.db
      .query(`SELECT * FROM groups WHERE id = ?`)
      .get(groupId) as Record<string, unknown> | null;
    return row ? this.mapGroup(row) : null;
  }

  listGroups(): GroupRecord[] {
    const rows = this.db
      .query(`SELECT * FROM groups ORDER BY id ASC`)
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapGroup(r));
  }

  updateGroup(
    groupId: string,
    patch: Partial<{
      max_sessions: number;
      max_spawn_depth: number;
      stopped: boolean;
      monitor_session_id: string | null;
      monitor_enabled: boolean;
      monitor_max_wakes: number;
      reset_counters: boolean;
    }>,
  ): GroupRecord {
    this.ensureGroup(groupId);
    const cur = this.getGroup(groupId)!;
    const now = nowIso();
    const maxSessions = patch.max_sessions ?? cur.max_sessions;
    const maxDepth = patch.max_spawn_depth ?? cur.max_spawn_depth;
    const stopped = patch.stopped !== undefined ? (patch.stopped ? 1 : 0) : cur.stopped ? 1 : 0;
    const monSession =
      patch.monitor_session_id !== undefined ? patch.monitor_session_id : cur.monitor_session_id;
    const monEnabled =
      patch.monitor_enabled !== undefined
        ? patch.monitor_enabled
          ? 1
          : 0
        : cur.monitor_enabled
          ? 1
          : 0;
    const monMaxWakes = patch.monitor_max_wakes ?? cur.monitor_max_wakes;
    const wakesWithoutWork = patch.reset_counters || patch.stopped === false ? 0 : cur.monitor_wakes_without_work;

    this.db
      .query(
        `UPDATE groups SET
          max_sessions = ?, max_spawn_depth = ?, stopped = ?,
          monitor_session_id = ?, monitor_enabled = ?, monitor_max_wakes = ?,
          monitor_wakes_without_work = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        maxSessions,
        maxDepth,
        stopped,
        monSession,
        monEnabled,
        monMaxWakes,
        wakesWithoutWork,
        now,
        groupId,
      );
    return this.getGroup(groupId)!;
  }

  stopGroup(groupId: string, reason = "manual"): { group: GroupRecord; cancelled_deliveries: number } {
    this.ensureGroup(groupId);
    const now = nowIso();
    let cancelled = 0;
    let ev: EventRecord | null = null;
    const tx = this.db.transaction(() => {
      this.db
        .query(`UPDATE groups SET stopped = 1, updated_at = ? WHERE id = ?`)
        .run(now, groupId);
      const res = this.db
        .query(
          `UPDATE deliveries SET status = 'cancelled', last_error = ?
           WHERE status IN ('pending', 'held')
             AND target_session IN (SELECT id FROM sessions WHERE group_id = ?)`,
        )
        .run(`group stopped: ${reason}`, groupId);
      cancelled = res.changes;
      ev = this.insertEventTx("group.stopped", "system", groupId, { group_id: groupId, reason });
    });
    tx();
    if (ev) this.notifyListeners(ev);
    return { group: this.getGroup(groupId)!, cancelled_deliveries: cancelled };
  }

  resumeGroup(groupId: string, resetCounters = false): GroupRecord {
    const g = this.updateGroup(groupId, { stopped: false, reset_counters: resetCounters });
    const ev = this.emitRawEvent("group.resumed", "system", groupId, { group_id: groupId });
    this.notifyListeners(ev);
    return g;
  }

  private mapGroup(r: Record<string, unknown>): GroupRecord {
    return {
      id: String(r.id),
      max_sessions: Number(r.max_sessions),
      max_spawn_depth: Number(r.max_spawn_depth),
      stopped: Boolean(r.stopped),
      monitor_session_id: r.monitor_session_id ? String(r.monitor_session_id) : null,
      monitor_enabled: Boolean(r.monitor_enabled),
      monitor_max_wakes: Number(r.monitor_max_wakes),
      monitor_wakes_without_work: Number(r.monitor_wakes_without_work),
      last_activity_seq: Number(r.last_activity_seq),
      last_monitor_seq: Number(r.last_monitor_seq),
      updated_at: String(r.updated_at),
    };
  }

  // ---- Sessions ----

  registerSession(input: {
    id: string;
    group_id?: string;
    host?: string;
    environment?: string;
    harness: string;
    provider?: string | null;
    mode: SessionMode;
    transport: SessionTransport;
    native_id?: string | null;
    resume_command?: string[] | null;
    rex_session_id?: string | null;
    rex_block_id?: string | null;
    cwd?: string;
    model?: string | null;
    description?: string;
    state?: SessionState;
    blocked_kind?: BlockedKind | null;
    state_reason?: string | null;
    trust_tier?: TrustTier;
    created_by?: string;
    spawn_depth?: number;
    issue_token?: boolean;
    create_only?: boolean;
  }): { session: SessionRecord; token?: string; created: boolean } {
    const id = validateHandle(input.id);
    if (input.trust_tier !== undefined && !["human", "standard", "untrusted"].includes(input.trust_tier)) {
      throw new HttpError(400, "Invalid trust tier");
    }
    const groupId = (input.group_id || "default").trim();
    const host = (input.host || "local").trim().toLowerCase() || "local";
    const environment = (input.environment || "local").trim() || "local";
    const now = nowIso();
    let token: string | undefined;
    let created = false;
    let ev: EventRecord | null = null;

    const tx = this.db.transaction(() => {
      this.ensureGroup(groupId);
      const existing = this.getSession(id);
      if (existing) {
        if (input.create_only) throw new HttpError(409, `Session "${id}" already exists`);
        this.db
          .query(
            `UPDATE sessions SET
              group_id = COALESCE(?, group_id),
              host = COALESCE(?, host),
              environment = COALESCE(?, environment),
              harness = COALESCE(?, harness),
              provider = COALESCE(?, provider),
              mode = COALESCE(?, mode),
              transport = COALESCE(?, transport),
              native_id = COALESCE(?, native_id),
              resume_command_json = COALESCE(?, resume_command_json),
              rex_session_id = COALESCE(?, rex_session_id),
              rex_block_id = COALESCE(?, rex_block_id),
              cwd = CASE WHEN ? != '' THEN ? ELSE cwd END,
              model = COALESCE(?, model),
              description = CASE WHEN ? != '' THEN ? ELSE description END,
              state = COALESCE(?, state),
              blocked_kind = COALESCE(?, blocked_kind),
              state_reason = COALESCE(?, state_reason),
              trust_tier = COALESCE(?, trust_tier),
              last_activity_at = ?,
              updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.group_id ?? null,
            input.host ? host : null,
            input.environment ? environment : null,
            input.harness ?? null,
            input.provider ?? null,
            input.mode ?? null,
            input.transport ?? null,
            input.native_id ?? null,
            input.resume_command ? JSON.stringify(input.resume_command) : null,
            input.rex_session_id ?? null,
            input.rex_block_id ?? null,
            input.cwd ?? "",
            input.cwd ?? "",
            input.model ?? null,
            input.description ?? "",
            input.description ?? "",
            input.state ?? null,
            input.blocked_kind ?? null,
            input.state_reason ?? null,
            input.trust_tier ?? null,
            now,
            now,
            id,
          );
        if (input.issue_token) {
          token = generateToken();
          this.db
            .query(`UPDATE sessions SET auth_token_hash = ?, updated_at = ? WHERE id = ?`)
            .run(hashToken(token), now, id);
        }
      } else {
        created = true;
        token = input.issue_token !== false ? generateToken() : undefined;
        const tokenHash = token ? hashToken(token) : null;
        this.db
          .query(
            `INSERT INTO sessions (
              id, group_id, host, environment, harness, provider, mode, transport, native_id, resume_command_json,
              rex_session_id, rex_block_id, cwd, model, description,
              state, blocked_kind, state_reason, trust_tier, created_by, spawn_depth, auth_token_hash,
              last_activity_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            groupId,
            host,
            environment,
            input.harness,
            input.provider ?? null,
            input.mode,
            input.transport,
            input.native_id ?? null,
            input.resume_command ? JSON.stringify(input.resume_command) : null,
            input.rex_session_id ?? null,
            input.rex_block_id ?? null,
            input.cwd ?? "",
            input.model ?? null,
            input.description ?? "",
            input.state ?? "idle",
            input.blocked_kind ?? null,
            input.state_reason ?? null,
            input.trust_tier ?? "standard",
            input.created_by ?? "human",
            input.spawn_depth ?? 0,
            tokenHash,
            now,
            now,
            now,
          );
        ev = this.insertEventTx("session.registered", input.created_by ?? id, groupId, {
          session_id: id,
          host,
          environment,
          harness: input.harness,
          provider: input.provider ?? null,
          mode: input.mode,
          transport: input.transport,
          cwd: input.cwd ?? "",
        });
        this.bumpGroupActivityTx(groupId, ev.seq, id);
      }
    });
    tx();
    if (ev) this.notifyListeners(ev);
    return { session: this.getSession(id)!, token, created };
  }

  getSession(id: string): SessionRecord | null {
    const row = this.db
      .query(`SELECT * FROM sessions WHERE id = ?`)
      .get(id) as Record<string, unknown> | null;
    return row ? this.mapSession(row) : null;
  }

  getSessionByToken(token: string): SessionRecord | null {
    const h = hashToken(token);
    const row = this.db
      .query(`SELECT * FROM sessions WHERE auth_token_hash = ?`)
      .get(h) as Record<string, unknown> | null;
    return row ? this.mapSession(row) : null;
  }

  /**
   * Create a short-lived, single-use claim code bound strictly to one session (for Cloud/remote containers
   * that do not inherit local CLI env vars and must establish per-session identity without sharing admin tokens).
   */
  createSessionClaim(
    sessionId: string,
    opts?: { ttlSeconds?: number; envSecret?: string | null },
  ): { code: string; expires_at: string } {
    const sess = this.getSession(sessionId);
    if (!sess) throw new HttpError(404, `Session "${sessionId}" not found`);
    const code = `nest_claim_${randomBytes(18).toString("hex")}`;
    const codeHash = hashToken(code);
    const envSecretHash = opts?.envSecret ? hashToken(opts.envSecret) : null;
    const ttl = Math.max(30, Math.min(opts?.ttlSeconds ?? 900, 86400));
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
    this.db
      .query(
        `INSERT INTO session_claims (code_hash, session_id, env_secret_hash, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?, NULL, ?)`,
      )
      .run(codeHash, sessionId, envSecretHash, expiresAt, createdAt);
    return { code, expires_at: expiresAt };
  }

  /** Check whether a claim code is currently unused and unexpired (without consuming it, e.g. for CLI bundle download). */
  isValidUnusedClaim(rawCode: string): { session_id: string } | null {
    if (!rawCode || !rawCode.startsWith("nest_claim_")) return null;
    const h = hashToken(rawCode);
    const row = this.db
      .query(`SELECT session_id, expires_at, used_at FROM session_claims WHERE code_hash = ?`)
      .get(h) as { session_id: string; expires_at: string; used_at: string | null } | null;
    if (!row || row.used_at !== null) return null;
    if (Date.parse(row.expires_at) <= Date.now()) return null;
    return { session_id: row.session_id };
  }

  /**
   * Atomically consume a single-use claim code and mint a fresh per-session scoped Bearer token.
   * Rejects expired, replayed, or env-secret-mismatched requests with HTTP 401.
   */
  exchangeSessionClaim(
    rawCode: string,
    envSecret?: string | null,
  ): { session: SessionRecord; token: string } {
    const code = (rawCode || "").trim();
    if (!code) throw new HttpError(401, "Missing claim code");
    const h = hashToken(code);
    let mintedToken = "";
    let claimedSessionId = "";

    const runTx = this.db.transaction(() => {
      const row = this.db
        .query(
          `SELECT code_hash, session_id, env_secret_hash, expires_at, used_at
           FROM session_claims WHERE code_hash = ?`,
        )
        .get(h) as {
        code_hash: string;
        session_id: string;
        env_secret_hash: string | null;
        expires_at: string;
        used_at: string | null;
      } | null;

      if (!row) throw new HttpError(401, "Invalid claim code");
      if (row.used_at !== null) throw new HttpError(401, "Claim code already used");
      if (Date.parse(row.expires_at) <= Date.now()) throw new HttpError(401, "Claim code expired");
      if (row.env_secret_hash) {
        const provided = (envSecret || "").trim();
        if (!provided || !constantTimeHexEqual(hashToken(provided), row.env_secret_hash)) {
          throw new HttpError(401, "Invalid or missing environment secret (X-Nest-Env-Secret)");
        }
      }

      const sess = this.getSession(row.session_id);
      if (!sess || sess.state === "retired") {
        throw new HttpError(401, "Target session is unavailable");
      }

      const now = nowIso();
      this.db.query(`UPDATE session_claims SET used_at = ? WHERE code_hash = ?`).run(now, h);
      mintedToken = generateToken();
      const tokenHash = hashToken(mintedToken);
      this.db
        .query(`UPDATE sessions SET auth_token_hash = ?, updated_at = ? WHERE id = ?`)
        .run(tokenHash, now, sess.id);
      this.insertEventTx("session.claimed", sess.id, sess.group_id, {
        session_id: sess.id,
        environment: sess.environment,
        host: sess.host,
      });
      claimedSessionId = sess.id;
    });
    runTx();

    return { session: this.getSession(claimedSessionId)!, token: mintedToken };
  }

  getSessionByNativeId(harness: string, nativeId: string): SessionRecord | null {
    const row = this.db
      .query(`SELECT * FROM sessions WHERE harness = ? AND native_id = ?`)
      .get(harness, nativeId) as Record<string, unknown> | null;
    return row ? this.mapSession(row) : null;
  }

  getSessionByRexBlock(rexBlockId: string, host?: string): SessionRecord | null {
    const row = (
      host
        ? this.db
            .query(`SELECT * FROM sessions WHERE rex_block_id = ? AND host = ?`)
            .get(rexBlockId, host.trim().toLowerCase())
        : this.db.query(`SELECT * FROM sessions WHERE rex_block_id = ?`).get(rexBlockId)
    ) as Record<string, unknown> | null;
    return row ? this.mapSession(row) : null;
  }

  listSessions(opts?: { group_id?: string; host?: string; include_retired?: boolean }): SessionRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts?.group_id) {
      clauses.push("group_id = ?");
      params.push(opts.group_id);
    }
    if (opts?.host) {
      clauses.push("host = ?");
      params.push(opts.host.trim().toLowerCase());
    }
    if (!opts?.include_retired) {
      clauses.push("state != 'retired'");
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(`SELECT * FROM sessions ${where} ORDER BY updated_at DESC, id ASC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapSession(r));
  }

  /**
   * Check whether other non-retired sessions of the same harness on the same host share `cwd`.
   * Intentionally NOT partitioned by `environment` so two different environments sharing a `cwd`
   * can never bypass the `--last` collision guard.
   */
  listPeersInSameCwd(
    sessionId: string,
    harness: string,
    cwd: string,
    host = "local",
  ): SessionRecord[] {
    const target = cwd ? resolve(cwd) : "";
    if (!target) return [];
    const rows = this.db
      .query(
        `SELECT * FROM sessions WHERE id != ? AND harness = ? AND host = ? AND state != 'retired'`,
      )
      .all(sessionId, harness, host.trim().toLowerCase()) as Record<string, unknown>[];
    return rows
      .map((r) => this.mapSession(r))
      .filter((s) => s.cwd && resolve(s.cwd) === target);
  }

  updateSession(
    id: string,
    patch: Partial<{
      description: string;
      state: SessionState;
      provider: string | null;
      blocked_kind: BlockedKind | null;
      state_reason: string | null;
      stop_outcome: StopOutcomeKind | null;
      native_id: string | null;
      resume_command: string[] | null;
      rex_session_id: string | null;
      rex_block_id: string | null;
      cwd: string;
      model: string | null;
      group_id: string;
      transport: SessionTransport;
      mode: SessionMode;
      touch_activity: boolean;
    }>,
    source = id,
  ): SessionRecord {
    const cur = this.getSession(id);
    if (!cur) throw new HttpError(404, `Session "${id}" not found`);
    const now = nowIso();
    let ev: EventRecord | null = null;
    const tx = this.db.transaction(() => {
      if (patch.group_id) this.ensureGroup(patch.group_id);
      const nextState = patch.state ?? cur.state;
      const nextGroup = patch.group_id ?? cur.group_id;
      const nextResumeCmd =
        patch.resume_command !== undefined ? patch.resume_command : cur.resume_command;
      const nextProvider = patch.provider !== undefined ? patch.provider : cur.provider;

      // Auto-clear blocked_kind / state_reason / stop_outcome when returning to active work/idle
      let nextBlockedKind: BlockedKind | null =
        patch.blocked_kind !== undefined ? patch.blocked_kind : cur.blocked_kind;
      let nextStateReason: string | null =
        patch.state_reason !== undefined ? patch.state_reason : cur.state_reason;
      let nextStopOutcome: StopOutcomeKind | null =
        patch.stop_outcome !== undefined ? patch.stop_outcome : cur.stop_outcome;
      if (patch.state && patch.state !== "blocked" && patch.blocked_kind === undefined) {
        nextBlockedKind = null;
      }
      if (patch.state === "working") {
        if (patch.state_reason === undefined) nextStateReason = null;
        if (patch.stop_outcome === undefined) nextStopOutcome = null;
      }
      if (patch.state === "idle") {
        if (cur.state === "working" && patch.state_reason === undefined) nextStateReason = null;
        if (patch.stop_outcome === undefined) nextStopOutcome = null;
      }

      const activityMoved =
        patch.touch_activity === true ||
        (patch.state !== undefined && patch.state !== cur.state) ||
        (patch.description !== undefined && patch.description !== cur.description);
      const nextLastActivityAt = activityMoved ? now : cur.last_activity_at || now;

      this.db
        .query(
          `UPDATE sessions SET
            description = ?, state = ?, provider = ?, blocked_kind = ?, state_reason = ?,
            stop_outcome = ?, native_id = ?, resume_command_json = ?, rex_session_id = ?,
            rex_block_id = ?, cwd = ?, model = ?, group_id = ?,
            transport = ?, mode = ?, last_activity_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          patch.description !== undefined ? patch.description : cur.description,
          nextState,
          nextProvider,
          nextBlockedKind,
          nextStateReason,
          nextStopOutcome,
          patch.native_id !== undefined ? patch.native_id : cur.native_id,
          nextResumeCmd ? JSON.stringify(nextResumeCmd) : null,
          patch.rex_session_id !== undefined ? patch.rex_session_id : cur.rex_session_id,
          patch.rex_block_id !== undefined ? patch.rex_block_id : cur.rex_block_id,
          patch.cwd !== undefined ? patch.cwd : cur.cwd,
          patch.model !== undefined ? patch.model : cur.model,
          nextGroup,
          patch.transport !== undefined ? patch.transport : cur.transport,
          patch.mode !== undefined ? patch.mode : cur.mode,
          nextLastActivityAt,
          now,
          id,
        );
      if (
        (patch.state && patch.state !== cur.state) ||
        (nextState === "blocked" && nextBlockedKind !== cur.blocked_kind)
      ) {
        ev = this.insertEventTx("session.state_changed", source, nextGroup, {
          session_id: id,
          from: cur.state,
          to: nextState,
          ...(nextBlockedKind ? { blocked_kind: nextBlockedKind } : {}),
          ...(nextStateReason ? { reason: nextStateReason } : {}),
        });
        const isHumanWait =
          nextState === "blocked" &&
          (nextBlockedKind === "permission" || nextBlockedKind === "question" || nextBlockedKind === "auth");
        const isNonHumanStall = nextState === "blocked" && !isHumanWait;
        const isUnexpectedStop = nextState === "stopped" && source === "rex_exit";
        // Bump group activity epoch on real work OR newly observed non-human stalls/crashes
        // (Monitor's own activity is automatically filtered inside bumpGroupActivityTx)
        if (nextState === "working" || isNonHumanStall || isUnexpectedStop) {
          this.bumpGroupActivityTx(nextGroup, ev.seq, id);
        }
      }
    });
    tx();
    if (ev) this.notifyListeners(ev);
    return this.getSession(id)!;
  }

  checkCanSpawn(groupId: string, parentDepth: number): { allowed: boolean; reason?: string } {
    const g = this.ensureGroup(groupId);
    if (g.stopped) return { allowed: false, reason: `Group "${groupId}" is stopped` };
    const nextDepth = parentDepth + 1;
    if (nextDepth > g.max_spawn_depth) {
      return {
        allowed: false,
        reason: `Spawn depth ${nextDepth} exceeds group "${groupId}" max_spawn_depth (${g.max_spawn_depth})`,
      };
    }
    return this.checkCapacity(groupId);
  }

  /** A live worker already owns its slot. Only a released slot needs readmission. */
  checkCapacity(groupId: string, resuming?: SessionRecord): { allowed: boolean; reason?: string } {
    if (resuming && (resuming.state !== "stopped" || resuming.transport === "none")) return { allowed: true };
    const g = this.ensureGroup(groupId);
    const countRow = this.db.query(
      `SELECT COUNT(*) AS c FROM sessions
       WHERE group_id = ? AND id != ? AND transport = 'rex' AND mode != 'passive'
         AND state != 'retired'
         AND (state != 'stopped' OR COALESCE(stop_outcome, 'stopped') != 'stopped')`,
    ).get(groupId, resuming?.id ?? "") as { c: number };
    if (countRow.c >= g.max_sessions) {
      return {
        allowed: false,
        reason: `Active sessions (${countRow.c}) reached group "${groupId}" max_sessions (${g.max_sessions})`,
      };
    }
    return { allowed: true };
  }

  private mapSession(r: Record<string, unknown>): SessionRecord {
    const host = String(r.host || "local");
    const hostOnline = this.getHostState(host).online;
    return {
      id: String(r.id),
      group_id: String(r.group_id),
      host,
      host_status: (hostOnline ? "online" : "offline") as HostStatus,
      environment: String(r.environment || "local"),
      harness: String(r.harness),
      provider: r.provider ? String(r.provider) : null,
      mode: r.mode as SessionMode,
      transport: r.transport as SessionTransport,
      native_id: r.native_id ? String(r.native_id) : null,
      resume_command: r.resume_command_json ? (JSON.parse(String(r.resume_command_json)) as string[]) : null,
      rex_session_id: r.rex_session_id ? String(r.rex_session_id) : null,
      rex_block_id: r.rex_block_id ? String(r.rex_block_id) : null,
      cwd: String(r.cwd ?? ""),
      model: r.model ? String(r.model) : null,
      description: String(r.description ?? ""),
      state: r.state as SessionState,
      blocked_kind: r.blocked_kind ? (String(r.blocked_kind) as BlockedKind) : null,
      state_reason: r.state_reason ? String(r.state_reason) : null,
      stop_outcome: r.stop_outcome ? (String(r.stop_outcome) as StopOutcomeKind) : null,
      trust_tier: r.trust_tier as TrustTier,
      created_by: String(r.created_by ?? "human"),
      spawn_depth: Number(r.spawn_depth ?? 0),
      last_read_seq: Number(r.last_read_seq ?? 0),
      last_activity_at: String(r.last_activity_at || r.updated_at),
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    };
  }

  // ---- Board (Topics & Posts) ----

  createPost(input: {
    author: string;
    author_trust_tier: TrustTier;
    body: string;
    topic_id?: number;
    title?: string;
    reply_to?: number | null;
  }): {
    post: PostRecord;
    topic: TopicRecord;
    delivered_to: string[];
    held_for: string[];
    warnings: string[];
  } {
    const body = input.body.trim();
    if (!body) throw new HttpError(400, "Post body must not be empty");
    if (Buffer.byteLength(body, "utf8") > 128 * 1024) {
      throw new HttpError(413, "Post body exceeds 128 KiB limit");
    }

    const now = nowIso();
    const rawMentions = extractMentions(body);
    const warnings: string[] = [];
    const deliveredTo: string[] = [];
    const heldFor: string[] = [];
    const emitted: EventRecord[] = [];
    let topicId = input.topic_id;
    let postId = 0;

    const tx = this.db.transaction(() => {
      if (topicId !== undefined) {
        const t = this.db.query(`SELECT id FROM topics WHERE id = ?`).get(topicId);
        if (!t) throw new HttpError(404, `Topic #${topicId} not found`);
        this.db.query(`UPDATE topics SET updated_at = ? WHERE id = ?`).run(now, topicId);
      } else {
        const title = (input.title?.trim() || body.split("\n")[0].slice(0, 80)).trim();
        const res = this.db
          .query(`INSERT INTO topics (title, author, created_at, updated_at) VALUES (?, ?, ?, ?)`)
          .run(title, input.author, now, now);
        topicId = Number(res.lastInsertRowid);
      }

      if (input.reply_to) {
        const rp = this.db
          .query(`SELECT id, topic_id FROM posts WHERE id = ?`)
          .get(input.reply_to) as { id: number; topic_id: number } | null;
        if (!rp || rp.topic_id !== topicId) {
          throw new HttpError(400, `reply_to post #${input.reply_to} not found in topic #${topicId}`);
        }
      }

      const resolvedMentions: string[] = [];
      for (const handle of rawMentions) {
        const target = this.getSession(handle);
        if (!target) {
          warnings.push(`Unknown @${handle} (not registered)`);
          continue;
        }
        if (target.state === "retired") {
          warnings.push(`@${handle} is retired`);
          continue;
        }
        resolvedMentions.push(handle);
      }

      const pres = this.db
        .query(
          `INSERT INTO posts (topic_id, author, body, reply_to, mentions_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          topicId,
          input.author,
          body,
          input.reply_to ?? null,
          JSON.stringify(resolvedMentions),
          now,
        );
      postId = Number(pres.lastInsertRowid);

      const authorSession = this.getSession(input.author);
      const authorGroup = authorSession?.group_id ?? null;

      const postEv = this.insertEventTx("post.created", input.author, authorGroup, {
        post_id: postId,
        topic_id: topicId,
        author: input.author,
        mentions: resolvedMentions,
      });
      emitted.push(postEv);
      if (authorSession) {
        this.db.query(`UPDATE sessions SET last_activity_at = ?, updated_at = ? WHERE id = ?`).run(now, now, authorSession.id);
      }
      if (authorGroup) {
        this.bumpGroupActivityTx(authorGroup, postEv.seq, input.author);
      }

      // Queue targeted mention deliveries
      const notifiedTargets = new Set<string>();
      for (const handle of resolvedMentions) {
        if (handle === input.author) continue;
        const target = this.getSession(handle)!;
        notifiedTargets.add(handle);
        const mEv = this.insertEventTx("mention", input.author, target.group_id, {
          post_id: postId,
          topic_id: topicId,
          from: input.author,
          to: handle,
          preview: body.replace(/\s+/g, " ").slice(0, 140),
        });
        emitted.push(mEv);
        this.bumpGroupActivityTx(target.group_id, mEv.seq, input.author);

        if (target.transport === "none") {
          warnings.push(`@${handle} is passive (no automatic wakeup; can read via nest read)`);
          continue;
        }
        const status: DeliveryStatus = shouldHoldDelivery(
          input.author_trust_tier,
          target.trust_tier,
        )
          ? "held"
          : "pending";
        this.insertDeliveryTx(mEv.seq, handle, status);
        if (status === "held") heldFor.push(handle);
        else deliveredTo.push(handle);
      }

      // Queue explicit topic.updated subscribers (opt-in only!)
      const subs = this.db
        .query(
          `SELECT session_id FROM subscriptions WHERE event_type = 'topic.updated' AND filter_key = ?`,
        )
        .all(String(topicId)) as { session_id: string }[];
      for (const sub of subs) {
        const handle = sub.session_id;
        if (handle === input.author || notifiedTargets.has(handle)) continue;
        const target = this.getSession(handle);
        if (!target || target.state === "retired" || target.transport === "none") continue;
        const tEv = this.insertEventTx("topic.updated", input.author, target.group_id, {
          post_id: postId,
          topic_id: topicId,
          from: input.author,
          preview: body.replace(/\s+/g, " ").slice(0, 140),
        });
        emitted.push(tEv);
        this.bumpGroupActivityTx(target.group_id, tEv.seq, input.author);
        const status: DeliveryStatus = shouldHoldDelivery(
          input.author_trust_tier,
          target.trust_tier,
        )
          ? "held"
          : "pending";
        this.insertDeliveryTx(tEv.seq, handle, status);
        if (status === "held") heldFor.push(handle);
        else deliveredTo.push(handle);
      }
    });

    tx();
    for (const ev of emitted) this.notifyListeners(ev);

    const post = this.getPost(postId)!;
    const topic = this.getTopic(topicId!)!;
    return { post, topic, delivered_to: deliveredTo, held_for: heldFor, warnings };
  }

  getTopic(id: number): TopicRecord | null {
    const r = this.db
      .query(
        `SELECT t.*,
          (SELECT COUNT(*) FROM posts p WHERE p.topic_id = t.id) AS post_count,
          (SELECT substr(p.body, 1, 140) FROM posts p WHERE p.topic_id = t.id ORDER BY p.id DESC LIMIT 1) AS latest_excerpt
         FROM topics t WHERE t.id = ?`,
      )
      .get(id) as Record<string, unknown> | null;
    return r ? this.mapTopic(r) : null;
  }

  listTopics(limit = 30): TopicRecord[] {
    const rows = this.db
      .query(
        `SELECT t.*,
          (SELECT COUNT(*) FROM posts p WHERE p.topic_id = t.id) AS post_count,
          (SELECT substr(p.body, 1, 140) FROM posts p WHERE p.topic_id = t.id ORDER BY p.id DESC LIMIT 1) AS latest_excerpt
         FROM topics t
         ORDER BY t.updated_at DESC, t.id DESC
         LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapTopic(r));
  }

  getPost(id: number): PostRecord | null {
    const r = this.db
      .query(
        `SELECT p.*, t.title AS topic_title FROM posts p JOIN topics t ON t.id = p.topic_id WHERE p.id = ?`,
      )
      .get(id) as Record<string, unknown> | null;
    return r ? this.mapPost(r) : null;
  }

  readPosts(opts: {
    topic_id?: number;
    since_id?: number;
    unread_for?: string;
    limit?: number;
    max_bytes?: number;
  }): { posts: PostRecord[]; has_more: boolean; cursor: number; truncated_by_bytes: boolean } {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const maxBytes = Math.min(Math.max(opts.max_bytes ?? 16384, 512), 256 * 1024);

    let sinceId = opts.since_id ?? 0;
    let readerSession: SessionRecord | null = null;
    if (opts.unread_for) {
      readerSession = this.getSession(opts.unread_for);
      if (readerSession && opts.since_id === undefined) {
        sinceId = readerSession.last_read_seq;
      }
    }

    const clauses = ["p.id > ?"];
    const params: number[] = [sinceId];
    if (opts.topic_id !== undefined) {
      clauses.push("p.topic_id = ?");
      params.push(opts.topic_id);
    }

    const rows = this.db
      .query(
        `SELECT p.*, t.title AS topic_title
         FROM posts p JOIN topics t ON t.id = p.topic_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY p.id ASC
         LIMIT ?`,
      )
      .all(...params, limit + 1) as Record<string, unknown>[];

    const hasMoreByLimit = rows.length > limit;
    const candidates = hasMoreByLimit ? rows.slice(0, limit) : rows;

    const selected: PostRecord[] = [];
    let bytes = 0;
    let truncatedByBytes = false;
    for (const row of candidates) {
      const post = this.mapPost(row);
      const size = Buffer.byteLength(JSON.stringify(post), "utf8");
      if (selected.length > 0 && bytes + size > maxBytes) {
        truncatedByBytes = true;
        break;
      }
      selected.push(post);
      bytes += size;
    }

    const lastId = selected.length > 0 ? selected[selected.length - 1].id : sinceId;
    if (readerSession && lastId > readerSession.last_read_seq && opts.topic_id === undefined) {
      // Advance read cursor ONLY up to last actually-delivered post (never skip unread!)
      this.db
        .query(`UPDATE sessions SET last_read_seq = ?, updated_at = ? WHERE id = ?`)
        .run(lastId, nowIso(), readerSession.id);
    }

    return {
      posts: selected,
      has_more: hasMoreByLimit || truncatedByBytes,
      cursor: lastId,
      truncated_by_bytes: truncatedByBytes,
    };
  }

  searchPosts(query: string, limit = 30): PostRecord[] {
    const clean = query.trim();
    if (!clean) return [];
    // Try FTS5 match first; fall back to LIKE substring if query contains FTS syntax chars
    try {
      const escaped = `"${clean.replace(/"/g, '""')}"`;
      const rows = this.db
        .query(
          `SELECT p.*, t.title AS topic_title
           FROM posts_fts f
           JOIN posts p ON p.id = f.rowid
           JOIN topics t ON t.id = p.topic_id
           WHERE posts_fts MATCH ?
           ORDER BY p.id DESC
           LIMIT ?`,
        )
        .all(escaped, limit) as Record<string, unknown>[];
      if (rows.length > 0) return rows.map((r) => this.mapPost(r));
    } catch {
      // fall through to LIKE
    }
    const rows = this.db
      .query(
        `SELECT p.*, t.title AS topic_title
         FROM posts p JOIN topics t ON t.id = p.topic_id
         WHERE lower(p.body) LIKE lower(?) OR lower(t.title) LIKE lower(?)
         ORDER BY p.id DESC
         LIMIT ?`,
      )
      .all(`%${clean}%`, `%${clean}%`, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapPost(r));
  }

  private mapTopic(r: Record<string, unknown>): TopicRecord {
    return {
      id: Number(r.id),
      title: String(r.title),
      author: String(r.author),
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
      post_count: r.post_count !== undefined ? Number(r.post_count) : undefined,
      latest_excerpt: r.latest_excerpt ? String(r.latest_excerpt) : undefined,
    };
  }

  private mapPost(r: Record<string, unknown>): PostRecord {
    let mentions: string[] = [];
    try {
      mentions = JSON.parse(String(r.mentions_json || "[]"));
    } catch {}
    return {
      id: Number(r.id),
      topic_id: Number(r.topic_id),
      topic_title: r.topic_title ? String(r.topic_title) : undefined,
      author: String(r.author),
      body: String(r.body),
      reply_to: r.reply_to !== null && r.reply_to !== undefined ? Number(r.reply_to) : null,
      mentions,
      created_at: String(r.created_at),
    };
  }

  // ---- Events, Subscriptions & Deliveries ----

  private insertEventTx(
    type: string,
    source: string,
    groupId: string | null,
    payload: Record<string, unknown>,
  ): EventRecord {
    const now = nowIso();
    const res = this.db
      .query(
        `INSERT INTO events (type, source, group_id, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(type, source, groupId, JSON.stringify(payload), now);
    return {
      seq: Number(res.lastInsertRowid),
      type,
      source,
      group_id: groupId,
      payload,
      created_at: now,
    };
  }

  private insertDeliveryTx(eventSeq: number, targetSession: string, status: DeliveryStatus): number {
    const now = nowIso();
    const res = this.db
      .query(
        `INSERT OR IGNORE INTO deliveries (event_seq, target_session, status, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(eventSeq, targetSession, status, now);
    return Number(res.lastInsertRowid);
  }

  private bumpGroupActivityTx(groupId: string, seq: number, actorId: string): void {
    const g = this.getGroup(groupId);
    if (!g) return;
    // Monitor's own non-work activity must not self-re-trigger Monitor
    if (g.monitor_session_id && actorId === g.monitor_session_id) return;
    this.db
      .query(
        `UPDATE groups SET
          last_activity_seq = MAX(last_activity_seq, ?),
          monitor_wakes_without_work = 0,
          updated_at = ?
         WHERE id = ?`,
      )
      .run(seq, nowIso(), groupId);
  }

  emitRawEvent(
    type: string,
    source: string,
    groupId: string | null,
    payload: Record<string, unknown>,
  ): EventRecord {
    const ev = this.insertEventTx(type, source, groupId, payload);
    this.notifyListeners(ev);
    return ev;
  }

  emitTargetedEvent(input: {
    type: string;
    source: string;
    source_trust_tier: TrustTier;
    target_session?: string;
    filter_key?: string;
    payload: Record<string, unknown>;
  }): { event: EventRecord; delivered_to: string[]; held_for: string[] } {
    const deliveredTo: string[] = [];
    const heldFor: string[] = [];
    let ev!: EventRecord;

    const tx = this.db.transaction(() => {
      const targets = new Set<string>();
      if (input.target_session) targets.add(input.target_session);
      if (input.filter_key !== undefined) {
        const subs = this.db
          .query(`SELECT session_id FROM subscriptions WHERE event_type = ? AND filter_key = ?`)
          .all(input.type, input.filter_key) as { session_id: string }[];
        for (const s of subs) targets.add(s.session_id);
        // Consume one-shot external completion waits once their exit event fires so Monitor is not permanently blocked
        if (subs.length > 0 && ONE_SHOT_WAIT_EVENTS.has(input.type)) {
          this.db
            .query(`DELETE FROM subscriptions WHERE event_type = ? AND filter_key = ?`)
            .run(input.type, input.filter_key);
        }
      }

      const firstTarget = [...targets][0];
      const groupId = firstTarget ? (this.getSession(firstTarget)?.group_id ?? null) : null;
      ev = this.insertEventTx(input.type, input.source, groupId, input.payload);

      for (const handle of targets) {
        const target = this.getSession(handle);
        if (!target || target.state === "retired") continue;
        this.bumpGroupActivityTx(target.group_id, ev.seq, input.source);
        if (target.transport === "none") continue;
        const status: DeliveryStatus = shouldHoldDelivery(
          input.source_trust_tier,
          target.trust_tier,
        )
          ? "held"
          : "pending";
        this.insertDeliveryTx(ev.seq, handle, status);
        if (status === "held") heldFor.push(handle);
        else deliveredTo.push(handle);
      }
    });
    tx();
    this.notifyListeners(ev);
    return { event: ev, delivered_to: deliveredTo, held_for: heldFor };
  }

  listEvents(sinceSeq = 0, limit = 100): EventRecord[] {
    const rows = this.db
      .query(`SELECT * FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?`)
      .all(sinceSeq, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      seq: Number(r.seq),
      type: String(r.type),
      source: String(r.source),
      group_id: r.group_id ? String(r.group_id) : null,
      payload: JSON.parse(String(r.payload_json || "{}")),
      created_at: String(r.created_at),
    }));
  }

  addSubscription(sessionId: string, eventType: string, filterKey: string): SubscriptionRecord {
    const s = this.getSession(sessionId);
    if (!s) throw new HttpError(404, `Session "${sessionId}" not found`);
    const now = nowIso();
    this.db
      .query(
        `INSERT OR IGNORE INTO subscriptions (session_id, event_type, filter_key, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(sessionId, eventType, filterKey, now);
    const row = this.db
      .query(
        `SELECT * FROM subscriptions WHERE session_id = ? AND event_type = ? AND filter_key = ?`,
      )
      .get(sessionId, eventType, filterKey) as Record<string, unknown>;
    return {
      id: Number(row.id),
      session_id: String(row.session_id),
      event_type: String(row.event_type),
      filter_key: String(row.filter_key),
      created_at: String(row.created_at),
    };
  }

  removeSubscription(sessionId: string, eventType: string, filterKey: string): boolean {
    const res = this.db
      .query(
        `DELETE FROM subscriptions WHERE session_id = ? AND event_type = ? AND filter_key = ?`,
      )
      .run(sessionId, eventType, filterKey);
    return res.changes > 0;
  }

  listSubscriptions(sessionId?: string): SubscriptionRecord[] {
    const rows = (
      sessionId
        ? this.db
            .query(`SELECT * FROM subscriptions WHERE session_id = ? ORDER BY id ASC`)
            .all(sessionId)
        : this.db.query(`SELECT * FROM subscriptions ORDER BY id ASC`).all()
    ) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      session_id: String(r.session_id),
      event_type: String(r.event_type),
      filter_key: String(r.filter_key),
      created_at: String(r.created_at),
    }));
  }

  listDeliveries(opts?: { status?: DeliveryStatus; target_session?: string; limit?: number }): DeliveryRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts?.status) {
      clauses.push("d.status = ?");
      params.push(opts.status);
    }
    if (opts?.target_session) {
      clauses.push("d.target_session = ?");
      params.push(opts.target_session);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(
        `SELECT d.*, e.type AS ev_type, e.source AS ev_source, e.group_id AS ev_group_id,
                e.payload_json AS ev_payload_json, e.created_at AS ev_created_at
         FROM deliveries d
         JOIN events e ON e.seq = d.event_seq
         ${where}
         ORDER BY d.id ASC
         LIMIT ?`,
      )
      .all(...params, opts?.limit ?? 100) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      event_seq: Number(r.event_seq),
      target_session: String(r.target_session),
      status: r.status as DeliveryStatus,
      attempts: Number(r.attempts),
      last_error: r.last_error ? String(r.last_error) : null,
      created_at: String(r.created_at),
      delivered_at: r.delivered_at ? String(r.delivered_at) : null,
      event: {
        seq: Number(r.event_seq),
        type: String(r.ev_type),
        source: String(r.ev_source),
        group_id: r.ev_group_id ? String(r.ev_group_id) : null,
        payload: JSON.parse(String(r.ev_payload_json || "{}")),
        created_at: String(r.ev_created_at),
      },
    }));
  }

  /**
   * Sessions considered actively progressing or intentionally waiting on human input:
   * - working: actively running
   * - unknown: live non-OSC-7501 session whose idle state cannot be confirmed
   * - blocked with human-approval kind (permission/question/auth): waiting for human action
   * Non-human stalls (blocked with quota/error/other), idle, and stopped sessions do NOT block Monitor.
   */
  private countProgressingSessionsTx(groupId: string): number {
    return (
      this.db
        .query(
          `SELECT COUNT(*) AS c FROM sessions s
           LEFT JOIN host_states hs ON hs.name = s.host
           WHERE s.group_id = ?
             AND COALESCE(hs.online, 1) = 1
             AND (
               s.state IN ('working', 'unknown')
               OR (s.state = 'blocked' AND s.blocked_kind IN ('permission', 'question', 'auth'))
             )`,
        )
        .get(groupId) as { c: number }
    ).c;
  }

  private countExternalWaitsTx(groupId: string): number {
    return (
      this.db
        .query(
          `SELECT COUNT(*) AS c FROM subscriptions
           WHERE event_type IN ('process.exited', 'rex_block_exit')
             AND session_id IN (SELECT id FROM sessions WHERE group_id = ? AND state != 'retired')`,
        )
        .get(groupId) as { c: number }
    ).c;
  }

  /**
   * Pending/delivering deliveries that can actually drive forward progress in this group.
   * Deliveries queued for a session stuck in a non-human block (quota/error/other), on an offline host,
   * or passive/retired sessions cannot make progress right now and must NOT prevent Monitor from waking!
   */
  private countActionablePendingDeliveriesTx(groupId: string, excludeMonitorEvents = false): number {
    const monFilter = excludeMonitorEvents ? `AND e.type != 'group.all_idle'` : "";
    // A stopped target cannot make progress while all slots are occupied.
    const capacityFilter = this.checkCapacity(groupId).allowed ? "" : "AND s.state != 'stopped'";
    return (
      this.db
        .query(
          `SELECT COUNT(*) AS c FROM deliveries d
           JOIN events e ON e.seq = d.event_seq
           JOIN sessions s ON s.id = d.target_session
           LEFT JOIN host_states hs ON hs.name = s.host
           WHERE d.status IN ('pending', 'delivering')
             ${monFilter}
             ${capacityFilter}
             AND s.group_id = ?
             AND s.state != 'retired'
             AND s.transport != 'none'
             AND COALESCE(hs.online, 1) = 1
             AND NOT (
               s.state = 'blocked'
               AND (s.blocked_kind IS NULL OR s.blocked_kind NOT IN ('permission', 'question', 'auth'))
             )`,
        )
        .get(groupId) as { c: number }
    ).c;
  }

  claimPendingBatch(targetSession: string, maxBatch = 10): DeliveryRecord[] {
    const claimed: DeliveryRecord[] = [];
    const tx = this.db.transaction(() => {
      const s = this.getSession(targetSession);
      if (!s || s.state === "retired") return;
      const g = this.getGroup(s.group_id)!;
      if (g.stopped) {
        this.db
          .query(`UPDATE deliveries SET status = 'cancelled', last_error = 'group stopped' WHERE target_session = ? AND status = 'pending'`)
          .run(targetSession);
        return;
      }

      const pending = this.listDeliveries({
        status: "pending",
        target_session: targetSession,
        limit: maxBatch,
      });
      if (pending.length === 0) return;

      // Never mix group.all_idle Monitor notifications with normal events in the same batch!
      const normal = pending.filter((d) => d.event?.type !== "group.all_idle");
      const monitors = pending.filter((d) => d.event?.type === "group.all_idle");

      let toClaim: DeliveryRecord[] = [];
      if (normal.length > 0) {
        // Real event arrived: cancel any stale queued group.all_idle monitor deliveries and let Monitor re-evaluate later
        if (monitors.length > 0) {
          for (const m of monitors) {
            this.db
              .query(
                `UPDATE deliveries SET status = 'cancelled', last_error = 'superseded by normal event' WHERE id = ?`,
              )
              .run(m.id);
            const monGroupId = m.event?.group_id;
            if (monGroupId) {
              this.db
                .query(
                  `UPDATE groups SET monitor_wakes_without_work = MAX(0, monitor_wakes_without_work - 1), updated_at = ? WHERE id = ?`,
                )
                .run(nowIso(), monGroupId);
            }
          }
        }
        toClaim = normal;
      } else if (monitors.length > 0) {
        // Claim only the newest group.all_idle delivery (cancel any older duplicates),
        // and verify the monitored group still has no active progress before waking Monitor.
        const latest = monitors[monitors.length - 1];
        for (const dup of monitors.slice(0, -1)) {
          this.db
            .query(
              `UPDATE deliveries SET status = 'cancelled', last_error = 'superseded by newer monitor trigger' WHERE id = ?`,
            )
            .run(dup.id);
        }
        const monGroupId = latest.event?.group_id;
        let stillStalled = true;
        if (monGroupId) {
          const mg = this.getGroup(monGroupId);
          const progressing = this.countProgressingSessionsTx(monGroupId);
          const extWaits = this.countExternalWaitsTx(monGroupId);
          const otherPending = this.countActionablePendingDeliveriesTx(monGroupId, true);
          if (!mg || mg.stopped || !mg.monitor_enabled || progressing > 0 || extWaits > 0 || otherPending > 0) {
            stillStalled = false;
          }
        }
        if (!stillStalled) {
          this.db
            .query(
              `UPDATE deliveries SET status = 'cancelled', last_error = 'group is progressing again' WHERE id = ?`,
            )
            .run(latest.id);
          if (monGroupId) {
            this.db
              .query(
                `UPDATE groups SET monitor_wakes_without_work = MAX(0, monitor_wakes_without_work - 1), updated_at = ? WHERE id = ?`,
              )
              .run(nowIso(), monGroupId);
          }
          return;
        }
        toClaim = [latest];
      }

      for (const d of toClaim) {
        this.db
          .query(`UPDATE deliveries SET status = 'delivering', attempts = attempts + 1 WHERE id = ?`)
          .run(d.id);
        claimed.push({ ...d, status: "delivering", attempts: d.attempts + 1 });
      }
    });
    tx();
    return claimed;
  }

  completeDeliveries(ids: number[], _groupId?: string): void {
    if (ids.length === 0) return;
    const now = nowIso();
    const tx = this.db.transaction(() => {
      const q = this.db.query(
        `UPDATE deliveries SET status = 'delivered', delivered_at = ?, last_error = NULL WHERE id = ?`,
      );
      for (const id of ids) q.run(now, id);
    });
    tx();
  }

  requeueOrFailDeliveries(ids: number[], error: string, permanent = false): void {
    if (ids.length === 0) return;
    const tx = this.db.transaction(() => {
      for (const id of ids) {
        const row = this.db.query(`SELECT attempts FROM deliveries WHERE id = ?`).get(id) as
          | { attempts: number }
          | null;
        if (!row) continue;
        const nextStatus: DeliveryStatus = permanent || row.attempts >= 5 ? "failed" : "pending";
        this.db
          .query(`UPDATE deliveries SET status = ?, last_error = ? WHERE id = ?`)
          .run(nextStatus, error.slice(0, 500), id);
      }
    });
    tx();
  }

  cancelDeliveries(ids: number[], reason: string): void {
    if (ids.length === 0) return;
    const tx = this.db.transaction(() => {
      for (const id of ids) {
        this.db
          .query(`UPDATE deliveries SET status = 'cancelled', last_error = ? WHERE id = ?`)
          .run(reason.slice(0, 500), id);
      }
    });
    tx();
  }

  recoverInflightDeliveries(): number {
    const res = this.db
      .query(`UPDATE deliveries SET status = 'pending' WHERE status = 'delivering'`)
      .run();
    return res.changes;
  }

  approveHeldDelivery(id: number): DeliveryRecord {
    const row = this.db.query(`SELECT * FROM deliveries WHERE id = ?`).get(id) as Record<string, unknown> | null;
    if (!row) throw new HttpError(404, `Delivery #${id} not found`);
    if (row.status !== "held") {
      throw new HttpError(400, `Delivery #${id} is "${row.status}", not "held"`);
    }
    this.db.query(`UPDATE deliveries SET status = 'pending' WHERE id = ?`).run(id);
    const updated = this.listDeliveries({ status: "pending", limit: 200 }).find((d) => d.id === id);
    const ev = this.emitRawEvent("delivery.approved", "human", null, { delivery_id: id });
    void ev;
    return updated!;
  }

  rejectHeldDelivery(id: number): void {
    const res = this.db
      .query(`UPDATE deliveries SET status = 'cancelled', last_error = 'rejected by human' WHERE id = ? AND status = 'held'`)
      .run(id);
    if (res.changes === 0) throw new HttpError(404, `Held delivery #${id} not found`);
  }

  pendingTargetSessions(): string[] {
    const rows = this.db
      .query(`SELECT DISTINCT target_session FROM deliveries WHERE status = 'pending' ORDER BY id ASC`)
      .all() as { target_session: string }[];
    return rows.map((r) => r.target_session);
  }

  // ---- Monitor All-Idle Epoch Evaluation ----

  evaluateMonitorCandidates(): { groupId: string; monitorSessionId: string; event: EventRecord }[] {
    const triggered: { groupId: string; monitorSessionId: string; event: EventRecord }[] = [];
    const now = nowIso();

    const tx = this.db.transaction(() => {
      const groups = this.db
        .query(
          `SELECT * FROM groups
           WHERE monitor_enabled = 1
             AND stopped = 0
             AND monitor_session_id IS NOT NULL
             AND last_monitor_seq < last_activity_seq
             AND monitor_wakes_without_work < monitor_max_wakes`,
        )
        .all() as Record<string, unknown>[];

      for (const r of groups) {
        const g = this.mapGroup(r);
        const monId = g.monitor_session_id!;
        const mon = this.getSession(monId);
        if (!mon || mon.state === "retired" || mon.transport === "none") continue;
        if (!this.checkCapacity(mon.group_id, mon).allowed) continue;
        if (mon.state === "working" || mon.state === "blocked" || mon.state === "unknown") continue;

        // Ensure no session in this group is actively working, live non-OSC unknown,
        // or waiting on human approval/auth/question. Non-human stalls (quota/error/other) DO allow Monitor to fire!
        if (this.countProgressingSessionsTx(g.id) > 0) continue;

        // Ensure there are zero actionable pending/delivering deliveries in this group
        // (deliveries stuck targeting quota/error-blocked sessions must NOT block Monitor!)
        if (this.countActionablePendingDeliveriesTx(g.id, false) > 0) continue;

        // Ensure no session in this group is waiting on an external process exit subscription
        if (this.countExternalWaitsTx(g.id) > 0) continue;

        const stalledCount = (
          this.db
            .query(
              `SELECT COUNT(*) AS c FROM sessions
               WHERE group_id = ? AND state = 'blocked'
                 AND (blocked_kind IS NULL OR blocked_kind NOT IN ('permission', 'question', 'auth'))`,
            )
            .get(g.id) as { c: number }
        ).c;

        // Trigger ONCE for this activity epoch!
        this.db
          .query(
            `UPDATE groups SET
              last_monitor_seq = last_activity_seq,
              monitor_wakes_without_work = monitor_wakes_without_work + 1,
              updated_at = ?
             WHERE id = ?`,
          )
          .run(now, g.id);

        const ev = this.insertEventTx("group.all_idle", "system", g.id, {
          group_id: g.id,
          epoch_seq: g.last_activity_seq,
          monitor_session_id: monId,
          stalled_blocked_sessions: stalledCount,
        });
        this.insertDeliveryTx(ev.seq, monId, "pending");
        triggered.push({ groupId: g.id, monitorSessionId: monId, event: ev });
      }
    });

    tx();
    for (const t of triggered) this.notifyListeners(t.event);
    return triggered;
  }

  // ---- Generic Named Exclusive Locks ----

  acquireLock(input: {
    name: string;
    owner: string;
    ttl_seconds?: number;
    note?: string;
  }): LockRecord {
    const name = input.name.trim();
    if (!name || name.length > 256) throw new HttpError(400, "Invalid lock name");
    const ttl = Math.min(Math.max(input.ttl_seconds ?? 3600, 5), 86400 * 7);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const exp = new Date(nowMs + ttl * 1000).toISOString();
    let result!: LockRecord;

    const tx = this.db.transaction(() => {
      const existing = this.db
        .query(`SELECT * FROM locks WHERE name = ?`)
        .get(name) as Record<string, unknown> | null;

      if (existing) {
        const expMs = Date.parse(String(existing.expires_at));
        const active = expMs > nowMs;
        if (active && String(existing.owner) !== input.owner) {
          throw new HttpError(409, `Lock "${name}" is held by "${existing.owner}"`, {
            lock: this.mapLock(existing),
          });
        }
        const nextVer = Number(existing.version) + 1;
        this.db
          .query(
            `UPDATE locks SET owner = ?, version = ?, ttl_seconds = ?, acquired_at = ?, expires_at = ?, note = ?
             WHERE name = ?`,
          )
          .run(input.owner, nextVer, ttl, now, exp, input.note ?? "", name);
      } else {
        this.db
          .query(
            `INSERT INTO locks (name, owner, version, ttl_seconds, acquired_at, expires_at, note)
             VALUES (?, ?, 1, ?, ?, ?, ?)`,
          )
          .run(name, input.owner, ttl, now, exp, input.note ?? "");
      }
      result = this.mapLock(
        this.db.query(`SELECT * FROM locks WHERE name = ?`).get(name) as Record<string, unknown>,
      );
    });
    tx();
    return result;
  }

  releaseLock(name: string, owner: string, force = false): boolean {
    let released = false;
    let ev: EventRecord | null = null;
    const tx = this.db.transaction(() => {
      const existing = this.db
        .query(`SELECT * FROM locks WHERE name = ?`)
        .get(name) as Record<string, unknown> | null;
      if (!existing) return;
      if (!force && String(existing.owner) !== owner) {
        throw new HttpError(403, `Lock "${name}" is owned by "${existing.owner}", not "${owner}"`);
      }
      this.db.query(`DELETE FROM locks WHERE name = ?`).run(name);
      released = true;
      ev = this.insertEventTx("lock.released", owner, null, { name, owner });
    });
    tx();
    if (ev) this.notifyListeners(ev);
    return released;
  }

  listLocks(): LockRecord[] {
    const now = nowIso();
    // Prune expired locks lazily
    this.db.query(`DELETE FROM locks WHERE expires_at <= ?`).run(now);
    const rows = this.db
      .query(`SELECT * FROM locks ORDER BY acquired_at DESC`)
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapLock(r));
  }

  private mapLock(r: Record<string, unknown>): LockRecord {
    return {
      name: String(r.name),
      owner: String(r.owner),
      version: Number(r.version),
      ttl_seconds: Number(r.ttl_seconds),
      acquired_at: String(r.acquired_at),
      expires_at: String(r.expires_at),
      note: String(r.note ?? ""),
    };
  }
}

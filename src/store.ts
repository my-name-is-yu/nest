import { randomBytes } from "node:crypto";
import { Cas, safePath, EMPTY_TREE_HASH, minhash, similarity, diffSummary, type CasTreeEntry } from "./cas.ts";
import type { Trace, SkippedFile, PeerSlot } from "./types.ts";
import { resolveNestHome } from "./paths.ts";
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { constantTimeHexEqual, generateToken, hashToken, shouldHoldDelivery } from "./auth.ts";
import {
  type BlockedKind,
  type DeliveryRecord,
  type DeliveryStatus,
  type EventRecord,
  type GroupRecord,
  type HostStatus,
  type SessionMode,
  type SessionRecord,
  type SessionState,
  type SessionTransport,
  type StopOutcomeKind,
  type TrustTier,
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
const RESERVED_HANDLES = new Set(["all", "system", "admin", "nest"]);
export function validateHandle(id: string): string {
  const clean = id.trim().toLowerCase();
  if (!HANDLE_RE.test(clean) || RESERVED_HANDLES.has(clean)) {
    throw new HttpError(400, `Invalid handle "${id}". Must match [a-z0-9][a-z0-9._-]{0,47} and not be reserved.`);
  }
  return clean;
}

function nowIso(): string {
  return new Date().toISOString();
}

type EventListener = (ev: EventRecord) => void;

export class NestStore {
  readonly cas: Cas;
  public db: Database;
  private listeners = new Set<EventListener>();
  private homeDir: string | null;
  private ephemeralHomeDir: string | null = null;

  constructor(dbPath: string, homeDir?: string) {
    this.db = new Database(dbPath, { create: true });
    if (
      (this.db.query("SELECT 1 FROM pragma_table_info('sessions')").get() &&
        !this.db.query("SELECT 1 FROM pragma_table_info('sessions') WHERE name='emit_seq'").get()) ||
      (this.db.query("SELECT 1 FROM pragma_table_info('peer_slots')").get() &&
        !this.db.query("SELECT 1 FROM pragma_table_info('peer_slots') WHERE name='staged_trace_id'").get())
    ) {
      this.db.close();
      throw new Error("Use a fresh NEST_HOME for Nest v3");
    }
    if (dbPath !== ":memory:") {
      try {
        chmodSync(dbPath, 0o600);
      } catch {}
    }
    this.homeDir =
      homeDir ??
      (process.env.NEST_DB === dbPath ? resolveNestHome() : undefined) ??
      (dbPath !== ":memory:" ? dirname(resolve(dbPath)) : null);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
    this.cas = new Cas(join(this.resolveHomeDir(), "cas"));
    this.initSchema();
  }

  private resolveHomeDir(): string {
    if (this.homeDir) return this.homeDir;
    if (!this.ephemeralHomeDir) {
      this.ephemeralHomeDir = mkdtempSync(join(tmpdir(), "nest-mem-"));
    }
    return this.ephemeralHomeDir;
  }

  close(): void {
    this.db.close();
    if (this.ephemeralHomeDir) {
      try {
        rmSync(this.ephemeralHomeDir, { recursive: true, force: true });
      } catch {}
      this.ephemeralHomeDir = null;
    }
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
        stopped INTEGER NOT NULL DEFAULT 0,
        aperture_k INTEGER NOT NULL DEFAULT 2,
        max_forks INTEGER,
        encounter_cooldown_ms INTEGER NOT NULL DEFAULT 30000,
        input_tree_hash TEXT NOT NULL DEFAULT '${EMPTY_TREE_HASH}',
        seed_work_tree_hash TEXT NOT NULL DEFAULT '${EMPTY_TREE_HASH}',
        last_trace_id INTEGER NOT NULL DEFAULT 0,
        last_quiescence_trace_id INTEGER NOT NULL DEFAULT 0,
        session_cap INTEGER,
        brief TEXT,
        default_env TEXT,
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
        seed_tree_hash TEXT NOT NULL,
        seed_trace_id INTEGER,
        latest_trace_id INTEGER,
        emit_seq INTEGER NOT NULL DEFAULT 0,
        last_fork_emit_seq INTEGER NOT NULL DEFAULT 0,
        empty_wake_streak INTEGER NOT NULL DEFAULT 0,
        emitted_in_current_turn INTEGER NOT NULL DEFAULT 0,
        last_encounter_rotated_at INTEGER NOT NULL DEFAULT 0,
        last_wake_at INTEGER NOT NULL DEFAULT 0,
        wake_turn INTEGER NOT NULL DEFAULT 0,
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

      CREATE TABLE IF NOT EXISTS traces (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT NOT NULL,
        author TEXT NOT NULL,
        seq INTEGER NOT NULL,
        tree_hash TEXT NOT NULL,
        parent_id INTEGER,
        seen_trace_ids_json TEXT NOT NULL,   -- JSON number[] of peer trace IDs mounted in author's slots at emit time
        skipped_json TEXT NOT NULL DEFAULT '[]',
        minhash_json TEXT NOT NULL,          -- JSON number[64] Diff-MinHash signature vs group.seed_work_tree_hash
        files_count INTEGER NOT NULL,
        total_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(group_id, author, seq)
      );

      CREATE TABLE IF NOT EXISTS peer_slots (
        session_id TEXT NOT NULL,
        slot_index INTEGER NOT NULL,         -- 0 .. aperture_k - 1 ("slot-0", "slot-1", ...)
        kind TEXT NOT NULL,                  -- 'encounter' | 'pin'
        target_author TEXT,                  -- Locked peer session_id when kind='pin', current trace author when 'encounter'
        trace_id INTEGER,                    -- Last materialized snapshot
        staged_trace_id INTEGER,
        prev_trace_id INTEGER,               -- Previous trace_id seen in this slot/author for .diff baseline
        mounted_at_emit_seq INTEGER NOT NULL DEFAULT 0, -- Caller's emit_seq when this encounter trace was mounted
        pending_wake_rotation INTEGER NOT NULL DEFAULT 0, -- 1 if server staged a wake/quiescence update
        updated_at TEXT NOT NULL,
        PRIMARY KEY (session_id, slot_index)
      );

      CREATE TABLE IF NOT EXISTS session_seen_traces (
        session_id TEXT NOT NULL,
        trace_id INTEGER NOT NULL,
        author TEXT NOT NULL,
        tree_hash TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        PRIMARY KEY (session_id, trace_id)
      );

      CREATE TABLE IF NOT EXISTS session_allowed_blobs (
        session_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        PRIMARY KEY (session_id, sha256)
      );

      CREATE INDEX IF NOT EXISTS seen_author ON session_seen_traces(session_id,author,trace_id);
      CREATE INDEX IF NOT EXISTS trace_group ON traces(group_id,id);
    `);
    if (!this.db.query("SELECT 1 FROM pragma_table_info('traces') WHERE name='skipped_json'").get())
      this.db.exec("ALTER TABLE traces ADD COLUMN skipped_json TEXT NOT NULL DEFAULT '[]'");
  }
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
      const prev = this.db.query(`SELECT online, last_seen_at FROM host_states WHERE name = ?`).get(key) as {
        online: number;
        last_seen_at: string | null;
      } | null;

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

  ensureGroup(groupId: string): GroupRecord {
    const clean = groupId.trim() || "default";
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(clean)) throw new HttpError(400, "Invalid group ID");
    const existing = this.getGroup(clean);
    if (existing) return existing;
    const now = nowIso();
    this.db.query(`INSERT OR IGNORE INTO groups (id, updated_at) VALUES (?, ?)`).run(clean, now);
    return this.getGroup(clean)!;
  }

  getGroup(groupId: string): GroupRecord | null {
    const row = this.db.query(`SELECT * FROM groups WHERE id = ?`).get(groupId) as Record<string, unknown> | null;
    return row ? this.mapGroup(row) : null;
  }

  listGroups(): GroupRecord[] {
    const rows = this.db.query(`SELECT * FROM groups ORDER BY id ASC`).all() as Record<string, unknown>[];
    return rows.map((r) => this.mapGroup(r));
  }

  updateGroup(
    groupId: string,
    patch: Partial<{
      stopped: boolean;
      session_cap: number | null;
      aperture_k: number;
      max_forks: number | null;
      encounter_cooldown_ms: number;
      input_tree_hash: string;
      seed_work_tree_hash: string;
      brief: string | null;
      default_env: string | null;
    }>,
  ): GroupRecord {
    const cur = this.ensureGroup(groupId);
    const now = nowIso();
    const stopped = patch.stopped !== undefined ? (patch.stopped ? 1 : 0) : cur.stopped ? 1 : 0;
    const sessionCap = patch.session_cap !== undefined ? patch.session_cap : cur.session_cap;

    const g = { ...cur, ...patch };
    for (const n of [g.aperture_k, g.encounter_cooldown_ms, g.session_cap ?? 0, g.max_forks ?? 0])
      if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, "Expected nonnegative integer");
    if (g.aperture_k < 1 || g.aperture_k > 8) throw new HttpError(400, "Aperture must be 1..8");
    this.db.transaction(() => {
      this.db
        .query(
          "UPDATE groups SET stopped=?,session_cap=?,max_forks=?,aperture_k=?,encounter_cooldown_ms=?,brief=?,default_env=?,input_tree_hash=?,seed_work_tree_hash=?,updated_at=? WHERE id=?",
        )
        .run(
          stopped,
          sessionCap,
          g.max_forks,
          g.aperture_k,
          g.encounter_cooldown_ms,
          g.brief,
          g.default_env,
          g.input_tree_hash,
          g.seed_work_tree_hash,
          now,
          groupId,
        );
      if (g.aperture_k !== cur.aperture_k)
        for (const session of this.listSessions({ group_id: groupId })) {
          this.db
            .query("DELETE FROM peer_slots WHERE session_id=? AND slot_index>=?")
            .run(session.id, g.aperture_k);
          const pins = this.slots(session.id).filter((s) => s.kind === "pin");
          for (const slot of pins.slice(Math.max(1, g.aperture_k - 1)))
            this.pin(session.id, slot.slot_index, false);
        }
    })();
    return this.getGroup(groupId)!;
  }
  countActiveRexSessions(groupId: string): number {
    const r = this.db
      .query(
        `SELECT COUNT(*) AS n FROM sessions
         WHERE group_id = ? AND transport = 'rex' AND state NOT IN ('stopped', 'retired')`,
      )
      .get(groupId) as { n: number };
    return Number(r?.n ?? 0);
  }

  stopGroup(groupId: string, reason = "manual"): { group: GroupRecord; cancelled_deliveries: number } {
    this.ensureGroup(groupId);
    const now = nowIso();
    let cancelled = 0;
    let ev: EventRecord | null = null;
    const tx = this.db.transaction(() => {
      this.db.query(`UPDATE groups SET stopped = 1, updated_at = ? WHERE id = ?`).run(now, groupId);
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

  resumeGroup(groupId: string): GroupRecord {
    const g = this.updateGroup(groupId, { stopped: false });
    this.emitRawEvent("group.resumed", "system", groupId, { group_id: groupId });
    return g;
  }

  private mapGroup(r: Record<string, unknown>): GroupRecord {
    return {
      id: String(r.id),
      stopped: Boolean(r.stopped),
      session_cap: r.session_cap != null ? Number(r.session_cap) : null,
      aperture_k: r.aperture_k as GroupRecord["aperture_k"],
      max_forks: r.max_forks as GroupRecord["max_forks"],
      encounter_cooldown_ms: r.encounter_cooldown_ms as GroupRecord["encounter_cooldown_ms"],
      last_trace_id: r.last_trace_id as GroupRecord["last_trace_id"],
      last_quiescence_trace_id: r.last_quiescence_trace_id as GroupRecord["last_quiescence_trace_id"],
      input_tree_hash: r.input_tree_hash as GroupRecord["input_tree_hash"],
      seed_work_tree_hash: r.seed_work_tree_hash as GroupRecord["seed_work_tree_hash"],
      brief: r.brief != null && String(r.brief).length > 0 ? String(r.brief) : null,
      default_env:
        r.default_env != null && String(r.default_env).trim().length > 0 ? String(r.default_env).trim() : null,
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
    issue_token?: boolean;
    create_only?: boolean;
    seed_tree_hash?: string;
    seed_trace_id?: number | null;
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
        if (input.group_id && existing.group_id !== groupId)
          throw new HttpError(409, "Workspace group is immutable");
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
        const initialState = input.state ?? "idle";
        this.db
          .query(
            `INSERT INTO sessions (
              id, group_id, host, environment, harness, provider, mode, transport, native_id, resume_command_json,
              rex_session_id, rex_block_id, cwd, model, description,
              state, blocked_kind, state_reason, trust_tier, created_by,
              seed_tree_hash, seed_trace_id, auth_token_hash,
              last_activity_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
            initialState,
            input.blocked_kind ?? null,
            input.state_reason ?? null,
            input.trust_tier ?? "standard",
            input.created_by ?? "human",
            input.seed_tree_hash ?? this.getGroup(groupId)!.seed_work_tree_hash,
            input.seed_trace_id ?? null,
            tokenHash,
            now,
            now,
            now,
          );

        const seed = input.seed_tree_hash ?? this.getGroup(groupId)!.seed_work_tree_hash;
        this.grantTree(id, seed);
        this.grantTree(id, this.getGroup(groupId)!.input_tree_hash);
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
      }
    });
    tx();
    if (ev) this.notifyListeners(ev);
    return { session: this.getSession(id)!, token, created };
  }

  getSession(id: string): SessionRecord | null {
    const row = this.db.query(`SELECT * FROM sessions WHERE id = ?`).get(id) as Record<string, unknown> | null;
    return row ? this.mapSession(row) : null;
  }

  getSessionByToken(token: string): SessionRecord | null {
    const h = hashToken(token);
    const row = this.db.query(`SELECT * FROM sessions WHERE auth_token_hash = ?`).get(h) as Record<
      string,
      unknown
    > | null;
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

  /** Check claim expiry without consuming the code. */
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
  exchangeSessionClaim(rawCode: string, envSecret?: string | null): { session: SessionRecord; token: string } {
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

  listSessions(opts?: {
    group_id?: string;
    host?: string;
    include_retired?: boolean;
    include_stopped?: boolean;
  }): SessionRecord[] {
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
    if (opts?.include_stopped === false) {
      clauses.push("state != 'stopped'");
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
  listPeersInSameCwd(sessionId: string, harness: string, cwd: string, host = "local"): SessionRecord[] {
    const target = cwd ? resolve(cwd) : "";
    if (!target) return [];
    const rows = this.db
      .query(`SELECT * FROM sessions WHERE id != ? AND harness = ? AND host = ? AND state != 'retired'`)
      .all(sessionId, harness, host.trim().toLowerCase()) as Record<string, unknown>[];
    return rows.map((r) => this.mapSession(r)).filter((s) => s.cwd && resolve(s.cwd) === target);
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
      if (patch.group_id && patch.group_id !== cur.group_id)
        throw new HttpError(409, "Workspace group is immutable");
      const nextState = patch.state ?? cur.state;
      const nextGroup = patch.group_id ?? cur.group_id;
      const nextResumeCmd = patch.resume_command !== undefined ? patch.resume_command : cur.resume_command;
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
        if (cur.state === "working" && patch.state_reason === undefined) {
          nextStateReason = null;
        }
        if (patch.stop_outcome === undefined) nextStopOutcome = null;
      }

      const isWorkingToIdle = cur.state === "working" && patch.state === "idle";
      if (isWorkingToIdle)
        this.db
          .query(
            "UPDATE sessions SET empty_wake_streak=empty_wake_streak+(emitted_in_current_turn=0 AND wake_turn=1), emitted_in_current_turn=0 WHERE id=?",
          )
          .run(id);

      const activityMoved =
        patch.touch_activity === true ||
        (patch.state !== undefined &&
          patch.state !== cur.state &&
          patch.state !== "retired" &&
          !isWorkingToIdle) ||
        (patch.description !== undefined && patch.description !== cur.description);
      const nextLastActivityAt = activityMoved ? now : cur.last_activity_at || now;

      this.db
        .query(
          `UPDATE sessions SET
            description = ?, state = ?, provider = ?, blocked_kind = ?, state_reason = ?,
            stop_outcome = ?, native_id = ?, resume_command_json = ?, rex_session_id = ?,
            rex_block_id = ?, cwd = ?, model = ?, group_id = ?,
            transport = ?, mode = ?,
            last_activity_at = ?, updated_at = ?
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
        nextState === "retired" ||
        (nextState === "stopped" && patch.state === "stopped" && nextStopOutcome !== "hibernated")
      ) {
        this.db
          .query(
            `UPDATE deliveries SET status = 'cancelled', last_error = ?
          WHERE target_session = ? AND status IN ('pending', 'held')`,
          )
          .run("Session " + nextState, id);
      }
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
        if (nextState !== "working" && nextState !== "unknown") this.endWakeTurn(id);
      }
    });
    tx();
    if (ev) this.notifyListeners(ev);
    return this.getSession(id)!;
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
      latest_trace_id: r.latest_trace_id as SessionRecord["latest_trace_id"],
      seed_trace_id: r.seed_trace_id as SessionRecord["seed_trace_id"],
      emit_seq: r.emit_seq as SessionRecord["emit_seq"],
      last_fork_emit_seq: r.last_fork_emit_seq as SessionRecord["last_fork_emit_seq"],
      empty_wake_streak: r.empty_wake_streak as SessionRecord["empty_wake_streak"],
      emitted_in_current_turn: r.emitted_in_current_turn as SessionRecord["emitted_in_current_turn"],
      last_encounter_rotated_at: r.last_encounter_rotated_at as SessionRecord["last_encounter_rotated_at"],
      last_wake_at: r.last_wake_at as SessionRecord["last_wake_at"],
      seed_tree_hash: r.seed_tree_hash as SessionRecord["seed_tree_hash"],
      last_activity_at: String(r.last_activity_at || r.updated_at),
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    };
  }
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

  // A wake can cross a daemon restart. Suppress only its own turn, never a later normal delivery.
  inWakeTurn(id: string): boolean {
    return Boolean(this.db.query("SELECT 1 FROM sessions WHERE id = ? AND wake_turn = 1").get(id));
  }

  endWakeTurn(id: string): void {
    this.db.query("UPDATE sessions SET wake_turn = 0 WHERE id = ? AND wake_turn = 1").run(id);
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
    target_session: string;
    payload: Record<string, unknown>;
  }): void {
    const ev = this.db.transaction(() => {
      const target = this.getSession(input.target_session);
      const event = this.insertEventTx(input.type, input.source, target?.group_id ?? null, input.payload);
      if (
        target &&
        target.state !== "retired" &&
        target.transport !== "none" &&
        (input.type !== "workspace.wake" || target.state !== "stopped" || target.stop_outcome === "hibernated")
      ) {
        const status = shouldHoldDelivery(input.source_trust_tier, target.trust_tier) ? "held" : "pending";
        this.insertDeliveryTx(event.seq, target.id, status);
      }
      return event;
    })();
    this.notifyListeners(ev);
  }

  listEvents(sinceSeq = 0, limit = 100, groupId?: string): EventRecord[] {
    const rows = (
      groupId
        ? this.db
            .query(`SELECT * FROM events WHERE seq > ? AND group_id = ? ORDER BY seq ASC LIMIT ?`)
            .all(sinceSeq, groupId, limit)
        : this.db.query(`SELECT * FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?`).all(sinceSeq, limit)
    ) as Record<string, unknown>[];
    return rows.map((r) => ({
      seq: Number(r.seq),
      type: String(r.type),
      source: String(r.source),
      group_id: r.group_id ? String(r.group_id) : null,
      payload: JSON.parse(String(r.payload_json || "{}")),
      created_at: String(r.created_at),
    }));
  }

  listDeliveries(opts?: {
    status?: DeliveryStatus;
    target_session?: string;
    group_id?: string;
    after_id?: number;
    limit?: number;
  }): DeliveryRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts?.after_id !== undefined) {
      clauses.push("d.id > ?");
      params.push(opts.after_id);
    }
    if (opts?.status) {
      clauses.push("d.status = ?");
      params.push(opts.status);
    }
    if (opts?.target_session) {
      clauses.push("d.target_session = ?");
      params.push(opts.target_session);
    }
    if (opts?.group_id) {
      clauses.push("EXISTS (SELECT 1 FROM sessions s WHERE s.id = d.target_session AND s.group_id = ?)");
      params.push(opts.group_id);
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
  claimPendingBatch(targetSession: string, maxBatch = 10): DeliveryRecord[] {
    const claimed: DeliveryRecord[] = [];
    const tx = this.db.transaction(() => {
      const s = this.getSession(targetSession);
      if (!s || s.state === "retired") return;
      const g = this.getGroup(s.group_id)!;
      if (g.stopped) {
        this.db
          .query(
            `UPDATE deliveries SET status = 'cancelled', last_error = 'group stopped' WHERE target_session = ? AND status = 'pending'`,
          )
          .run(targetSession);
        return;
      }

      const pending = this.listDeliveries({
        status: "pending",
        target_session: targetSession,
        limit: maxBatch,
      });
      if (pending.length === 0) return;

      if (!pending.some((d) => d.event?.type === "workspace.wake")) this.endWakeTurn(targetSession);
      for (const d of pending) {
        this.db
          .query(`UPDATE deliveries SET status = 'delivering', attempts = attempts + 1 WHERE id = ?`)
          .run(d.id);
        claimed.push({ ...d, status: "delivering", attempts: d.attempts + 1 });
      }
    });
    tx();
    return claimed;
  }

  completeDeliveries(ids: number[], _groupId?: string) {
    for (const id of ids)
      this.db
        .query(
          "UPDATE deliveries SET status='delivered', delivered_at=?, last_error=NULL WHERE id=? AND status='delivering'",
        )
        .run(nowIso(), id);
  }
  requeueOrFailDeliveries(ids: number[], error: string, permanent = false): void {
    if (ids.length === 0) return;
    const tx = this.db.transaction(() => {
      for (const id of ids) {
        const row = this.db.query(`SELECT attempts FROM deliveries WHERE id = ?`).get(id) as {
          attempts: number;
        } | null;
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
    const res = this.db.query(`UPDATE deliveries SET status = 'pending' WHERE status = 'delivering'`).run();
    return res.changes;
  }

  approveHeldDelivery(id: number): DeliveryRecord {
    const row = this.db.query(`SELECT * FROM deliveries WHERE id = ?`).get(id) as Record<string, unknown> | null;
    if (!row) throw new HttpError(404, `Delivery #${id} not found`);
    if (row.status !== "held") {
      throw new HttpError(400, `Delivery #${id} is "${row.status}", not "held"`);
    }
    this.db.query(`UPDATE deliveries SET status = 'pending' WHERE id = ?`).run(id);
    const [updated] = this.listDeliveries({ after_id: id - 1, limit: 1 });
    this.emitRawEvent("delivery.approved", "human", null, { delivery_id: id });
    return updated;
  }

  rejectHeldDelivery(id: number): void {
    const res = this.db
      .query(
        `UPDATE deliveries SET status = 'cancelled', last_error = 'rejected by human' WHERE id = ? AND status = 'held'`,
      )
      .run(id);
    if (res.changes === 0) throw new HttpError(404, `Held delivery #${id} not found`);
  }

  pendingTargetSessions(): string[] {
    const rows = this.db
      .query(`SELECT DISTINCT target_session FROM deliveries WHERE status = 'pending' ORDER BY id ASC`)
      .all() as { target_session: string }[];
    return rows.map((r) => r.target_session);
  }

  countOnlineWorkingSessions(groupId: string): number {
    const row = this.db
      .query(
        `SELECT COUNT(*) AS c
         FROM sessions s
         LEFT JOIN host_states hs ON hs.name = s.host
         WHERE s.group_id = ? AND s.state = 'working' AND COALESCE(hs.online, 1) = 1`,
      )
      .get(groupId) as { c: number } | null;
    return Number(row?.c ?? 0);
  }

  findHibernatableCandidates(
    groupId: string,
    minIdleMs: number,
    excludeIds: Iterable<string> = [],
  ): SessionRecord[] {
    const excluded = new Set(excludeIds);
    const nowMs = Date.now();
    const rows = this.db
      .query(
        `SELECT s.*
         FROM sessions s
         LEFT JOIN host_states hs ON hs.name = s.host
         WHERE s.group_id = ?
           AND s.state = 'idle'
           AND s.mode = 'managed'
           AND s.transport = 'rex'
           AND COALESCE(hs.online, 1) = 1
           AND (
             (s.native_id IS NOT NULL AND s.native_id != '')
             OR (s.resume_command_json IS NOT NULL AND s.resume_command_json != '' AND s.resume_command_json != '[]')
           )
           AND NOT EXISTS (
             SELECT 1 FROM deliveries d
             WHERE d.target_session = s.id AND d.status IN ('pending', 'delivering')
           )
         ORDER BY
           s.updated_at ASC,
           s.id ASC`,
      )
      .all(groupId) as Record<string, unknown>[];

    const out: SessionRecord[] = [];
    for (const r of rows) {
      const s = this.mapSession(r);
      if (excluded.has(s.id)) continue;
      const updatedMs = Date.parse(s.updated_at);
      if (Number.isFinite(updatedMs) && nowMs - updatedMs >= minIdleMs) {
        out.push(s);
      }
    }
    return out;
  }

  wakeIsCurrent(s: SessionRecord, epoch: number) {
    const g = this.getGroup(s.group_id);
    return !!g && !g.stopped && g.last_trace_id === epoch && this.getSession(s.id)?.state === "idle";
  }
  session(id: string) {
    const s = this.getSession(id);
    if (!s) throw new HttpError(404, "Unknown session");
    return s;
  }
  grant(id: string, hash: string) {
    this.db.query("INSERT OR IGNORE INTO session_allowed_blobs VALUES (?,?)").run(id, hash);
  }
  allowed(id: string, hash: string) {
    return !!this.db.query("SELECT 1 FROM session_allowed_blobs WHERE session_id=? AND sha256=?").get(id, hash);
  }
  grantTree(id: string, hash: string) {
    const tree = this.cas.tree(hash);
    for (const e of tree) this.grant(id, e.sha256);
    return tree;
  }
  private traces(where: string, ...args: (number | string)[]) {
    return this.traceQuery("WHERE " + where + " ORDER BY t.id", ...args);
  }
  private traceQuery(clause: string, ...args: (number | string)[]) {
    const rows = this.db.query("SELECT t.* FROM traces t " + clause).all(...args) as (Omit<
      Trace,
      "minhash" | "seen_trace_ids" | "skipped"
    > & { skipped_json: string; minhash_json: string; seen_trace_ids_json: string })[];
    return rows.map(({ skipped_json, minhash_json, seen_trace_ids_json, ...t }): Trace => ({
      ...t,
      skipped: JSON.parse(skipped_json),
      minhash: JSON.parse(minhash_json),
      seen_trace_ids: JSON.parse(seen_trace_ids_json),
    }));
  }
  trace(id: number) {
    const t = this.traces("id=?", id)[0];
    if (!t) throw new HttpError(404, "Unknown trace");
    return t;
  }
  latest(group: string) {
    return this.traces(
      "id IN (SELECT latest_trace_id FROM sessions WHERE group_id=?) AND group_id=?",
      group,
      group,
    );
  }
  private seen(id: string) {
    return this.traceQuery(
      "JOIN session_seen_traces s ON s.trace_id=t.id WHERE s.session_id=? ORDER BY s.first_seen_at DESC, s.trace_id DESC",
      id,
    );
  }
  slots(id: string) {
    return this.db.query("SELECT * FROM peer_slots WHERE session_id=? ORDER BY slot_index").all(id) as PeerSlot[];
  }
  private ensureSlots(s: SessionRecord, g: GroupRecord) {
    if (s.emit_seq)
      for (let i = 0; i < g.aperture_k; i++)
        this.db
          .query(
            "INSERT OR IGNORE INTO peer_slots(session_id,slot_index,kind,updated_at) VALUES (?,?,'encounter',?)",
          )
          .run(s.id, i, nowIso());
    return this.slots(s.id);
  }
  slot(id: string, value: string | number) {
    if (!["string", "number"].includes(typeof value) || !/^(slot-)?[0-7]$/.test(String(value)))
      throw new HttpError(400, "Invalid slot");
    const slot = this.slots(id).find((p) => p.slot_index === Number(String(value).replace("slot-", "")));
    if (!slot?.trace_id) throw new HttpError(409, "No snapshot mounted");
    return slot;
  }
  pin(id: string, value: string | number, on = true) {
    const s = this.session(id),
      k = this.getGroup(s.group_id)!.aperture_k;
    const slot = this.slot(id, value);
    if (on && slot.kind !== "pin" && this.slots(id).filter((p) => p.kind === "pin").length >= Math.max(1, k - 1))
      throw new HttpError(409, "At least 1 slot must remain unpinned for encounter drift; unpin a slot first");
    const kind = on ? "pin" : "encounter";
    if (slot.kind === kind) return slot;
    // A change of subscription supersedes the old pending rotation.
    this.db
      .query(
        "UPDATE peer_slots SET kind=?,staged_trace_id=NULL,pending_wake_rotation=0,updated_at=? WHERE session_id=? AND slot_index=?",
      )
      .run(kind, nowIso(), id, slot.slot_index);
    return this.slot(id, value);
  }
  private stage(p: PeerSlot, t: Trace) {
    this.db
      .query("UPDATE peer_slots SET staged_trace_id=?,pending_wake_rotation=1 WHERE session_id=? AND slot_index=?")
      .run(t.id, p.session_id, p.slot_index);
  }
  private mount(s: SessionRecord, p: PeerSlot, t: Trace) {
    this.db
      .query(
        "UPDATE peer_slots SET target_author=?,prev_trace_id=trace_id,trace_id=?,mounted_at_emit_seq=?,staged_trace_id=NULL,pending_wake_rotation=0,updated_at=? WHERE session_id=? AND slot_index=?",
      )
      .run(t.author, t.id, s.emit_seq, nowIso(), s.id, p.slot_index);
    this.db
      .query("INSERT OR IGNORE INTO session_seen_traces VALUES(?,?,?,?,?)")
      .run(s.id, t.id, t.author, t.tree_hash, nowIso());
    if (p.kind === "encounter")
      this.db.query("UPDATE sessions SET last_encounter_rotated_at=? WHERE id=?").run(Date.now(), s.id);
    this.grantTree(s.id, t.tree_hash);
  }
  private view(s: SessionRecord, g: GroupRecord) {
    const horizon: string[] = [];
    const seen = this.seen(s.id);
    const slots = this.slots(s.id)
      .filter((p) => s.emit_seq && p.trace_id)
      .map((p) => {
        const t = this.trace(p.trace_id!),
          slot = "slot-" + p.slot_index;
        const tree = this.grantTree(s.id, t.tree_hash);
        const previous = p.kind === "pin"
          ? p.prev_trace_id ? this.trace(p.prev_trace_id) : undefined
          : seen.find((x) => x.id !== t.id && similar(x, t));
        const base = this.grantTree(s.id, previous?.tree_hash ?? g.seed_work_tree_hash);
        const { diff, stat, files, added, removed } = diffSummary(base, tree, this.cas, slot);
        horizon.push(slot + "\n" + stat);
        if (t.skipped.length)
          horizon.push("[skipped: " + t.skipped.map((f) => f.path + " (" + f.size + "B)").join(", ") + "]");
        return {
          ...p,
          slot,
          tree,
          diff,
          meta: {
            slot,
            kind: p.kind,
            lineage: t.author,
            diff_base: previous ? "trace:" + previous.id : "seed",
            skipped_files: t.skipped,
            trace_id: t.id,
            seq: t.seq,
            tree_hash: t.tree_hash,
            files,
            added,
            removed,
          },
        };
      });
    return {
      session_id: s.id,
      group_id: g.id,
      aperture_k: g.aperture_k,
      emit_seq: s.emit_seq,
      parent_trace_id: s.latest_trace_id ?? s.seed_trace_id,
      input_tree_hash: g.input_tree_hash,
      genesis_locked: !s.emit_seq,
      horizon: horizon.join("\n"),
      slots,
    };
  }
  initWorkspace(id: string) {
    const s = this.session(id),
      g = this.getGroup(s.group_id)!;
    return {
      ...this.view(s, g),
      input_tree: this.grantTree(id, g.input_tree_hash),
      work_seed_tree: this.grantTree(id, s.seed_tree_hash),
    };
  }
  syncWorkspace(id: string) {
    return this.db.transaction(() => {
      const s = this.session(id),
        g = this.getGroup(s.group_id)!;
      if (!s.emit_seq) return this.view(s, g);
      const history = this.traces("group_id=? AND author<>?", g.id, id);
      const heads = new Map(history.map((t) => [t.author, t]));
      const ready =
        Date.now() - s.last_encounter_rotated_at >= g.encounter_cooldown_ms ||
        this.db
          .query("SELECT 1 FROM session_seen_traces WHERE trace_id=? AND session_id<>?")
          .get(s.latest_trace_id, id);
      for (const p of this.ensureSlots(s, g)) {
        if (p.kind === "pin") {
          const t = p.target_author && heads.get(p.target_author);
          if (t && t.id !== p.trace_id) this.mount(s, p, t);
          continue;
        }
        // A staged trace is already assigned. Consume it without sampling a second time.
        if (p.staged_trace_id) {
          this.mount(s, p, this.trace(p.staged_trace_id));
          continue;
        }
        if (p.trace_id && (!ready || s.emit_seq <= p.mounted_at_emit_seq)) continue;
        const { pool, others } = candidates(history, this.slots(id), p);
        // Keep a distinct slot if every replacement would duplicate another slot.
        const current = history.find((t) => t.id === p.trace_id);
        if (current && !others.some((o) => similar(o, current)) &&
          pool.every((t) => others.some((o) => similar(o, t)))) continue;
        const pick = choose(pool, this.seen(id), others);
        if (pick) this.mount(s, p, pick.trace);
      }
      this.db
        .query(
          "UPDATE deliveries SET status='cancelled',last_error='synced' WHERE target_session=? AND status='pending' AND event_seq IN (SELECT seq FROM events WHERE type='workspace.wake')",
        )
        .run(id);
      return this.view(s, g);
    })();
  }
  emitWorkspace(id: string, entries: CasTreeEntry[], skipped: SkippedFile[] = []) {
    if (!Array.isArray(skipped) || skipped.length > 256 || skipped.some((f) =>
      !f || !safePath(f.path) || !Number.isSafeInteger(f.size) || f.size < 0 ||
      !["exceeds_max_file_bytes", "exceeds_max_tree_bytes", "exceeds_max_tree_files"].includes(f.reason)
    )) throw new HttpError(400, "Invalid skipped files (maximum 256)");
    skipped = skipped.map(({ path, size, reason }) => ({ path, size, reason }));
    return this.db.transaction(() => {
      const s = this.session(id),
        g = this.getGroup(s.group_id)!;
      if (g.stopped) throw new HttpError(409, "Group stopped");
      const hash = this.cas.putTree(entries);
      const parent = s.latest_trace_id ?? s.seed_trace_id;
      if (hash === (s.latest_trace_id ? this.trace(s.latest_trace_id).tree_hash : s.seed_tree_hash))
        throw new HttpError(409, skipped.length ? `Empty diff (skipped ${skipped.length} oversized files)` : "Empty diff");
      const seen = this.slots(id).flatMap((p) => (p.trace_id ? [p.trace_id] : []));
      if (seen.some((n) => this.trace(n).tree_hash === hash)) throw new HttpError(409, "Exact peer clone");
      const sig = minhash(entries, this.cas.tree(g.seed_work_tree_hash), this.cas);
      const result = this.db
        .query(
          "INSERT INTO traces(group_id,author,seq,tree_hash,parent_id,seen_trace_ids_json,minhash_json,skipped_json,files_count,total_bytes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          g.id,
          id,
          s.emit_seq + 1,
          hash,
          parent,
          JSON.stringify(seen),
          JSON.stringify(sig),
          JSON.stringify(skipped),
          entries.length,
          entries.reduce((n, e) => n + e.size, 0),
          nowIso(),
        );
      const trace = this.trace(Number(result.lastInsertRowid));
      this.db
        .query(
          "UPDATE sessions SET latest_trace_id=?,emit_seq=emit_seq+1,empty_wake_streak=0,emitted_in_current_turn=1,last_activity_at=? WHERE id=?",
        )
        .run(trace.id, nowIso(), id);
      this.db.query("UPDATE groups SET last_trace_id=?,updated_at=? WHERE id=?").run(trace.id, nowIso(), g.id);
      this.grantTree(id, hash);
      this.ensureSlots(this.session(id), g);
      this.stageWakes(g, trace);
      this.emitRawEvent("workspace.emit", id, g.id, { trace_id: trace.id });
      return { trace, skipped, genesis_unlocked: s.emit_seq === 0 };
    })();
  }
  private wakeable(s: SessionRecord) {
    return (
      s.transport === "rex" &&
      (s.state === "idle" || (s.state === "stopped" && s.stop_outcome === "hibernated")) &&
      !this.db
        .query("SELECT 1 FROM deliveries WHERE target_session=? AND status IN ('pending','delivering')")
        .get(s.id)
    );
  }
  private wake(s: SessionRecord, p: PeerSlot, reason: string) {
    this.db
      .query("UPDATE sessions SET last_wake_at=?,wake_turn=1,emitted_in_current_turn=0 WHERE id=?")
      .run(Date.now(), s.id);
    this.emitTargetedEvent({
      type: "workspace.wake",
      source: "system",
      source_trust_tier: "human",
      target_session: s.id,
      payload: { reason: reason + "(slot-" + p.slot_index + ")", delivery_mode: "queue" },
    });
  }
  // Pin subscriptions are level-triggered. Only speculative encounters share the two-wake budget.
  private stageWakes(g: GroupRecord, emitted?: Trace) {
    const history = this.traces("group_id=?", g.id);
    const peers = this.listSessions({ group_id: g.id })
      .filter((s) => s.emit_seq && s.id !== emitted?.author)
      .sort((a, b) => a.last_wake_at - b.last_wake_at);
    let remaining = 2;
    for (const s of peers) {
      const slots = this.ensureSlots(s, g);
      const pin = slots.find((p) => p.kind === "pin" && p.target_author === emitted?.author);
      if (pin && emitted) {
        this.stage(pin, emitted);
        if (this.wakeable(s)) this.wake(s, pin, "pin_updated");
        continue;
      }
      const streak = s.empty_wake_streak;
      if (
        !remaining ||
        !this.wakeable(s) ||
        streak >= (emitted ? 3 : 2) ||
        (streak && Date.now() - s.last_wake_at < 30000 * 2 ** (streak - 1))
      )
        continue;
      const encounters = slots.filter((p) => p.kind === "encounter" && !p.pending_wake_rotation);
      const p =
        encounters.find((q) => q.target_author === emitted?.author) ??
        encounters.find((q) => !q.trace_id) ??
        encounters.sort((a, b) => a.updated_at.localeCompare(b.updated_at))[0];
      if (!p) continue;
      const seen = this.seen(s.id);
      const { pool, others } = candidates(history.filter((x) => x.author !== s.id), slots, p);
      let t = emitted;
      if (emitted) {
        if (p.trace_id) {
          const cluster = clusters(pool).find((c) => c.some((x) => x.id === emitted.id));
          if (!cluster || seen.some((x) => similar(x, cluster[0]))) continue;
        }
      } else {
        t = choose(pool, seen, others, true)?.trace;
      }
      if (!t) continue;
      this.stage(p, t);
      this.wake(s, p, emitted ? "encounter_rotated" : "quiescence_rematch");
      remaining--;
    }
  }
  rematch(group: string) {
    this.db.transaction(() => {
      const g = this.getGroup(group)!;
      if (
        g.stopped ||
        g.last_trace_id <= g.last_quiescence_trace_id ||
        this.countOnlineWorkingSessions(group) ||
        this.db
          .query(
            "SELECT 1 FROM deliveries d JOIN sessions s ON s.id=d.target_session WHERE group_id=? AND status IN ('pending','delivering','held')",
          )
          .get(group)
      )
        return;
      this.db.query("UPDATE groups SET last_quiescence_trace_id=last_trace_id WHERE id=?").run(group);
      this.stageWakes(g);
    })();
  }
  dag(group: string) {
    const g = this.getGroup(group);
    if (!g) throw new HttpError(404, "Unknown group");
    const sessions = this.listSessions({ group_id: group, include_retired: true });
    const history = this.traces("group_id=?", group);
    const cs = clusters(history);
    const ids = new Map(cs.flatMap((c) => c.map((t) => [t.id, c[0].id] as const)));
    const traces = history.map((t) => ({ ...t, cluster_id: ids.get(t.id)! }));
    return {
      group: g,
      sessions,
      traces,
      slots: sessions.flatMap((s) => this.slots(s.id)),
      clusters: cs.map((c) => ({ cluster_id: c[0].id, trace_ids: c.map((t) => t.id) })),
    };
  }
}

function similar(a: Trace, b: Trace) {
  return similarity(a.minhash, b.minhash) > 0.8;
}
function candidates(history: Trace[], slots: PeerSlot[], slot: PeerSlot) {
  const occupied = new Set(slots.flatMap((p) => [p.trace_id, p.staged_trace_id]));
  const pool = history.filter((t) => !occupied.has(t.id));
  const others = history.filter((t) => occupied.has(t.id) && t.id !== slot.trace_id);
  return { pool, others };
}

export function clusters(traces: Trace[]) {
  const parts: Trace[][] = [];
  for (const t of [...traces].sort((a, b) => a.id - b.id)) {
    let best: Trace[] | undefined;
    let score = 0.8;
    for (const c of parts) {
      const value = similarity(t.minhash, c[0].minhash);
      if (value > score) {
        best = c;
        score = value;
      }
    }
    if (best) best.push(t);
    else parts.push([t]);
  }
  return parts;
}

export function choose(pool: Trace[], seen: Trace[], mounted: Trace[], unseenOnly = false) {
  const seenIds = new Set(seen.map((t) => t.id));
  let rank = Infinity;
  const best: { cluster: number; eligible: Trace[] }[] = [];
  for (const c of clusters(pool)) {
    const fresh = c.filter((t) => !seenIds.has(t.id));
    if (unseenOnly && !fresh.length) continue;
    const known = fresh.length < c.length || seen.some((s) => similar(s, c[0]));
    const tier = !known ? 0 : fresh.length ? 1 : 2;
    const value = tier + (mounted.some((m) => similar(m, c[0])) ? 3 : 0);
    if (value > rank) continue;
    if (value < rank) best.length = 0;
    rank = value;
    best.push({ cluster: c[0].id, eligible: fresh.length ? fresh : c });
  }
  if (!best.length) return;
  const { cluster, eligible } = best[Math.floor(Math.random() * best.length)];
  const newest = eligible.reverse();
  let draw = Math.random() * newest.reduce((sum, _, i) => sum + 1 / (i + 1), 0);
  for (let i = 0; i < newest.length - 1; i++) {
    draw -= 1 / (i + 1);
    if (draw < 0) return { trace: newest[i], cluster, rank };
  }
  return { trace: newest[newest.length - 1], cluster, rank };
}

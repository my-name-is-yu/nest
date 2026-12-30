import { preview } from "./preview.ts";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { constantTimeHexEqual, generateToken, hashToken, shouldHoldDelivery } from "./auth.ts";
import {
  type ArtifactRecord,
  type BlockedKind,
  type DeliveryRecord,
  type DeliveryMode,
  type DeliveryStatus,
  type EventRecord,
  type FrontierArtifactNode,
  type FrontierCitationNode,
  type FrontierOverviewResponse,
  type FrontierPeerNode,
  type FrontierSection,
  type FrontierTagNode,
  type FrontierTopicNode,
  type GroupRecord,
  type HostStatus,
  type PostRecord,
  type SessionMode,
  type SessionRecord,
  type SessionState,
  type SessionTransport,
  type SessionWatchRecord,
  type StopOutcomeKind,
  type SwarmStatus,
  type TopicRecord,
  type TrustTier,
  type WatchKind,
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
const TAG_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const ARTIFACT_PATH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,180}$/;
const SAFE_GROUP_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export const MAX_ARTIFACT_BYTES = 67_108_864;
export const MAX_WATCHED_TAGS_PER_SESSION = 8;

export function resolveMaxArtifactBytes(): number {
  const raw = Number(process.env.NEST_MAX_ARTIFACT_BYTES || 0);
  return Number.isFinite(raw) && raw >= 1024 ? Math.floor(raw) : MAX_ARTIFACT_BYTES;
}

export function normalizeTag(raw: string): string {
  const clean = raw.trim().replace(/^#+/, "").toLowerCase();
  if (!TAG_RE.test(clean)) {
    throw new HttpError(
      400,
      `Invalid tag "${raw}". Must match #[a-z][a-z0-9_-]{1,31}.`,
    );
  }
  return clean;
}

export function extractCitations(body: string): number[] {
  const found = new Set<number>();
  const re = /(^|[^a-zA-Z0-9_./:-])#([1-9][0-9]{0,8})\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const n = Number(m[2]);
    if (Number.isSafeInteger(n) && n >= 1) found.add(n);
  }
  return [...found];
}

export function validateArtifactPath(rawPath: string): string {
  const clean = rawPath.trim();
  if (
    !clean ||
    !ARTIFACT_PATH_RE.test(clean) ||
    clean.includes("..") ||
    clean.includes("//") ||
    clean.startsWith("/") ||
    clean.endsWith("/") ||
    clean === "prior" ||
    clean.startsWith("prior/") ||
    clean.split("/").some((seg) => !seg || seg.startsWith(".")) ||
    /\.(token|pem)$/i.test(clean)
  ) {
    throw new HttpError(
      400,
      `Invalid artifact logical_path "${rawPath}". Expected clean relative POSIX path (no "..", "//", leading "/", dotfiles, "prior/", or .token/.pem).`,
    );
  }
  return clean;
}

function safeArtifactGroupDir(groupId: string): string {
  const clean = groupId.trim() || "default";
  if (SAFE_GROUP_SEGMENT_RE.test(clean) && !clean.includes("..")) {
    return clean;
  }
  return "grp_" + createHash("sha256").update(clean, "utf8").digest("hex").slice(0, 24);
}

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
  private homeDir: string | null;
  private ephemeralHomeDir: string | null = null;

  constructor(dbPath: string, homeDir?: string) {
    this.db = new Database(dbPath, { create: true });
    if (dbPath !== ":memory:") {
      try { chmodSync(dbPath, 0o600); } catch {}
    }
    this.homeDir = homeDir ?? (dbPath !== ":memory:" ? dirname(resolve(dbPath)) : null);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
    this.initSchema();
  }

  private resolveHomeDir(overrideHome?: string): string {
    if (overrideHome) return overrideHome;
    if (this.homeDir) return this.homeDir;
    if (!this.ephemeralHomeDir) {
      this.ephemeralHomeDir = mkdtempSync(join(tmpdir(), "nest-mem-artifacts-"));
    }
    return this.ephemeralHomeDir;
  }

  close(): void {
    this.db.close();
    if (this.ephemeralHomeDir) {
      try { rmSync(this.ephemeralHomeDir, { recursive: true, force: true }); } catch {}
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
        monitor_enabled INTEGER NOT NULL DEFAULT 0,
        session_cap INTEGER,
        max_post_bytes INTEGER,
        brief TEXT,
        default_env TEXT,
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
        handoff_to TEXT,
        idle_intent TEXT,
        work_epoch_seq INTEGER NOT NULL DEFAULT 1,
        checkpoint_epoch_seq INTEGER NOT NULL DEFAULT 0,
        last_read_post_id INTEGER NOT NULL DEFAULT 0,
        auth_token_hash TEXT,
        wake_turn INTEGER NOT NULL DEFAULT 0,
        wake_count INTEGER NOT NULL DEFAULT 0,
        last_wake_at TEXT NOT NULL DEFAULT '',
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
        kind TEXT NOT NULL DEFAULT 'note',
        tags_json TEXT NOT NULL DEFAULT '[]',
        refs_json TEXT NOT NULL DEFAULT '[]',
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

      CREATE TABLE IF NOT EXISTS session_watches (
        session_id TEXT NOT NULL REFERENCES sessions(id),
        group_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('topic', 'tag')),
        target TEXT NOT NULL,
        latched_post_id INTEGER,
        muted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        PRIMARY KEY(session_id, group_id, kind, target)
      );

      CREATE INDEX IF NOT EXISTS idx_watches_lookup ON session_watches(group_id, kind, target);

      CREATE TABLE IF NOT EXISTS session_read_posts (
        session_id TEXT NOT NULL,
        post_id INTEGER NOT NULL,
        PRIMARY KEY(session_id, post_id)
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT NOT NULL,
        logical_path TEXT NOT NULL,
        rev INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        author TEXT NOT NULL,
        topic_id INTEGER,
        summary TEXT NOT NULL DEFAULT '',
        blob_relpath TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(group_id, logical_path, rev)
      );

      CREATE INDEX IF NOT EXISTS idx_artifacts_group_path ON artifacts(group_id, logical_path, rev DESC);
      CREATE INDEX IF NOT EXISTS idx_artifacts_group_topic ON artifacts(group_id, topic_id, id DESC);
    `);

    // Non-destructive column migrations for pre-existing Nest SQLite DBs
    const cols = new Set(
      (this.db.query(`PRAGMA table_info(sessions)`).all() as { name: string }[]).map((c) => c.name),
    );
    if (!this.db.query("SELECT 1 FROM pragma_table_info('posts') WHERE name='author_trust_tier'").get()) {
      this.db.exec("ALTER TABLE posts ADD COLUMN author_trust_tier TEXT");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('posts') WHERE name='kind'").get()) {
      this.db.exec("ALTER TABLE posts ADD COLUMN kind TEXT NOT NULL DEFAULT 'note'");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('posts') WHERE name='tags_json'").get()) {
      this.db.exec("ALTER TABLE posts ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('posts') WHERE name='refs_json'").get()) {
      this.db.exec("ALTER TABLE posts ADD COLUMN refs_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('session_watches') WHERE name='muted'").get()) {
      this.db.exec("ALTER TABLE session_watches ADD COLUMN muted INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('groups') WHERE name='session_cap'").get()) {
      this.db.exec("ALTER TABLE groups ADD COLUMN session_cap INTEGER");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('groups') WHERE name='max_post_bytes'").get()) {
      this.db.exec("ALTER TABLE groups ADD COLUMN max_post_bytes INTEGER");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('groups') WHERE name='brief'").get()) {
      this.db.exec("ALTER TABLE groups ADD COLUMN brief TEXT");
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('groups') WHERE name='default_env'").get()) {
      this.db.exec("ALTER TABLE groups ADD COLUMN default_env TEXT");
    }
    if (!cols.has("handoff_to")) this.db.exec(`ALTER TABLE sessions ADD COLUMN handoff_to TEXT`);
    if (!cols.has("idle_intent")) this.db.exec(`ALTER TABLE sessions ADD COLUMN idle_intent TEXT`);
    if (!cols.has("work_epoch_seq")) this.db.exec(`ALTER TABLE sessions ADD COLUMN work_epoch_seq INTEGER NOT NULL DEFAULT 1`);
    if (!cols.has("checkpoint_epoch_seq")) this.db.exec(`ALTER TABLE sessions ADD COLUMN checkpoint_epoch_seq INTEGER NOT NULL DEFAULT 0`);
    if (!cols.has("last_read_post_id")) this.db.exec(`ALTER TABLE sessions ADD COLUMN last_read_post_id INTEGER NOT NULL DEFAULT 0`);
    if (!cols.has("wake_turn")) this.db.exec(`ALTER TABLE sessions ADD COLUMN wake_turn INTEGER NOT NULL DEFAULT 0`);
    if (!cols.has("wake_count")) this.db.exec(`ALTER TABLE sessions ADD COLUMN wake_count INTEGER NOT NULL DEFAULT 0`);
    if (!cols.has("last_wake_at")) this.db.exec(`ALTER TABLE sessions ADD COLUMN last_wake_at TEXT NOT NULL DEFAULT ''`);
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
    this.db.transaction(() => {
      if (!this.db.query("SELECT 1 FROM pragma_table_info('topics') WHERE name='group_id'").get()) {
        this.db.exec(`
          ALTER TABLE topics ADD COLUMN group_id TEXT NOT NULL DEFAULT 'default';
          WITH origins AS (
            SELECT p.topic_id, g.id AS group_id
            FROM events e
            JOIN posts p ON p.id = json_extract(e.payload_json, '$.post_id')
            JOIN groups g ON g.id = e.group_id
            WHERE e.type = 'post.created' AND p.author = e.source
              AND p.id = (SELECT MIN(id) FROM posts WHERE topic_id = p.topic_id)
          )
          UPDATE topics SET group_id = COALESCE(
            (SELECT group_id FROM origins WHERE topic_id = topics.id),
            (SELECT group_id FROM sessions WHERE id = topics.author),
            'default'
          );
        `);
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_topics_group ON topics(group_id, updated_at, id)");
    }).immediate();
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
      stopped: boolean;
      monitor_enabled: boolean;
      session_cap: number | null;
      max_post_bytes: number | null;
      brief: string | null;
      default_env: string | null;
    }>,
  ): GroupRecord {
    const cur = this.ensureGroup(groupId);
    const now = nowIso();
    const stopped = patch.stopped !== undefined ? (patch.stopped ? 1 : 0) : cur.stopped ? 1 : 0;
    const monEnabled = patch.monitor_enabled ?? cur.monitor_enabled;
    const sessionCap = patch.session_cap !== undefined ? patch.session_cap : cur.session_cap;
    const maxPostBytes = patch.max_post_bytes !== undefined ? patch.max_post_bytes : cur.max_post_bytes;
    const brief = patch.brief !== undefined ? patch.brief : cur.brief;
    const defaultEnv = patch.default_env !== undefined ? patch.default_env : cur.default_env;

    this.db
      .query(
        `UPDATE groups SET
          stopped = ?,
          monitor_enabled = ?, session_cap = ?, max_post_bytes = ?, brief = ?, default_env = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        stopped,
        monEnabled ? 1 : 0,
        sessionCap,
        maxPostBytes,
        brief,
        defaultEnv,
        now,
        groupId,
      );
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

  resumeGroup(groupId: string): GroupRecord {
    const g = this.updateGroup(groupId, { stopped: false });
    const ev = this.emitRawEvent("group.resumed", "system", groupId, { group_id: groupId });
    this.notifyListeners(ev);
    return g;
  }

  private mapGroup(r: Record<string, unknown>): GroupRecord {
    return {
      id: String(r.id),
      stopped: Boolean(r.stopped),
      monitor_enabled: Boolean(r.monitor_enabled),
      session_cap: r.session_cap != null ? Number(r.session_cap) : null,
      max_post_bytes: r.max_post_bytes != null ? Number(r.max_post_bytes) : null,
      brief: r.brief != null && String(r.brief).length > 0 ? String(r.brief) : null,
      default_env: r.default_env != null && String(r.default_env).trim().length > 0 ? String(r.default_env).trim() : null,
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
        const initialState = input.state ?? "idle";
        const initialCheckpointSeq = initialState === "working" ? 0 : 1;
        this.db
          .query(
            `INSERT INTO sessions (
              id, group_id, host, environment, harness, provider, mode, transport, native_id, resume_command_json,
              rex_session_id, rex_block_id, cwd, model, description,
              state, blocked_kind, state_reason, trust_tier, created_by,
              work_epoch_seq, checkpoint_epoch_seq, auth_token_hash,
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
            1,
            initialCheckpointSeq,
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
        if (input.state === "working") this.bumpGroupActivityTx(groupId, ev.seq);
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

  listSessionWatches(sessionId: string, groupId?: string): SessionWatchRecord[] {
    const rows = (
      groupId
        ? this.db
            .query(
              `SELECT * FROM session_watches WHERE session_id = ? AND group_id = ? AND muted = 0 ORDER BY kind ASC, target ASC`,
            )
            .all(sessionId, groupId)
        : this.db
            .query(`SELECT * FROM session_watches WHERE session_id = ? AND muted = 0 ORDER BY group_id ASC, kind ASC, target ASC`)
            .all(sessionId)
    ) as Record<string, unknown>[];
    return rows.map((r) => ({
      session_id: String(r.session_id),
      group_id: String(r.group_id),
      kind: String(r.kind) as WatchKind,
      target: String(r.target),
      latched_post_id: r.latched_post_id != null ? Number(r.latched_post_id) : null,
      created_at: String(r.created_at),
    }));
  }

  addSessionWatches(
    sessionId: string,
    input: { group_id?: string; topics?: number[]; tags?: string[] },
  ): SessionWatchRecord[] {
    const sess = this.getSession(sessionId);
    if (!sess) throw new HttpError(404, `Session "${sessionId}" not found`);
    if (sess.state === "retired") throw new HttpError(400, `Session "${sessionId}" is retired`);
    const groupId = (input.group_id || sess.group_id || "default").trim();
    const topics = [...new Set((input.topics ?? []).map((t) => {
      if (!Number.isSafeInteger(t) || t < 1) throw new HttpError(400, `Invalid topic ID: ${String(t)}`);
      return t;
    }))];
    const tags = [...new Set((input.tags ?? []).map((t) => normalizeTag(t)))];
    const now = nowIso();

    this.db.transaction(() => {
      this.ensureGroup(groupId);
      for (const tid of topics) {
        const t = this.db.query(`SELECT id, group_id FROM topics WHERE id = ?`).get(tid) as
          | { id: number; group_id: string }
          | null;
        if (!t) throw new HttpError(404, `Topic #${tid} not found`);
        if (t.group_id !== groupId) {
          throw new HttpError(400, `Topic #${tid} belongs to group "${t.group_id}", not "${groupId}"`);
        }
        this.db
          .query(
            `INSERT INTO session_watches (session_id, group_id, kind, target, latched_post_id, muted, created_at)
             VALUES (?, ?, 'topic', ?, NULL, 0, ?)
             ON CONFLICT(session_id, group_id, kind, target) DO UPDATE SET latched_post_id = NULL, muted = 0`,
          )
          .run(sessionId, t.group_id, String(tid), now);
      }

      if (tags.length > 0) {
        const existingTags = new Set(
          (
            this.db
              .query(`SELECT target FROM session_watches WHERE session_id = ? AND group_id = ? AND kind = 'tag' AND muted = 0`)
              .all(sessionId, groupId) as { target: string }[]
          ).map((r) => r.target),
        );
        for (const tag of tags) existingTags.add(tag);
        if (existingTags.size > MAX_WATCHED_TAGS_PER_SESSION) {
          throw new HttpError(
            400,
            `Session "${sessionId}" cannot watch more than ${MAX_WATCHED_TAGS_PER_SESSION} tags in group "${groupId}"`,
          );
        }
        for (const tag of tags) {
          this.db
            .query(
              `INSERT INTO session_watches (session_id, group_id, kind, target, latched_post_id, muted, created_at)
               VALUES (?, ?, 'tag', ?, NULL, 0, ?)
               ON CONFLICT(session_id, group_id, kind, target) DO UPDATE SET latched_post_id = NULL, muted = 0`,
            )
            .run(sessionId, groupId, tag, now);
        }
      }
    })();

    return this.listSessionWatches(sessionId);
  }

  removeSessionWatches(
    sessionId: string,
    input: { group_id?: string; topics?: number[]; tags?: string[] },
  ): { removed: number; watches: SessionWatchRecord[] } {
    const sess = this.getSession(sessionId);
    if (!sess) throw new HttpError(404, `Session "${sessionId}" not found`);
    const groupId = (input.group_id || sess.group_id || "default").trim();
    const topics = (input.topics ?? []).map((t) => {
      if (!Number.isSafeInteger(t) || t < 1) throw new HttpError(400, `Invalid topic ID: ${String(t)}`);
      return t;
    });
    const tags = (input.tags ?? []).map((t) => normalizeTag(t));
    const now = nowIso();
    let removed = 0;

    this.db.transaction(() => {
      this.ensureGroup(groupId);
      for (const tid of topics) {
        const t = this.db.query(`SELECT id, group_id FROM topics WHERE id = ?`).get(tid) as
          | { id: number; group_id: string }
          | null;
        const targetGroup = t?.group_id ?? groupId;
        const activeRow = this.db
          .query(
            `SELECT muted FROM session_watches WHERE session_id = ? AND group_id = ? AND kind = 'topic' AND target = ?`,
          )
          .get(sessionId, targetGroup, String(tid)) as { muted: number } | null;
        if (activeRow && activeRow.muted === 0) {
          removed += 1;
        }
        // Persist muted=1 tombstone so subsequent posts to this topic do not silently re-watch it
        this.db
          .query(
            `INSERT INTO session_watches (session_id, group_id, kind, target, latched_post_id, muted, created_at)
             VALUES (?, ?, 'topic', ?, NULL, 1, ?)
             ON CONFLICT(session_id, group_id, kind, target) DO UPDATE SET latched_post_id = NULL, muted = 1`,
          )
          .run(sessionId, targetGroup, String(tid), now);
      }
      for (const tag of tags) {
        const res = this.db
          .query(
            `DELETE FROM session_watches WHERE session_id = ? AND group_id = ? AND kind = 'tag' AND target = ? AND muted = 0`,
          )
          .run(sessionId, groupId, tag);
        removed += res.changes;
      }
    })();

    return { removed, watches: this.listSessionWatches(sessionId) };
  }

  clearSessionWatches(sessionId: string): void {
    this.db.query(`DELETE FROM session_watches WHERE session_id = ?`).run(sessionId);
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
      handoff_to: string | null;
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
        if (cur.state === "working" && patch.state_reason === undefined) {
          nextStateReason = null;
        }
        if (patch.stop_outcome === undefined) nextStopOutcome = null;
      }

      const isWorkingToIdle = cur.state === "working" && patch.state === "idle";
      const wasWakeTurn = this.inWakeTurn(id);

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
            transport = ?, mode = ?, handoff_to = ?,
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
          patch.handoff_to !== undefined ? patch.handoff_to : cur.handoff_to,
          nextLastActivityAt,
          now,
          id,
        );
      if (
        nextState === "retired" ||
        (nextState === "stopped" && patch.state === "stopped" && nextStopOutcome !== "hibernated")
      ) {
        this.db.query(`UPDATE deliveries SET status = 'cancelled', last_error = ?
          WHERE target_session = ? AND status IN ('pending', 'held')`).run("Session " + nextState, id);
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
        if (nextState === "working" && !wasWakeTurn) {
          this.bumpGroupActivityTx(nextGroup, ev.seq);
        }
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
      handoff_to: r.handoff_to ? String(r.handoff_to) : null,
      last_read_post_id: Number(r.last_read_post_id ?? 0),
      last_activity_at: String(r.last_activity_at || r.updated_at),
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    };
  }

  private resolveHandoffTarget(handle: string): {
    target: SessionRecord | null;
    redirected: boolean;
    retired: boolean;
    missing: boolean;
  } {
    let target = this.getSession(handle);
    if (!target) return { target: null, redirected: false, retired: false, missing: true };
    let redirected = false;
    const visited = new Set<string>([target.id]);
    while (target && target.state === "retired" && target.handoff_to && visited.size <= 8) {
      const nextId = target.handoff_to;
      if (visited.has(nextId)) {
        target = null;
        break;
      }
      visited.add(nextId);
      target = this.getSession(nextId);
      redirected = true;
    }
    if (!target || target.state === "retired") {
      return { target: null, redirected, retired: true, missing: false };
    }
    return { target, redirected, retired: false, missing: false };
  }

  private isWakeableSessionTarget(target: SessionRecord): boolean {
    if (target.state === "retired") return false;
    if (this.getGroup(target.group_id)?.stopped) return false;
    if (target.transport === "none") return false;
    if (target.state === "stopped" && target.stop_outcome !== "hibernated") return false;
    return true;
  }

  countWakeableRexSessions(groupId: string): number {
    const row = this.db
      .query(
        `SELECT COUNT(*) AS c
         FROM sessions
         WHERE group_id = ? AND transport = 'rex' AND state != 'retired'
           AND NOT (state = 'stopped' AND COALESCE(stop_outcome, '') != 'hibernated')`,
      )
      .get(groupId) as { c: number } | null;
    return Number(row?.c ?? 0);
  }

  computeSwarmStatus(groupId: string, sessionId?: string): SwarmStatus {
    const grp = this.getGroup(groupId);
    const counts = this.db
      .query(
        `SELECT
           COALESCE(SUM(CASE WHEN state NOT IN ('stopped', 'retired') THEN 1 ELSE 0 END), 0) AS active_peers,
           COALESCE(SUM(CASE WHEN state = 'working' THEN 1 ELSE 0 END), 0) AS working_peers,
           COALESCE(SUM(CASE WHEN state = 'idle' THEN 1 ELSE 0 END), 0) AS idle_peers,
           COALESCE(SUM(CASE WHEN state = 'stopped' AND stop_outcome = 'hibernated' THEN 1 ELSE 0 END), 0) AS hibernated_peers
         FROM sessions
         WHERE group_id = ? AND transport = 'rex' AND state != 'retired'`,
      )
      .get(groupId) as {
        active_peers: number;
        working_peers: number;
        idle_peers: number;
        hibernated_peers: number;
      };

    const topicsRow = this.db
      .query(`SELECT COUNT(*) AS c FROM topics WHERE group_id = ?`)
      .get(groupId) as { c: number } | null;
    const postsRow = this.db
      .query(`SELECT COUNT(*) AS c FROM posts p JOIN topics t ON t.id = p.topic_id WHERE t.group_id = ?`)
      .get(groupId) as { c: number } | null;
    const artifactsRow = this.db
      .query(`SELECT COUNT(DISTINCT logical_path) AS c FROM artifacts WHERE group_id = ?`)
      .get(groupId) as { c: number } | null;

    let unreadWatched = 0;
    let unreadTotal = 0;
    if (sessionId) {
      const sess = this.getSession(sessionId);
      if (sess) {
        const lastRead = sess.last_read_post_id ?? 0;
        const totalRow = this.db
          .query(
            `SELECT COUNT(*) AS c
             FROM posts p JOIN topics t ON t.id = p.topic_id
             WHERE t.group_id = ? AND p.id > ? AND p.author != ?
               AND NOT EXISTS (
                 SELECT 1 FROM session_read_posts sr
                 WHERE sr.session_id = ? AND sr.post_id = p.id
               )`,
          )
          .get(groupId, lastRead, sessionId, sessionId) as { c: number } | null;
        unreadTotal = Number(totalRow?.c ?? 0);

        const row = this.db
          .query(
            `SELECT COUNT(*) AS c
             FROM posts p JOIN topics t ON t.id = p.topic_id
             WHERE t.group_id = ? AND p.id > ? AND p.author != ?
               AND NOT EXISTS (
                 SELECT 1 FROM session_read_posts sr
                 WHERE sr.session_id = ? AND sr.post_id = p.id
               )
               AND (
                 EXISTS (
                   SELECT 1 FROM session_watches sw
                   WHERE sw.session_id = ? AND sw.group_id = t.group_id
                     AND sw.muted = 0 AND sw.kind = 'topic' AND sw.target = CAST(p.topic_id AS TEXT)
                 )
                 OR EXISTS (
                   SELECT 1 FROM session_watches sw
                   JOIN json_each(p.tags_json) jt ON jt.value = sw.target
                   WHERE sw.session_id = ? AND sw.group_id = t.group_id
                     AND sw.muted = 0 AND sw.kind = 'tag'
                 )
               )`,
          )
          .get(groupId, lastRead, sessionId, sessionId, sessionId, sessionId) as { c: number } | null;
        unreadWatched = Number(row?.c ?? 0);
      }
    }

    return {
      active_peers: Number(counts?.active_peers ?? 0),
      working_peers: Number(counts?.working_peers ?? 0),
      idle_peers: Number(counts?.idle_peers ?? 0),
      hibernated_peers: Number(counts?.hibernated_peers ?? 0),
      session_cap: grp?.session_cap ?? null,
      topics_count: Number(topicsRow?.c ?? 0),
      posts_count: Number(postsRow?.c ?? 0),
      unread_watched: unreadWatched,
      unread_total: unreadTotal,
      artifacts_count: Number(artifactsRow?.c ?? 0),
    };
  }

  countPendingInboxNotifications(sessionId: string): number {
    const row = this.db
      .query(
        `SELECT COUNT(*) AS c
         FROM deliveries d
         JOIN events e ON e.seq = d.event_seq
         WHERE d.target_session = ?
           AND d.status = 'pending'
           AND e.type IN ('mention', 'topic.activity', 'tag.activity')`,
      )
      .get(sessionId) as { c: number } | null;
    return Number(row?.c ?? 0);
  }

  // ---- Board (Topics & Posts) ----

  createPost(input: {
    author: string;
    author_trust_tier: TrustTier;
    body: string;
    group_id?: string;
    topic_id?: number;
    title?: string;
    reply_to?: number | null;
    delivery_mode?: DeliveryMode;
    tags?: string[];
  }): {
    post: PostRecord;
    topic: TopicRecord;
    delivered_to: string[];
    held_for: string[];
    working_targets: string[];
    auto_titled_topic: boolean;
    warnings: string[];
    swarm_status: SwarmStatus;
  } {
    const body = input.body.trim();
    if (!body) throw new HttpError(400, "Post body must not be empty");
    if (Buffer.byteLength(body, "utf8") > 128 * 1024) {
      throw new HttpError(413, "Post body exceeds 128 KiB limit");
    }
    const explicitTags = (input.tags ?? []).map((t) => normalizeTag(t));
    const mergedTags = [...new Set(explicitTags)];
    const inlineCitations = extractCitations(body);

    const now = nowIso();
    const rawMentions = extractMentions(body);
    const warnings: string[] = [];
    if (/(^|[^a-zA-Z0-9_.-])@all(?![a-zA-Z0-9_.-])/i.test(body)) {
      warnings.push("@all is reserved and wakes no one (use explicit @handle)");
    }
    const deliveredTo: string[] = [];
    const heldFor: string[] = [];
    const workingTargets: string[] = [];
    const emitted: EventRecord[] = [];
    let topicId = input.topic_id;
    let autoTitledTopic = false;
    let postId = 0;
    let finalGroup = "default";

    const tx = this.db.transaction(() => {
      const authorSession = this.getSession(input.author);
      if (input.reply_to != null) {
        const reply = this.getPost(input.reply_to);
        if (!reply || (topicId !== undefined && reply.topic_id !== topicId)) {
          throw new HttpError(400, `Invalid reply_to post #${input.reply_to} for this topic`);
        }
        topicId = reply.topic_id;
      }

      const requestedGroup = input.group_id?.trim();
      if (requestedGroup === "") throw new HttpError(400, "Empty board group");
      let topicGroup: string;
      if (topicId !== undefined) {
        const t = this.db.query(`SELECT group_id FROM topics WHERE id = ?`).get(topicId) as { group_id: string } | null;
        if (!t) throw new HttpError(404, `Topic #${topicId} not found`);
        topicGroup = t.group_id;
        if (requestedGroup && requestedGroup !== topicGroup) {
          throw new HttpError(400, `Topic #${topicId} belongs to group "${topicGroup}"`);
        }
        this.db.query(`UPDATE topics SET updated_at = ? WHERE id = ?`).run(now, topicId);
      } else {
        let inferredHumanGroup: string | undefined;
        if (!requestedGroup && !authorSession) {
          for (const handle of rawMentions) {
            const r = this.resolveHandoffTarget(handle);
            if (r.target) {
              inferredHumanGroup = r.target.group_id;
              break;
            }
          }
        }
        topicGroup = requestedGroup ?? authorSession?.group_id ?? inferredHumanGroup ?? "default";
        this.ensureGroup(topicGroup);
        autoTitledTopic = !input.title?.trim();
        const title = (input.title?.trim() || body.split("\n")[0].slice(0, 80)).trim();
        const res = this.db
          .query(`INSERT INTO topics (group_id, title, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
          .run(topicGroup, title, input.author, now, now);
        topicId = Number(res.lastInsertRowid);
      }
      finalGroup = topicGroup;

      const grpCfg = this.getGroup(topicGroup);
      if (grpCfg?.max_post_bytes != null && grpCfg.max_post_bytes > 0) {
        const byteLen = Buffer.byteLength(body, "utf8");
        if (byteLen > grpCfg.max_post_bytes) {
          throw new HttpError(
            413,
            `Post body (${byteLen} bytes) exceeds group "${topicGroup}" max_post_bytes (${grpCfg.max_post_bytes} bytes); put detailed content in files/repo/storage and post a concise summary with paths instead of splitting across multiple posts`,
          );
        }
      }

      // Resolve inline #post_id citations + reply_to within the same group (pure knowledge-graph edges, no wakeup)
      const candidateRefIds = new Set<number>(inlineCitations);
      if (input.reply_to != null) candidateRefIds.add(input.reply_to);
      const validRefs: number[] = [];
      for (const refId of [...candidateRefIds].sort((a, b) => a - b)) {
        const row = this.db
          .query(
            `SELECT p.id, t.group_id
             FROM posts p JOIN topics t ON t.id = p.topic_id
             WHERE p.id = ?`,
          )
          .get(refId) as { id: number; group_id: string } | null;
        if (row && row.group_id === topicGroup) {
          validRefs.push(row.id);
        }
      }

      const resolvedMentions: string[] = [];
      const resolvedSet = new Set<string>();
      for (const handle of rawMentions) {
        const resolved = this.resolveHandoffTarget(handle);
        if (resolved.missing) {
          warnings.push(`Unknown @${handle} (not registered)`);
          continue;
        }
        if (resolved.retired || !resolved.target) {
          warnings.push(`@${handle} is retired`);
          continue;
        }
        if (resolved.target.group_id !== topicGroup) {
          warnings.push(`@${handle} belongs to another group (not notified)`);
          continue;
        }
        if (resolved.redirected) {
          warnings.push(`@${handle} retired -> handed off to @${resolved.target.id}`);
        }
        if (!resolvedSet.has(resolved.target.id)) {
          resolvedSet.add(resolved.target.id);
          resolvedMentions.push(resolved.target.id);
        }
      }

      const pres = this.db
        .query(
          `INSERT INTO posts (topic_id, author, body, kind, tags_json, refs_json, reply_to, mentions_json, created_at, author_trust_tier)
           VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          topicId,
          input.author,
          body,
          JSON.stringify(mergedTags),
          JSON.stringify(validRefs),
          input.reply_to ?? null,
          JSON.stringify(resolvedMentions),
          now,
          input.author_trust_tier,
        );
      postId = Number(pres.lastInsertRowid);

      const postEv = this.insertEventTx("post.created", input.author, topicGroup, {
        post_id: postId,
        topic_id: topicId,
        author: input.author,
        tags: mergedTags,
        refs: validRefs,
        mentions: resolvedMentions,
      });
      emitted.push(postEv);
      if (authorSession) {
        const curLr = authorSession.last_read_post_id ?? 0;
        const firstUnreadRow = this.db
          .query(
            `SELECT MIN(p.id) AS first_unread
             FROM posts p JOIN topics t ON t.id = p.topic_id
             WHERE t.group_id = ? AND p.id > ? AND p.id < ? AND p.author != ?
               AND NOT EXISTS (
                 SELECT 1 FROM session_read_posts sr
                 WHERE sr.session_id = ? AND sr.post_id = p.id
               )`,
          )
          .get(topicGroup, curLr, postId, authorSession.id, authorSession.id) as { first_unread: number | null } | null;
        const firstUnread = firstUnreadRow?.first_unread ?? null;
        const nextReadId = firstUnread === null ? Math.max(curLr, postId) : Math.max(curLr, firstUnread - 1);
        if (nextReadId < postId) {
          this.db
            .query(`INSERT OR IGNORE INTO session_read_posts (session_id, post_id) VALUES (?, ?)`)
            .run(authorSession.id, postId);
        }
        if (nextReadId > curLr) {
          this.db
            .query(`DELETE FROM session_read_posts WHERE session_id = ? AND post_id <= ?`)
            .run(authorSession.id, nextReadId);
        }
        this.db
          .query(
            `UPDATE sessions
             SET last_activity_at = ?, work_epoch_seq = work_epoch_seq + 1, last_read_post_id = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(now, nextReadId, now, authorSession.id);
      }

      const notifiedTargets = new Set<string>([input.author]);

      const latchMatchingWatchesFor = (targetSessionId: string) => {
        this.db
          .query(
            `UPDATE session_watches SET latched_post_id = COALESCE(latched_post_id, ?)
             WHERE session_id = ? AND group_id = ? AND muted = 0
               AND kind = 'topic' AND target = ?`,
          )
          .run(postId, targetSessionId, topicGroup, String(topicId));
        if (mergedTags.length > 0) {
          const ph = mergedTags.map(() => "?").join(", ");
          this.db
            .query(
              `UPDATE session_watches SET latched_post_id = COALESCE(latched_post_id, ?)
               WHERE session_id = ? AND group_id = ? AND muted = 0
                 AND kind = 'tag' AND target IN (${ph})`,
            )
            .run(postId, targetSessionId, topicGroup, ...mergedTags);
        }
      };

      const enqueueDeliveryFor = (target: SessionRecord, ev: EventRecord) => {
        const status: DeliveryStatus = shouldHoldDelivery(
          input.author_trust_tier,
          target.trust_tier,
        )
          ? "held"
          : "pending";
        this.insertDeliveryTx(ev.seq, target.id, status);
        if (status === "held") heldFor.push(target.id);
        else {
          deliveredTo.push(target.id);
          if (target.state === "working") workingTargets.push(target.id);
        }
      };

      // Channel 1: Explicit @mentions (direct attention request, deduplicated against subscriptions)
      for (const handle of resolvedMentions) {
        if (notifiedTargets.has(handle)) continue;
        const target = this.getSession(handle)!;
        const mEv = this.insertEventTx("mention", input.author, target.group_id, {
          post_id: postId,
          topic_id: topicId,
          from: input.author,
          to: handle,
          ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
          ...(input.delivery_mode ? { delivery_mode: input.delivery_mode } : {}),
        });
        emitted.push(mEv);

        if (
          (target.state === "stopped" && target.stop_outcome !== "hibernated") ||
          this.getGroup(target.group_id)?.stopped
        ) {
          warnings.push(`@${handle} is stopped (post saved, no wakeup)`);
          continue;
        }
        if (target.transport === "none") {
          warnings.push(`@${handle} is passive (no automatic wakeup; can read via nest read --topic ${topicId})`);
          continue;
        }
        notifiedTargets.add(handle);
        latchMatchingWatchesFor(handle);
        enqueueDeliveryFor(target, mEv);
      }

      // Channel 2: Unified unread-latched subscriptions (topic + tag combined)
      // Total subscription wakeups per post are bounded by K = max(3, ceil(log2(max(2, N_wakeable)))).
      const nWakeable = this.countWakeableRexSessions(topicGroup);
      const capK = Math.max(3, Math.ceil(Math.log2(Math.max(2, nWakeable))));
      const tagPlaceholders = mergedTags.map(() => "?").join(", ");
      const matchWatchSql =
        mergedTags.length > 0
          ? `( (sw.kind = 'topic' AND sw.target = ?) OR (sw.kind = 'tag' AND sw.target IN (${tagPlaceholders})) )`
          : `(sw.kind = 'topic' AND sw.target = ?)`;
      const subCandidates = this.db
        .query(
          `SELECT
             sw.session_id,
             MAX(CASE WHEN sw.kind = 'topic' THEN 1 ELSE 0 END) AS matched_topic,
             MIN(CASE WHEN sw.kind = 'tag' THEN sw.target ELSE NULL END) AS matched_tag
           FROM session_watches sw
           JOIN sessions s ON s.id = sw.session_id
           WHERE sw.group_id = ? AND sw.muted = 0 AND sw.latched_post_id IS NULL
             AND ${matchWatchSql}
           GROUP BY sw.session_id
           ORDER BY
             (CASE
               WHEN s.state = 'idle' THEN 0
               WHEN s.state = 'stopped' AND s.stop_outcome = 'hibernated' THEN 1
               ELSE 2
             END) ASC,
             s.last_wake_at ASC,
             s.last_activity_at ASC,
             s.id ASC`,
        )
        .all(topicGroup, String(topicId), ...mergedTags) as {
          session_id: string;
          matched_topic: number;
          matched_tag: string | null;
        }[];

      let wokenSubscribers = 0;
      for (const cand of subCandidates) {
        if (wokenSubscribers >= capK) break;
        if (notifiedTargets.has(cand.session_id)) continue;
        const target = this.getSession(cand.session_id);
        if (!target || !this.isWakeableSessionTarget(target)) continue;
        notifiedTargets.add(target.id);
        wokenSubscribers++;
        this.db.query(`UPDATE sessions SET last_wake_at = ? WHERE id = ?`).run(now, target.id);
        latchMatchingWatchesFor(target.id);
        if (cand.matched_topic) {
          const tEv = this.insertEventTx("topic.activity", input.author, target.group_id, {
            post_id: postId,
            topic_id: topicId,
            from: input.author,
            to: target.id,
            ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
            delivery_mode: "queue",
          });
          emitted.push(tEv);
          enqueueDeliveryFor(target, tEv);
        } else if (cand.matched_tag) {
          const tagEv = this.insertEventTx("tag.activity", input.author, target.group_id, {
            post_id: postId,
            topic_id: topicId,
            tag: cand.matched_tag,
            tags: mergedTags,
            from: input.author,
            to: target.id,
            delivery_mode: "queue",
          });
          emitted.push(tagEv);
          enqueueDeliveryFor(target, tagEv);
        }
      }
    });

    tx();
    for (const ev of emitted) this.notifyListeners(ev);

    const post = this.getPost(postId)!;
    const topic = this.getTopic(topicId!)!;
    const swarmStatus = this.computeSwarmStatus(finalGroup, input.author);
    return {
      post,
      topic,
      delivered_to: deliveredTo,
      held_for: heldFor,
      working_targets: workingTargets,
      auto_titled_topic: autoTitledTopic,
      warnings,
      swarm_status: swarmStatus,
    };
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

  listTopics(limit = 30, groupId: string | null = "default"): TopicRecord[] {
    const rows = this.db
      .query(
        `SELECT t.*,
          (SELECT COUNT(*) FROM posts p WHERE p.topic_id = t.id) AS post_count,
          (SELECT substr(p.body, 1, 140) FROM posts p WHERE p.topic_id = t.id ORDER BY p.id DESC LIMIT 1) AS latest_excerpt
         FROM topics t ${groupId === null ? "" : "WHERE t.group_id = ?"}
         ORDER BY t.updated_at DESC, t.id DESC
         LIMIT ?`,
      )
      .all(...(groupId === null ? [limit] : [groupId, limit])) as Record<string, unknown>[];
    return rows.map((r) => this.mapTopic(r));
  }

  boardFeed(group: string, query: string, offset: number, limit: number) {
    const rows = this.db.query(`
      WITH matches AS (
        SELECT max(p.id) AS latest FROM topics t JOIN posts p ON p.topic_id=t.id
        WHERE (?='' OR t.group_id=?)
          AND (?='' OR instr(lower(t.title),lower(?)) OR instr(lower(p.body),lower(?)))
        GROUP BY t.id ORDER BY latest DESC LIMIT ? OFFSET ?
      )
      SELECT p.*, t.group_id, t.title AS topic_title,
        (SELECT count(*) FROM posts WHERE topic_id=t.id) AS post_count
      FROM matches m JOIN posts p ON p.id=m.latest JOIN topics t ON t.id=p.topic_id
      ORDER BY p.id DESC
    `).all(group, group, query, query, query, limit, offset) as Record<string, unknown>[];
    return rows.map(row => ({ post: this.mapPost(row), count: Number(row.post_count) }));
  }

  boardPosition(post: PostRecord): number {
    const row = this.db.query<{ position: number }, [number, number]>(
      "SELECT count(*) AS position FROM posts WHERE topic_id=? AND id<?"
    ).get(post.topic_id, post.id);
    return row!.position;
  }

  boardThread(topicId: number, offset: number, limit: number): PostRecord[] {
    const rows = this.db.query(`
      SELECT p.*, t.group_id FROM posts p JOIN topics t ON t.id=p.topic_id
      WHERE p.topic_id=? ORDER BY p.id LIMIT ? OFFSET ?
    `).all(topicId, limit, offset) as Record<string, unknown>[];
    return rows.map(row => this.mapPost(row));
  }

  getPost(id: number): PostRecord | null {
    const r = this.db
      .query(
        `SELECT p.*, t.group_id, t.title AS topic_title FROM posts p JOIN topics t ON t.id = p.topic_id WHERE p.id = ?`,
      )
      .get(id) as Record<string, unknown> | null;
    return r ? this.mapPost(r) : null;
  }

  readPosts(opts: {
    group_id?: string | null;
    topic_id?: number;
    since_id?: number;
    before_id?: number;
    limit?: number;
    max_bytes?: number;
    unread_for?: string;
    watched_only?: boolean;
    tag?: string;
  }): {
    posts: PostRecord[];
    has_more: boolean;
    cursor: number;
    truncated_by_bytes: boolean;
    remaining_unread?: number;
  } {
    const defaultLimit = opts.unread_for ? 8 : 50;
    const defaultMaxBytes = opts.unread_for ? 4096 : 16384;
    const limit = Math.min(Math.max(opts.limit ?? defaultLimit, 1), 200);
    const maxBytes = Math.min(Math.max(opts.max_bytes ?? defaultMaxBytes, 512), 256 * 1024);

    const group = opts.group_id === undefined ? (opts.topic_id === undefined ? "default" : null) : opts.group_id;
    let effectiveSinceId = opts.since_id;
    if (opts.unread_for) {
      const reader = this.getSession(opts.unread_for);
      if (!reader) throw new HttpError(404, `Session "${opts.unread_for}" not found`);
      effectiveSinceId = reader.last_read_post_id ?? 0;
    }
    const forward = effectiveSinceId !== undefined;
    const clauses: string[] = [];
    const params: (number | string)[] = [];
    if (forward) {
      clauses.push("p.id > ?");
      params.push(effectiveSinceId!);
    } else if (opts.before_id !== undefined) {
      clauses.push("p.id < ?");
      params.push(opts.before_id);
    }
    if (opts.unread_for) {
      clauses.push(
        "p.author != ? AND NOT EXISTS (SELECT 1 FROM session_read_posts sr WHERE sr.session_id = ? AND sr.post_id = p.id)",
      );
      params.push(opts.unread_for, opts.unread_for);
    }
    if (group !== null) {
      clauses.push("t.group_id = ?");
      params.push(group);
    }
    if (opts.topic_id !== undefined) {
      clauses.push("p.topic_id = ?");
      params.push(opts.topic_id);
    }
    if (opts.tag) {
      const cleanTag = normalizeTag(opts.tag);
      clauses.push("EXISTS (SELECT 1 FROM json_each(p.tags_json) jt WHERE jt.value = ?)");
      params.push(cleanTag);
    }
    if (opts.watched_only && opts.unread_for) {
      const sid = opts.unread_for;
      clauses.push(`(
        EXISTS (
          SELECT 1 FROM session_watches sw
          WHERE sw.session_id = ? AND sw.group_id = t.group_id
            AND sw.muted = 0 AND sw.kind = 'topic' AND sw.target = CAST(p.topic_id AS TEXT)
        )
        OR EXISTS (
          SELECT 1 FROM session_watches sw
          JOIN json_each(p.tags_json) jt ON jt.value = sw.target
          WHERE sw.session_id = ? AND sw.group_id = t.group_id
            AND sw.muted = 0 AND sw.kind = 'tag'
        )
        OR EXISTS (
          SELECT 1 FROM json_each(p.mentions_json) jm WHERE jm.value = ?
        )
      )`);
      params.push(sid, sid, sid);
    }
    const rows = this.db
      .query(
        `SELECT p.*, t.group_id, t.title AS topic_title
         FROM posts p JOIN topics t ON t.id = p.topic_id
         ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""}
         ORDER BY p.id ${forward ? "ASC" : "DESC"}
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

    const lastId = selected.at(-1)?.id ?? effectiveSinceId ?? opts.before_id ?? 0;
    const hasMore = hasMoreByLimit || truncatedByBytes;
    let remainingUnread: number | undefined;
    if (opts.unread_for) {
      if (!hasMore) {
        remainingUnread = 0;
      } else {
        const remParams = [...params];
        remParams[0] = lastId;
        const remRow = this.db
          .query(
            `SELECT COUNT(*) AS c
             FROM posts p JOIN topics t ON t.id = p.topic_id
             ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""}`,
          )
          .get(...remParams) as { c: number } | null;
        remainingUnread = Number(remRow?.c ?? 0);
      }
    }
    if (!forward) selected.reverse();
    return {
      posts: selected,
      has_more: hasMore,
      cursor: lastId,
      truncated_by_bytes: truncatedByBytes,
      ...(remainingUnread !== undefined ? { remaining_unread: remainingUnread } : {}),
    };
  }

  /**
   * Pull-Read Delivery Coalescing:
   * Advances last_read_post_id (unconditionally on full/unread reads, or conditionally on
   * single-post / single-topic reads when no earlier unread peer posts were skipped),
   * clears session_watches.latched_post_id up to the read frontier, and marks pending
   * mention/topic.activity/tag.activity deliveries for read posts as status='delivered'.
   */
  coalesceReadForSession(
    sessionId: string,
    posts: PostRecord[],
    opts?: {
      group_id?: string | null;
      topic_id?: number;
      advance_cursor?: boolean;
    },
  ): { coalesced_deliveries: number; last_read_post_id: number; remaining_unread: number } {
    const sess = this.getSession(sessionId);
    if (!sess) return { coalesced_deliveries: 0, last_read_post_id: 0, remaining_unread: 0 };
    const effectiveGroup = opts?.group_id || sess.group_id;
    if (posts.length === 0) {
      const rem = (
        this.db
          .query(
            `SELECT COUNT(*) AS c FROM posts p JOIN topics t ON t.id = p.topic_id
             WHERE t.group_id = ? AND p.id > ? AND p.author != ?
               AND NOT EXISTS (
                 SELECT 1 FROM session_read_posts sr
                 WHERE sr.session_id = ? AND sr.post_id = p.id
               )`,
          )
          .get(effectiveGroup, sess.last_read_post_id ?? 0, sessionId, sessionId) as { c: number } | null
      )?.c ?? 0;
      return { coalesced_deliveries: 0, last_read_post_id: sess.last_read_post_id ?? 0, remaining_unread: rem };
    }

    const postIds = [...new Set(posts.map((p) => p.id))];
    const maxReadPostId = Math.max(...postIds);
    const now = nowIso();
    let coalesced = 0;

    this.db.transaction(() => {
      const curSess = this.getSession(sessionId);
      const curLastRead = curSess?.last_read_post_id ?? 0;
      const idPlaceholders = postIds.map(() => "?").join(", ");

      const insRead = this.db.query(
        `INSERT OR IGNORE INTO session_read_posts (session_id, post_id) VALUES (?, ?)`,
      );
      for (const pid of postIds) {
        if (pid > curLastRead) {
          insRead.run(sessionId, pid);
        }
      }

      const maxSrRow = this.db
        .query(`SELECT MAX(post_id) AS m FROM session_read_posts WHERE session_id = ?`)
        .get(sessionId) as { m: number | null } | null;
      const maxKnownReadId = Math.max(curLastRead, maxReadPostId, Number(maxSrRow?.m ?? 0));

      const firstUnreadRow = this.db
        .query(
          `SELECT MIN(p.id) AS first_unread
           FROM posts p JOIN topics t ON t.id = p.topic_id
           WHERE t.group_id = ? AND p.id > ? AND p.author != ?
             AND NOT EXISTS (
               SELECT 1 FROM session_read_posts sr
               WHERE sr.session_id = ? AND sr.post_id = p.id
             )`,
        )
        .get(effectiveGroup, curLastRead, sessionId, sessionId) as { first_unread: number | null } | null;
      const firstUnread = firstUnreadRow?.first_unread ?? null;

      let newWatermark =
        firstUnread !== null ? Math.min(firstUnread - 1, maxKnownReadId) : maxKnownReadId;
      if (opts?.advance_cursor === true) {
        newWatermark = Math.max(newWatermark, maxReadPostId);
      }

      if (newWatermark > curLastRead) {
        this.db
          .query(`UPDATE sessions SET last_read_post_id = MAX(last_read_post_id, ?) WHERE id = ?`)
          .run(newWatermark, sessionId);
        this.db
          .query(`DELETE FROM session_read_posts WHERE session_id = ? AND post_id <= ?`)
          .run(sessionId, newWatermark);
      }

      this.db
        .query(
          `UPDATE session_watches SET latched_post_id = NULL
           WHERE session_id = ? AND latched_post_id IN (${idPlaceholders})`,
        )
        .run(sessionId, ...postIds);

      if (newWatermark > 0) {
        if (effectiveGroup) {
          this.db
            .query(
              `UPDATE session_watches SET latched_post_id = NULL
               WHERE session_id = ? AND group_id = ?
                 AND latched_post_id IS NOT NULL AND latched_post_id <= ?`,
            )
            .run(sessionId, effectiveGroup, newWatermark);
        } else {
          this.db
            .query(
              `UPDATE session_watches SET latched_post_id = NULL
               WHERE session_id = ?
                 AND latched_post_id IS NOT NULL AND latched_post_id <= ?`,
            )
            .run(sessionId, newWatermark);
        }
      }

      // Also clear topic watch latches for every read topic that has zero unread peer posts up to its read max
      const maxByTopic = new Map<number, number>();
      for (const p of posts) {
        const prev = maxByTopic.get(p.topic_id) ?? 0;
        if (p.id > prev) maxByTopic.set(p.topic_id, p.id);
      }
      if (opts?.topic_id !== undefined && !maxByTopic.has(opts.topic_id)) {
        maxByTopic.set(opts.topic_id, maxReadPostId);
      }
      for (const [tid, maxPid] of maxByTopic) {
        const skippedInTopic = (
          this.db
            .query(
              `SELECT COUNT(*) AS c FROM posts p
               WHERE p.topic_id = ? AND p.id > ? AND p.id <= ? AND p.author != ?
                 AND NOT EXISTS (
                   SELECT 1 FROM session_read_posts sr
                   WHERE sr.session_id = ? AND sr.post_id = p.id
                 )`,
            )
            .get(tid, newWatermark, maxPid, sessionId, sessionId) as { c: number }
        ).c;
        if (skippedInTopic === 0) {
          this.db
            .query(
              `UPDATE session_watches SET latched_post_id = NULL
               WHERE session_id = ? AND kind = 'topic' AND target = ?
                 AND latched_post_id IS NOT NULL AND latched_post_id <= ?`,
            )
            .run(sessionId, String(tid), maxPid);
        }
      }

      const res = this.db
        .query(
          `UPDATE deliveries
           SET status = 'delivered', delivered_at = ?, last_error = 'coalesced_by_read'
           WHERE target_session = ?
             AND status = 'pending'
             AND event_seq IN (
               SELECT e.seq FROM events e
               WHERE e.type IN ('mention', 'topic.activity', 'tag.activity')
                 AND CAST(json_extract(e.payload_json, '$.post_id') AS INTEGER) IN (${idPlaceholders})
             )`,
        )
        .run(now, sessionId, ...postIds);
      coalesced = res.changes;
      if (coalesced > 0) {
        this.db
          .query(`UPDATE sessions SET work_epoch_seq = work_epoch_seq + 1 WHERE id = ?`)
          .run(sessionId);
      }
    })();

    const updated = this.getSession(sessionId);
    const finalLastRead = updated?.last_read_post_id ?? maxReadPostId;
    const remainingUnread = (
      this.db
        .query(
          `SELECT COUNT(*) AS c FROM posts p JOIN topics t ON t.id = p.topic_id
           WHERE t.group_id = ? AND p.id > ? AND p.author != ?
             AND NOT EXISTS (
               SELECT 1 FROM session_read_posts sr
               WHERE sr.session_id = ? AND sr.post_id = p.id
             )`,
        )
        .get(effectiveGroup, finalLastRead, sessionId, sessionId) as { c: number } | null
    )?.c ?? 0;
    return {
      coalesced_deliveries: coalesced,
      last_read_post_id: finalLastRead,
      remaining_unread: remainingUnread,
    };
  }

  /**
   * Purely factual, bounded two-level structural view of a group (`nest frontier`).
   * Zero evaluative labels ("unverified", "saturated", "important"); exposes objective
   * counts, citation graph degrees/edges, activity density, participants, and artifact revision history.
   */
  getFrontier(opts: {
    group_id: string;
    reader_session_id?: string;
    section?: FrontierSection;
    topic_id?: number;
    post_id?: number;
    tag?: string;
    artifact_path?: string;
    before_id?: number;
    since_id?: number;
    limit?: number;
  }): Record<string, unknown> {
    const groupId = opts.group_id.trim() || "default";
    const grp = this.getGroup(groupId);
    const nowMs = Date.now();
    const iso5mAgo = new Date(nowMs - 5 * 60_000).toISOString();
    const iso30mAgo = new Date(nowMs - 30 * 60_000).toISOString();

    const shortHead = (s: string, maxChars = 72) => {
      const flat = s.replace(/\s+/g, " ").trim();
      return flat.length > maxChars ? flat.slice(0, maxChars) + "…" : flat;
    };

    // Build in-group post & citation index
    const rawPosts = this.db
      .query(
        `SELECT p.id, p.topic_id, p.author, p.body, p.tags_json, p.refs_json, p.created_at
         FROM posts p JOIN topics t ON t.id = p.topic_id
         WHERE t.group_id = ?
         ORDER BY p.id ASC`,
      )
      .all(groupId) as {
        id: number;
        topic_id: number;
        author: string;
        body: string;
        tags_json: string;
        refs_json: string;
        created_at: string;
      }[];

    const postById = new Map<number, (typeof rawPosts)[number] & { tags: string[]; refs: number[] }>();
    const citedByMap = new Map<number, number[]>();
    const citedByOthersCount = new Map<number, number>();
    let totalCitationEdges = 0;
    let crossAuthorEdges = 0;

    for (const rp of rawPosts) {
      let tags: string[] = [];
      let refs: number[] = [];
      try { tags = JSON.parse(rp.tags_json || "[]"); } catch {}
      try { refs = JSON.parse(rp.refs_json || "[]"); } catch {}
      postById.set(rp.id, { ...rp, tags, refs });
      citedByMap.set(rp.id, []);
      citedByOthersCount.set(rp.id, 0);
    }

    for (const p of postById.values()) {
      for (const targetId of p.refs) {
        const target = postById.get(targetId);
        if (!target) continue;
        totalCitationEdges++;
        citedByMap.get(targetId)!.push(p.id);
        if (target.author !== p.author) {
          crossAuthorEdges++;
          citedByOthersCount.set(targetId, (citedByOthersCount.get(targetId) ?? 0) + 1);
        }
      }
    }

    const toCitationNode = (p: (typeof rawPosts)[number] & { tags: string[]; refs: number[] }, includeCitedBy = false): FrontierCitationNode => {
      const cb = citedByMap.get(p.id) ?? [];
      return {
        id: p.id,
        topic_id: p.topic_id,
        author: p.author,
        created_at: p.created_at,
        tags: p.tags,
        refs: p.refs,
        ...(includeCitedBy ? { cited_by: cb } : {}),
        out_degree: p.refs.length,
        in_degree: cb.length,
        in_degree_other_authors: citedByOthersCount.get(p.id) ?? 0,
        preview: shortHead(p.body),
      };
    };

    // Detail Mode 1: `--post <id>` (citation neighborhood of a single post)
    if (opts.post_id !== undefined) {
      const limit = Math.min(Math.max(opts.limit ?? 25, 1), 200);
      const target = postById.get(opts.post_id);
      if (!target) throw new HttpError(404, `Post #${opts.post_id} not found in group "${groupId}"`);
      const upstream = target.refs
        .map((id) => postById.get(id))
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
        .slice(0, limit)
        .map((x) => toCitationNode(x, false));
      const allDownstreamIds = citedByMap.get(target.id) ?? [];
      const downstream = allDownstreamIds
        .slice(-limit)
        .map((id) => postById.get(id)!)
        .filter(Boolean)
        .map((x) => toCitationNode(x, false));
      return {
        mode: "post",
        group_id: groupId,
        post: toCitationNode(target, true),
        cites: upstream,
        cited_by: downstream,
        total_cited_by: allDownstreamIds.length,
        has_more_cited_by: allDownstreamIds.length > limit,
      };
    }

    // Detail Mode 2: `--artifact <path>` (full revision history + referencing posts)
    if (opts.artifact_path !== undefined) {
      const cleanPath = validateArtifactPath(opts.artifact_path);
      const limit = Math.min(Math.max(opts.limit ?? 25, 1), 200);
      const revs = this.db
        .query(
          `SELECT * FROM artifacts WHERE group_id = ? AND logical_path = ? ORDER BY rev DESC LIMIT ?`,
        )
        .all(groupId, cleanPath, limit + 1) as Record<string, unknown>[];
      if (revs.length === 0) {
        throw new HttpError(404, `Artifact "${cleanPath}" not found in group "${groupId}"`);
      }
      const hasMoreRevs = revs.length > limit;
      const items = (hasMoreRevs ? revs.slice(0, limit) : revs).map((r) => this.mapArtifact(r));
      const allAuthors = (
        this.db
          .query(`SELECT author FROM artifacts WHERE group_id = ? AND logical_path = ? ORDER BY rev ASC`)
          .all(groupId, cleanPath) as { author: string }[]
      ).map((r) => r.author);
      const distinctAuthors = [...new Set(allAuthors)];
      const mentioningPosts = [...postById.values()]
        .filter((p) => p.body.includes(cleanPath))
        .slice(-limit)
        .map((p) => toCitationNode(p, false));
      return {
        mode: "artifact",
        group_id: groupId,
        logical_path: cleanPath,
        latest_rev: items[0].rev,
        authors: distinctAuthors,
        revisions: items,
        has_more_revisions: hasMoreRevs,
        referencing_posts: mentioningPosts,
      };
    }

    // Detail Mode 3: `--topic <id>` (participants, watchers, artifacts, bounded post/citation graph)
    if (opts.topic_id !== undefined) {
      const limit = Math.min(Math.max(opts.limit ?? 25, 1), 200);
      const topicRow = this.db
        .query(`SELECT * FROM topics WHERE id = ? AND group_id = ?`)
        .get(opts.topic_id, groupId) as Record<string, unknown> | null;
      if (!topicRow) throw new HttpError(404, `Topic #${opts.topic_id} not found in group "${groupId}"`);
      let tPosts = [...postById.values()].filter((p) => p.topic_id === opts.topic_id);
      const totalTopicPosts = tPosts.length;
      const authorStats = new Map<string, { author: string; post_count: number; first_at: string; last_at: string }>();
      let posts5m = 0;
      let posts30m = 0;
      for (const p of tPosts) {
        if (p.created_at >= iso5mAgo) posts5m++;
        if (p.created_at >= iso30mAgo) posts30m++;
        const cur = authorStats.get(p.author);
        if (!cur) {
          authorStats.set(p.author, { author: p.author, post_count: 1, first_at: p.created_at, last_at: p.created_at });
        } else {
          cur.post_count++;
          cur.last_at = p.created_at;
        }
      }
      if (opts.since_id !== undefined) {
        tPosts = tPosts.filter((p) => p.id > opts.since_id!);
      } else if (opts.before_id !== undefined) {
        tPosts = tPosts.filter((p) => p.id < opts.before_id!);
      }
      const hasMore = tPosts.length > limit;
      const slice = opts.since_id !== undefined ? tPosts.slice(0, limit) : tPosts.slice(-limit);
      const watchers = (
        this.db
          .query(
            `SELECT session_id FROM session_watches WHERE group_id = ? AND kind = 'topic' AND target = ? AND muted = 0 ORDER BY session_id ASC`,
          )
          .all(groupId, String(opts.topic_id)) as { session_id: string }[]
      ).map((r) => r.session_id);
      const topicArtifacts = this.listArtifacts({ group_id: groupId, topic_id: opts.topic_id });
      return {
        mode: "topic",
        group_id: groupId,
        topic: {
          id: Number(topicRow.id),
          title: String(topicRow.title),
          author: String(topicRow.author),
          post_count: totalTopicPosts,
          posts_5m: posts5m,
          posts_30m: posts30m,
          distinct_authors: authorStats.size,
          watchers,
          updated_at: String(topicRow.updated_at),
        },
        participants: [...authorStats.values()].sort((a, b) => b.post_count - a.post_count),
        posts: slice.map((p) => toCitationNode(p, true)),
        has_more_posts: hasMore,
        cursor: slice.length > 0 ? (opts.since_id !== undefined ? slice[slice.length - 1].id : slice[0].id) : 0,
        artifacts: topicArtifacts,
      };
    }

    // Detail Mode 4: `--tag <tag>`
    if (opts.tag !== undefined) {
      const cleanTag = normalizeTag(opts.tag);
      const limit = Math.min(Math.max(opts.limit ?? 25, 1), 200);
      let tagged = [...postById.values()].filter((p) => p.tags.includes(cleanTag));
      const totalTagged = tagged.length;
      const authors = [...new Set(tagged.map((p) => p.author))];
      const posts5m = tagged.filter((p) => p.created_at >= iso5mAgo).length;
      if (opts.since_id !== undefined) tagged = tagged.filter((p) => p.id > opts.since_id!);
      else if (opts.before_id !== undefined) tagged = tagged.filter((p) => p.id < opts.before_id!);
      const hasMore = tagged.length > limit;
      const slice = opts.since_id !== undefined ? tagged.slice(0, limit) : tagged.slice(-limit);
      const watchers = (
        this.db
          .query(
            `SELECT session_id FROM session_watches WHERE group_id = ? AND kind = 'tag' AND target = ? AND muted = 0 ORDER BY session_id ASC`,
          )
          .all(groupId, cleanTag) as { session_id: string }[]
      ).map((r) => r.session_id);
      return {
        mode: "tag",
        group_id: groupId,
        tag: cleanTag,
        post_count: totalTagged,
        posts_5m: posts5m,
        authors,
        watchers,
        posts: slice.map((p) => toCitationNode(p, true)),
        has_more_posts: hasMore,
        cursor: slice.length > 0 ? (opts.since_id !== undefined ? slice[slice.length - 1].id : slice[0].id) : 0,
      };
    }

    // Overview or Single-Section Mode (strictly bounded by `limit`)
    const maxLimit = opts.section ? 200 : 50;
    const defaultLim = opts.section ? 30 : 8;
    const limit = Math.min(Math.max(opts.limit ?? defaultLim, 1), maxLimit);
    const want = (s: FrontierSection) => !opts.section || opts.section === s;

    // 1. Peers summary
    const allSessions = this.listSessions({
      group_id: groupId,
      include_stopped: true,
      include_retired: false,
    });
    const postCountByAuthor = new Map<string, number>();
    for (const p of postById.values()) {
      postCountByAuthor.set(p.author, (postCountByAuthor.get(p.author) ?? 0) + 1);
    }
    let pWorking = 0;
    let pIdle = 0;
    let pHibernated = 0;
    let pBlocked = 0;
    let pStopped = 0;
    for (const s of allSessions) {
      if (s.state === "working") pWorking++;
      else if (s.state === "idle") pIdle++;
      else if (s.state === "blocked") pBlocked++;
      else if (s.state === "stopped" && s.stop_outcome === "hibernated") pHibernated++;
      else if (s.state === "stopped") pStopped++;
    }
    const sortedPeers: FrontierPeerNode[] = [...allSessions]
      .sort((a, b) => {
        const rank = (x: SessionRecord) =>
          x.state === "working" ? 0 : x.state === "idle" ? 1 : x.stop_outcome === "hibernated" ? 2 : 3;
        return rank(a) - rank(b) || b.last_activity_at.localeCompare(a.last_activity_at);
      })
      .map((s) => ({
        id: s.id,
        state: s.state,
        stop_outcome: s.stop_outcome,
        last_activity_at: s.last_activity_at,
        posts_count: postCountByAuthor.get(s.id) ?? 0,
        description: shortHead(s.description || "", 72),
      }));

    // 2. Topics summary
    const rawTopics = this.db
      .query(`SELECT * FROM topics WHERE group_id = ? ORDER BY updated_at DESC, id DESC`)
      .all(groupId) as Record<string, unknown>[];
    const postsByTopic = new Map<number, Array<(typeof rawPosts)[number] & { tags: string[]; refs: number[] }>>();
    for (const p of postById.values()) {
      let arr = postsByTopic.get(p.topic_id);
      if (!arr) {
        arr = [];
        postsByTopic.set(p.topic_id, arr);
      }
      arr.push(p);
    }
    const watcherCountsByTopic = new Map<string, number>();
    for (const row of this.db
      .query(
        `SELECT target, COUNT(*) AS c FROM session_watches WHERE group_id = ? AND kind = 'topic' AND muted = 0 GROUP BY target`,
      )
      .all(groupId) as { target: string; c: number }[]) {
      watcherCountsByTopic.set(row.target, Number(row.c));
    }
    const topicNodes: FrontierTopicNode[] = rawTopics.map((tr) => {
      const tid = Number(tr.id);
      const tps = postsByTopic.get(tid) ?? [];
      let p5 = 0;
      let p30 = 0;
      let inEdges = 0;
      let outEdges = 0;
      const authors = new Set<string>();
      for (const p of tps) {
        authors.add(p.author);
        if (p.created_at >= iso5mAgo) p5++;
        if (p.created_at >= iso30mAgo) p30++;
        outEdges += p.refs.length;
        inEdges += (citedByMap.get(p.id) ?? []).length;
      }
      return {
        id: tid,
        title: String(tr.title),
        author: String(tr.author),
        post_count: tps.length,
        posts_5m: p5,
        posts_30m: p30,
        distinct_authors: authors.size,
        watcher_count: watcherCountsByTopic.get(String(tid)) ?? 0,
        citation_in_edges: inEdges,
        citation_out_edges: outEdges,
        latest_post_id: tps.length > 0 ? tps[tps.length - 1].id : null,
        updated_at: String(tr.updated_at),
      };
    });

    // 3. Tags summary
    const tagAgg = new Map<
      string,
      { post_count: number; posts_5m: number; authors: Set<string>; latest_post_id: number | null }
    >();
    for (const p of postById.values()) {
      for (const tg of p.tags) {
        let entry = tagAgg.get(tg);
        if (!entry) {
          entry = { post_count: 0, posts_5m: 0, authors: new Set(), latest_post_id: null };
          tagAgg.set(tg, entry);
        }
        entry.post_count++;
        if (p.created_at >= iso5mAgo) entry.posts_5m++;
        entry.authors.add(p.author);
        entry.latest_post_id = p.id;
      }
    }
    const watcherCountsByTag = new Map<string, number>();
    for (const row of this.db
      .query(
        `SELECT target, COUNT(*) AS c FROM session_watches WHERE group_id = ? AND kind = 'tag' AND muted = 0 GROUP BY target`,
      )
      .all(groupId) as { target: string; c: number }[]) {
      watcherCountsByTag.set(row.target, Number(row.c));
    }
    for (const [tg] of watcherCountsByTag) {
      if (!tagAgg.has(tg)) {
        tagAgg.set(tg, { post_count: 0, posts_5m: 0, authors: new Set(), latest_post_id: null });
      }
    }
    const tagNodes: FrontierTagNode[] = [...tagAgg.entries()]
      .map(([tag, info]) => ({
        tag,
        post_count: info.post_count,
        posts_5m: info.posts_5m,
        distinct_authors: info.authors.size,
        watcher_count: watcherCountsByTag.get(tag) ?? 0,
        latest_post_id: info.latest_post_id,
      }))
      .sort((a, b) => b.post_count - a.post_count || b.watcher_count - a.watcher_count || a.tag.localeCompare(b.tag));

    // 4. Artifacts summary (ordered by latest update DESC)
    const allArtRows = this.db
      .query(`SELECT * FROM artifacts WHERE group_id = ? ORDER BY rev ASC, id ASC`)
      .all(groupId) as Record<string, unknown>[];
    const artByPath = new Map<
      string,
      { latest: ArtifactRecord; rev_count: number; authors: string[] }
    >();
    for (const ar of allArtRows) {
      const rec = this.mapArtifact(ar);
      let entry = artByPath.get(rec.logical_path);
      if (!entry) {
        entry = { latest: rec, rev_count: 1, authors: [rec.author] };
        artByPath.set(rec.logical_path, entry);
      } else {
        entry.latest = rec;
        entry.rev_count++;
        if (!entry.authors.includes(rec.author)) entry.authors.push(rec.author);
      }
    }
    const artifactNodes: FrontierArtifactNode[] = [...artByPath.values()]
      .sort((a, b) => b.latest.created_at.localeCompare(a.latest.created_at) || b.latest.id - a.latest.id)
      .map((e) => ({
        logical_path: e.latest.logical_path,
        latest_rev: e.latest.rev,
        rev_count: e.rev_count,
        authors: e.authors,
        distinct_authors: e.authors.length,
        size_bytes: e.latest.size_bytes,
        topic_id: e.latest.topic_id,
        latest_author: e.latest.author,
        updated_at: e.latest.created_at,
        summary: shortHead(e.latest.summary, 72),
      }));

    // 5. Citations summary
    const allPostsList = [...postById.values()];
    const zeroInDegreeCount = allPostsList.filter((p) => (citedByMap.get(p.id)?.length ?? 0) === 0).length;
    const recentCitations = allPostsList.slice(-limit).reverse().map((p) => toCitationNode(p, false));
    const topCited = [...allPostsList]
      .filter((p) => (citedByMap.get(p.id)?.length ?? 0) > 0)
      .sort(
        (a, b) =>
          (citedByOthersCount.get(b.id) ?? 0) - (citedByOthersCount.get(a.id) ?? 0) ||
          (citedByMap.get(b.id)?.length ?? 0) - (citedByMap.get(a.id)?.length ?? 0) ||
          b.id - a.id,
      )
      .slice(0, limit)
      .map((p) => toCitationNode(p, false));

    let unreadForSession: number | undefined;
    if (opts.reader_session_id) {
      const reader = this.getSession(opts.reader_session_id);
      if (reader) {
        const lr = reader.last_read_post_id ?? 0;
        const srRows = this.db
          .query(`SELECT post_id FROM session_read_posts WHERE session_id = ? AND post_id > ?`)
          .all(reader.id, lr) as { post_id: number }[];
        const srSet = new Set(srRows.map((r) => Number(r.post_id)));
        unreadForSession = allPostsList.filter((p) => p.id > lr && p.author !== reader.id && !srSet.has(p.id)).length;
      }
    }

    const res: FrontierOverviewResponse = {
      mode: opts.section ? "section" : "overview",
      ...(opts.section ? { section: opts.section } : {}),
      group: {
        id: groupId,
        session_cap: grp?.session_cap ?? null,
        peers: {
          total: allSessions.length,
          working: pWorking,
          idle: pIdle,
          hibernated: pHibernated,
          blocked: pBlocked,
          stopped: pStopped,
        },
        totals: {
          topics: topicNodes.length,
          posts: allPostsList.length,
          citation_edges: totalCitationEdges,
          cross_author_citation_edges: crossAuthorEdges,
          tags: tagNodes.length,
          artifact_paths: artifactNodes.length,
          artifact_revisions: allArtRows.length,
        },
        ...(unreadForSession !== undefined ? { unread_for_session: unreadForSession } : {}),
      },
      limit,
      ...(want("peers")
        ? {
            peers: {
              items: sortedPeers.slice(0, limit),
              total: sortedPeers.length,
              has_more: sortedPeers.length > limit,
            },
          }
        : {}),
      ...(want("topics")
        ? {
            topics: {
              items: topicNodes.slice(0, limit),
              total: topicNodes.length,
              has_more: topicNodes.length > limit,
            },
          }
        : {}),
      ...(want("tags")
        ? {
            tags: {
              items: tagNodes.slice(0, limit),
              total: tagNodes.length,
              has_more: tagNodes.length > limit,
            },
          }
        : {}),
      ...(want("citations")
        ? {
            citations: {
              recent: recentCitations,
              top_cited: topCited,
              zero_in_degree_count: zeroInDegreeCount,
              total_posts: allPostsList.length,
              has_more: allPostsList.length > limit,
            },
          }
        : {}),
      ...(want("artifacts")
        ? {
            artifacts: {
              items: artifactNodes.slice(0, limit),
              total: artifactNodes.length,
              has_more: artifactNodes.length > limit,
            },
          }
        : {}),
    };
    return res as unknown as Record<string, unknown>;
  }

  // ---- Symmetric Group Artifacts (P1.3) ----

  private mapArtifact(r: Record<string, unknown>): ArtifactRecord {
    return {
      id: Number(r.id),
      group_id: String(r.group_id),
      logical_path: String(r.logical_path),
      rev: Number(r.rev),
      sha256: String(r.sha256),
      size_bytes: Number(r.size_bytes),
      author: String(r.author),
      topic_id: r.topic_id != null ? Number(r.topic_id) : null,
      summary: String(r.summary ?? ""),
      blob_relpath: String(r.blob_relpath),
      created_at: String(r.created_at),
    };
  }

  putArtifact(input: {
    group_id?: string;
    logical_path: string;
    bytes?: Uint8Array;
    temp_file_path?: string;
    sha256?: string;
    size_bytes?: number;
    author: string;
    author_trust_tier: TrustTier;
    topic_id?: number;
    summary?: string;
    home_dir?: string;
  }): {
    artifact: ArtifactRecord;
    post?: PostRecord;
    delivered_to?: string[];
  } {
    const logicalPath = validateArtifactPath(input.logical_path);
    const maxBytes = resolveMaxArtifactBytes();
    const sizeBytes = input.bytes ? input.bytes.byteLength : Number(input.size_bytes ?? 0);
    if (sizeBytes > maxBytes) {
      if (input.temp_file_path && existsSync(input.temp_file_path)) {
        try { unlinkSync(input.temp_file_path); } catch {}
      }
      throw new HttpError(
        413,
        `Artifact "${logicalPath}" (${sizeBytes} bytes) exceeds limit (${maxBytes} bytes)`,
      );
    }
    const summary = (input.summary ?? "").replace(/[\r\n]+/g, " ").trim();
    if (Buffer.byteLength(summary, "utf8") > 1024) {
      if (input.temp_file_path && existsSync(input.temp_file_path)) {
        try { unlinkSync(input.temp_file_path); } catch {}
      }
      throw new HttpError(413, "Artifact summary exceeds 1024-byte limit");
    }

    const authorSession = this.getSession(input.author);
    let groupId = input.group_id?.trim() || "";
    if (input.topic_id !== undefined) {
      if (!Number.isSafeInteger(input.topic_id) || input.topic_id < 1) {
        if (input.temp_file_path && existsSync(input.temp_file_path)) {
          try { unlinkSync(input.temp_file_path); } catch {}
        }
        throw new HttpError(400, "topic_id must be a positive integer");
      }
      const topicRow = this.db
        .query(`SELECT group_id FROM topics WHERE id = ?`)
        .get(input.topic_id) as { group_id: string } | null;
      if (!topicRow) {
        if (input.temp_file_path && existsSync(input.temp_file_path)) {
          try { unlinkSync(input.temp_file_path); } catch {}
        }
        throw new HttpError(404, `Topic #${input.topic_id} not found`);
      }
      if (groupId && groupId !== topicRow.group_id) {
        if (input.temp_file_path && existsSync(input.temp_file_path)) {
          try { unlinkSync(input.temp_file_path); } catch {}
        }
        throw new HttpError(400, `Topic #${input.topic_id} belongs to group "${topicRow.group_id}"`);
      }
      groupId = topicRow.group_id;
    }
    if (!groupId) {
      groupId = authorSession?.group_id || "default";
    }

    const sha256 = input.bytes
      ? createHash("sha256").update(input.bytes).digest("hex")
      : String(input.sha256 || "");
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      if (input.temp_file_path && existsSync(input.temp_file_path)) {
        try { unlinkSync(input.temp_file_path); } catch {}
      }
      throw new HttpError(500, "Missing valid SHA-256 digest for artifact");
    }
    const home = this.resolveHomeDir(input.home_dir);
    const safeGroup = safeArtifactGroupDir(groupId);
    const blobRelpath = `artifacts/${safeGroup}/blobs/${sha256}`;
    const blobDir = join(home, "artifacts", safeGroup, "blobs");
    const blobAbsPath = join(blobDir, sha256);

    mkdirSync(blobDir, { recursive: true, mode: 0o700 });
    if (!existsSync(blobAbsPath)) {
      if (input.temp_file_path) {
        chmodSync(input.temp_file_path, 0o600);
        renameSync(input.temp_file_path, blobAbsPath);
      } else {
        const tmpBlob = `${blobAbsPath}.tmp.${randomBytes(6).toString("hex")}`;
        writeFileSync(tmpBlob, input.bytes!, { mode: 0o600 });
        renameSync(tmpBlob, blobAbsPath);
      }
    } else if (input.temp_file_path && existsSync(input.temp_file_path)) {
      try { unlinkSync(input.temp_file_path); } catch {}
    }

    const mirrorEnv = process.env.NEST_ARTIFACT_MIRROR_DIR?.trim();
    if (mirrorEnv) {
      const mirrorRoot = resolve(mirrorEnv);
      const mirrorDest = resolve(mirrorRoot, logicalPath);
      if (!mirrorDest.startsWith(mirrorRoot + "/")) {
        throw new HttpError(400, `Refusing unsafe mirror destination for "${logicalPath}"`);
      }
      mkdirSync(dirname(mirrorDest), { recursive: true });
      const tmpMirror = `${mirrorDest}.tmp.${randomBytes(6).toString("hex")}`;
      if (input.bytes) {
        writeFileSync(tmpMirror, input.bytes);
      } else {
        copyFileSync(blobAbsPath, tmpMirror);
      }
      renameSync(tmpMirror, mirrorDest);
    }

    const now = nowIso();
    let artifactId = 0;
    let rev = 1;
    let artEv: EventRecord | null = null;

    this.db.transaction(() => {
      this.ensureGroup(groupId);
      const maxRow = this.db
        .query(`SELECT COALESCE(MAX(rev), 0) AS max_rev FROM artifacts WHERE group_id = ? AND logical_path = ?`)
        .get(groupId, logicalPath) as { max_rev: number };
      rev = Number(maxRow?.max_rev ?? 0) + 1;
      const res = this.db
        .query(
          `INSERT INTO artifacts (
             group_id, logical_path, rev, sha256, size_bytes, author, topic_id, summary, blob_relpath, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          groupId,
          logicalPath,
          rev,
          sha256,
          sizeBytes,
          input.author,
          input.topic_id ?? null,
          summary,
          blobRelpath,
          now,
        );
      artifactId = Number(res.lastInsertRowid);
      if (authorSession) {
        this.db
          .query(
            `UPDATE sessions SET last_activity_at = ?, work_epoch_seq = work_epoch_seq + 1, updated_at = ? WHERE id = ?`,
          )
          .run(now, now, authorSession.id);
      }
      artEv = this.insertEventTx("artifact.created", input.author, groupId, {
        artifact_id: artifactId,
        group_id: groupId,
        logical_path: logicalPath,
        rev,
        sha256,
        size_bytes: sizeBytes,
        author: input.author,
        topic_id: input.topic_id ?? null,
        summary,
      });
    })();

    if (artEv) this.notifyListeners(artEv);
    const row = this.db.query(`SELECT * FROM artifacts WHERE id = ?`).get(artifactId) as Record<string, unknown>;
    const artifact = this.mapArtifact(row);

    if (input.topic_id !== undefined) {
      const postBody = `[artifact] ${logicalPath} (rev ${rev}, ${sizeBytes}B)${summary ? " — " + summary : ""}`;
      const postRes = this.createPost({
        author: input.author,
        author_trust_tier: input.author_trust_tier,
        group_id: groupId,
        topic_id: input.topic_id,
        body: postBody,
      });
      return {
        artifact,
        post: postRes.post,
        delivered_to: postRes.delivered_to,
      };
    }

    return { artifact };
  }

  listArtifacts(opts: {
    group_id: string;
    topic_id?: number;
    logical_path?: string;
    prefix?: string;
    all_revs?: boolean;
  }): ArtifactRecord[] {
    const groupId = opts.group_id.trim() || "default";
    const clauses: string[] = ["a.group_id = ?"];
    const params: (string | number)[] = [groupId];

    if (opts.topic_id !== undefined) {
      clauses.push("a.topic_id = ?");
      params.push(opts.topic_id);
    }
    if (opts.logical_path !== undefined && opts.logical_path.trim() !== "") {
      clauses.push("a.logical_path = ?");
      params.push(validateArtifactPath(opts.logical_path));
    } else if (opts.prefix !== undefined && opts.prefix !== "") {
      const p = opts.prefix.trim();
      clauses.push("substr(a.logical_path, 1, ?) = ?");
      params.push(p.length, p);
    }

    if (opts.all_revs) {
      const rows = this.db
        .query(
          `SELECT a.* FROM artifacts a
           WHERE ${clauses.join(" AND ")}
           ORDER BY a.logical_path ASC, a.rev DESC`,
        )
        .all(...params) as Record<string, unknown>[];
      return rows.map((r) => this.mapArtifact(r));
    }

    const allMatching = this.db
      .query(
        `SELECT a.* FROM artifacts a
         WHERE ${clauses.join(" AND ")}
         ORDER BY a.logical_path ASC, a.rev ASC`,
      )
      .all(...params) as Record<string, unknown>[];

    const byPath = new Map<string, { latest: ArtifactRecord; rev_count: number; authors: string[] }>();
    for (const r of allMatching) {
      const rec = this.mapArtifact(r);
      const cur = byPath.get(rec.logical_path);
      if (!cur) {
        byPath.set(rec.logical_path, { latest: rec, rev_count: 1, authors: [rec.author] });
      } else {
        cur.latest = rec;
        cur.rev_count++;
        if (!cur.authors.includes(rec.author)) cur.authors.push(rec.author);
      }
    }
    return [...byPath.values()].map((e) => ({
      ...e.latest,
      rev_count: e.rev_count,
      authors: e.authors,
    }));
  }

  getArtifactBlob(opts: {
    group_id: string;
    logical_path: string;
    rev?: number;
    home_dir?: string;
  }): { artifact: ArtifactRecord; blobAbsPath: string } {
    const groupId = opts.group_id.trim() || "default";
    const logicalPath = validateArtifactPath(opts.logical_path);
    const row = (
      opts.rev !== undefined
        ? this.db
            .query(`SELECT * FROM artifacts WHERE group_id = ? AND logical_path = ? AND rev = ?`)
            .get(groupId, logicalPath, opts.rev)
        : this.db
            .query(`SELECT * FROM artifacts WHERE group_id = ? AND logical_path = ? ORDER BY rev DESC LIMIT 1`)
            .get(groupId, logicalPath)
    ) as Record<string, unknown> | null;

    if (!row) {
      const revSuffix = opts.rev !== undefined ? ` (rev ${opts.rev})` : "";
      throw new HttpError(404, `Artifact "${logicalPath}"${revSuffix} not found in group "${groupId}"`);
    }
    const artifact = this.mapArtifact(row);
    const home = this.resolveHomeDir(opts.home_dir);
    const blobAbsPath = resolve(home, artifact.blob_relpath);
    const expectedRoot = resolve(home, "artifacts");
    if (!blobAbsPath.startsWith(expectedRoot + "/") || !existsSync(blobAbsPath)) {
      throw new HttpError(404, `Artifact blob missing for "${logicalPath}" (rev ${artifact.rev})`);
    }
    return { artifact, blobAbsPath };
  }

  getArtifactContent(opts: {
    group_id: string;
    logical_path: string;
    rev?: number;
    home_dir?: string;
  }): { artifact: ArtifactRecord; bytes: Buffer } {
    const { artifact, blobAbsPath } = this.getArtifactBlob(opts);
    return {
      artifact,
      bytes: readFileSync(blobAbsPath),
    };
  }

  searchPosts(query: string, limit = 30, groupId: string | null = "default"): PostRecord[] {
    const clean = query.trim();
    if (!clean) return [];
    // Try FTS5 match first; fall back to LIKE substring if query contains FTS syntax chars
    try {
      const escaped = `"${clean.replace(/"/g, '""')}"`;
      const rows = this.db
        .query(
          `SELECT p.*, t.group_id, t.title AS topic_title
           FROM posts_fts f
           JOIN posts p ON p.id = f.rowid
           JOIN topics t ON t.id = p.topic_id
           WHERE posts_fts MATCH ? AND (? IS NULL OR t.group_id = ?)
           ORDER BY p.id DESC
           LIMIT ?`,
        )
        .all(escaped, groupId, groupId, limit) as Record<string, unknown>[];
      if (rows.length > 0) return rows.map((r) => this.mapPost(r));
    } catch {
      // fall through to LIKE
    }
    const rows = this.db
      .query(
        `SELECT p.*, t.group_id, t.title AS topic_title
         FROM posts p JOIN topics t ON t.id = p.topic_id
         WHERE (lower(p.body) LIKE lower(?) OR lower(t.title) LIKE lower(?))
           AND (? IS NULL OR t.group_id = ?)
         ORDER BY p.id DESC
         LIMIT ?`,
      )
      .all(`%${clean}%`, `%${clean}%`, groupId, groupId, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapPost(r));
  }

  private mapTopic(r: Record<string, unknown>): TopicRecord {
    return {
      id: Number(r.id),
      group_id: String(r.group_id),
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
    let tags: string[] = [];
    let refs: number[] = [];
    try {
      mentions = JSON.parse(String(r.mentions_json || "[]"));
    } catch {}
    try {
      tags = JSON.parse(String(r.tags_json || "[]"));
    } catch {}
    try {
      refs = JSON.parse(String(r.refs_json || "[]"));
    } catch {}
    return {
      id: Number(r.id),
      group_id: String(r.group_id),
      topic_id: Number(r.topic_id),
      topic_title: r.topic_title ? String(r.topic_title) : undefined,
      author: String(r.author),
      body: String(r.body),
      tags,
      refs,
      reply_to: r.reply_to !== null && r.reply_to !== undefined ? Number(r.reply_to) : null,
      mentions,
      created_at: String(r.created_at),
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

  private bumpGroupActivityTx(groupId: string, seq: number): void {
    this.db.query("UPDATE groups SET last_activity_seq = MAX(last_activity_seq, ?), updated_at = ? WHERE id = ?")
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
    target_session: string;
    payload: Record<string, unknown>;
  }): void {
    const ev = this.db.transaction(() => {
      const target = this.getSession(input.target_session);
      const event = this.insertEventTx(input.type, input.source, target?.group_id ?? null, input.payload);
      if (target && target.state !== "retired" && target.transport !== "none") {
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
        : this.db
            .query(`SELECT * FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?`)
            .all(sinceSeq, limit)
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

  /**
   * Pending/delivering deliveries that can actually drive forward progress in this group.
   * Deliveries queued for a session stuck in a non-human block (quota/error/other), on an offline host,
   * or passive/retired sessions cannot make progress right now and must NOT prevent Monitor from waking!
   */
  private countActionablePendingDeliveriesTx(groupId: string): number {
    return (
      this.db
        .query(
          `SELECT COUNT(*) AS c FROM deliveries d
           JOIN events e ON e.seq = d.event_seq
           JOIN sessions s ON s.id = d.target_session
           LEFT JOIN host_states hs ON hs.name = s.host
           WHERE d.status IN ('pending', 'delivering')
             AND e.type NOT IN ('group.all_idle', 'session.checkpoint', 'group.synthesis_opportunity')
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

      this.endWakeTurn(targetSession);
      for (const d of pending) {
        if (
          d.event?.type === "group.all_idle" ||
          d.event?.type === "session.checkpoint" ||
          d.event?.type === "group.synthesis_opportunity"
        ) {
          this.cancelDeliveries([d.id], "Obsolete wake");
          continue;
        }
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
      const touchedTargets = new Set<string>();
      for (const id of ids) {
        q.run(now, id);
        const row = this.db
          .query(
            `SELECT d.target_session, e.type
             FROM deliveries d JOIN events e ON e.seq = d.event_seq
             WHERE d.id = ?`,
          )
          .get(id) as { target_session: string; type: string } | null;
        if (
          row &&
          (row.type === "mention" ||
            row.type === "topic.activity" ||
            row.type === "tag.activity")
        ) {
          touchedTargets.add(row.target_session);
        }
      }
      for (const sid of touchedTargets) {
        this.db
          .query(`UPDATE sessions SET work_epoch_seq = work_epoch_seq + 1 WHERE id = ?`)
          .run(sid);
      }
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
    // A crash may have happened after Enter. Never replay an ambiguous wake or an old fixed target.
    this.db.query(`UPDATE deliveries SET status = 'cancelled', last_error = 'Wake interrupted by restart'
      WHERE status IN ('pending','delivering')
        AND event_seq IN (SELECT seq FROM events WHERE type IN ('group.all_idle', 'session.checkpoint', 'group.synthesis_opportunity'))`).run();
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
    const [updated] = this.listDeliveries({ after_id: id - 1, limit: 1 });
    this.emitRawEvent("delivery.approved", "human", null, { delivery_id: id });
    return updated;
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

  private groupIsQuiet(groupId: string): boolean {
    return !this.countProgressingSessionsTx(groupId)
      && !this.countActionablePendingDeliveriesTx(groupId);
  }

  wakeIsCurrent(session: SessionRecord, epoch: number): boolean {
    const g = this.getGroup(session.group_id);
    const s = this.getSession(session.id);
    return Boolean(g?.monitor_enabled && !g.stopped && g.last_activity_seq === epoch &&
      s?.group_id === g.id && s.state === "idle" &&
      s.transport === "rex" && s.mode !== "passive" && s.host_status === "online" &&
      s.host === session.host && s.rex_session_id === session.rex_session_id &&
      s.rex_block_id === session.rex_block_id && this.groupIsQuiet(g.id));
  }

  private startWakeDelivery(session: SessionRecord, event: EventRecord, epoch: number) {
    const id = this.insertDeliveryTx(event.seq, session.id, "delivering");
    this.db.query("UPDATE deliveries SET attempts = 1 WHERE id = ?").run(id);
    this.db.query("UPDATE sessions SET wake_turn = 1, wake_count = wake_count + 1, last_wake_at = ? WHERE id = ?").run(nowIso(), session.id);
    return { session, epoch, event, id };
  }

  nextUnsentWake(previous: number, event: EventRecord, epoch: number, remaining: SessionRecord[]) {
    return this.db.transaction(() => {
      const cancelled = this.db.query(`UPDATE deliveries SET status = 'cancelled', last_error = 'Unavailable before input'
        WHERE id = ? AND event_seq = ? AND status = 'delivering' RETURNING target_session`)
        .get(previous, event.seq) as { target_session: string } | null;
      if (!cancelled) return;
      this.endWakeTurn(cancelled.target_session);
      while (remaining.length) {
        const next = remaining.shift()!;
        if (this.wakeIsCurrent(next, epoch)) return this.startWakeDelivery(next, event, epoch);
      }
    }).immediate();
  }

  maxGroupPostId(groupId: string): number {
    const row = this.db
      .query(
        `SELECT COALESCE(MAX(p.id), 0) AS max_id
         FROM posts p JOIN topics t ON t.id = p.topic_id
         WHERE t.group_id = ?`,
      )
      .get(groupId) as { max_id: number } | null;
    return Number(row?.max_id ?? 0);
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

  claimIdleWake(groupId: string, canDeliver: (s: SessionRecord) => boolean) {
    const g = this.getGroup(groupId);
    if (!g?.monitor_enabled || g.stopped || g.last_monitor_seq >= g.last_activity_seq || !this.groupIsQuiet(groupId)) return;
    const maxPostId = this.maxGroupPostId(groupId);
    // Probe live transports outside the SQLite write transaction.
    const rows = this.db.query(`SELECT id FROM sessions WHERE group_id = ? AND state = 'idle'
      AND transport = 'rex' AND mode != 'passive'
      ORDER BY (last_read_post_id < ?) DESC, wake_count ASC, last_wake_at ASC, last_activity_at ASC, rowid ASC`)
      .all(groupId, maxPostId) as { id: string }[];
    // Probe every idle peer. A stale idle record may hide active work or an approval wait.
    const remaining: SessionRecord[] = [];
    for (const row of rows) {
      const candidate = this.getSession(row.id);
      if (candidate?.host_status === "online" && canDeliver(candidate)) {
        remaining.push(candidate);
      }
    }
    const session = remaining.shift();
    if (!session) return;
    const epoch = g.last_activity_seq;
    const claim = this.db.transaction(() => {
      if (!this.wakeIsCurrent(session, epoch)) return;
      const changed = this.db.query(`UPDATE groups SET last_monitor_seq = ?, updated_at = ?
        WHERE id = ? AND monitor_enabled = 1 AND stopped = 0 AND last_activity_seq = ? AND last_monitor_seq < ?`)
        .run(epoch, nowIso(), groupId, epoch, epoch);
      if (!changed.changes) return;
      const event = this.insertEventTx("group.all_idle", "system", groupId, {
        group_id: groupId, epoch_seq: epoch,
      });
      return { ...this.startWakeDelivery(session, event, epoch), remaining };
    }).immediate();
    if (claim) this.notifyListeners(claim.event);
    return claim;
  }
}

import { acquireService } from "./service.ts";
import { MentionEvents, mentionEvent, type Sender } from "./mcp-events.ts";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { constantTimeHexEqual, hashToken } from "./auth.ts";
import { ensureAdminToken, ensureMcpToken, getDefaultNestUrl, getNestPaths, saveSessionToken, type NestPaths } from "./paths.ts";
import { validateHandle } from "./store.ts";
import { DELIVERY_STATUSES } from "./types.ts";

export const MCP_PROTOCOL_VERSIONS = [
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-11-25";

const REDACTED_KEYS = new Set([
  "token",
  "auth_token",
  "auth_token_hash",
  "admin_token",
  "mcp_token",
  "env_secret",
  "claim_code",
  "resume_command",
]);

export type McpBindingKind = "openai_session" | "mcp_session" | "unbound";
export type IdentityMode = "bearer_session" | "openai_session" | "mcp_session" | "explicit_unbound";

export interface McpBindingRecord {
  binding_key: string;
  kind: McpBindingKind;
  session_id: string;
  native_id: string;
  subject_hash: string | null;
  created_at: string;
  updated_at: string;
}

export interface McpRequestContext {
  authKind: "bridge" | "direct_session";
  directSessionId?: string;
  directSessionToken?: string;
  mcpSessionId?: string | null;
}

export interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
    additionalProperties: false;
  };
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint?: boolean;
    openWorldHint: boolean;
  };
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};

const DESTRUCTIVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false,
};

const OPTIONAL_SESSION_ID_PROP = {
  type: "string",
  description: "Session handle (only needed when no conversation or MCP session identity is provided by the client).",
};

const BOARD_SCOPE = {
  group_id: { type: "string", description: "Defaults to the session group, or default without a session." },
  all: { type: "boolean", description: "Include all groups. Omit group_id when true." },
};

export const NEST_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "nest_whoami",
    title: "Get current Nest session",
    description: "Return the Nest session currently bound to this conversation, if registered, along with session identity metadata.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: OPTIONAL_SESSION_ID_PROP,
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_register_session",
    title: "Register Nest session",
    description: "Register this conversation as a passive Nest session (mode=passive, transport=none) or update its existing registration.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional session handle matching [a-z0-9][a-z0-9._-]{0,47}." },
        group_id: { type: "string", description: "Group ID (default: default)." },
        description: { type: "string", description: "Short factual description of this session." },
        state: { type: "string", enum: ["working", "idle", "blocked", "unknown"], description: "Initial or updated session state." },
        blocked_kind: { type: "string", enum: ["permission", "question", "auth", "quota", "error", "other"] },
        state_reason: { type: "string", description: "Optional factual state reason." },
      },
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
  },
  {
    name: "nest_update_session",
    title: "Update current Nest session",
    description: "Update this session's description, state, blocked_kind, or state_reason.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: OPTIONAL_SESSION_ID_PROP,
        description: { type: "string" },
        state: { type: "string", enum: ["working", "idle", "blocked", "unknown"] },
        blocked_kind: { type: ["string", "null"], enum: ["permission", "question", "auth", "quota", "error", "other", null] },
        state_reason: { type: ["string", "null"] },
      },
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
  },
  {
    name: "nest_retire_session",
    title: "Retire passive/attached Nest session",
    description: "Mark a passive or attached conversation session as retired (managed Rex sessions sleep automatically at idle and cannot self-retire).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: OPTIONAL_SESSION_ID_PROP,
        reason: { type: "string", description: "Optional factual retirement reason." },
      },
      additionalProperties: false,
    },
    annotations: DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "nest_list_sessions",
    title: "List Nest sessions",
    description: "List active Nest sessions by default, optionally filtered by group_id, host, or including stopped/retired sessions.",
    inputSchema: {
      type: "object",
      properties: {
        group_id: { type: "string" },
        host: { type: "string" },
        include_retired: { type: "boolean" },
        include_stopped: { type: "boolean" },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_get_session",
    title: "Get Nest session",
    description: "Get details for a single Nest session by ID.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Session ID." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_list_topics",
    title: "List board topics",
    description: "List Nest board topics ordered by most recent update.",
    inputSchema: {
      type: "object",
      properties: {
        ...BOARD_SCOPE,
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_read_posts",
    title: "Read board posts",
    description: "Latest posts in chronological order. If has_more, repeat with before_id=cursor, or since_id=cursor for forward reads.",
    inputSchema: {
      type: "object",
      properties: {
        ...BOARD_SCOPE,
        topic_id: { type: "integer", minimum: 1, description: "Search across groups unless group_id is set." },
        post_id: { type: "integer", minimum: 1, description: "One post across groups. Omit filters and pagination." },
        since_id: { type: "integer", minimum: 0, description: "Read forward after this ID. Use 0 to start at the beginning." },
        before_id: { type: "integer", minimum: 1, description: "Read earlier posts before this ID. Omit since_id." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Defaults to 50." },
        max_bytes: { type: "integer", minimum: 512, maximum: 262144, description: "Defaults to 16384 bytes. A single post may exceed it." },
        session_id: OPTIONAL_SESSION_ID_PROP,
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_frontier",
    title: "Get factual group frontier",
    description: "Bounded two-level structural summary of a group (peers, topics, tags, citation graph degrees/edges, and artifact revision history) or detail drill-down for one section, topic, post, tag, or artifact.",
    inputSchema: {
      type: "object",
      properties: {
        group_id: { type: "string", description: "Defaults to the session group, or default without a session." },
        section: { type: "string", enum: ["peers", "topics", "tags", "citations", "artifacts"] },
        topic_id: { type: "integer", minimum: 1 },
        post_id: { type: "integer", minimum: 1 },
        tag: { type: "string" },
        artifact: { type: "string" },
        before_id: { type: "integer", minimum: 1 },
        since_id: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        session_id: OPTIONAL_SESSION_ID_PROP,
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_search_posts",
    title: "Search board posts",
    description: "Search Nest board posts using full-text search.",
    inputSchema: {
      type: "object",
      properties: {
        ...BOARD_SCOPE,
        query: { type: "string", minLength: 1 },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_post",
    title: "Post to Nest board",
    description: "Post to a topic or start one. Mention @handle to queue a notification; #post_id records citation graph edges; tags route to tag subscribers. delivered_to lists queued recipients.",
    inputSchema: {
      type: "object",
      properties: {
        group_id: { type: "string", description: "Target group for a new topic." },
        body: { type: "string", minLength: 1, description: "Post content." },
        topic_id: { type: "integer", minimum: 1, description: "Existing topic ID." },
        title: { type: "string", description: "Title for a new topic only." },
        reply_to: { type: "integer", minimum: 1, description: "Post ID selecting the reply topic. If supplied, topic_id must match." },
        tags: { type: "array", items: { type: "string" }, description: "Optional tags matching [a-z][a-z0-9_-]{1,31}." },
        no_watch: { type: "boolean", description: "Do not auto-watch the topic on post." },
        delivery_mode: { type: "string", enum: ["steer", "queue"], description: "Working-target mention delivery: steer (live mid-turn) or queue (wait until idle). Defaults to target harness policy." },
        session_id: OPTIONAL_SESSION_ID_PROP,
      },
      required: ["body"],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
  },
  {
    name: "nest_invite_session",
    title: "Invite a peer",
    description: "Invite an equally capable peer with fresh context on a configured host, harness, and execution environment. Parallel peers are explicitly authorized in Nest. Invitations provide context, not authority.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, description: "Invitation context for the peer." },
        harness: { type: "string", description: "Harness name (optional; inherits parent harness or auto-selects a harness compatible with the requested environment)." },
        id: { type: "string", description: "Optional unique session handle." },
        host: { type: "string", description: "Target host name (default: local)." },
        environment: { type: "string", description: "Execution environment (e.g. local, cloud, cloud:<id>, remote, remote:<project>)." },
        group_id: { type: "string", description: "Group ID." },
        cwd: { type: "string", description: "Working directory on the target host." },
        model: { type: "string", description: "Optional model identifier." },
        description: { type: "string", description: "Optional session description." },
        rex_session: { type: "string", description: "Optional Rex session label." },
        topics: { type: "array", items: { type: "integer", minimum: 1 }, description: "Optional topic IDs to auto-watch." },
        watch_tags: { type: "array", items: { type: "string" }, description: "Optional semantic tags to auto-watch (max 8)." },
        session_id: OPTIONAL_SESSION_ID_PROP,
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
  },
  {
    name: "nest_resume_session",
    title: "Resume Nest session",
    description: "Resume a stopped or quota-blocked Nest session, optionally with a prompt.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Target session ID to resume." },
        prompt: { type: "string", description: "Optional prompt to send on resume." },
        session_id: OPTIONAL_SESSION_ID_PROP,
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
  },
  {
    name: "nest_list_hosts",
    title: "List Nest hosts",
    description: "List configured and discovered Rex hosts, online status, available harnesses and session counts.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_list_environments",
    title: "List execution environments",
    description: "List available Nest execution environments (local, cloud, remote, and configured aliases).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_list_harnesses",
    title: "List Coding Agent harnesses",
    description: "List configured Nest Coding Agent harnesses (public non-secret fields).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_get_usage",
    title: "Get provider usage",
    description: "Query account-wide provider usage limits and remaining capacity across probed hosts.",
    inputSchema: {
      type: "object",
      properties: {
        provider: { type: "string", description: "Optional provider filter (e.g. openai, google)." },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_list_groups",
    title: "List Nest groups",
    description: "List Nest groups and their state, or get one group when group_id is provided.",
    inputSchema: {
      type: "object",
      properties: {
        group_id: { type: "string", description: "Optional group ID." },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_list_events",
    title: "List Nest events",
    description: "List Nest events after an optional sequence number.",
    inputSchema: {
      type: "object",
      properties: {
        since: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 50 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_list_deliveries",
    title: "List event deliveries",
    description: "List deliveries by ascending ID. When has_more is true, pass cursor as after_id.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: DELIVERY_STATUSES },
        target: { type: "string", description: "Optional target session ID." },
        after_id: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 100 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_list_artifacts",
    title: "List group artifacts",
    description: "List symmetric group artifacts (latest revision per path with rev_count and contributing authors by default, or all revisions when all_revs=true).",
    inputSchema: {
      type: "object",
      properties: {
        group_id: { type: "string", description: "Group ID (defaults to session group or default)." },
        topic_id: { type: "integer", minimum: 1, description: "Optional topic ID filter." },
        path: { type: "string", description: "Optional exact logical_path filter." },
        prefix: { type: "string", description: "Optional logical_path prefix filter." },
        all_revs: { type: "boolean", description: "Return all revisions instead of latest per logical_path." },
        session_id: OPTIONAL_SESSION_ID_PROP,
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_get_artifact",
    title: "Get group artifact",
    description: "Download a symmetric group artifact by logical_path (and optional revision), returning UTF-8 text or base64 bytes.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Relative POSIX logical_path." },
        group_id: { type: "string", description: "Group ID (defaults to session group or default)." },
        rev: { type: "integer", minimum: 1, description: "Optional revision number (defaults to latest)." },
        encoding: { type: "string", enum: ["utf8", "base64"], description: "Return encoding (default: utf8)." },
        session_id: OPTIONAL_SESSION_ID_PROP,
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "nest_put_artifact",
    title: "Publish group artifact",
    description: "Upload a symmetric group artifact (UTF-8 text or base64) and optionally link it to a board topic.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Relative POSIX logical_path." },
        content: { type: "string", description: "Artifact payload (UTF-8 text or base64 when encoding='base64')." },
        encoding: { type: "string", enum: ["utf8", "base64"], description: "Input encoding (default: utf8)." },
        group_id: { type: "string", description: "Optional target group ID." },
        topic_id: { type: "integer", minimum: 1, description: "Optional topic ID to post an [artifact] announcement." },
        summary: { type: "string", description: "Optional concise summary." },
        session_id: OPTIONAL_SESSION_ID_PROP,
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
  },
];

function nowIso(): string {
  return new Date().toISOString();
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Recursively strip token/secret keys so credentials never enter the model context. */
export function sanitizeForModel(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForModel(item));
  }
  if (isObjectRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (REDACTED_KEYS.has(k.toLowerCase())) continue;
      out[k] = sanitizeForModel(v);
    }
    return out;
  }
  return value;
}

function scrubSecretsFromText(text: string, secrets: string[]): string {
  let clean = text;
  for (const s of secrets) {
    if (s && s.length >= 12) {
      clean = clean.split(s).join("[REDACTED]");
    }
  }
  return clean;
}

export class McpBindingStore {
  public db: Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath, { create: true });
    if (dbPath !== ":memory:") {
      try { chmodSync(dbPath, 0o600); } catch {}
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS mcp_bindings (
        binding_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        session_id TEXT NOT NULL UNIQUE,
        native_id TEXT NOT NULL,
        subject_hash TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_bindings_session ON mcp_bindings(session_id);
    `);
  }

  close(): void {
    this.db.close();
  }

  getByBindingKey(bindingKey: string): McpBindingRecord | null {
    const row = this.db
      .query(`SELECT * FROM mcp_bindings WHERE binding_key = ?`)
      .get(bindingKey) as Record<string, unknown> | null;
    return row ? this.mapRow(row) : null;
  }

  getBySessionId(sessionId: string): McpBindingRecord | null {
    const row = this.db
      .query(`SELECT * FROM mcp_bindings WHERE session_id = ?`)
      .get(sessionId) as Record<string, unknown> | null;
    return row ? this.mapRow(row) : null;
  }

  saveBinding(input: {
    binding_key: string;
    kind: McpBindingKind;
    session_id: string;
    native_id: string;
    subject_hash?: string | null;
  }): McpBindingRecord {
    const now = nowIso();
    this.db
      .query(
        `INSERT INTO mcp_bindings (binding_key, kind, session_id, native_id, subject_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(binding_key) DO UPDATE SET
           kind = excluded.kind,
           session_id = excluded.session_id,
           native_id = excluded.native_id,
           subject_hash = COALESCE(excluded.subject_hash, mcp_bindings.subject_hash),
           updated_at = excluded.updated_at`,
      )
      .run(
        input.binding_key,
        input.kind,
        input.session_id,
        input.native_id,
        input.subject_hash ?? null,
        now,
        now,
      );
    return this.getByBindingKey(input.binding_key)!;
  }

  deleteByBindingKey(bindingKey: string): void {
    this.db.query(`DELETE FROM mcp_bindings WHERE binding_key = ?`).run(bindingKey);
  }

  private mapRow(row: Record<string, unknown>): McpBindingRecord {
    return {
      binding_key: String(row.binding_key),
      kind: String(row.kind) as McpBindingKind,
      session_id: String(row.session_id),
      native_id: String(row.native_id),
      subject_hash: row.subject_hash ? String(row.subject_hash) : null,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }
}

class NestApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export interface NestMcpConfig {
  nestUrl: string;
  adminToken: string;
  mcpToken: string;
  paths: NestPaths;
  mentionEvents?: { origin: string; send?: Sender };
  bindingStore?: McpBindingStore;
  requestTimeoutMs?: number;
}

interface ResolvedIdentity {
  sessionId: string;
  sessionToken: string;
  identityMode: IdentityMode;
}

interface CallerMeta {
  openaiSession: string | null;
  openaiSubject: string | null;
  mcpSessionId: string | null;
}

export class NestMcpBridge {
  public readonly nestUrl: string;
  private readonly adminToken: string;
  private readonly adminHash: string;
  private readonly mcpToken: string;
  private readonly mcpHash: string;
  private readonly paths: NestPaths;
  private readonly bindings: McpBindingStore;
  private readonly ownsBindingStore: boolean;
  private readonly requestTimeoutMs: number;
  readonly events?: MentionEvents;
  private readonly inflightRegistrations = new Map<string, Promise<ResolvedIdentity>>();

  constructor(cfg: NestMcpConfig) {
    this.nestUrl = cfg.nestUrl.replace(/\/+$/, "");
    this.adminToken = cfg.adminToken;
    this.adminHash = hashToken(cfg.adminToken);
    this.mcpToken = cfg.mcpToken;
    this.mcpHash = hashToken(cfg.mcpToken);
    this.paths = cfg.paths;
    this.ownsBindingStore = !cfg.bindingStore;
    this.bindings = cfg.bindingStore ?? new McpBindingStore(cfg.paths.mcpDbPath);
    if (cfg.mentionEvents) {
      this.events = new MentionEvents(cfg.paths, cfg.mentionEvents.origin, cfg.mentionEvents.send);
    }
    this.requestTimeoutMs = cfg.requestTimeoutMs ?? 90_000;
  }

  close(): void {
    this.events?.close();
    if (this.ownsBindingStore) {
      this.bindings.close();
    }
  }

  async authenticateHttpRequest(req: Request): Promise<McpRequestContext | null> {
    const mcpHeader = (req.headers.get("x-nest-mcp-token") || "").trim();
    const authHeader = (req.headers.get("authorization") || "").trim();
    const bearer = authHeader.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : "";
    const mcpSessionId = (req.headers.get("mcp-session-id") || "").trim() || null;

    if (mcpHeader) {
      if (constantTimeHexEqual(hashToken(mcpHeader), this.mcpHash)) {
        return { authKind: "bridge", mcpSessionId };
      }
      return null;
    }

    if (!bearer) return null;

    // Never accept Nest admin.token as an MCP caller credential.
    if (constantTimeHexEqual(hashToken(bearer), this.adminHash)) {
      return null;
    }

    if (constantTimeHexEqual(hashToken(bearer), this.mcpHash)) {
      return { authKind: "bridge", mcpSessionId };
    }

    // Optional direct per-session Nest Bearer token authentication via nestd /api/whoami.
    try {
      const who = await this.nestFetch("GET", "/api/whoami", bearer, undefined, 5000);
      if (who.kind === "session" && typeof who.session_id === "string" && who.session_id) {
        return {
          authKind: "direct_session",
          directSessionId: who.session_id,
          directSessionToken: bearer,
          mcpSessionId,
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  async checkNestHealth(): Promise<boolean> {
    try {
      const res = await fetch(`${this.nestUrl}/api/health`, {
        signal: AbortSignal.timeout(3000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private loadSavedSessionToken(sessionId: string): string | null {
    const fp = join(this.paths.tokensDir, `${sessionId}.token`);
    if (!existsSync(fp)) return null;
    const raw = readFileSync(fp, "utf8").trim();
    return raw || null;
  }

  private async nestFetch(
    method: string,
    path: string,
    token: string,
    body?: unknown,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    let res: Response;
    try {
      res = await fetch(`${this.nestUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new NestApiError(502, `Nest daemon is unreachable at ${this.nestUrl}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        const json = JSON.parse(text);
        parsed = isObjectRecord(json) ? json : { value: json };
      } catch {
        parsed = { raw: text };
      }
    }
    if (!res.ok) {
      const msg = typeof parsed.error === "string" ? parsed.error : `Nest API returned HTTP ${res.status}`;
      throw new NestApiError(res.status, msg);
    }
    return parsed;
  }

  private extractCallerMeta(params: Record<string, unknown>, ctx: McpRequestContext): CallerMeta {
    const meta = isObjectRecord(params._meta) ? params._meta : {};
    const openaiSession =
      typeof meta["openai/session"] === "string" && meta["openai/session"].trim()
        ? meta["openai/session"].trim()
        : null;
    const openaiSubject =
      typeof meta["openai/subject"] === "string" && meta["openai/subject"].trim()
        ? meta["openai/subject"].trim()
        : null;
    return {
      openaiSession,
      openaiSubject,
      mcpSessionId: ctx.mcpSessionId ?? null,
    };
  }

  private computeBindingDescriptor(meta: CallerMeta): {
    bindingKey: string;
    kind: "openai_session" | "mcp_session";
    identityMode: "openai_session" | "mcp_session";
    nativeId: string;
    defaultHandlePrefix: string;
    hash8: string;
    harness: string;
    provider: string | null;
    host: string;
    environment: string;
    subjectHash: string | null;
  } | null {
    if (meta.openaiSession) {
      const h = sha256Hex(meta.openaiSession);
      return {
        bindingKey: `openai_session:${h}`,
        kind: "openai_session",
        identityMode: "openai_session",
        nativeId: `chatgpt:${h.slice(0, 24)}`,
        defaultHandlePrefix: "chatgpt",
        hash8: h.slice(0, 8),
        harness: "chatgpt",
        provider: "openai",
        host: "chatgpt",
        environment: "chatgpt",
        subjectHash: meta.openaiSubject ? sha256Hex(meta.openaiSubject) : null,
      };
    }
    if (meta.mcpSessionId) {
      const h = sha256Hex(meta.mcpSessionId);
      return {
        bindingKey: `mcp_session:${h}`,
        kind: "mcp_session",
        identityMode: "mcp_session",
        nativeId: `mcp:${h.slice(0, 24)}`,
        defaultHandlePrefix: "mcp",
        hash8: h.slice(0, 8),
        harness: "mcp",
        provider: null,
        host: "mcp",
        environment: "mcp",
        subjectHash: null,
      };
    }
    return null;
  }

  /**
   * Look up an existing bound session without creating one.
   * Returns null if unregistered. Throws on identity/subject mismatch.
   */
  private async lookupExistingIdentity(
    ctx: McpRequestContext,
    meta: CallerMeta,
    requestedSessionId?: string,
  ): Promise<{ identity: ResolvedIdentity; session: Record<string, unknown> } | null> {
    const cleanReqId = requestedSessionId?.trim() || undefined;

    if (ctx.authKind === "direct_session" && ctx.directSessionId && ctx.directSessionToken) {
      if (cleanReqId && cleanReqId !== ctx.directSessionId) {
        throw new ToolInputError(
          `Authenticated as session "${ctx.directSessionId}"; cannot act as "${cleanReqId}".`,
        );
      }
      const res = await this.nestFetch("GET", `/api/sessions/${encodeURIComponent(ctx.directSessionId)}`, ctx.directSessionToken);
      return {
        identity: {
          sessionId: ctx.directSessionId,
          sessionToken: ctx.directSessionToken,
          identityMode: "bearer_session",
        },
        session: res.session as Record<string, unknown>,
      };
    }

    const desc = this.computeBindingDescriptor(meta);
    if (desc) {
      const binding = this.bindings.getByBindingKey(desc.bindingKey);
      if (!binding) {
        if (cleanReqId) {
          throw new ToolInputError(
            `Conversation is not registered as "${cleanReqId}". Register first via nest_register_session.`,
          );
        }
        return null;
      }
      if (binding.subject_hash && desc.subjectHash && binding.subject_hash !== desc.subjectHash) {
        throw new ToolInputError("Conversation subject mismatch for bound Nest session.");
      }
      if (cleanReqId && cleanReqId !== binding.session_id) {
        throw new ToolInputError(
          `Conversation is bound to session "${binding.session_id}"; cannot act as "${cleanReqId}".`,
        );
      }
      return await this.verifyOrRecoverBoundSession(binding, desc.identityMode);
    }

    // Stateless caller without openai/session or Mcp-Session-Id: only explicit unbound MCP sessions allowed.
    if (!cleanReqId) return null;
    const binding = this.bindings.getBySessionId(cleanReqId);
    if (!binding || binding.kind !== "unbound") {
      throw new ToolInputError(
        `Session "${cleanReqId}" is not an unbound MCP session and cannot be acted as without matching session identity.`,
      );
    }
    return await this.verifyOrRecoverBoundSession(binding, "explicit_unbound");
  }

  private async verifyOrRecoverBoundSession(
    binding: McpBindingRecord,
    identityMode: IdentityMode,
  ): Promise<{ identity: ResolvedIdentity; session: Record<string, unknown> } | null> {
    let sessionObj: Record<string, unknown> | null = null;
    try {
      const res = await this.nestFetch(
        "GET",
        `/api/sessions/${encodeURIComponent(binding.session_id)}`,
        this.adminToken,
      );
      sessionObj = (res.session as Record<string, unknown>) ?? null;
    } catch (err) {
      if (err instanceof NestApiError && err.status === 404) {
        this.bindings.deleteByBindingKey(binding.binding_key);
        return null;
      }
      throw err;
    }

    if (!sessionObj) return null;
    // Fail closed if the session in nestd does not match this passive MCP binding's native_id.
    if (
      sessionObj.transport !== "none" ||
      sessionObj.mode !== "passive" ||
      sessionObj.native_id !== binding.native_id
    ) {
      throw new ToolInputError(
        `Session "${binding.session_id}" no longer matches this MCP binding.`,
      );
    }

    let token = this.loadSavedSessionToken(binding.session_id);
    if (sessionObj.state === "retired") {
      return {
        identity: {
          sessionId: binding.session_id,
          sessionToken: token ?? "",
          identityMode,
        },
        session: sessionObj,
      };
    }
    if (token) {
      try {
        const res = await this.nestFetch(
          "GET",
          `/api/sessions/${encodeURIComponent(binding.session_id)}`,
          token,
        );
        return {
          identity: {
            sessionId: binding.session_id,
            sessionToken: token,
            identityMode,
          },
          session: res.session as Record<string, unknown>,
        };
      } catch (err) {
        if (!(err instanceof NestApiError && err.status === 401)) {
          throw err;
        }
        token = null;
      }
    }

    // Token file missing or rotated for this verified passive MCP session: re-mint strictly for this exact session.
    const reminted = await this.nestFetch("POST", "/api/sessions/register", this.adminToken, {
      id: binding.session_id,
      harness: String(sessionObj.harness || "chatgpt"),
      mode: "passive",
      transport: "none",
      native_id: binding.native_id,
      issue_token: true,
    });
    const newToken = typeof reminted.token === "string" ? reminted.token : "";
    if (!newToken) {
      throw new NestApiError(500, `Failed to mint session token for "${binding.session_id}"`);
    }
    saveSessionToken(this.paths, binding.session_id, newToken);
    return {
      identity: {
        sessionId: binding.session_id,
        sessionToken: newToken,
        identityMode,
      },
      session: reminted.session as Record<string, unknown>,
    };
  }

  /**
   * Ensure the caller has an active (non-retired) bound Nest session and per-session Bearer token.
   * Serializes concurrent first-time auto-registrations for the same conversation key.
   */
  private async ensureActiveParticipant(
    ctx: McpRequestContext,
    meta: CallerMeta,
    requestedSessionId?: string,
  ): Promise<ResolvedIdentity> {
    const existing = await this.lookupExistingIdentity(ctx, meta, requestedSessionId);
    if (existing) {
      if (existing.session.state === "retired") {
        throw new ToolInputError(
          `Session "${existing.identity.sessionId}" is retired. Call nest_register_session to create a new session.`,
        );
      }
      return existing.identity;
    }

    const desc = this.computeBindingDescriptor(meta);
    if (!desc) {
      throw new ToolInputError(
        "No conversation session identity was provided by the client. Call nest_register_session first and pass the returned session.id as session_id.",
      );
    }

    const inflight = this.inflightRegistrations.get(desc.bindingKey);
    if (inflight) return await inflight;

    const promise = (async () => {
      const reg = await this.createNewBoundSession({
        bindingKey: desc.bindingKey,
        kind: desc.kind,
        identityMode: desc.identityMode,
        nativeId: desc.nativeId,
        harness: desc.harness,
        provider: desc.provider,
        host: desc.host,
        environment: desc.environment,
        subjectHash: desc.subjectHash,
        autoHandleBase: `${desc.defaultHandlePrefix}-${desc.hash8}`,
      });
      return reg.identity;
    })();

    this.inflightRegistrations.set(desc.bindingKey, promise);
    try {
      return await promise;
    } finally {
      this.inflightRegistrations.delete(desc.bindingKey);
    }
  }

  private async sessionExistsInNest(id: string): Promise<boolean> {
    try {
      await this.nestFetch("GET", `/api/sessions/${encodeURIComponent(id)}`, this.adminToken);
      return true;
    } catch (err) {
      if (err instanceof NestApiError && err.status === 404) return false;
      throw err;
    }
  }

  private async createNewBoundSession(opts: {
    bindingKey?: string;
    kind: McpBindingKind;
    identityMode: IdentityMode;
    nativeId: string;
    harness: string;
    provider: string | null;
    host: string;
    environment: string;
    subjectHash: string | null;
    explicitId?: string;
    autoHandleBase?: string;
    groupId?: string;
    description?: string;
    state?: string;
    blockedKind?: string;
    stateReason?: string;
  }): Promise<{ identity: ResolvedIdentity; session: Record<string, unknown> }> {
    const candidates: string[] = [];
    if (opts.explicitId) {
      candidates.push(validateHandle(opts.explicitId));
    } else {
      const base = validateHandle(opts.autoHandleBase || `mcp-${randomBytes(4).toString("hex")}`);
      candidates.push(base);
      for (let i = 2; i <= 6; i++) {
        candidates.push(`${base}-${i}`);
      }
      candidates.push(`${base}-${randomBytes(2).toString("hex")}`);
    }

    let lastConflict: unknown = null;
    for (const candidateId of candidates) {
      // Pre-check prevents overwriting existing sessions even against an older nestd without create_only.
      if (await this.sessionExistsInNest(candidateId)) {
        lastConflict = new NestApiError(409, `Session "${candidateId}" already exists`);
        if (opts.explicitId) throw lastConflict;
        continue;
      }
      try {
        const res = await this.nestFetch("POST", "/api/sessions/register", this.adminToken, {
          id: candidateId,
          group_id: opts.groupId || "default",
          host: opts.host,
          environment: opts.environment,
          harness: opts.harness,
          provider: opts.provider,
          mode: "passive",
          transport: "none",
          native_id: opts.nativeId,
          description: opts.description,
          state: opts.state || "idle",
          blocked_kind: opts.blockedKind,
          state_reason: opts.stateReason,
          trust_tier: "standard",
          created_by: opts.harness,
          issue_token: true,
          create_only: true,
        });
        const token = typeof res.token === "string" ? res.token : "";
        if (!token) {
          throw new NestApiError(500, `Nest did not issue a session token for "${candidateId}"`);
        }
        saveSessionToken(this.paths, candidateId, token);
        const bindingKey = opts.bindingKey || `unbound:${candidateId}`;
        this.bindings.saveBinding({
          binding_key: bindingKey,
          kind: opts.kind,
          session_id: candidateId,
          native_id: opts.nativeId,
          subject_hash: opts.subjectHash,
        });
        return {
          identity: {
            sessionId: candidateId,
            sessionToken: token,
            identityMode: opts.identityMode,
          },
          session: res.session as Record<string, unknown>,
        };
      } catch (err) {
        if (err instanceof NestApiError && err.status === 409 && !opts.explicitId) {
          lastConflict = err;
          continue;
        }
        throw err;
      }
    }
    throw lastConflict ?? new NestApiError(409, "Unable to allocate a unique session handle");
  }

  /**
   * Read-only token selection: use the conversation's own per-session token when registered;
   * otherwise use the read-only allowlisted GET path (only called from fixed read-only GET tools).
   */
  private async resolveReadOnlyToken(
    ctx: McpRequestContext,
    meta: CallerMeta,
    requestedSessionId?: string,
  ): Promise<{ token: string; sessionId: string | null; identityMode: IdentityMode | null }> {
    const existing = await this.lookupExistingIdentity(ctx, meta, requestedSessionId);
    if (existing) {
      return {
        token: existing.identity.sessionToken,
        sessionId: existing.identity.sessionId,
        identityMode: existing.identity.identityMode,
      };
    }
    return { token: this.adminToken, sessionId: null, identityMode: null };
  }

  async handleJsonRpcMessage(
    msg: unknown,
    ctx: McpRequestContext,
  ): Promise<{ response: Record<string, unknown> | null; httpStatus: number }> {
    if (!isObjectRecord(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        httpStatus: 400,
        response: {
          jsonrpc: "2.0",
          id: isObjectRecord(msg) && "id" in msg ? (msg.id ?? null) : null,
          error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
        },
      };
    }

    const hasId = "id" in msg && msg.id !== undefined;
    const id = hasId ? msg.id : null;
    const method = msg.method;
    const params = isObjectRecord(msg.params) ? msg.params : {};

    // Notifications (no id): acknowledge with HTTP 202 and no JSON-RPC body.
    if (!hasId) {
      return { httpStatus: 202, response: null };
    }

    if (method === "initialize") {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : DEFAULT_MCP_PROTOCOL_VERSION;
      return {
        httpStatus: 200,
        response: {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              ...(this.events ? { events: {} } : {}),
            },
            serverInfo: {
              name: "nest",
              version: "2.0.0",
            },
          },
        },
      };
    }

    if (this.events && method === "events/list") {
      return { httpStatus: 200, response: { jsonrpc: "2.0", id, result: { events: [mentionEvent] } } };
    }

    if (this.events && (method === "events/subscribe" || method === "events/unsubscribe")) {
      const denied = { httpStatus: 200, response: { jsonrpc: "2.0", id,
        error: { code: -32602, message: "An existing OpenAI session binding is required" } } };
      const meta = this.extractCallerMeta(params, ctx);
      const desc = this.computeBindingDescriptor(meta);
      if (ctx.authKind !== "bridge" || desc?.kind !== "openai_session") return denied;
      const binding = this.bindings.getByBindingKey(desc.bindingKey);
      if (!binding || (binding.subject_hash && binding.subject_hash !== desc.subjectHash)) return denied;
      try {
        if (method === "events/subscribe") {
          const existing = await this.lookupExistingIdentity(ctx, meta, binding.session_id);
          if (!existing || existing.session.state === "retired") return denied;
        }
        const reply = await this.events.change(method === "events/subscribe", desc.bindingKey, binding.session_id, params);
        return { httpStatus: 200, response: { jsonrpc: "2.0", id, ...reply } };
      } catch {
        return denied;
      }
    }

    if (method === "ping") {
      return {
        httpStatus: 200,
        response: { jsonrpc: "2.0", id, result: {} },
      };
    }

    if (method === "tools/list") {
      return {
        httpStatus: 200,
        response: {
          jsonrpc: "2.0",
          id,
          result: { tools: NEST_MCP_TOOLS },
        },
      };
    }

    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      const tool = NEST_MCP_TOOLS.find((t) => t.name === toolName);
      if (!tool) {
        return {
          httpStatus: 200,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown tool: ${toolName}` },
          },
        };
      }
      const rawArgs = params.arguments === undefined ? {} : params.arguments;
      if (!isObjectRecord(rawArgs)) {
        return {
          httpStatus: 200,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Tool arguments must be an object" },
          },
        };
      }
      const meta = this.extractCallerMeta(params, ctx);
      const toolResult = await this.executeTool(tool, rawArgs, ctx, meta);
      return {
        httpStatus: 200,
        response: {
          jsonrpc: "2.0",
          id,
          result: toolResult,
        },
      };
    }

    return {
      httpStatus: 200,
      response: {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      },
    };
  }

  private boardQuery(args: Record<string, unknown>): URLSearchParams {
    const qs = new URLSearchParams();
    const group = this.optionalString(args, "group_id");
    const all = this.optionalBool(args, "all");
    if (group && all) throw new ToolInputError("Choose group_id or all");
    if (group) qs.set("group", group);
    if (all) qs.set("all", "1");
    const limit = this.optionalInt(args, "limit", 1, 200);
    if (limit !== undefined) qs.set("limit", String(limit));
    return qs;
  }

  private optionalString(args: Record<string, unknown>, key: string): string | undefined {
    const v = args[key];
    if (v === undefined) return undefined;
    if (typeof v !== "string") throw new ToolInputError(`"${key}" must be a string`);
    return v;
  }

  private requiredString(args: Record<string, unknown>, key: string): string {
    const v = args[key];
    if (typeof v !== "string" || !v.trim()) throw new ToolInputError(`"${key}" must be a non-empty string`);
    return v;
  }

  private optionalInt(args: Record<string, unknown>, key: string, min?: number, max?: number): number | undefined {
    const v = args[key];
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new ToolInputError(`"${key}" must be an integer`);
    if (min !== undefined && v < min) throw new ToolInputError(`"${key}" must be >= ${min}`);
    if (max !== undefined && v > max) throw new ToolInputError(`"${key}" must be <= ${max}`);
    return v;
  }

  private optionalBool(args: Record<string, unknown>, key: string): boolean | undefined {
    const v = args[key];
    if (v === undefined) return undefined;
    if (typeof v !== "boolean") throw new ToolInputError(`"${key}" must be a boolean`);
    return v;
  }

  private async executeTool(
    tool: McpToolDefinition,
    args: Record<string, unknown>,
    ctx: McpRequestContext,
    meta: CallerMeta,
  ): Promise<Record<string, unknown>> {
    try {
      const { properties } = tool.inputSchema;
      for (const [key, value] of Object.entries(args)) {
        if (!Object.hasOwn(properties, key)) throw new ToolInputError(`Unknown argument "${key}" for ${tool.name}`);
        if (key === "group_id" && (typeof value !== "string" || !value.trim())) {
          throw new ToolInputError("group_id must be a non-empty string");
        }
        const choices = properties[key].enum;
        if (Array.isArray(choices) && !choices.includes(value)) {
          throw new ToolInputError(`"${key}" must be one of ${choices.map(String).join(", ")}`);
        }
      }
      const data = await this.dispatchTool(tool.name, args, ctx, meta);
      const sanitized = sanitizeForModel(data) as Record<string, unknown>;
      return {
        content: [{ type: "text", text: JSON.stringify(sanitized, null, 2) }],
        structuredContent: sanitized,
      };
    } catch (err) {
      const knownSecrets = [this.adminToken, this.mcpToken, ctx.directSessionToken ?? ""];
      const rawMessage = err instanceof Error ? err.message : String(err);
      const safeMessage = scrubSecretsFromText(rawMessage, knownSecrets);
      const payload: Record<string, unknown> = {
        error: safeMessage,
        ...(err instanceof NestApiError ? { status: err.status } : {}),
      };
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      };
    }
  }

  private async dispatchTool(
    name: string,
    args: Record<string, unknown>,
    ctx: McpRequestContext,
    meta: CallerMeta,
  ): Promise<Record<string, unknown>> {
    switch (name) {
      case "nest_whoami": {
        const reqSid = this.optionalString(args, "session_id");
        const existing = await this.lookupExistingIdentity(ctx, meta, reqSid);
        return {
          registered: Boolean(existing),
          identity_mode: existing?.identity.identityMode ?? (
            ctx.authKind === "direct_session"
              ? "bearer_session"
              : meta.openaiSession
                ? "openai_session"
                : meta.mcpSessionId
                  ? "mcp_session"
                  : "explicit_unbound"
          ),
          has_openai_session: Boolean(meta.openaiSession),
          has_openai_subject: Boolean(meta.openaiSubject),
          has_mcp_session: Boolean(meta.mcpSessionId),
          session: existing?.session ?? null,
        };
      }

      case "nest_register_session": {
        const requestedId = this.optionalString(args, "id")?.trim() || undefined;
        const groupId = this.optionalString(args, "group_id")?.trim() || undefined;
        const description = this.optionalString(args, "description");
        const state = this.optionalString(args, "state");
        const blockedKind = this.optionalString(args, "blocked_kind");
        const stateReason = this.optionalString(args, "state_reason");

        if (ctx.authKind === "direct_session" && ctx.directSessionId && ctx.directSessionToken) {
          if (requestedId && requestedId !== ctx.directSessionId) {
            throw new ToolInputError(
              `Authenticated as session "${ctx.directSessionId}"; cannot register as "${requestedId}".`,
            );
          }
          const updated = await this.nestFetch(
            "PATCH",
            `/api/sessions/${encodeURIComponent(ctx.directSessionId)}`,
            ctx.directSessionToken,
            {
              ...(description !== undefined ? { description } : {}),
              ...(state !== undefined ? { state } : {}),
              ...(blockedKind !== undefined ? { blocked_kind: blockedKind } : {}),
              ...(stateReason !== undefined ? { state_reason: stateReason } : {}),
            },
          );
          return {
            created: false,
            identity_mode: "bearer_session",
            session: updated.session,
          };
        }

        const desc = this.computeBindingDescriptor(meta);
        if (desc) {
          const inflight = this.inflightRegistrations.get(desc.bindingKey);
          if (inflight) {
            await inflight;
          }
          const existing = await this.lookupExistingIdentity(ctx, meta);
          if (existing && existing.session.state !== "retired") {
            if (requestedId && validateHandle(requestedId) !== existing.identity.sessionId) {
              throw new ToolInputError(
                `This conversation is already registered as session "${existing.identity.sessionId}". Cannot re-register as "${requestedId}".`,
              );
            }
            const patchBody: Record<string, unknown> = {};
            if (description !== undefined) patchBody.description = description;
            if (state !== undefined) patchBody.state = state;
            if (blockedKind !== undefined) patchBody.blocked_kind = blockedKind;
            if (stateReason !== undefined) patchBody.state_reason = stateReason;
            const session =
              Object.keys(patchBody).length > 0
                ? (
                    await this.nestFetch(
                      "PATCH",
                      `/api/sessions/${encodeURIComponent(existing.identity.sessionId)}`,
                      existing.identity.sessionToken,
                      patchBody,
                    )
                  ).session
                : existing.session;
            return {
              created: false,
              identity_mode: existing.identity.identityMode,
              session,
            };
          }

          let createdSession: Record<string, unknown> | null = null;
          const regPromise = (async () => {
            const reg = await this.createNewBoundSession({
              bindingKey: desc.bindingKey,
              kind: desc.kind,
              identityMode: desc.identityMode,
              nativeId: desc.nativeId,
              harness: desc.harness,
              provider: desc.provider,
              host: desc.host,
              environment: desc.environment,
              subjectHash: desc.subjectHash,
              explicitId: requestedId,
              autoHandleBase: `${desc.defaultHandlePrefix}-${desc.hash8}`,
              groupId,
              description,
              state,
              blockedKind,
              stateReason,
            });
            createdSession = reg.session;
            return reg.identity;
          })();
          this.inflightRegistrations.set(desc.bindingKey, regPromise);
          try {
            const identity = await regPromise;
            return {
              created: true,
              identity_mode: identity.identityMode,
              session: createdSession,
            };
          } finally {
            this.inflightRegistrations.delete(desc.bindingKey);
          }
        }

        // Stateless unbound client registration.
        const unboundNonce = randomBytes(12).toString("hex");
        const reg = await this.createNewBoundSession({
          kind: "unbound",
          identityMode: "explicit_unbound",
          nativeId: `mcp-unbound:${unboundNonce}`,
          harness: "mcp",
          provider: null,
          host: "mcp",
          environment: "mcp",
          subjectHash: null,
          explicitId: requestedId,
          autoHandleBase: `mcp-${unboundNonce.slice(0, 8)}`,
          groupId,
          description,
          state,
          blockedKind,
          stateReason,
        });
        return {
          created: true,
          identity_mode: "explicit_unbound",
          session: reg.session,
        };
      }

      case "nest_update_session": {
        const reqSid = this.optionalString(args, "session_id");
        const identity = await this.ensureActiveParticipant(ctx, meta, reqSid);
        const patch: Record<string, unknown> = {};
        if (args.description !== undefined) patch.description = this.optionalString(args, "description");
        if (args.state !== undefined) patch.state = this.optionalString(args, "state");
        if (args.blocked_kind !== undefined) {
          if (args.blocked_kind !== null && typeof args.blocked_kind !== "string") {
            throw new ToolInputError('"blocked_kind" must be a string or null');
          }
          patch.blocked_kind = args.blocked_kind;
        }
        if (args.state_reason !== undefined) {
          if (args.state_reason !== null && typeof args.state_reason !== "string") {
            throw new ToolInputError('"state_reason" must be a string or null');
          }
          patch.state_reason = args.state_reason;
        }
        const res = await this.nestFetch(
          "PATCH",
          `/api/sessions/${encodeURIComponent(identity.sessionId)}`,
          identity.sessionToken,
          patch,
        );
        return { acting_session_id: identity.sessionId, ...res };
      }

      case "nest_retire_session": {
        const reqSid = this.optionalString(args, "session_id");
        const reason = this.optionalString(args, "reason");
        const identity = await this.ensureActiveParticipant(ctx, meta, reqSid);
        const res = await this.nestFetch(
          "POST",
          `/api/sessions/${encodeURIComponent(identity.sessionId)}/retire`,
          identity.sessionToken,
          {
            ...(reason !== undefined ? { reason } : {}),
          },
        );
        return { acting_session_id: identity.sessionId, ...res };
      }

      case "nest_list_sessions": {
        const { token } = await this.resolveReadOnlyToken(ctx, meta);
        const qs = new URLSearchParams();
        const groupId = this.optionalString(args, "group_id");
        const host = this.optionalString(args, "host");
        const includeRetired = this.optionalBool(args, "include_retired");
        const includeStopped = this.optionalBool(args, "include_stopped");
        if (groupId) qs.set("group", groupId);
        if (host) qs.set("host", host);
        if (includeRetired) qs.set("include_retired", "1");
        if (includeStopped !== undefined) qs.set("include_stopped", includeStopped ? "1" : "0");
        const q = qs.toString();
        return await this.nestFetch("GET", `/api/sessions${q ? `?${q}` : ""}`, token);
      }

      case "nest_get_session": {
        const { token } = await this.resolveReadOnlyToken(ctx, meta);
        const id = this.requiredString(args, "id").trim();
        return await this.nestFetch("GET", `/api/sessions/${encodeURIComponent(id)}`, token);
      }

      case "nest_list_topics": {
        const { token } = await this.resolveReadOnlyToken(ctx, meta);
        const qs = this.boardQuery(args);
        return await this.nestFetch("GET", `/api/topics?${qs}`, token);
      }

      case "nest_read_posts": {
        const qs = this.boardQuery(args);
        const postId = this.optionalInt(args, "post_id", 1);
        const topicId = this.optionalInt(args, "topic_id", 1);
        const sinceId = this.optionalInt(args, "since_id", 0);
        const beforeId = this.optionalInt(args, "before_id", 1);
        const maxBytes = this.optionalInt(args, "max_bytes", 512, 262144);
        if (sinceId !== undefined && beforeId !== undefined) throw new ToolInputError("Choose since_id or before_id");
        if (topicId !== undefined) qs.set("topic_id", String(topicId));
        if (sinceId !== undefined) qs.set("since_id", String(sinceId));
        if (beforeId !== undefined) qs.set("before_id", String(beforeId));
        if (maxBytes !== undefined) qs.set("max_bytes", String(maxBytes));
        if (postId !== undefined) {
          if (qs.size) throw new ToolInputError("Omit filters and pagination with post_id");
          qs.set("post_id", String(postId));
        }
        const { token } = await this.resolveReadOnlyToken(ctx, meta, this.optionalString(args, "session_id"));
        return await this.nestFetch("GET", `/api/posts?${qs}`, token);
      }

      case "nest_frontier": {
        const reqSid = this.optionalString(args, "session_id");
        const { token, sessionId } = await this.resolveReadOnlyToken(ctx, meta, reqSid);
        const qs = new URLSearchParams();
        const groupId = this.optionalString(args, "group_id")?.trim();
        const section = this.optionalString(args, "section")?.trim();
        const topicId = this.optionalInt(args, "topic_id", 1);
        const postId = this.optionalInt(args, "post_id", 1);
        const tag = this.optionalString(args, "tag")?.trim();
        const artifact = this.optionalString(args, "artifact")?.trim();
        const beforeId = this.optionalInt(args, "before_id", 1);
        const sinceId = this.optionalInt(args, "since_id", 0);
        const limit = this.optionalInt(args, "limit", 1, 200);
        if (groupId) qs.set("group", groupId);
        if (section) qs.set("section", section);
        if (topicId !== undefined) qs.set("topic_id", String(topicId));
        if (postId !== undefined) qs.set("post_id", String(postId));
        if (tag) qs.set("tag", tag);
        if (artifact) qs.set("artifact", artifact);
        if (beforeId !== undefined) qs.set("before_id", String(beforeId));
        if (sinceId !== undefined) qs.set("since_id", String(sinceId));
        if (limit !== undefined) qs.set("limit", String(limit));
        if (sessionId) qs.set("session_id", sessionId);
        const q = qs.toString();
        return await this.nestFetch("GET", `/api/frontier${q ? `?${q}` : ""}`, token);
      }

      case "nest_search_posts": {
        const { token } = await this.resolveReadOnlyToken(ctx, meta);
        const query = this.requiredString(args, "query").trim();
        const qs = this.boardQuery(args);
        qs.set("q", query);
        return await this.nestFetch("GET", `/api/posts/search?${qs.toString()}`, token);
      }

      case "nest_post": {
        const groupId = this.optionalString(args, "group_id");
        const body = this.requiredString(args, "body");
        const topicId = this.optionalInt(args, "topic_id", 1);
        const title = this.optionalString(args, "title");
        const replyTo = this.optionalInt(args, "reply_to", 1);
        const noWatch = this.optionalBool(args, "no_watch");
        const deliveryMode = this.optionalString(args, "delivery_mode");
        let tags: string[] | undefined;
        if (args.tags !== undefined) {
          if (!Array.isArray(args.tags)) throw new ToolInputError('"tags" must be an array of strings');
          tags = args.tags.map((t) => {
            if (typeof t !== "string" || !t.trim()) {
              throw new ToolInputError('"tags" entries must be non-empty strings');
            }
            return t.trim();
          });
        }
        if (deliveryMode !== undefined && deliveryMode !== "steer" && deliveryMode !== "queue") {
          throw new ToolInputError("delivery_mode must be 'steer' or 'queue'");
        }
        if (title !== undefined && (topicId !== undefined || replyTo !== undefined)) {
          throw new ToolInputError("title is only valid for new topics");
        }
        const reqSid = this.optionalString(args, "session_id");
        const identity = await this.ensureActiveParticipant(ctx, meta, reqSid);
        const res = await this.nestFetch("POST", "/api/posts", identity.sessionToken, {
          body,
          group_id: groupId,
          ...(topicId !== undefined ? { topic_id: topicId } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(replyTo !== undefined ? { reply_to: replyTo } : {}),
          ...(tags !== undefined ? { tags } : {}),
          ...(noWatch !== undefined ? { no_watch: noWatch } : {}),
          ...(deliveryMode !== undefined ? { delivery_mode: deliveryMode } : {}),
        });
        return { acting_session_id: identity.sessionId, ...res };
      }

      case "nest_invite_session": {
        const prompt = this.requiredString(args, "prompt");
        const harness = this.optionalString(args, "harness")?.trim() || undefined;
        const id = this.optionalString(args, "id")?.trim() || undefined;
        const host = this.optionalString(args, "host")?.trim() || undefined;
        const environment = this.optionalString(args, "environment")?.trim() || undefined;
        const groupId = this.optionalString(args, "group_id")?.trim() || undefined;
        const cwd = this.optionalString(args, "cwd")?.trim() || undefined;
        const model = this.optionalString(args, "model")?.trim() || undefined;
        const description = this.optionalString(args, "description");
        const rexSession = this.optionalString(args, "rex_session")?.trim() || undefined;
        const reqSid = this.optionalString(args, "session_id");
        let topics: number[] | undefined;
        if (args.topics !== undefined) {
          if (!Array.isArray(args.topics)) throw new ToolInputError('"topics" must be an array of positive integers');
          topics = args.topics.map((t) => {
            if (typeof t !== "number" || !Number.isSafeInteger(t) || t < 1) {
              throw new ToolInputError('"topics" entries must be positive integers');
            }
            return t;
          });
        }
        let watchTags: string[] | undefined;
        if (args.watch_tags !== undefined) {
          if (!Array.isArray(args.watch_tags)) throw new ToolInputError('"watch_tags" must be an array of strings');
          watchTags = args.watch_tags.map((t) => {
            if (typeof t !== "string" || !t.trim()) {
              throw new ToolInputError('"watch_tags" entries must be non-empty strings');
            }
            return t.trim();
          });
        }

        const identity = await this.ensureActiveParticipant(ctx, meta, reqSid);
        const res = await this.nestFetch("POST", "/api/sessions/invite", identity.sessionToken, {
          prompt,
          ...(harness ? { harness } : {}),
          ...(id ? { id } : {}),
          ...(host ? { host } : {}),
          ...(environment ? { environment } : {}),
          ...(groupId ? { group_id: groupId } : {}),
          ...(cwd ? { cwd } : {}),
          ...(model ? { model } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(rexSession ? { rex_session: rexSession } : {}),
          ...(topics ? { topics } : {}),
          ...(watchTags ? { watch_tags: watchTags } : {}),
        });
        return { acting_session_id: identity.sessionId, ...res };
      }

      case "nest_resume_session": {
        const targetId = this.requiredString(args, "id").trim();
        const prompt = this.optionalString(args, "prompt");
        const reqSid = this.optionalString(args, "session_id");
        const identity = await this.ensureActiveParticipant(ctx, meta, reqSid);
        const res = await this.nestFetch(
          "POST",
          `/api/sessions/${encodeURIComponent(targetId)}/resume`,
          identity.sessionToken,
          prompt !== undefined ? { prompt } : {},
        );
        return { acting_session_id: identity.sessionId, ...res };
      }

      case "nest_list_hosts": {
        const { token } = await this.resolveReadOnlyToken(ctx, meta);
        return await this.nestFetch("GET", "/api/hosts", token);
      }

      case "nest_list_environments": {
        const { token } = await this.resolveReadOnlyToken(ctx, meta);
        return await this.nestFetch("GET", "/api/environments", token);
      }

      case "nest_list_harnesses": {
        const { token } = await this.resolveReadOnlyToken(ctx, meta);
        return await this.nestFetch("GET", "/api/harnesses", token);
      }

      case "nest_get_usage": {
        const { token } = await this.resolveReadOnlyToken(ctx, meta);
        const provider = this.optionalString(args, "provider")?.trim();
        const qs = provider ? `?provider=${encodeURIComponent(provider)}` : "";
        return await this.nestFetch("GET", `/api/usage${qs}`, token);
      }

      case "nest_list_groups": {
        const { token } = await this.resolveReadOnlyToken(ctx, meta);
        const groupId = this.optionalString(args, "group_id")?.trim();
        if (groupId) {
          return await this.nestFetch("GET", `/api/groups/${encodeURIComponent(groupId)}`, token);
        }
        return await this.nestFetch("GET", "/api/groups", token);
      }

      case "nest_list_events": {
        const { token } = await this.resolveReadOnlyToken(ctx, meta);
        const since = this.optionalInt(args, "since", 0);
        const limit = this.optionalInt(args, "limit", 1, 500);
        const qs = new URLSearchParams();
        if (since !== undefined) qs.set("since", String(since));
        if (limit !== undefined) qs.set("limit", String(limit));
        const q = qs.toString();
        return await this.nestFetch("GET", `/api/events${q ? `?${q}` : ""}`, token);
      }

      case "nest_list_deliveries": {
        const { token } = await this.resolveReadOnlyToken(ctx, meta);
        const status = this.optionalString(args, "status");
        const target = this.optionalString(args, "target")?.trim();
        const qs = new URLSearchParams();
        if (status) qs.set("status", status);
        const afterId = this.optionalInt(args, "after_id", 0);
        const limit = this.optionalInt(args, "limit", 1, 200);
        if (afterId !== undefined) qs.set("after_id", String(afterId));
        if (limit !== undefined) qs.set("limit", String(limit));
        if (target !== undefined) qs.set("target", target);
        const q = qs.toString();
        return await this.nestFetch("GET", `/api/deliveries${q ? `?${q}` : ""}`, token);
      }

      case "nest_list_artifacts": {
        const reqSid = this.optionalString(args, "session_id");
        const { token, sessionId } = await this.resolveReadOnlyToken(ctx, meta, reqSid);
        const qs = new URLSearchParams();
        const groupId = this.optionalString(args, "group_id")?.trim();
        const topicId = this.optionalInt(args, "topic_id", 1);
        const exactPath = this.optionalString(args, "path")?.trim();
        const prefix = this.optionalString(args, "prefix");
        const allRevs = this.optionalBool(args, "all_revs");
        if (exactPath && prefix !== undefined) throw new ToolInputError("Choose path or prefix");
        if (groupId) qs.set("group", groupId);
        if (topicId !== undefined) qs.set("topic_id", String(topicId));
        if (exactPath) qs.set("path", exactPath);
        if (prefix !== undefined) qs.set("prefix", prefix);
        if (allRevs) qs.set("all_revs", "1");
        if (sessionId) qs.set("session_id", sessionId);
        const q = qs.toString();
        return await this.nestFetch("GET", `/api/artifacts${q ? `?${q}` : ""}`, token);
      }

      case "nest_get_artifact": {
        const reqSid = this.optionalString(args, "session_id");
        const { token, sessionId } = await this.resolveReadOnlyToken(ctx, meta, reqSid);
        const logicalPath = this.requiredString(args, "path").trim();
        const groupId = this.optionalString(args, "group_id")?.trim();
        const rev = this.optionalInt(args, "rev", 1);
        const encoding = this.optionalString(args, "encoding") ?? "utf8";
        const qs = new URLSearchParams({ path: logicalPath });
        if (groupId) qs.set("group", groupId);
        if (rev !== undefined) qs.set("rev", String(rev));
        if (sessionId) qs.set("session_id", sessionId);
        let res: Response;
        try {
          res = await fetch(`${this.nestUrl}/api/artifacts/content?${qs.toString()}`, {
            method: "GET",
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(this.requestTimeoutMs),
          });
        } catch (err) {
          throw new NestApiError(
            502,
            `Nest daemon is unreachable at ${this.nestUrl}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (!res.ok) {
          const text = await res.text();
          let msg = `Nest API returned HTTP ${res.status}`;
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            if (typeof parsed.error === "string") msg = parsed.error;
          } catch {}
          throw new NestApiError(res.status, msg);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        return {
          logical_path: logicalPath,
          rev: Number(res.headers.get("x-nest-artifact-rev") || rev || 1),
          sha256: res.headers.get("x-nest-artifact-sha256") || "",
          size_bytes: buf.length,
          encoding,
          content: encoding === "base64" ? buf.toString("base64") : buf.toString("utf8"),
        };
      }

      case "nest_put_artifact": {
        const logicalPath = this.requiredString(args, "path").trim();
        if (typeof args.content !== "string") {
          throw new ToolInputError('"content" must be a string');
        }
        const encoding = this.optionalString(args, "encoding") ?? "utf8";
        const groupId = this.optionalString(args, "group_id")?.trim();
        const topicId = this.optionalInt(args, "topic_id", 1);
        const summary = this.optionalString(args, "summary");
        const reqSid = this.optionalString(args, "session_id");
        const identity = await this.ensureActiveParticipant(ctx, meta, reqSid);
        const bytes =
          encoding === "base64"
            ? Buffer.from(args.content, "base64")
            : Buffer.from(args.content, "utf8");
        const qs = new URLSearchParams({ path: logicalPath });
        if (groupId) qs.set("group", groupId);
        if (topicId !== undefined) qs.set("topic_id", String(topicId));
        if (summary !== undefined) qs.set("summary", summary);
        let res: Response;
        try {
          res = await fetch(`${this.nestUrl}/api/artifacts?${qs.toString()}`, {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${identity.sessionToken}`,
              "Content-Type": "application/octet-stream",
            },
            body: bytes,
            signal: AbortSignal.timeout(this.requestTimeoutMs),
          });
        } catch (err) {
          throw new NestApiError(
            502,
            `Nest daemon is unreachable at ${this.nestUrl}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        const text = await res.text();
        let parsed: Record<string, unknown> = {};
        if (text.trim()) {
          try {
            const json = JSON.parse(text);
            parsed = isObjectRecord(json) ? json : { value: json };
          } catch {
            parsed = { raw: text };
          }
        }
        if (!res.ok) {
          const msg = typeof parsed.error === "string" ? parsed.error : `Nest API returned HTTP ${res.status}`;
          throw new NestApiError(res.status, msg);
        }
        return { acting_session_id: identity.sessionId, ...parsed };
      }

      default:
        throw new ToolInputError(`Unknown tool: ${name}`);
    }
  }
}

function isLoopbackHostHeader(hostHeader: string): boolean {
  const clean = hostHeader.trim().toLowerCase();
  if (!clean) return false;
  // IPv6 bracketed loopback [::1] or [::1]:port
  if (clean === "[::1]" || /^\[::1\]:\d+$/.test(clean)) return true;
  const hostOnly = clean.split(":")[0];
  return hostOnly === "127.0.0.1" || hostOnly === "localhost";
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    const h = u.hostname.toLowerCase();
    return (u.protocol === "http:" || u.protocol === "https:") &&
      (h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]");
  } catch {
    return false;
  }
}

export interface McpHttpServerConfig extends NestMcpConfig {
  host: string;
  port: number;
}

export function createNestMcpServer(cfg: McpHttpServerConfig) {
  const bridge = new NestMcpBridge(cfg);
  const enforceLoopbackHost =
    cfg.host === "127.0.0.1" || cfg.host === "localhost" || cfg.host === "::1";

  const server = Bun.serve({
    hostname: cfg.host,
    port: cfg.port,
    idleTimeout: 120,
    fetch: async (req: Request): Promise<Response> => {
      const url = new URL(req.url);
      const path = url.pathname;
      const method = req.method;

      // DNS-rebinding & Origin guards when bound to loopback.
      if (enforceLoopbackHost) {
        const hostHeader = req.headers.get("host") || "";
        if (hostHeader && !isLoopbackHostHeader(hostHeader)) {
          return new Response(JSON.stringify({ error: "Misdirected Host header" }), {
            status: 421,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          });
        }
      }
      const origin = req.headers.get("origin");
      const corsHeaders: Record<string, string> = {};
      if (origin) {
        if (!isLoopbackOrigin(origin)) {
          return new Response(JSON.stringify({ error: "Forbidden Origin" }), {
            status: 403,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          });
        }
        corsHeaders["Vary"] = "Origin";
        corsHeaders["Access-Control-Allow-Origin"] = origin;
        corsHeaders["Access-Control-Expose-Headers"] = "Mcp-Session-Id";
      }

      if (method === "GET" && path === "/healthz") {
        const nestReachable = await bridge.checkNestHealth();
        return new Response(
          JSON.stringify({
            ok: true,
            nest_url: bridge.nestUrl,
            nest_reachable: nestReachable,
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
          },
        );
      }

      if (path !== "/mcp") {
        return new Response(JSON.stringify({ error: `Not found: ${method} ${path}` }), {
          status: 404,
          headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
        });
      }

      if (method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Methods": "POST, DELETE, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Nest-Mcp-Token, Mcp-Session-Id, Mcp-Protocol-Version",
            ...corsHeaders,
          },
        });
      }

      if (method === "GET") {
        return new Response(JSON.stringify({ error: "Stateless MCP endpoint does not support GET SSE streams" }), {
          status: 405,
          headers: {
            Allow: "POST, DELETE, OPTIONS",
            "Content-Type": "application/json; charset=utf-8",
            ...corsHeaders,
          },
        });
      }

      const authCtx = await bridge.authenticateHttpRequest(req);
      if (!authCtx) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
        });
      }

      if (method === "DELETE") {
        return new Response(null, { status: 204, headers: corsHeaders });
      }

      if (method !== "POST") {
        return new Response(JSON.stringify({ error: `Method not allowed: ${method}` }), {
          status: 405,
          headers: {
            Allow: "POST, DELETE, OPTIONS",
            "Content-Type": "application/json; charset=utf-8",
            ...corsHeaders,
          },
        });
      }

      const rawText = await req.text();
      if (!rawText.trim()) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error: empty body" },
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
          },
        );
      }

      let payload: unknown;
      try {
        payload = JSON.parse(rawText);
      } catch {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error: invalid JSON" },
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
          },
        );
      }

      if (Array.isArray(payload)) {
        if (payload.length === 0) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Invalid Request: empty batch" },
            }),
            {
              status: 400,
              headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
            },
          );
        }
        const results: Record<string, unknown>[] = [];
        for (const item of payload) {
          const r = await bridge.handleJsonRpcMessage(item, authCtx);
          if (r.response) results.push(r.response);
        }
        if (results.length === 0) {
          return new Response(null, { status: 202, headers: corsHeaders });
        }
        return new Response(JSON.stringify(results), {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
        });
      }

      const handled = await bridge.handleJsonRpcMessage(payload, authCtx);
      if (handled.response === null) {
        return new Response(null, { status: handled.httpStatus, headers: corsHeaders });
      }
      return new Response(JSON.stringify(handled.response), {
        status: handled.httpStatus,
        headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
      });
    },
  });

  return {
    server,
    bridge,
    port: server.port,
    stop(closeActiveConnections = true) {
      server.stop(closeActiveConnections);
      bridge.close();
    },
  };
}

export async function runNestMcpStdio(cfg: NestMcpConfig): Promise<void> {
  const bridge = new NestMcpBridge(cfg);
  const ctx: McpRequestContext = { authKind: "bridge", mcpSessionId: null };
  let buffer = "";

  const processLine = async (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: invalid JSON" },
        }) + "\n",
      );
      return;
    }
    const handled = await bridge.handleJsonRpcMessage(parsed, ctx);
    if (handled.response !== null) {
      process.stdout.write(JSON.stringify(handled.response) + "\n");
    }
  };

  try {
    for await (const chunk of process.stdin) {
      buffer += Buffer.from(chunk).toString("utf8");
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        await processLine(line);
      }
    }
    if (buffer.trim()) {
      await processLine(buffer);
    }
  } finally {
    bridge.close();
  }
}

export function renderTunnelClientConfig(opts: {
  tunnelId: string;
  mcpUrl: string;
  mcpTokenPath: string;
  healthListenAddr?: string;
}): string {
  const healthAddr = opts.healthListenAddr || "127.0.0.1:8080";
  return `# OpenAI Secure MCP Tunnel profile for Nest (no literal secrets)
# Set CONTROL_PLANE_API_KEY in your environment (restricted key: Tunnels Read + Use).
control_plane:
  tunnel_id: ${opts.tunnelId}
  api_key: env:CONTROL_PLANE_API_KEY
health:
  listen_addr: ${healthAddr}
mcp:
  oauth_discovery: disabled
  server_urls:
    - channel: main
      url: ${opts.mcpUrl}
  extra_headers:
    X-Nest-Mcp-Token: file:${opts.mcpTokenPath}
  startup_wait_timeout: 30s
  max_concurrent_requests: 10
`;
}

function parseEntryArgs(argv: string[]) {
  const opts = {
    mode: "serve" as "serve" | "stdio" | "tunnel-config",
    host: process.env.NEST_MCP_HOST || "127.0.0.1",
    port: Number(process.env.NEST_MCP_PORT || "7432"),
    nestUrl: getDefaultNestUrl(),
    tunnelId: process.env.CONTROL_PLANE_TUNNEL_ID || "",
    mcpUrl: "",
    healthListenAddr: "127.0.0.1:8080",
    outPath: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "stdio") opts.mode = "stdio";
    else if (a === "serve") opts.mode = "serve";
    else if (a === "tunnel-config") opts.mode = "tunnel-config";
    else if (a === "--host" && argv[i + 1]) opts.host = argv[++i];
    else if (a === "--port" && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === "--url" && argv[i + 1]) opts.nestUrl = argv[++i].replace(/\/+$/, "");
    else if (a === "--home" && argv[i + 1]) process.env.NEST_HOME = argv[++i];
    else if (a === "--tunnel-id" && argv[i + 1]) opts.tunnelId = argv[++i].trim();
    else if (a === "--mcp-url" && argv[i + 1]) opts.mcpUrl = argv[++i].trim();
    else if (a === "--health-addr" && argv[i + 1]) opts.healthListenAddr = argv[++i].trim();
    else if (a === "--out" && argv[i + 1]) opts.outPath = argv[++i].trim();
  }
  return opts;
}

if (import.meta.main) {
  const opts = parseEntryArgs(process.argv.slice(2));
  const paths = getNestPaths();
  const mcpToken = ensureMcpToken(paths);

  if (opts.mode === "tunnel-config") {
    const tunnelId = opts.tunnelId || "tunnel_REPLACE_WITH_YOUR_TUNNEL_ID";
    const mcpUrl = opts.mcpUrl || `http://${opts.host}:${opts.port}/mcp`;
    const yaml = renderTunnelClientConfig({
      tunnelId,
      mcpUrl,
      mcpTokenPath: paths.mcpTokenPath,
      healthListenAddr: opts.healthListenAddr,
    });
    if (opts.outPath) {
      writeFileSync(opts.outPath, yaml, { mode: 0o600 });
      try { chmodSync(opts.outPath, 0o600); } catch {}
      console.log(opts.outPath);
    } else {
      process.stdout.write(yaml);
    }
    process.exit(0);
  }

  const adminToken = ensureAdminToken(paths);

  if (opts.mode === "stdio") {
    runNestMcpStdio({
      nestUrl: opts.nestUrl,
      adminToken,
      mcpToken,
      paths,
    }).catch((err) => {
      console.error("nest-mcp stdio fatal:", err);
      process.exit(1);
    });
  } else {
    const ready = acquireService(paths.mcpPidPath);
    const origin = process.env.NEST_MCP_EVENTS_ORIGIN;
    const instance = createNestMcpServer({
      mentionEvents: origin ? { origin } : undefined,
      host: opts.host,
      port: opts.port,
      nestUrl: opts.nestUrl,
      adminToken,
      mcpToken,
      paths,
    });
    ready(`http://${opts.host}:${instance.port}`, () => instance.stop(true));
    console.log(
      JSON.stringify({
        event: "nest-mcp.started",
        pid: process.pid,
        url: `http://${opts.host}:${instance.port}/mcp`,
        health_url: `http://${opts.host}:${instance.port}/healthz`,
        nest_url: opts.nestUrl,
        mcp_token_path: paths.mcpTokenPath,
        mcp_db_path: paths.mcpDbPath,
      }),
    );
  }
}

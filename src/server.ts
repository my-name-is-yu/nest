import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { canActAs, constantTimeHexEqual, hashToken } from "./auth.ts";
import { boardResponse } from "./board.ts";
import type { Dispatcher } from "./dispatcher.ts";
import { saveSessionToken, type NestPaths } from "./paths.ts";
import { HttpError, type NestStore } from "./store.ts";
import { DELIVERY_MODES, DELIVERY_STATUSES } from "./types.ts";
import type {
  AuthPrincipal,
  BlockedKind,
  DeliveryMode,
  EventRecord,
  SessionMode,
  SessionRecord,
  SessionState,
  SessionTransport,
  TrustTier,
} from "./types.ts";

/** Redact raw OSC 7577 resume_command argv from HTTP responses (per Rex spec, commands may hold secrets). */
function publicSession(s: SessionRecord) {
  const { resume_command, ...rest } = s;
  return { ...rest, has_resume_command: Boolean(resume_command && resume_command.length > 0) };
}

export interface ServerConfig {
  host: string;
  port: number;
  adminToken: string;
  store: NestStore;
  dispatcher: Dispatcher;
  paths: NestPaths;
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function checkQuery(query: URLSearchParams, fields: string[]) {
  for (const key of query.keys()) {
    if (key !== "token" && !fields.includes(key)) throw new HttpError(400, `Unknown parameter: ${key}`);
    if (query.getAll(key).length > 1) throw new HttpError(400, `Duplicate parameter: ${key}`);
  }
}

function integer(query: URLSearchParams, key: string, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const raw = query.get(key);
  if (raw === null) return undefined;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < min || n > max) {
    throw new HttpError(400, `${key} must be an integer from ${min} to ${max}`);
  }
  return n;
}

function assertDescriptionLimit(raw: unknown): void {
  if (raw === undefined || raw === null) return;
  const descBytes = Buffer.byteLength(String(raw), "utf8");
  if (descBytes > 512) {
    throw new HttpError(
      413,
      `Session description (${descBytes} bytes) exceeds 512-byte limit (keep nest update to a concise 1-line status)`,
    );
  }
}

const boardFields = ["session_id", "group", "all", "limit"];

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new HttpError(400, "JSON body must be an object");
    }
    return parsed as Record<string, unknown>;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, "Invalid JSON body");
  }
}

export function createNestServer(cfg: ServerConfig) {
  const adminHash = hashToken(cfg.adminToken);
  let cachedCliBundle: string | null = null;

  function getPortableCliBundle(): string {
    if (cachedCliBundle) return cachedCliBundle;
    const cliEntry = resolve(import.meta.dir, "./cli.ts");
    const r = spawnSync("bun", ["build", "--target=node", cliEntry], {
      encoding: "utf8",
      timeout: 15000,
    });
    if (r.status !== 0 || !r.stdout.trim()) {
      throw new HttpError(500, `Failed to build portable CLI bundle: ${r.stderr.trim()}`);
    }
    cachedCliBundle = "#!/usr/bin/env node\n" + r.stdout;
    return cachedCliBundle;
  }

  function authenticate(req: Request, url: URL): AuthPrincipal {
    const authHeader = req.headers.get("authorization") || "";
    let rawToken = "";
    if (authHeader.toLowerCase().startsWith("bearer ")) {
      rawToken = authHeader.slice(7).trim();
    } else if (url.searchParams.get("token")) {
      rawToken = url.searchParams.get("token")!.trim();
    }
    if (!rawToken) {
      throw new HttpError(401, "Missing Bearer token");
    }
    const h = hashToken(rawToken);
    if (constantTimeHexEqual(h, adminHash)) {
      return { kind: "admin", trustTier: "human" };
    }
    const session = cfg.store.getSessionByToken(rawToken);
    if (!session) {
      throw new HttpError(401, "Invalid Bearer token");
    }
    return {
      kind: "session",
      sessionId: session.id,
      trustTier: session.trust_tier,
    };
  }

  function boardGroup(principal: AuthPrincipal, query: URLSearchParams, exactId?: number) {
    if (query.has("all") && query.get("all") !== "1") throw new HttpError(400, "Use all=1 for all groups");
    const group = query.get("group")?.trim();
    const all = query.get("all") === "1";
    const sessionId = query.get("session_id") || principal.sessionId;
    if (sessionId && !canActAs(principal, sessionId)) {
      throw new HttpError(403, "Cannot assume another board identity");
    }
    if (group === "" || (all && group)) throw new HttpError(400, "Choose a group or all groups");
    if (group) return group;
    if (all || exactId) return null;
    return sessionId ? cfg.store.getSession(sessionId)?.group_id ?? "default" : "default";
  }

  function requireAdmin(p: AuthPrincipal): void {
    if (p.kind !== "admin") {
      throw new HttpError(403, "Admin token required for this operation");
    }
  }

  const server = Bun.serve({
    hostname: cfg.host,
    port: cfg.port,
    idleTimeout: 120,
    fetch: async (req: Request, listener): Promise<Response> => {
      const url = new URL(req.url);
      const path = url.pathname;
      const method = req.method;

      try {
        if (path === "/board") {
          return boardResponse(cfg.store, req, url.searchParams, listener.hostname, listener.requestIP(req)?.address);
        }
        if (method === "GET" && path === "/api/health") {
          return jsonResp({
            ok: true,
            rex: cfg.dispatcher.rex.isAvailable(),
            harnesses: cfg.dispatcher.harnesses.listPublic().map((h) => h.name),
          });
        }

        if (method === "POST" && path === "/api/auth/claim") {
          const body = await readJsonBody(req);
          const code = String(body.code || "").trim();
          const envSecret =
            req.headers.get("x-nest-env-secret") ||
            (body.env_secret ? String(body.env_secret) : undefined);
          const { session, token } = cfg.store.exchangeSessionClaim(code, envSecret);
          saveSessionToken(cfg.paths, session.id, token);
          return jsonResp({
            session_id: session.id,
            group_id: session.group_id,
            trust_tier: session.trust_tier,
            token,
          });
        }

        if (method === "GET" && path === "/cli/nest.mjs") {
          const authHeader = req.headers.get("authorization") || "";
          const rawBearer = authHeader.toLowerCase().startsWith("bearer ")
            ? authHeader.slice(7).trim()
            : "";
          if (!rawBearer || !cfg.store.isValidUnusedClaim(rawBearer)) {
            authenticate(req, url);
          }
          const script = getPortableCliBundle();
          return new Response(script, {
            status: 200,
            headers: {
              "Content-Type": "text/javascript; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        const principal = authenticate(req, url);

        if (method === "GET" && path === "/api/whoami") {
          return jsonResp({
            kind: principal.kind,
            session_id: principal.sessionId ?? null,
            trust_tier: principal.trustTier,
          });
        }

        if (method === "GET" && path === "/api/harnesses") {
          return jsonResp({
            config_path: cfg.paths.harnessesPath,
            harnesses: cfg.dispatcher.harnesses.listPublic(),
          });
        }

        if (method === "GET" && path === "/api/hosts") {
          return jsonResp({
            config_path: cfg.paths.hostsPath,
            hosts: cfg.dispatcher.rex.checkHosts(),
          });
        }

        if (method === "GET" && path === "/api/environments") {
          return jsonResp({
            config_path: cfg.paths.environmentsPath,
            environments: cfg.dispatcher.environments.listPublic(),
          });
        }

        if (method === "GET" && path === "/api/usage") {
          const provider = url.searchParams.get("provider") || undefined;
          const report = await cfg.dispatcher.usage.query(provider);
          return jsonResp(report);
        }

        if (method === "GET" && path === "/api/sessions") {
          checkQuery(url.searchParams, ["group", "host", "include_retired", "include_stopped"]);
          const groupId = url.searchParams.get("group") || undefined;
          const host = url.searchParams.get("host") || undefined;
          const includeRetired = url.searchParams.get("include_retired") === "1";
          const rawStopped = url.searchParams.get("include_stopped");
          const includeStopped = rawStopped !== null ? rawStopped === "1" : includeRetired;
          const scopeGroupId =
            groupId ||
            (principal.kind === "session" && principal.sessionId
              ? cfg.store.getSession(principal.sessionId)?.group_id
              : undefined);
          const scopeGroup = scopeGroupId ? cfg.store.getGroup(scopeGroupId) : null;
          const activePeers = scopeGroupId ? cfg.store.countActiveRexSessions(scopeGroupId) : undefined;
          const harnesses = cfg.dispatcher.harnesses.listPublic().map((h) => h.name);
          const environments = cfg.dispatcher.environments.listPublic().map((e) => e.name);
          return jsonResp({
            sessions: cfg.store
              .listSessions({
                group_id: groupId,
                host,
                include_retired: includeRetired,
                include_stopped: includeStopped,
              })
              .map(publicSession),
            ...(scopeGroupId
              ? {
                  group_capacity: {
                    group_id: scopeGroupId,
                    active_peers: activePeers ?? 0,
                    session_cap: scopeGroup?.session_cap ?? null,
                  },
                }
              : {}),
            harnesses,
            environments,
          });
        }

        if (method === "POST" && path === "/api/sessions/register") {
          const body = await readJsonBody(req);
          const id = String(body.id || "");
          if (!id) throw new HttpError(400, "id is required");
          if (principal.kind === "session") {
            if (principal.sessionId !== id) throw new HttpError(403, "Cannot register another session");
            const current = cfg.store.getSession(id);
            if (body.group_id && body.group_id !== current?.group_id) {
              throw new HttpError(403, "Only an administrator may move a session between groups");
            }
            if (current?.mode === "managed" || body.mode === "managed") {
              throw new HttpError(403, "Use session update for managed sessions");
            }
          }
          assertDescriptionLimit(body.description);
          const harnessName = String(body.harness || "external");
          const inferredProvider =
            body.provider !== undefined
              ? body.provider
                ? String(body.provider)
                : null
              : (cfg.dispatcher.harnesses.get(harnessName)?.provider ?? null);
          const reg = cfg.store.registerSession({
            id,
            group_id: body.group_id ? String(body.group_id) : undefined,
            host: body.host ? String(body.host) : undefined,
            environment: body.environment ? String(body.environment) : undefined,
            harness: harnessName,
            provider: inferredProvider,
            mode: (body.mode as SessionMode) || "passive",
            transport: (body.transport as SessionTransport) || "none",
            native_id: body.native_id !== undefined ? (body.native_id ? String(body.native_id) : null) : undefined,
            rex_session_id: body.rex_session_id !== undefined ? (body.rex_session_id ? String(body.rex_session_id) : null) : undefined,
            rex_block_id: body.rex_block_id !== undefined ? (body.rex_block_id ? String(body.rex_block_id) : null) : undefined,
            cwd: body.cwd ? String(body.cwd) : undefined,
            model: body.model ? String(body.model) : undefined,
            description: body.description ? String(body.description) : undefined,
            state: body.state as SessionState | undefined,
            blocked_kind: body.blocked_kind ? (String(body.blocked_kind) as BlockedKind) : undefined,
            state_reason: body.state_reason !== undefined ? (body.state_reason ? String(body.state_reason) : null) : undefined,
            trust_tier:
              principal.kind === "admin"
                ? ((body.trust_tier as TrustTier | undefined) ?? "standard")
                : principal.trustTier,
            created_by: principal.sessionId || String(body.created_by || "human"),
            issue_token: principal.kind === "admin" && body.issue_token !== false,
            create_only: Boolean(body.create_only),
          });
          if (reg.token) saveSessionToken(cfg.paths, reg.session.id, reg.token);
          if (reg.session.rex_session_id) cfg.dispatcher.rex.watchSession(reg.session.rex_session_id, reg.session.host);
          return jsonResp({ ...reg, session: publicSession(reg.session) }, reg.created ? 201 : 200);
        }

        if (method === "POST" && path === "/api/sessions/invite") {
          const body = await readJsonBody(req);
          const prompt = String(body.prompt || "").trim();
          if (!prompt) throw new HttpError(400, "prompt is required");
          assertDescriptionLimit(body.description);
          const harness = body.harness ? String(body.harness) : undefined;
          const res = await cfg.dispatcher.spawnSession(
            {
              id: body.id ? String(body.id) : undefined,
              prompt,
              harness,
              host: body.host ? String(body.host) : undefined,
              environment: body.environment ? String(body.environment) : undefined,
              group_id: body.group_id ? String(body.group_id) : undefined,
              cwd: body.cwd ? String(body.cwd) : undefined,
              model: body.model ? String(body.model) : undefined,
              description: body.description ? String(body.description) : undefined,
              trust_tier: body.trust_tier as TrustTier | undefined,
              rex_session: body.rex_session ? String(body.rex_session) : undefined,
            },
            principal,
          );
          return jsonResp({ ...res, session: publicSession(res.session) }, 201);
        }

        const sessMatch = path.match(/^\/api\/sessions\/([^/]+)$/);
        if (sessMatch) {
          const id = decodeURIComponent(sessMatch[1]);
          if (method === "GET") {
            const s = cfg.store.getSession(id);
            if (!s) throw new HttpError(404, `Session "${id}" not found`);
            return jsonResp({ session: publicSession(s) });
          }
          if (method === "PATCH") {
            if (!canActAs(principal, id)) {
              throw new HttpError(403, `Cannot update session "${id}" as "${principal.sessionId}"`);
            }
            const body = await readJsonBody(req);
            const targetSession = cfg.store.getSession(id);
            if (principal.kind === "session" && targetSession?.mode === "managed") {
              if (
                body.rex_session_id !== undefined ||
                body.rex_block_id !== undefined ||
                body.state !== undefined ||
                body.blocked_kind !== undefined
              ) {
                throw new HttpError(
                  403,
                  'Managed session state and Rex bindings are runtime-owned; use nest update "status" for description or nest retire to exit',
                );
              }
            }
            assertDescriptionLimit(body.description);
            const updated = cfg.store.updateSession(
              id,
              {
                description: body.description !== undefined ? String(body.description) : undefined,
                state: body.state as SessionState | undefined,
                provider: body.provider !== undefined ? (body.provider ? String(body.provider) : null) : undefined,
                blocked_kind:
                  body.blocked_kind !== undefined
                    ? body.blocked_kind
                      ? (String(body.blocked_kind) as BlockedKind)
                      : null
                    : undefined,
                state_reason:
                  body.state_reason !== undefined
                    ? body.state_reason
                      ? String(body.state_reason)
                      : null
                    : undefined,
                native_id: body.native_id !== undefined ? (body.native_id ? String(body.native_id) : null) : undefined,
                rex_session_id: body.rex_session_id !== undefined ? (body.rex_session_id ? String(body.rex_session_id) : null) : undefined,
                rex_block_id: body.rex_block_id !== undefined ? (body.rex_block_id ? String(body.rex_block_id) : null) : undefined,
                cwd: body.cwd !== undefined ? String(body.cwd) : undefined,
                group_id: principal.kind === "admin" && body.group_id ? String(body.group_id) : undefined,
              },
              principal.sessionId || "human",
            );
            if (updated.rex_session_id) cfg.dispatcher.rex.watchSession(updated.rex_session_id, updated.host);
            return jsonResp({ session: publicSession(updated) });
          }
        }

        const retireMatch = path.match(/^\/api\/sessions\/([^/]+)\/retire$/);
        if (method === "POST" && retireMatch) {
          const id = decodeURIComponent(retireMatch[1]);
          const body = await readJsonBody(req);
          const res = await cfg.dispatcher.retireSession(id, principal, {
            handoffTo: body.handoff_to !== undefined ? (body.handoff_to ? String(body.handoff_to) : null) : undefined,
            reason: body.reason !== undefined ? (body.reason ? String(body.reason) : null) : undefined,
          });
          return jsonResp({ ...res, session: publicSession(res.session) });
        }

        const resumeMatch = path.match(/^\/api\/sessions\/([^/]+)\/resume$/);
        if (method === "POST" && resumeMatch) {
          const id = decodeURIComponent(resumeMatch[1]);
          const body = await readJsonBody(req);
          const res = await cfg.dispatcher.resumeSession(
            id,
            principal,
            body.prompt ? String(body.prompt) : undefined,
          );
          return jsonResp({ ...res, session: publicSession(res.session) });
        }

        if (method === "POST" && path === "/api/sync") {
          requireAdmin(principal);
          const body = await readJsonBody(req);
          const res = cfg.dispatcher.syncAll({
            host: body.host ? String(body.host) : undefined,
            importRex: body.import_rex !== false,
            groupId: body.group_id ? String(body.group_id) : undefined,
          });
          return jsonResp(res);
        }

        if (method === "GET" && path === "/api/topics") {
          checkQuery(url.searchParams, boardFields);
          const limit = integer(url.searchParams, "limit", 1, 200);
          return jsonResp({ topics: cfg.store.listTopics(limit, boardGroup(principal, url.searchParams)) });
        }

        if (method === "GET" && path === "/api/posts") {
          const query = url.searchParams;
          const postId = integer(query, "post_id");
          if (postId !== undefined) {
            checkQuery(query, ["session_id", "post_id"]);
            boardGroup(principal, query, postId);
            const post = cfg.store.getPost(postId);
            if (!post) throw new HttpError(404, `Post #${postId} not found`);
            return jsonResp({ posts: [post], has_more: false, cursor: postId, truncated_by_bytes: false });
          }
          checkQuery(query, [...boardFields, "topic_id", "since_id", "before_id", "max_bytes"]);
          if (query.has("since_id") && query.has("before_id")) throw new HttpError(400, "Choose since_id or before_id");
          const topicId = integer(query, "topic_id");
          return jsonResp(cfg.store.readPosts({
            group_id: boardGroup(principal, query, topicId),
            topic_id: topicId,
            since_id: integer(query, "since_id", 0),
            before_id: integer(query, "before_id"),
            limit: integer(query, "limit", 1, 200),
            max_bytes: integer(query, "max_bytes", 512, 262144),
          }));
        }

        if (method === "GET" && path === "/api/posts/search") {
          checkQuery(url.searchParams, [...boardFields, "q"]);
          const q = url.searchParams.get("q")?.trim();
          if (!q) throw new HttpError(400, "Search query is required");
          const limit = integer(url.searchParams, "limit", 1, 200);
          return jsonResp({ posts: cfg.store.searchPosts(q, limit, boardGroup(principal, url.searchParams)) });
        }

        if (method === "POST" && path === "/api/posts") {
          const body = await readJsonBody(req);
          for (const key of Object.keys(body)) {
            if (!["author", "group_id", "topic_id", "reply_to", "title", "body", "delivery_mode"].includes(key)) {
              throw new HttpError(400, `Unknown post field: ${key}`);
            }
          }
          for (const key of ["topic_id", "reply_to"]) {
            const id = body[key];
            if (id !== undefined && (!Number.isSafeInteger(id) || Number(id) < 1)) {
              throw new HttpError(400, `${key} must be a positive integer`);
            }
          }
          if (body.group_id !== undefined && typeof body.group_id !== "string") throw new HttpError(400, "Invalid group_id");
          if (typeof body.body !== "string") throw new HttpError(400, "Post body must be a string");
          if (body.title !== undefined && (body.topic_id !== undefined || body.reply_to !== undefined)) {
            throw new HttpError(400, "A title is only valid for a new topic");
          }
          let deliveryMode: DeliveryMode | undefined;
          if (body.delivery_mode !== undefined) {
            if (typeof body.delivery_mode !== "string" || !(DELIVERY_MODES as readonly string[]).includes(body.delivery_mode)) {
              throw new HttpError(400, `Invalid delivery_mode "${String(body.delivery_mode)}" (expected steer or queue)`);
            }
            deliveryMode = body.delivery_mode as DeliveryMode;
          }
          const requestedAuthor = body.author ? String(body.author) : principal.sessionId || "human";
          if (principal.kind === "session" && requestedAuthor !== principal.sessionId) {
            throw new HttpError(403, `Session "${principal.sessionId}" cannot post as "${requestedAuthor}"`);
          }
          const authorSession = cfg.store.getSession(requestedAuthor);
          const authorTier: TrustTier =
            principal.kind === "admin"
              ? (authorSession?.trust_tier ?? "human")
              : principal.trustTier;

          const res = cfg.store.createPost({
            author: requestedAuthor,
            group_id: body.group_id,
            author_trust_tier: authorTier,
            body: body.body,
            topic_id: body.topic_id !== undefined ? Number(body.topic_id) : undefined,
            title: body.title ? String(body.title) : undefined,
            reply_to: body.reply_to != null ? Number(body.reply_to) : null,
            ...(deliveryMode ? { delivery_mode: deliveryMode } : {}),
          });
          return jsonResp(res, 201);
        }

        if (method === "GET" && path === "/api/events") {
          checkQuery(url.searchParams, ["since", "limit"]);
          const since = integer(url.searchParams, "since", 0);
          const limit = integer(url.searchParams, "limit", 1, 500) ?? 50;
          return jsonResp({ events: cfg.store.listEvents(since, limit) });
        }

        if (method === "GET" && path === "/api/events/stream") {
          checkQuery(url.searchParams, ["since"]);
          const since = integer(url.searchParams, "since", 0);
          const encoder = new TextEncoder();
          let unsub: (() => void) | null = null;
          const stream = new ReadableStream({
            start(controller) {
              const send = (ev: EventRecord) => {
                controller.enqueue(
                  encoder.encode(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`),
                );
              };
              for (const ev of cfg.store.listEvents(since, 200)) send(ev);
              unsub = cfg.store.onEvent(send);
            },
            cancel() {
              if (unsub) unsub();
            },
          });
          return new Response(stream, {
            headers: {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            },
          });
        }

        if (method === "GET" && path === "/api/deliveries") {
          const query = url.searchParams;
          checkQuery(query, ["status", "target", "after_id", "limit"]);
          const status = DELIVERY_STATUSES.find(s => s === query.get("status"));
          if (query.has("status") && !status) {
            throw new HttpError(400, "Invalid delivery status");
          }
          const target = query.get("target")?.trim();
          if (target === "") throw new HttpError(400, "Target session is required");
          const after = integer(query, "after_id", 0) ?? 0;
          const limit = integer(query, "limit", 1, 200) ?? 100;
          const deliveries = cfg.store.listDeliveries({
            status, target_session: target, after_id: after, limit: limit + 1,
          });
          const hasMore = deliveries.length > limit;
          if (hasMore) deliveries.pop();
          return jsonResp({ deliveries, has_more: hasMore, cursor: deliveries.at(-1)?.id ?? after });
        }

        const delApprove = path.match(/^\/api\/deliveries\/(\d+)\/(approve|reject)$/);
        if (method === "POST" && delApprove) {
          requireAdmin(principal);
          const id = Number(delApprove[1]);
          if (delApprove[2] === "approve") {
            return jsonResp({ delivery: cfg.store.approveHeldDelivery(id) });
          }
          cfg.store.rejectHeldDelivery(id);
          return jsonResp({ rejected: id });
        }

        if (method === "GET" && path === "/api/groups") {
          return jsonResp({ groups: cfg.store.listGroups() });
        }

        const grpMatch = path.match(/^\/api\/groups\/([^/]+)$/);
        if (grpMatch) {
          const gid = decodeURIComponent(grpMatch[1]);
          if (method === "GET") {
            const g = cfg.store.getGroup(gid);
            if (!g) throw new HttpError(404, `Group "${gid}" not found`);
            return jsonResp({ group: g });
          }
          if (method === "PATCH") {
            requireAdmin(principal);
            const body = await readJsonBody(req);
            const keys = Object.keys(body);
            const allowedKeys = new Set(["monitor_enabled", "session_cap", "max_post_bytes", "brief"]);
            if (keys.length === 0 || keys.some((k) => !allowedKeys.has(k))) {
              throw new HttpError(400, "Expected monitor_enabled, session_cap, max_post_bytes, and/or brief");
            }
            const patchObj: {
              monitor_enabled?: boolean;
              session_cap?: number | null;
              max_post_bytes?: number | null;
              brief?: string | null;
            } = {};
            if ("monitor_enabled" in body) {
              if (typeof body.monitor_enabled !== "boolean") {
                throw new HttpError(400, "monitor_enabled must be boolean");
              }
              patchObj.monitor_enabled = body.monitor_enabled;
            }
            if ("session_cap" in body) {
              if (body.session_cap === null || body.session_cap === 0) {
                patchObj.session_cap = null;
              } else if (typeof body.session_cap === "number" && Number.isInteger(body.session_cap) && body.session_cap > 0) {
                patchObj.session_cap = body.session_cap;
              } else {
                throw new HttpError(400, "session_cap must be a positive integer, 0, or null");
              }
            }
            if ("max_post_bytes" in body) {
              if (body.max_post_bytes === null || body.max_post_bytes === 0) {
                patchObj.max_post_bytes = null;
              } else if (typeof body.max_post_bytes === "number" && Number.isInteger(body.max_post_bytes) && body.max_post_bytes > 0) {
                patchObj.max_post_bytes = body.max_post_bytes;
              } else {
                throw new HttpError(400, "max_post_bytes must be a positive integer, 0, or null");
              }
            }
            if ("brief" in body) {
              if (body.brief === null) {
                patchObj.brief = null;
              } else if (typeof body.brief === "string") {
                patchObj.brief = body.brief.trim() ? body.brief.trim() : null;
              } else {
                throw new HttpError(400, "brief must be a string or null");
              }
            }
            const g = cfg.store.updateGroup(gid, patchObj);
            cfg.dispatcher.scheduleDrain();
            return jsonResp({ group: g });
          }
        }

        const grpAction = path.match(/^\/api\/groups\/([^/]+)\/(stop|resume)$/);
        if (method === "POST" && grpAction) {
          requireAdmin(principal);
          const gid = decodeURIComponent(grpAction[1]);
          if (grpAction[2] === "stop") {
            const body = await readJsonBody(req);
            return jsonResp(
              await cfg.dispatcher.stopGroup(gid, String(body.reason || "manual"), {
                detachOnly: Boolean(body.detach_only),
              }),
            );
          }
          const g = cfg.store.resumeGroup(gid);
          cfg.dispatcher.scheduleDrain();
          return jsonResp({ group: g });
        }

        if (method === "POST" && path === "/api/stop-all") {
          requireAdmin(principal);
          const body = await readJsonBody(req);
          return jsonResp(await cfg.dispatcher.stopAll(String(body.reason || "stop-all")));
        }

        throw new HttpError(404, `Not found: ${method} ${path}`);
      } catch (err) {
        if (err instanceof HttpError) {
          return jsonResp({ error: err.message, ...(err.details ?? {}) }, err.status);
        }
        return jsonResp({ error: String(err) }, 500);
      }
    },
  });

  return server;
}

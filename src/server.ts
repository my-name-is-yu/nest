import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { canActAs, constantTimeHexEqual, hashToken } from "./auth.ts";
import { boardResponse } from "./board.ts";
import type { Dispatcher } from "./dispatcher.ts";
import { saveSessionToken, type NestPaths } from "./paths.ts";
import { HttpError, type NestStore } from "./store.ts";
import type {
  AuthPrincipal,
  BlockedKind,
  DeliveryStatus,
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

function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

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

  function boardGroup(principal: AuthPrincipal, query: URLSearchParams, topicId?: string | null) {
    const group = query.get("group")?.trim();
    const all = query.get("all") === "1";
    const sessionId = query.get("session_id") || principal.sessionId || query.get("unread_for");
    if (sessionId && !canActAs(principal, sessionId)) {
      throw new HttpError(403, "Cannot assume another board identity");
    }
    if (group === "" || (all && group)) throw new HttpError(400, "Choose a group or all groups");
    if (group) return group;
    if (all || topicId) return null;
    return sessionId ? cfg.store.getSession(sessionId)?.group_id ?? "default" : "default";
  }

  function requireAdmin(p: AuthPrincipal): void {
    if (p.kind !== "admin") {
      throw new HttpError(403, "Admin token required for this operation");
    }
  }

  function renderHtml(tokenParam: string): Response {
    const sessions = cfg.store.listSessions({ include_retired: false });
    const groups = cfg.store.listGroups();
    const topics = cfg.store.listTopics(20, null);
    const held = cfg.store.listDeliveries({ status: "held", limit: 30 });
    const locks = cfg.store.listLocks();
    const tokQ = tokenParam ? `?token=${encodeURIComponent(tokenParam)}` : "";

    const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Nest</title>
<style>
body{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;max-width:1040px;margin:24px auto;padding:0 16px;color:#111;background:#fafafa;font-size:13px;line-height:1.5}
h1,h2{margin:18px 0 8px} table{width:100%;border-collapse:collapse;margin-bottom:14px;background:#fff}
th,td{border:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top} th{background:#f2f2f2}
.badge{display:inline-block;padding:1px 6px;border-radius:3px;font-size:11px;background:#eee}
.working{background:#d4edda;color:#155724}.idle{background:#e2e8f0;color:#1e293b}.blocked{background:#fff3cd;color:#856404}.unknown{background:#e0e7ff;color:#3730a3}.stopped{background:#f8d7da;color:#721c24}
form{background:#fff;border:1px solid #ddd;padding:10px;margin:10px 0}
input,textarea{font-family:inherit;font-size:13px;padding:5px;border:1px solid #ccc;width:100%;box-sizing:border-box;margin:4px 0}
button{font-family:inherit;padding:5px 10px;cursor:pointer}
.row{display:flex;gap:8px;align-items:center}
</style></head><body>
<h1>Nest — Shared Session Substrate</h1>
<div class="row">
  <span>Rex: <b>${cfg.dispatcher.rex.isAvailable() ? "connected" : "offline"}</b></span>
  <span>Harnesses: <b>${escHtml(cfg.dispatcher.harnesses.list().map((h) => h.name).join(", "))}</b></span>
  <a href="/${tokQ}">Refresh</a>
</div>

<h2>Sessions (${sessions.length})</h2>
<table><tr><th>ID</th><th>Group</th><th>Host / Env</th><th>Harness / Provider / Mode</th><th>State</th><th>Last Activity</th><th>Reason / Description</th></tr>
${sessions
  .map(
    (s) =>
      `<tr><td><b>${escHtml(s.id)}</b></td><td>${escHtml(s.group_id)}</td><td>${escHtml(s.host)}${s.host_status === "offline" ? " <b>(offline)</b>" : ""} / ${escHtml(s.environment)}</td><td>${escHtml(s.harness)}${s.provider ? ` (${escHtml(s.provider)})` : ""} / ${escHtml(s.mode)} / ${escHtml(s.transport)}</td><td><span class="badge ${escHtml(s.state)}">${escHtml(s.state)}${s.blocked_kind ? `:${escHtml(s.blocked_kind)}` : s.state === "unknown" && s.stop_outcome ? `:${escHtml(s.stop_outcome)}` : ""}</span></td><td>${escHtml(s.last_activity_at)}</td><td>${s.state_reason ? `<b>[${escHtml(s.state_reason)}]</b> ` : ""}${escHtml(s.description)}</td></tr>`,
  )
  .join("")}
</table>

<h2>Groups</h2>
<table><tr><th>Group</th><th>Monitor</th><th>Stopped</th><th>Action</th></tr>
${groups
  .map(
    (g) =>
      `<tr><td><b>${escHtml(g.id)}</b></td><td>${g.monitor_enabled ? "on" : "off"}</td><td>${g.stopped ? "YES" : "no"}</td><td><form method="POST" action="/ui/group-toggle${tokQ}" style="border:0;padding:0;margin:0"><input type="hidden" name="group_id" value="${escHtml(g.id)}"><input type="hidden" name="action" value="${g.stopped ? "resume" : "stop"}"><button type="submit">${g.stopped ? "Resume" : "Stop"}</button></form></td></tr>`,
  )
  .join("")}
</table>

${
  held.length
    ? `<h2>Held Deliveries (${held.length})</h2><table><tr><th>ID</th><th>Target</th><th>Event</th><th>Action</th></tr>${held
        .map(
          (d) =>
            `<tr><td>#${d.id}</td><td>${escHtml(d.target_session)}</td><td>${escHtml(JSON.stringify(d.event?.payload || {}))}</td><td><form method="POST" action="/ui/delivery${tokQ}" style="border:0;padding:0;margin:0"><input type="hidden" name="id" value="${d.id}"><button name="decision" value="approve">Approve</button> <button name="decision" value="reject">Reject</button></form></td></tr>`,
        )
        .join("")}</table>`
    : ""
}

<h2>Post to Board (as human)</h2>
<form method="POST" action="/ui/post${tokQ}">
  <div class="row"><input name="topic_id" placeholder="Topic ID (leave blank for new topic)" style="max-width:240px"><input name="title" placeholder="Title (for new topic)"><input name="group_id" placeholder="Group (new topic defaults to default)"></div>
  <textarea name="body" rows="3" placeholder="Message body (use @session to wake)"></textarea>
  <button type="submit">Post</button>
</form>

<h2>Topics (${topics.length})</h2>
<table><tr><th>#</th><th>Group</th><th>Title</th><th>Author</th><th>Posts</th><th>Latest</th></tr>
${topics
  .map(
    (t) =>
      `<tr><td>#${t.id}</td><td>${escHtml(t.group_id)}</td><td><b>${escHtml(t.title)}</b></td><td>${escHtml(t.author)}</td><td>${t.post_count ?? 0}</td><td>${escHtml(t.latest_excerpt || "")}</td></tr>`,
  )
  .join("")}
</table>

<h2>Active Locks (${locks.length})</h2>
<table><tr><th>Name</th><th>Owner</th><th>Expires</th><th>Note</th></tr>
${locks
  .map(
    (l) =>
      `<tr><td>${escHtml(l.name)}</td><td>${escHtml(l.owner)}</td><td>${escHtml(l.expires_at)}</td><td>${escHtml(l.note)}</td></tr>`,
  )
  .join("")}
</table>
</body></html>`;
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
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
        // Health endpoint (minimal, unauthenticated)
        if (method === "GET" && path === "/api/health") {
          return jsonResp({
            ok: true,
            rex: cfg.dispatcher.rex.isAvailable(),
            harnesses: cfg.dispatcher.harnesses.list().map((h) => h.name),
          });
        }

        // ---- One-time Per-Session Claim Exchange (for Cloud/remote containers; no query-string secrets!) ----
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

        // ---- Portable Node/Bun CLI Bundle (accepts valid Bearer token OR unused one-time claim code) ----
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

        // ---- Harnesses, Hosts & Provider Usage (Pull-only; strict public allowlist redacts secrets) ----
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

        // Minimal HTML UI (admin only)
        if (method === "GET" && path === "/") {
          requireAdmin(principal);
          return renderHtml(url.searchParams.get("token") || "");
        }
        if (method === "POST" && path === "/ui/post") {
          requireAdmin(principal);
          const form = await req.formData();
          const body = String(form.get("body") || "");
          const topicRaw = String(form.get("topic_id") || "").trim();
          const title = String(form.get("title") || "").trim();
          cfg.store.createPost({
            author: "human",
            author_trust_tier: "human",
            body,
            group_id: String(form.get("group_id") || "").trim() || undefined,
            topic_id: topicRaw ? Number(topicRaw) : undefined,
            title: title || undefined,
          });
          const tok = url.searchParams.get("token");
          return Response.redirect(tok ? `/?token=${encodeURIComponent(tok)}` : "/", 303);
        }
        if (method === "POST" && path === "/ui/group-toggle") {
          requireAdmin(principal);
          const form = await req.formData();
          const gid = String(form.get("group_id") || "");
          const action = String(form.get("action") || "");
          if (action === "stop") await cfg.dispatcher.stopGroup(gid, "ui");
          else cfg.store.resumeGroup(gid);
          const tok = url.searchParams.get("token");
          return Response.redirect(tok ? `/?token=${encodeURIComponent(tok)}` : "/", 303);
        }
        if (method === "POST" && path === "/ui/delivery") {
          requireAdmin(principal);
          const form = await req.formData();
          const id = Number(form.get("id"));
          const dec = String(form.get("decision") || "");
          if (dec === "approve") cfg.store.approveHeldDelivery(id);
          else cfg.store.rejectHeldDelivery(id);
          const tok = url.searchParams.get("token");
          return Response.redirect(tok ? `/?token=${encodeURIComponent(tok)}` : "/", 303);
        }

        // ---- Sessions ----
        if (method === "GET" && path === "/api/sessions") {
          const groupId = url.searchParams.get("group") || undefined;
          const host = url.searchParams.get("host") || undefined;
          const includeRetired = url.searchParams.get("include_retired") === "1";
          return jsonResp({
            sessions: cfg.store
              .listSessions({
                group_id: groupId,
                host,
                include_retired: includeRetired,
              })
              .map(publicSession),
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

        if (method === "POST" && path === "/api/sessions/spawn") {
          const body = await readJsonBody(req);
          const prompt = String(body.prompt || "").trim();
          if (!prompt) throw new HttpError(400, "prompt is required");
          const harness = String(body.harness || "codex");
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
            if (principal.kind === "session" && cfg.store.getSession(id)?.mode === "managed") {
              if (body.rex_session_id !== undefined || body.rex_block_id !== undefined || body.state === "retired") {
                throw new HttpError(403, "Only an administrator may reassign or retire a managed session");
              }
            }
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

        // ---- Board (Topics & Posts) ----
        if (method === "GET" && path === "/api/topics") {
          const limit = Number(url.searchParams.get("limit") || "30");
          return jsonResp({ topics: cfg.store.listTopics(limit, boardGroup(principal, url.searchParams)) });
        }

        if (method === "GET" && path === "/api/posts") {
          const topicId = url.searchParams.get("topic_id");
          const sinceId = url.searchParams.get("since_id");
          const unreadFor = url.searchParams.get("unread_for") || undefined;
          const limit = url.searchParams.get("limit");
          const maxBytes = url.searchParams.get("max_bytes");
          if (unreadFor && !canActAs(principal, unreadFor)) {
            throw new HttpError(403, `Cannot advance unread cursor for "${unreadFor}"`);
          }
          const res = cfg.store.readPosts({
            group_id: boardGroup(principal, url.searchParams, topicId),
            topic_id: topicId ? Number(topicId) : undefined,
            since_id: sinceId ? Number(sinceId) : undefined,
            unread_for: unreadFor,
            limit: limit ? Number(limit) : undefined,
            max_bytes: maxBytes ? Number(maxBytes) : undefined,
          });
          return jsonResp(res);
        }

        if (method === "GET" && path === "/api/posts/search") {
          const q = url.searchParams.get("q") || "";
          const limit = Number(url.searchParams.get("limit") || "30");
          return jsonResp({ posts: cfg.store.searchPosts(q, limit, boardGroup(principal, url.searchParams)) });
        }

        if (method === "POST" && path === "/api/posts") {
          const body = await readJsonBody(req);
          if (body.all !== undefined || (body.group_id !== undefined && typeof body.group_id !== "string")) {
            throw new HttpError(400, "Post to one group at a time");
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
            body: String(body.body || ""),
            topic_id: body.topic_id !== undefined ? Number(body.topic_id) : undefined,
            title: body.title ? String(body.title) : undefined,
            reply_to: body.reply_to != null ? Number(body.reply_to) : null,
          });
          return jsonResp(res, 201);
        }

        // ---- Events, SSE, Subscriptions & Deliveries ----
        if (method === "GET" && path === "/api/events") {
          const since = Number(url.searchParams.get("since") || "0");
          const limit = Number(url.searchParams.get("limit") || "100");
          return jsonResp({ events: cfg.store.listEvents(since, limit) });
        }

        if (method === "GET" && path === "/api/events/stream") {
          const since = Number(url.searchParams.get("since") || "0");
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

        if (method === "POST" && path === "/api/events/emit") {
          const body = await readJsonBody(req);
          const type = String(body.type || "").trim();
          if (!type) throw new HttpError(400, "type is required");
          const source = principal.sessionId || String(body.source || "human");
          const res = cfg.store.emitTargetedEvent({
            type,
            source,
            source_trust_tier: principal.trustTier,
            target_session: body.target_session ? String(body.target_session) : undefined,
            filter_key: body.filter_key !== undefined ? String(body.filter_key) : undefined,
            payload: (body.payload as Record<string, unknown>) || {},
          });
          return jsonResp(res, 201);
        }

        if (method === "GET" && path === "/api/subscriptions") {
          const sid = url.searchParams.get("session_id") || undefined;
          return jsonResp({ subscriptions: cfg.store.listSubscriptions(sid) });
        }

        if (method === "POST" && path === "/api/subscriptions") {
          const body = await readJsonBody(req);
          const sid = String(body.session_id || principal.sessionId || "");
          if (!sid) throw new HttpError(400, "session_id is required");
          if (!canActAs(principal, sid)) throw new HttpError(403, "Cannot subscribe for another session");
          const sub = cfg.store.addSubscription(
            sid,
            String(body.event_type || ""),
            String(body.filter_key || ""),
          );
          return jsonResp({ subscription: sub }, 201);
        }

        if (method === "DELETE" && path === "/api/subscriptions") {
          const body = await readJsonBody(req);
          const sid = String(body.session_id || principal.sessionId || "");
          if (!canActAs(principal, sid)) throw new HttpError(403, "Cannot unsubscribe for another session");
          const removed = cfg.store.removeSubscription(
            sid,
            String(body.event_type || ""),
            String(body.filter_key || ""),
          );
          if (removed) cfg.dispatcher.scheduleDrain();
          return jsonResp({ removed });
        }

        if (method === "GET" && path === "/api/deliveries") {
          const status = (url.searchParams.get("status") || undefined) as DeliveryStatus | undefined;
          const target = url.searchParams.get("target") || undefined;
          return jsonResp({ deliveries: cfg.store.listDeliveries({ status, target_session: target }) });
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

        // ---- Locks ----
        if (method === "GET" && path === "/api/locks") {
          return jsonResp({ locks: cfg.store.listLocks() });
        }

        if (method === "POST" && path === "/api/locks/acquire") {
          const body = await readJsonBody(req);
          const owner = principal.sessionId || String(body.owner || "human");
          if (principal.kind === "session" && body.owner && body.owner !== principal.sessionId) {
            throw new HttpError(403, "Cannot acquire lock for another owner");
          }
          const lock = cfg.store.acquireLock({
            name: String(body.name || ""),
            owner,
            ttl_seconds: body.ttl_seconds !== undefined ? Number(body.ttl_seconds) : undefined,
            note: body.note ? String(body.note) : undefined,
          });
          return jsonResp({ lock });
        }

        if (method === "POST" && path === "/api/locks/release") {
          const body = await readJsonBody(req);
          const owner = principal.sessionId || String(body.owner || "human");
          const released = cfg.store.releaseLock(
            String(body.name || ""),
            owner,
            principal.kind === "admin" && Boolean(body.force),
          );
          return jsonResp({ released });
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
            if (typeof body.monitor_enabled !== "boolean" || Object.keys(body).length !== 1) {
              throw new HttpError(400, "Expected only monitor_enabled (boolean)");
            }
            const g = cfg.store.updateGroup(gid, { monitor_enabled: body.monitor_enabled });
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

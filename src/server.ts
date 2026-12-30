import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, unlinkSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { canActAs, constantTimeHexEqual, hashToken } from "./auth.ts";
import { boardResponse } from "./board.ts";
import type { Dispatcher } from "./dispatcher.ts";
import { saveSessionToken, type NestPaths } from "./paths.ts";
import { HttpError, resolveMaxArtifactBytes, type NestStore } from "./store.ts";
import { DELIVERY_MODES, DELIVERY_STATUSES } from "./types.ts";
import type {
  AuthPrincipal,
  BlockedKind,
  DeliveryMode,
  EventRecord,
  FrontierSection,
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

function parseIntListField(raw: unknown, fieldName: string): number[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new HttpError(400, `${fieldName} must be an array of positive integers`);
  return raw.map((item) => {
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 1) {
      throw new HttpError(400, `${fieldName} entries must be positive integers`);
    }
    return item;
  });
}

function parseStringListField(raw: unknown, fieldName: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new HttpError(400, `${fieldName} must be an array of strings`);
  return raw.map((item) => {
    if (typeof item !== "string" || !item.trim()) {
      throw new HttpError(400, `${fieldName} entries must be non-empty strings`);
    }
    return item.trim();
  });
}

function renderBootstrapScript(defaultBaseUrl: string): string {
  const safeDefault = "'" + defaultBaseUrl.replace(/'/g, "'\\''") + "'";
  return `#!/bin/sh
set -eu
CLAIM_CODE="\${1:-}"
ENV_SECRET="\${2:-\${NEST_ENV_SECRET:-}}"
if [ -z "$CLAIM_CODE" ]; then
  echo "usage: sh -s -- <claim_code> [env_secret]" >&2
  exit 1
fi
DEFAULT_BASE_URL=${safeDefault}
BASE_URL="\${NEST_URL:-\$DEFAULT_BASE_URL}"
BASE_URL="\${BASE_URL%/}"
TMP_DIR="\${NEST_BOOTSTRAP_DIR:-/tmp}"
TOKEN_FILE="$TMP_DIR/.nest-claim-token"
MJS_FILE="$TMP_DIR/nest.mjs"
BIN_FILE="$TMP_DIR/nest"
umask 077
PAYLOAD="$(CLAIM_CODE="$CLAIM_CODE" node -e 'process.stdout.write(JSON.stringify({code:process.env.CLAIM_CODE}))')"
if [ -n "$ENV_SECRET" ]; then
  CLAIM_RESP="$(curl -fsSL -X POST -H "Content-Type: application/json" -H "X-Nest-Env-Secret: $ENV_SECRET" --data "$PAYLOAD" "$BASE_URL/api/auth/claim")"
else
  CLAIM_RESP="$(curl -fsSL -X POST -H "Content-Type: application/json" --data "$PAYLOAD" "$BASE_URL/api/auth/claim")"
fi
SID="$(CLAIM_RESP="$CLAIM_RESP" TOKEN_FILE="$TOKEN_FILE" node -e '
  const fs = require("node:fs");
  const d = JSON.parse(process.env.CLAIM_RESP || "{}");
  if (!d.session_id || !d.token) {
    process.stderr.write("Invalid claim response\\n");
    process.exit(1);
  }
  fs.writeFileSync(process.env.TOKEN_FILE, String(d.token) + "\\n", { mode: 0o600 });
  process.stdout.write(String(d.session_id));
')"
chmod 600 "$TOKEN_FILE"
TOKEN="$(cat "$TOKEN_FILE")"
curl -fsSL -H "Authorization: Bearer $TOKEN" "$BASE_URL/cli/nest.mjs" -o "$MJS_FILE"
chmod 600 "$MJS_FILE"
BASE_URL="$BASE_URL" SID="$SID" TOKEN_FILE="$TOKEN_FILE" MJS_FILE="$MJS_FILE" BIN_FILE="$BIN_FILE" node -e '
  const fs = require("node:fs");
  const q = (s) => "\\x27" + String(s).replace(/\\x27/g, "\\x27\\\\\\x27\\x27") + "\\x27";
  const lines = [
    "#!/bin/sh",
    "set -eu",
    "export NEST_URL=" + q(process.env.BASE_URL),
    "export NEST_SESSION_ID=" + q(process.env.SID),
    "SID=\\"$NEST_SESSION_ID\\"",
    "export NEST_TOKEN=\\"$(cat " + q(process.env.TOKEN_FILE) + ")\\"",
    "export NODE_USE_ENV_PROXY=1",
    "case \\" $* \\" in",
    "  *\\" --as \\"*) exec node " + q(process.env.MJS_FILE) + " \\"$@\\" ;;",
    "  *) exec node " + q(process.env.MJS_FILE) + " --as \\"$SID\\" \\"$@\\" ;;",
    "esac",
    ""
  ];
  fs.writeFileSync(process.env.BIN_FILE, lines.join("\\n"), { mode: 0o700 });
'
chmod 700 "$BIN_FILE"
echo "bootstrapped nest session=$SID cli=$BIN_FILE url=$BASE_URL"
`;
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

  function callerSessionGroup(principal: AuthPrincipal): string | null {
    if (principal.kind !== "session") return null;
    const sess = principal.sessionId ? cfg.store.getSession(principal.sessionId) : null;
    if (!sess) throw new HttpError(401, "Session not found for token");
    return sess.group_id;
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
    const callerGroup = callerSessionGroup(principal);
    if (callerGroup !== null) {
      if (all) {
        throw new HttpError(403, "Session tokens are isolated to their own group (--all requires admin token)");
      }
      if (group && group !== callerGroup) {
        throw new HttpError(403, `Session "${principal.sessionId}" is isolated to group "${callerGroup}"`);
      }
      return callerGroup;
    }
    if (group) return group;
    if (all || exactId) return null;
    return sessionId ? cfg.store.getSession(sessionId)?.group_id ?? "default" : "default";
  }

  function requireAdmin(p: AuthPrincipal): void {
    if (p.kind !== "admin") {
      throw new HttpError(403, "Admin token required for this operation");
    }
  }

  const maxRequestBodySize = Math.max(134_217_728, resolveMaxArtifactBytes() + 1_048_576);
  const server = Bun.serve({
    hostname: cfg.host,
    port: cfg.port,
    idleTimeout: 120,
    maxRequestBodySize,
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

        if (method === "GET" && path === "/cli/bootstrap") {
          checkQuery(url.searchParams, ["url"]);
          const rawUrl = url.searchParams.get("url")?.trim() || `${url.protocol}//${url.host}`;
          const cleanBaseUrl = rawUrl.replace(/\/+$/, "");
          if (!/^https?:\/\/[A-Za-z0-9._~:/?#\[\]@!&()*+,;=%-]+$/.test(cleanBaseUrl)) {
            throw new HttpError(400, "Invalid bootstrap url parameter");
          }
          return new Response(renderBootstrapScript(cleanBaseUrl), {
            status: 200,
            headers: {
              "Content-Type": "text/x-shellscript; charset=utf-8",
              "Cache-Control": "no-store",
            },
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
          checkQuery(url.searchParams, ["group", "host", "include_retired", "include_stopped", "all_groups"]);
          const groupId = url.searchParams.get("group") || undefined;
          const allGroups = url.searchParams.get("all_groups") === "1";
          if (url.searchParams.has("all_groups") && !allGroups) {
            throw new HttpError(400, "Use all_groups=1 for all groups");
          }
          if (allGroups && groupId) {
            throw new HttpError(400, "Choose group or all_groups=1");
          }
          const callerGroup = callerSessionGroup(principal);
          if (callerGroup !== null) {
            if (allGroups) {
              throw new HttpError(403, "Session tokens are isolated to their own group (--all-groups requires admin token)");
            }
            if (groupId && groupId !== callerGroup) {
              throw new HttpError(403, `Session "${principal.sessionId}" is isolated to group "${callerGroup}"`);
            }
          }
          const host = url.searchParams.get("host") || undefined;
          const includeRetired = url.searchParams.get("include_retired") === "1";
          const rawStopped = url.searchParams.get("include_stopped");
          const includeStopped = rawStopped !== null ? rawStopped === "1" : includeRetired;
          const scopeGroupId = callerGroup ?? groupId;
          const filterGroupId = allGroups ? undefined : scopeGroupId;
          const scopeGroup = scopeGroupId ? cfg.store.getGroup(scopeGroupId) : null;
          const activePeers = scopeGroupId ? cfg.store.countActiveRexSessions(scopeGroupId) : undefined;
          const harnesses = cfg.dispatcher.harnesses.listPublic().map((h) => h.name);
          const environments = cfg.dispatcher.environments.listPublic().map((e) => e.name);
          return jsonResp({
            sessions: cfg.store
              .listSessions({
                group_id: filterGroupId,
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
          const topics = parseIntListField(body.topics, "topics");
          const watchTags = parseStringListField(body.watch_tags, "watch_tags");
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
              description: body.description !== undefined ? String(body.description) : undefined,
              trust_tier: body.trust_tier as TrustTier | undefined,
              rex_session: body.rex_session ? String(body.rex_session) : undefined,
              ...(topics ? { topics } : {}),
              ...(watchTags ? { watch_tags: watchTags } : {}),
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
            const callerGroup = callerSessionGroup(principal);
            if (callerGroup !== null && s.group_id !== callerGroup) {
              throw new HttpError(403, `Session "${id}" belongs to another group`);
            }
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
                  'Managed session state and Rex bindings are runtime-owned; use nest update "status" for description',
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

        const watchesMatch = path.match(/^\/api\/sessions\/([^/]+)\/watches$/);
        if (watchesMatch) {
          const id = decodeURIComponent(watchesMatch[1]);
          if (!canActAs(principal, id)) {
            throw new HttpError(403, `Cannot manage watches for session "${id}" as "${principal.sessionId}"`);
          }
          const callerGroup = callerSessionGroup(principal);
          if (method === "GET") {
            checkQuery(url.searchParams, ["group"]);
            const groupId = url.searchParams.get("group")?.trim() || undefined;
            if (callerGroup !== null && groupId && groupId !== callerGroup) {
              throw new HttpError(403, `Session "${principal.sessionId}" is isolated to group "${callerGroup}"`);
            }
            if (!cfg.store.getSession(id)) throw new HttpError(404, `Session "${id}" not found`);
            return jsonResp({
              session_id: id,
              watches: cfg.store.listSessionWatches(id, callerGroup ?? groupId),
            });
          }
          if (method === "POST") {
            const body = await readJsonBody(req);
            const reqGroup = body.group_id ? String(body.group_id).trim() : undefined;
            if (callerGroup !== null && reqGroup && reqGroup !== callerGroup) {
              throw new HttpError(403, `Session "${principal.sessionId}" is isolated to group "${callerGroup}"`);
            }
            const topics = parseIntListField(body.topics, "topics") ?? [];
            const tags = parseStringListField(body.tags, "tags") ?? [];
            if (topics.length === 0 && tags.length === 0) {
              throw new HttpError(400, "Specify topics and/or tags to watch");
            }
            if (callerGroup !== null) {
              for (const tid of topics) {
                const t = cfg.store.getTopic(tid);
                if (!t) throw new HttpError(404, `Topic #${tid} not found`);
                if (t.group_id !== callerGroup) {
                  throw new HttpError(403, `Topic #${tid} belongs to another group`);
                }
              }
            }
            const watches = cfg.store.addSessionWatches(id, {
              group_id: callerGroup ?? reqGroup,
              topics,
              tags,
            });
            return jsonResp({ session_id: id, watches });
          }
          if (method === "DELETE") {
            const body = await readJsonBody(req);
            const qTopic = integer(url.searchParams, "topic_id", 1);
            const qTag = url.searchParams.get("tag")?.trim();
            const topics = parseIntListField(body.topics, "topics") ?? (qTopic ? [qTopic] : []);
            const tags = parseStringListField(body.tags, "tags") ?? (qTag ? [qTag] : []);
            if (topics.length === 0 && tags.length === 0) {
              throw new HttpError(400, "Specify topics and/or tags to unwatch");
            }
            const groupId =
              (body.group_id ? String(body.group_id).trim() : undefined) ||
              url.searchParams.get("group")?.trim() ||
              undefined;
            if (callerGroup !== null && groupId && groupId !== callerGroup) {
              throw new HttpError(403, `Session "${principal.sessionId}" is isolated to group "${callerGroup}"`);
            }
            if (callerGroup !== null) {
              for (const tid of topics) {
                const t = cfg.store.getTopic(tid);
                if (t && t.group_id !== callerGroup) {
                  throw new HttpError(403, `Topic #${tid} belongs to another group`);
                }
              }
            }
            const res = cfg.store.removeSessionWatches(id, {
              group_id: callerGroup ?? groupId,
              topics,
              tags,
            });
            return jsonResp({ session_id: id, ...res });
          }
        }

        const retireMatch = path.match(/^\/api\/sessions\/([^/]+)\/retire$/);
        if (method === "POST" && retireMatch) {
          const id = decodeURIComponent(retireMatch[1]);
          const body = await readJsonBody(req);
          if (body.handoff_to !== undefined && body.handoff_to !== null && String(body.handoff_to).trim() !== "") {
            throw new HttpError(400, "handoff_to is no longer supported; managed sessions auto-hibernate and resume reversibly");
          }
          const res = await cfg.dispatcher.retireSession(id, principal, {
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

        if (path === "/api/artifacts" || path === "/api/artifacts/content") {
          const query = url.searchParams;
          const actSession = query.get("session_id")?.trim() || principal.sessionId;
          if (actSession && !canActAs(principal, actSession)) {
            throw new HttpError(403, `Cannot act as session "${actSession}"`);
          }
          const callerGroup = callerSessionGroup(principal);
          const reqGroup = query.get("group")?.trim();
          if (query.has("group") && !reqGroup) {
            throw new HttpError(400, "Empty group parameter");
          }
          if (callerGroup !== null && reqGroup && reqGroup !== callerGroup) {
            throw new HttpError(403, `Session "${principal.sessionId}" is isolated to group "${callerGroup}"`);
          }
          const resolvedGroup =
            callerGroup ??
            (reqGroup ||
              (actSession ? cfg.store.getSession(actSession)?.group_id : undefined) ||
              "default");

          if (method === "PUT" && path === "/api/artifacts") {
            checkQuery(query, ["path", "group", "topic_id", "summary", "session_id"]);
            const logicalPath = query.get("path") || "";
            if (!logicalPath.trim()) throw new HttpError(400, "path query parameter is required");
            const topicId = integer(query, "topic_id", 1);
            if (topicId !== undefined && callerGroup !== null) {
              const t = cfg.store.getTopic(topicId);
              if (!t) throw new HttpError(404, `Topic #${topicId} not found`);
              if (t.group_id !== callerGroup) {
                throw new HttpError(403, `Topic #${topicId} belongs to another group`);
              }
            }
            const summary = query.get("summary") ?? undefined;
            const maxBytes = resolveMaxArtifactBytes();
            const contentLengthHeader = req.headers.get("content-length");
            if (contentLengthHeader && Number(contentLengthHeader) > maxBytes) {
              throw new HttpError(413, `Artifact exceeds limit (${maxBytes} bytes)`);
            }
            const stagingDir = join(cfg.paths.home, "artifacts", ".staging");
            mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
            const tmpUpload = join(stagingDir, `upload-${randomBytes(8).toString("hex")}.part`);
            const fd = openSync(tmpUpload, "w", 0o600);
            const hasher = createHash("sha256");
            let sizeBytes = 0;
            try {
              if (req.body) {
                for await (const chunk of req.body) {
                  const buf = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
                  sizeBytes += buf.byteLength;
                  if (sizeBytes > maxBytes) {
                    throw new HttpError(413, `Artifact "${logicalPath}" (${sizeBytes} bytes) exceeds limit (${maxBytes} bytes)`);
                  }
                  hasher.update(buf);
                  writeSync(fd, buf);
                }
              }
            } catch (err) {
              try { closeSync(fd); } catch {}
              try { unlinkSync(tmpUpload); } catch {}
              throw err;
            }
            closeSync(fd);
            const sha256 = hasher.digest("hex");
            const author = actSession || "human";
            const authorSession = cfg.store.getSession(author);
            const authorTier: TrustTier =
              principal.kind === "admin"
                ? (authorSession?.trust_tier ?? "human")
                : principal.trustTier;
            const res = cfg.store.putArtifact({
              group_id: callerGroup ?? reqGroup,
              logical_path: logicalPath,
              temp_file_path: tmpUpload,
              sha256,
              size_bytes: sizeBytes,
              author,
              author_trust_tier: authorTier,
              topic_id: topicId,
              summary,
              home_dir: cfg.paths.home,
            });
            return jsonResp(res, 201);
          }

          if (method === "GET" && path === "/api/artifacts") {
            checkQuery(query, ["group", "topic_id", "path", "prefix", "all_revs", "session_id"]);
            if (query.has("all_revs") && query.get("all_revs") !== "1") {
              throw new HttpError(400, "Use all_revs=1 to include all revisions");
            }
            const topicId = integer(query, "topic_id", 1);
            if (topicId !== undefined && callerGroup !== null) {
              const t = cfg.store.getTopic(topicId);
              if (t && t.group_id !== callerGroup) {
                throw new HttpError(403, `Topic #${topicId} belongs to another group`);
              }
            }
            const exactPath = query.get("path")?.trim() || undefined;
            const prefix = query.get("prefix") ?? undefined;
            if (exactPath && prefix) {
              throw new HttpError(400, "Choose path or prefix");
            }
            const allRevs = query.get("all_revs") === "1";
            const artifacts = cfg.store.listArtifacts({
              group_id: resolvedGroup,
              topic_id: topicId,
              logical_path: exactPath,
              prefix,
              all_revs: allRevs,
            });
            return jsonResp({
              group_id: resolvedGroup,
              artifacts,
            });
          }

          if (method === "GET" && path === "/api/artifacts/content") {
            checkQuery(query, ["path", "group", "rev", "session_id"]);
            const logicalPath = query.get("path") || "";
            if (!logicalPath.trim()) throw new HttpError(400, "path query parameter is required");
            const rev = integer(query, "rev", 1);
            const { artifact, blobAbsPath } = cfg.store.getArtifactBlob({
              group_id: resolvedGroup,
              logical_path: logicalPath,
              rev,
              home_dir: cfg.paths.home,
            });
            return new Response(Bun.file(blobAbsPath), {
              status: 200,
              headers: {
                "Content-Type": "application/octet-stream",
                "Content-Length": String(artifact.size_bytes),
                "x-nest-artifact-rev": String(artifact.rev),
                "x-nest-artifact-sha256": artifact.sha256,
                "Cache-Control": "no-store",
              },
            });
          }
        }

        if (method === "GET" && path === "/api/topics") {
          checkQuery(url.searchParams, boardFields);
          const limit = integer(url.searchParams, "limit", 1, 200);
          return jsonResp({
            topics: cfg.store.listTopics(limit, boardGroup(principal, url.searchParams)),
          });
        }

        if (method === "GET" && path === "/api/frontier") {
          const query = url.searchParams;
          checkQuery(query, [
            "session_id",
            "group",
            "section",
            "topic_id",
            "post_id",
            "tag",
            "artifact",
            "before_id",
            "since_id",
            "limit",
          ]);
          const sessionId = query.get("session_id")?.trim() || principal.sessionId;
          if (sessionId && !canActAs(principal, sessionId)) {
            throw new HttpError(403, "Cannot assume another board identity");
          }
          const callerGroup = callerSessionGroup(principal);
          const reqGroup = query.get("group")?.trim();
          if (query.has("group") && !reqGroup) throw new HttpError(400, "Empty group parameter");
          if (callerGroup !== null && reqGroup && reqGroup !== callerGroup) {
            throw new HttpError(403, `Session "${principal.sessionId}" is isolated to group "${callerGroup}"`);
          }
          const targetGroup =
            callerGroup ??
            (reqGroup ||
              (sessionId ? cfg.store.getSession(sessionId)?.group_id : undefined) ||
              "default");

          const rawSection = query.get("section")?.trim() || undefined;
          const validSections = ["peers", "topics", "tags", "citations", "artifacts"] as const;
          if (rawSection && !(validSections as readonly string[]).includes(rawSection)) {
            throw new HttpError(400, `Invalid section "${rawSection}" (expected ${validSections.join(", ")})`);
          }
          const section = rawSection as FrontierSection | undefined;
          const topicId = integer(query, "topic_id", 1);
          const postId = integer(query, "post_id", 1);
          const tag = query.get("tag")?.trim() || undefined;
          const artifactPath = query.get("artifact")?.trim() || undefined;
          const selectorCount = [section, topicId, postId, tag, artifactPath].filter((x) => x !== undefined).length;
          if (selectorCount > 1) {
            throw new HttpError(400, "Choose at most one of section, topic_id, post_id, tag, or artifact");
          }
          if (query.has("since_id") && query.has("before_id")) {
            throw new HttpError(400, "Choose since_id or before_id");
          }
          if ((query.has("since_id") || query.has("before_id")) && topicId === undefined && tag === undefined) {
            throw new HttpError(400, "since_id and before_id are only valid with topic_id or tag");
          }
          if (callerGroup !== null) {
            if (topicId !== undefined) {
              const t = cfg.store.getTopic(topicId);
              if (!t) throw new HttpError(404, `Topic #${topicId} not found`);
              if (t.group_id !== callerGroup) throw new HttpError(403, `Topic #${topicId} belongs to another group`);
            }
            if (postId !== undefined) {
              const p = cfg.store.getPost(postId);
              if (!p) throw new HttpError(404, `Post #${postId} not found`);
              if (p.group_id !== callerGroup) throw new HttpError(403, `Post #${postId} belongs to another group`);
            }
          }
          const maxLim = selectorCount > 0 ? 200 : 50;
          const limit = integer(query, "limit", 1, maxLim);
          return jsonResp(
            cfg.store.getFrontier({
              group_id: targetGroup,
              reader_session_id: sessionId,
              section,
              topic_id: topicId,
              post_id: postId,
              tag,
              artifact_path: artifactPath,
              before_id: integer(query, "before_id", 1),
              since_id: integer(query, "since_id", 0),
              limit,
            }),
          );
        }

        if (method === "GET" && path === "/api/posts") {
          const query = url.searchParams;
          const callerGroup = callerSessionGroup(principal);
          const postId = integer(query, "post_id");
          if (postId !== undefined) {
            checkQuery(query, ["session_id", "post_id"]);
            const sessionId = query.get("session_id") || principal.sessionId;
            if (sessionId && !canActAs(principal, sessionId)) {
              throw new HttpError(403, "Cannot assume another board identity");
            }
            const post = cfg.store.getPost(postId);
            if (!post) throw new HttpError(404, `Post #${postId} not found`);
            if (callerGroup !== null && post.group_id !== callerGroup) {
              throw new HttpError(403, `Post #${postId} belongs to another group`);
            }
            let remainingUnread: number | undefined;
            if (sessionId) {
              const coal = cfg.store.coalesceReadForSession(sessionId, [post], {
                group_id: post.group_id,
                advance_cursor: false,
              });
              remainingUnread = coal.remaining_unread;
            }
            return jsonResp({
              posts: [post],
              has_more: false,
              cursor: postId,
              truncated_by_bytes: false,
              ...(remainingUnread !== undefined ? { remaining_unread: remainingUnread } : {}),
            });
          }
          checkQuery(query, [
            ...boardFields,
            "topic_id",
            "since_id",
            "before_id",
            "max_bytes",
            "unread",
            "watched",
            "tag",
          ]);
          if (query.has("since_id") && query.has("before_id")) throw new HttpError(400, "Choose since_id or before_id");
          if (query.has("unread") && query.get("unread") !== "1") throw new HttpError(400, "Use unread=1");
          if (query.has("watched") && query.get("watched") !== "1") throw new HttpError(400, "Use watched=1");

          const unread = query.get("unread") === "1";
          const watched = query.get("watched") === "1";
          if (watched && !unread) throw new HttpError(400, "watched=1 requires unread=1");
          if (unread && (query.has("since_id") || query.has("before_id"))) {
            throw new HttpError(400, "Cannot combine unread=1 with since_id or before_id");
          }
          const topicId = integer(query, "topic_id");
          if (topicId !== undefined && callerGroup !== null) {
            const topic = cfg.store.getTopic(topicId);
            if (topic && topic.group_id !== callerGroup) {
              throw new HttpError(403, `Topic #${topicId} belongs to another group`);
            }
          }
          const resolvedGroup = boardGroup(principal, query, topicId);
          const readerSessionId = query.get("session_id")?.trim() || principal.sessionId;
          if (unread && !readerSessionId) {
            throw new HttpError(400, "unread=1 requires a session identity (--as <session>)");
          }

          const tagFilter = query.get("tag")?.trim() || undefined;
          const readRes = cfg.store.readPosts({
            group_id: resolvedGroup,
            topic_id: topicId,
            since_id: integer(query, "since_id", 0),
            before_id: integer(query, "before_id"),
            limit: integer(query, "limit", 1, 200),
            max_bytes: integer(query, "max_bytes", 512, 262144),
            unread_for: unread ? readerSessionId : undefined,
            watched_only: watched,
            tag: tagFilter,
          });

          if (readerSessionId && readRes.posts.length > 0) {
            const isFilteredOrPartial =
              query.has("before_id") ||
              query.has("since_id") ||
              topicId !== undefined ||
              watched ||
              tagFilter !== undefined ||
              (!unread && readRes.has_more);
            const coal = cfg.store.coalesceReadForSession(readerSessionId, readRes.posts, {
              group_id: resolvedGroup,
              topic_id: topicId,
              advance_cursor: !isFilteredOrPartial,
            });
            if (readRes.remaining_unread === undefined) {
              readRes.remaining_unread = coal.remaining_unread;
            }
          }
          return jsonResp(readRes);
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
            if (
              ![
                "author",
                "group_id",
                "topic_id",
                "reply_to",
                "title",
                "body",
                "delivery_mode",
                "tags",
              ].includes(key)
            ) {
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
          const tags = parseStringListField(body.tags, "tags");
          const requestedAuthor = body.author ? String(body.author) : principal.sessionId || "human";
          if (principal.kind === "session" && requestedAuthor !== principal.sessionId) {
            throw new HttpError(403, `Session "${principal.sessionId}" cannot post as "${requestedAuthor}"`);
          }
          const callerGroup = callerSessionGroup(principal);
          if (callerGroup !== null) {
            if (body.group_id !== undefined && body.group_id.trim() !== callerGroup) {
              throw new HttpError(
                403,
                `Session "${principal.sessionId}" is isolated to group "${callerGroup}" and cannot post to "${body.group_id.trim()}"`,
              );
            }
            if (body.topic_id !== undefined) {
              const t = cfg.store.getTopic(Number(body.topic_id));
              if (!t) throw new HttpError(404, `Topic #${body.topic_id} not found`);
              if (t.group_id !== callerGroup) {
                throw new HttpError(403, `Topic #${body.topic_id} belongs to another group`);
              }
            }
            if (body.reply_to != null) {
              const rp = cfg.store.getPost(Number(body.reply_to));
              if (!rp) throw new HttpError(400, `Invalid reply_to post #${body.reply_to} for this topic`);
              if (rp.group_id !== callerGroup) {
                throw new HttpError(403, `Post #${body.reply_to} belongs to another group`);
              }
            }
          }
          const authorSession = cfg.store.getSession(requestedAuthor);
          const authorTier: TrustTier =
            principal.kind === "admin"
              ? (authorSession?.trust_tier ?? "human")
              : principal.trustTier;

          const res = cfg.store.createPost({
            author: requestedAuthor,
            group_id: callerGroup ?? body.group_id,
            author_trust_tier: authorTier,
            body: body.body,
            topic_id: body.topic_id !== undefined ? Number(body.topic_id) : undefined,
            title: body.title ? String(body.title) : undefined,
            reply_to: body.reply_to != null ? Number(body.reply_to) : null,
            ...(deliveryMode ? { delivery_mode: deliveryMode } : {}),
            ...(tags ? { tags } : {}),
          });
          return jsonResp(res, 201);
        }

        if (method === "GET" && path === "/api/events") {
          checkQuery(url.searchParams, ["since", "limit"]);
          const since = integer(url.searchParams, "since", 0);
          const limit = integer(url.searchParams, "limit", 1, 500) ?? 50;
          const callerGroup = callerSessionGroup(principal);
          return jsonResp({ events: cfg.store.listEvents(since, limit, callerGroup ?? undefined) });
        }

        if (method === "GET" && path === "/api/events/stream") {
          checkQuery(url.searchParams, ["since"]);
          const since = integer(url.searchParams, "since", 0);
          const callerGroup = callerSessionGroup(principal);
          const encoder = new TextEncoder();
          let unsub: (() => void) | null = null;
          const stream = new ReadableStream({
            start(controller) {
              const send = (ev: EventRecord) => {
                if (callerGroup !== null && ev.group_id !== callerGroup) return;
                controller.enqueue(
                  encoder.encode(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`),
                );
              };
              for (const ev of cfg.store.listEvents(since, 200, callerGroup ?? undefined)) send(ev);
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
          const callerGroup = callerSessionGroup(principal);
          if (callerGroup !== null && target) {
            const targetSess = cfg.store.getSession(target);
            if (targetSess && targetSess.group_id !== callerGroup) {
              throw new HttpError(403, `Session "${target}" belongs to another group`);
            }
          }
          const after = integer(query, "after_id", 0) ?? 0;
          const limit = integer(query, "limit", 1, 200) ?? 100;
          const deliveries = cfg.store.listDeliveries({
            status,
            target_session: target,
            ...(callerGroup !== null ? { group_id: callerGroup } : {}),
            after_id: after,
            limit: limit + 1,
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
          const callerGroup = callerSessionGroup(principal);
          const all = cfg.store.listGroups();
          return jsonResp({
            groups: callerGroup !== null ? all.filter((g) => g.id === callerGroup) : all,
          });
        }

        const grpMatch = path.match(/^\/api\/groups\/([^/]+)$/);
        if (grpMatch) {
          const gid = decodeURIComponent(grpMatch[1]);
          if (method === "GET") {
            const callerGroup = callerSessionGroup(principal);
            if (callerGroup !== null && gid !== callerGroup) {
              throw new HttpError(403, `Session "${principal.sessionId}" is isolated to group "${callerGroup}"`);
            }
            const g = cfg.store.getGroup(gid);
            if (!g) throw new HttpError(404, `Group "${gid}" not found`);
            return jsonResp({ group: g });
          }
          if (method === "PATCH") {
            requireAdmin(principal);
            const body = await readJsonBody(req);
            const keys = Object.keys(body);
            const allowedKeys = new Set(["monitor_enabled", "session_cap", "max_post_bytes", "brief", "default_env"]);
            if (keys.length === 0 || keys.some((k) => !allowedKeys.has(k))) {
              throw new HttpError(
                400,
                "Expected monitor_enabled, session_cap, max_post_bytes, brief, and/or default_env",
              );
            }
            const patchObj: {
              monitor_enabled?: boolean;
              session_cap?: number | null;
              max_post_bytes?: number | null;
              brief?: string | null;
              default_env?: string | null;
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
            if ("default_env" in body) {
              if (body.default_env === null) {
                patchObj.default_env = null;
              } else if (typeof body.default_env === "string") {
                const rawEnv = body.default_env.trim();
                if (!rawEnv || rawEnv.toLowerCase() === "none") {
                  patchObj.default_env = null;
                } else {
                  const resolved = cfg.dispatcher.environments.resolve(rawEnv);
                  if (!resolved) {
                    const availableEnvs = cfg.dispatcher.environments.listPublic().map((e) => e.name).join(", ");
                    throw new HttpError(
                      400,
                      `Unknown default_env "${rawEnv}". Configured environments: ${availableEnvs}`,
                    );
                  }
                  patchObj.default_env = resolved.name;
                }
              } else {
                throw new HttpError(400, "default_env must be a string or null");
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

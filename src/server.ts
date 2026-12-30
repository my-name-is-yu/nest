import { join } from "node:path";
import { constantTimeHexEqual, hashToken } from "./auth.ts";
import type { Dispatcher } from "./dispatcher.ts";
import { saveSessionToken, type NestPaths } from "./paths.ts";
import { HttpError, type NestStore } from "./store.ts";
import type { SessionRecord } from "./types.ts";
import { digest, type CasTreeEntry } from "./cas.ts";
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

function bootstrap(raw: string) {
  const url = new URL(raw);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /['\n\r]/.test(raw)
  )
    throw new HttpError(400, "Invalid callback URL");
  return `#!/bin/sh
set -eu
umask 077
export NODE_USE_ENV_PROXY=1
node --input-type=module - "$1" <<'NODE'
import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
const base=${JSON.stringify(url.href.replace(/\/+$/, ""))}
const res=await fetch(base+'/api/auth/claim',{method:'POST',headers:{'content-type':'application/json','X-Nest-Env-Secret':process.env.NEST_ENV_SECRET||''},body:JSON.stringify({code:process.argv[2]})})
if(!res.ok)throw Error(await res.text())
const {session_id:id,token}=await res.json()
const bundle=await fetch(base+'/cli/nest.mjs',{headers:{Authorization:'Bearer '+token}})
if(!bundle.ok)throw Error(await bundle.text())
const tmp=process.env.NEST_BOOTSTRAP_DIR||'/tmp'
const root=tmp+'/nest-ws-'+id
if(!/^[a-z0-9._-]+$/.test(id)||!/^[0-9a-f]+$/.test(token)||!/^\\/[a-zA-Z0-9_./-]+$/.test(tmp))throw Error('Invalid bootstrap paths')
function install(path,data,mode){
 const file=path+'.'+process.pid
 fs.writeFileSync(file,data,{mode,flag:'wx'})
 fs.renameSync(file,path)
}
install(tmp+'/nest.mjs',await bundle.text(),0o600)
install(tmp+'/.nest-session-'+id+'.token',token,0o600)
const vars={NEST_URL:base,NEST_SESSION_ID:id,NEST_TOKEN:token,NEST_WORK_DIR:root+'/work',NEST_INPUT_DIR:root+'/input'}
const script=['#!/bin/sh','export NODE_USE_ENV_PROXY=1',...Object.entries(vars).map(([k,v])=>"export "+k+"='"+v+"'"),'exec node '+tmp+'/nest.mjs "$@"',''].join('\\n')
install(tmp+'/nest',script,0o700)
execFileSync(tmp+'/nest',['init'],{stdio:'inherit'})
for(const name of ['input','work'])if(!fs.lstatSync(name,{throwIfNoEntry:false}))fs.symlinkSync(root+'/'+name,name)
NODE
if [ -z "\${NEST_BOOTSTRAP_DIR:-}" ]; then
  BIN_FILE=/tmp/nest
  ln -sf "$BIN_FILE" /usr/local/bin/nest 2>/dev/null || true
fi
`;
}
let bundle: Promise<string> | undefined;
async function buildCli() {
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, "cli.ts")], target: "node" });
  if (!result.success) throw new Error(result.logs.join("\n"));
  return "#!/usr/bin/env node\n" + (await result.outputs[0].text());
}
export function createNestServer(cfg: ServerConfig) {
  const { store, dispatcher: d } = cfg,
    cas = store.cas;
  const admin = { kind: "admin", trustTier: "human" } as const;
  const json = (data: unknown, status = 200) => Response.json(data, { status });
  return Bun.serve({
    idleTimeout: 255,
    hostname: cfg.host,
    port: cfg.port,
    maxRequestBodySize: 96 << 20,
    async fetch(req) {
      try {
        const url = new URL(req.url),
          path = url.pathname,
          q = url.searchParams,
          get = req.method === "GET",
          post = req.method === "POST";
        const bearer = req.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1] ?? "";
        const isAdmin = !!bearer && constantTimeHexEqual(hashToken(bearer), hashToken(cfg.adminToken));
        const actor = bearer && !isAdmin ? store.getSessionByToken(bearer) : null;
        const ws = post && path.match(/^\/api\/workspace\/(init|sync|emit|pin|unpin|fork)$/);
        const blob = req.method === "PUT" && path.match(/^\/api\/cas\/blob\/([a-f0-9]{64})$/);
        const batch = post && path.match(/^\/api\/cas\/(missing|put-blobs|fetch-blobs)$/);
        const cli = get && path === "/cli/nest.mjs";
        if (actor && ((!ws && !blob && !batch && !cli) || actor.state === "retired"))
          throw new HttpError(403, "Forbidden");
        if (get && path === "/api/health") return json({ ok: true, version: "3.0.0", rex: d.rex.isAvailable() });
        if (get && path === "/cli/bootstrap")
          return new Response(bootstrap(q.get("url") || url.origin), {
            headers: { "Content-Type": "text/plain" },
          });
        if (post && path === "/api/auth/claim") {
          const { session, token } = store.exchangeSessionClaim(
            (await req.json()).code,
            req.headers.get("X-Nest-Env-Secret"),
          );
          saveSessionToken(cfg.paths, session.id, token);
          return json({ session_id: session.id, token });
        }
        if (!actor && !isAdmin) throw new HttpError(401, "Authentication required");
        if (cli)
          return new Response(await (bundle ??= buildCli()), { headers: { "Content-Type": "text/javascript" } });
        const body = post ? JSON.parse((await req.text()) || "{}") : {};
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected object");
        if (actor && body.session_id !== undefined && body.session_id !== actor.id)
          throw new HttpError(403, "Forbidden");
        const id = actor?.id ?? body.session_id;
        if (blob || batch) {
          const put = (h: string, data: Buffer) => {
            cas.putBlob(data, h);
            if (id) store.grant(id, h);
          };
          if (blob) {
            put(blob[1], Buffer.from(await req.arrayBuffer()));
            return json({ ok: true });
          }
          if (batch && batch[1] === "put-blobs") {
            for (const [h, b] of Object.entries(body.blobs)) put(h, Buffer.from(b as string, "base64"));
            return json({ ok: true });
          }
          const hashes: string[] = body.sha256s.map(digest);
          if (batch && batch[1] === "missing")
            return json({ missing: hashes.filter((h) => (actor ? !store.allowed(actor.id, h) : !cas.has(h))) });
          if (actor && hashes.some((h) => !store.allowed(actor.id, h)))
            throw new HttpError(403, "Blob not granted");
          return json({ blobs: Object.fromEntries(hashes.map((h) => [h, cas.read(h).toString("base64")])) });
        }
        if (ws) {
          if (!id) throw new HttpError(400, "session_id required");
          switch (ws[1]) {
            case "init":
              return json(store.initWorkspace(id));
            case "sync":
              return json(store.syncWorkspace(id));
            case "pin":
            case "unpin":
              return json(store.pin(id, body.slot, ws[1] === "pin"));
            case "emit":
              if (actor && body.entries.some((e: CasTreeEntry) => !store.allowed(actor.id, digest(e.sha256))))
                throw new HttpError(403, "Upload blobs before emitting");
              return json(store.emitWorkspace(id, body.entries, body.skipped));
            case "fork":
              if (
                Object.keys(body).some((k) => k !== "source" && k !== "session_id") ||
                (body.source !== undefined && typeof body.source !== "string")
              )
                throw new HttpError(400, "Fork accepts only a snapshot source");
              return json(await d.forkSession(id, body.source));
          }
        }
        if (!isAdmin) throw new HttpError(403, "Admin required");
        const group = q.get("group") || undefined;
        if (get && path === "/api/groups") return json({ groups: store.listGroups() });
        const gm = path.match(/^\/api\/groups\/([^/]+)(?:\/(seed|stop|resume))?$/);
        if (gm) {
          const gid = gm[1];
          if (get && !gm[2]) return json({ group: store.getGroup(gid) });
          if (post)
            switch (gm[2]) {
              case "stop":
                return json(await d.stopGroup(gid, body.reason, { detachOnly: !!body.detach_only }));
              case "resume":
                return json({ group: store.resumeGroup(gid) });
              case "seed": {
                const g = store.ensureGroup(gid);
                if (g.last_trace_id) throw new HttpError(409, "Cannot change baseline after first trace");
                const updated = store.updateGroup(gid, {
                  input_tree_hash: body.input_tree ? cas.putTree(body.input_tree) : g.input_tree_hash,
                  seed_work_tree_hash: body.work_tree ? cas.putTree(body.work_tree) : g.seed_work_tree_hash,
                });
                return json({ group: updated });
              }
              default:
                if ("input_tree_hash" in body || "seed_work_tree_hash" in body)
                  throw new HttpError(400, "Use /seed to set group trees");
                return json({ group: store.updateGroup(gid, body) });
            }
        }
        if (post && path === "/api/stop-all") return json(await d.stopAll(body.reason));
        if (get && path === "/api/sessions")
          return json({
            sessions: store
              .listSessions({
                group_id: group,
                host: q.get("host") || undefined,
                include_retired: q.get("include_retired") === "1",
              })
              .map(publicSession),
          });
        if (post && path === "/api/sessions/register") {
          const result = store.registerSession({
            mode: "passive",
            transport: "none",
            harness: "manual",
            ...body,
            create_only: true,
          });
          if (result.token) saveSessionToken(cfg.paths, result.session.id, result.token);
          return json({ ...result, session: publicSession(result.session) }, 201);
        }
        if (post && (path === "/api/sessions/spawn" || path === "/api/spawn")) {
          const result = await d.spawnSession(body, admin);
          return json({ ...result, session: publicSession(result.session) }, 201);
        }
        const sm = path.match(/^\/api\/sessions\/([^/]+)\/(update|resume|retire)$/);
        if (post && sm) {
          const result =
            sm[2] === "update"
              ? { session: store.updateSession(sm[1], body) }
              : sm[2] === "resume"
                ? await d.resumeSession(sm[1], admin, body.prompt)
                : await d.retireSession(sm[1], admin, body);
          return json({ ...result, session: publicSession(result.session) });
        }
        const dag = (gid: string) => {
          const data = store.dag(gid);
          return { ...data, sessions: data.sessions.map(publicSession) };
        };
        if (get && path === "/api/dag")
          return json(group ? dag(group) : { groups: store.listGroups().map((g) => dag(g.id)) });
        const tree = path.match(/^\/api\/traces\/(\d+)\/tree$/);
        if (get && tree) return json({ tree: cas.tree(store.trace(Number(tree[1])).tree_hash) });
        if (get && path === "/api/events")
          return json({ events: store.listEvents(Number(q.get("since")), Number(q.get("limit") || 100), group) });
        if (get && path === "/api/deliveries")
          return json({ deliveries: store.listDeliveries({ group_id: group }) });
        const dm = path.match(/^\/api\/deliveries\/(\d+)\/(approve|reject)$/);
        if (post && dm)
          return json(
            dm[2] === "approve"
              ? store.approveHeldDelivery(+dm[1])
              : (store.rejectHeldDelivery(+dm[1]) ?? { ok: true }),
          );
        if (get && path === "/api/hosts") return json({ hosts: d.rex.checkHosts() });
        if (get && path === "/api/environments") return json({ environments: d.environments.listPublic() });
        if (get && path === "/api/harnesses") return json({ harnesses: d.harnesses.listPublic() });
        if (get && path === "/api/usage") return json(await d.usage.query(q.get("provider") || undefined));
        if (post && path === "/api/admin/sync-rex") return json(await d.syncAll(body));
        throw new HttpError(404, "Not found");
      } catch (e) {
        return json(
          { error: e instanceof Error ? e.message : String(e), ...(e instanceof HttpError ? e.details : {}) },
          e instanceof HttpError ? e.status : 400,
        );
      }
    },
  });
}

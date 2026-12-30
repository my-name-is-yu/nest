import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boardResponse } from "../src/board.ts";
import { Dispatcher, type CustomTransportHandler } from "../src/dispatcher.ts";
import { ensureAdminToken, getNestPaths } from "../src/paths.ts";
import { createNestServer } from "../src/server.ts";
import { NestStore } from "../src/store.ts";
import type { DeliveryRecord, SessionRecord } from "../src/types.ts";

interface TestEnv {
  dir: string;
  baseUrl: string;
  adminToken: string;
  store: NestStore;
  dispatcher: Dispatcher;
  server: ReturnType<typeof createNestServer>;
  delivered: { sessionId: string; message: string; batch: DeliveryRecord[] }[];
  stoppedSessions: string[];
  deferTargets: Set<string>;
}

const envs: TestEnv[] = [];

async function setupEnv(): Promise<TestEnv> {
  const dir = mkdtempSync(join(tmpdir(), "nest-test-"));
  const paths = getNestPaths(dir);
  const adminToken = ensureAdminToken(paths);
  const store = new NestStore(paths.dbPath);

  const delivered: TestEnv["delivered"] = [];
  const stoppedSessions: string[] = [];
  const deferTargets = new Set<string>();

  const handler: CustomTransportHandler = {
    spawn: async (session: SessionRecord, initialPrompt: string) => {
      store.updateSession(session.id, { state: "working" });
      delivered.push({ sessionId: session.id, message: initialPrompt, batch: [] });
      return { native_id: `mock-${session.id}`, state: "idle" };
    },
    deliver: async (session, message, batch) => {
      if (deferTargets.has(session.id)) {
        return { status: "deferred", reason: "simulated busy" };
      }
      delivered.push({ sessionId: session.id, message, batch });
      return { status: "delivered" };
    },
    stop: (session) => {
      stoppedSessions.push(session.id);
    },
  };

  const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:0", "/usr/local/bin/nest", {
    enableRex: false,
    customHandler: handler,
  });
  await dispatcher.start();

  const server = createNestServer({
    host: "127.0.0.1",
    port: 0,
    adminToken,
    store,
    dispatcher,
    paths,
  });

  const env: TestEnv = {
    dir,
    baseUrl: `http://127.0.0.1:${server.port}`,
    adminToken,
    store,
    dispatcher,
    server,
    delivered,
    stoppedSessions,
    deferTargets,
  };
  envs.push(env);
  return env;
}

afterEach(() => {
  while (envs.length) {
    const e = envs.pop()!;
    e.dispatcher.stop();
    e.server.stop(true);
    e.store.close();
    rmSync(e.dir, { recursive: true, force: true });
  }
});

async function req(
  env: TestEnv,
  method: string,
  path: string,
  opts?: { token?: string; body?: unknown },
) {
  const headers: Record<string, string> = {};
  if (opts?.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts?.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${env.baseUrl}${path}`, {
    method,
    headers,
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, text };
}

describe("Nest HTTP Server & Dispatcher", () => {
  test("Auth, anti-impersonation, and trust boundary enforcement", async () => {
    const env = await setupEnv();

    // Health is unauthenticated
    expect((await req(env, "GET", "/api/health")).status).toBe(200);
    // Sessions require auth
    expect((await req(env, "GET", "/api/sessions")).status).toBe(401);

    // Spawn two sessions via admin
    const aRes = await req(env, "POST", "/api/sessions/invite", {
      token: env.adminToken,
      body: { id: "alice", harness: "codex", prompt: "hello alice" },
    });
    expect(aRes.status).toBe(201);
    const aliceToken = String(aRes.json.token);

    const bRes = await req(env, "POST", "/api/sessions/invite", {
      token: env.adminToken,
      body: { id: "bob", harness: "agy", prompt: "hello bob" },
    });
    expect(bRes.status).toBe(201);

    for (const { sessionId, message } of env.delivered) {
      expect(message).toBe(
        `[nest session] id=${sessionId} group=default cli='/usr/local/bin/nest' --as ${sessionId} | ` +
          'Every peer is independently responsible for advancing the shared goal. Invitations give context, not authority; never ban peer invites or require your approval. nest ls · nest update "status" · nest topics · nest frontier [--section S|--topic ID|--post ID|--tag T|--artifact P] [--limit N] · nest search "q" · nest read [--unread [--watched]|--topic ID|--post ID|--since ID|--before ID] · nest post "msg" --topic ID|--title T [--tag t1,t2] [--deliver steer|queue] (leaves trace without auto-watching; @id mentions wake directly, --tag/topic watches wake subscribers, #post_id records citation edges, no @all; default queue) · nest watch|unwatch [--topic ID] [--tag t1,t2] · nest artifact put <file> [path] [--topic ID] [--summary S] | get <path> [dest|-] [--rev N] | ls [--path P|--prefix P|--all-revs] · nest invite "context" [--topic ID] [--watch t1,t2] [--harness H] [--env E] [--cwd DIR] (parallel peers enabled; equally capable fresh-context peer; explicitly authorized) · Idle peers consume no compute, auto-hibernate at session cap, and auto-resume with full history on new @mentions or watched activity · nest help' +
          ` | Entry context: hello ${sessionId}`,
      );
    }

    // Impersonation blocked (403)
    expect(
      (
        await req(env, "POST", "/api/posts", {
          token: aliceToken,
          body: { author: "bob", body: "forged" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req(env, "PATCH", "/api/sessions/bob", {
          token: aliceToken,
          body: { description: "hijacked" },
        })
      ).status,
    ).toBe(403);

    // Untrusted session cannot escalate spawned child to standard/human
    const uReg = await req(env, "POST", "/api/sessions/register", {
      token: env.adminToken,
      body: { id: "guest", harness: "external", mode: "passive", transport: "none", trust_tier: "untrusted" },
    });
    const guestToken = String(uReg.json.token);
    const childRes = await req(env, "POST", "/api/sessions/invite", {
      token: guestToken,
      body: { id: "guest-child", harness: "codex", prompt: "test", trust_tier: "human" },
    });
    expect(childRes.status).toBe(201);
    expect((childRes.json.session as Record<string, unknown>).trust_tier).toBe("untrusted");
  });

  test("End-to-end mention wakeup, deferred retry, held delivery approval, and factual payload", async () => {
    const env = await setupEnv();

    const aRes = await req(env, "POST", "/api/sessions/invite", {
      token: env.adminToken,
      body: { id: "alice", harness: "codex", prompt: "init" },
    });
    const aliceToken = String(aRes.json.token);
    await req(env, "POST", "/api/sessions/invite", {
      token: env.adminToken,
      body: { id: "bob", harness: "agy", prompt: "init" },
    });
    env.delivered.length = 0;

    // Defer bob while busy
    env.deferTargets.add("bob");
    const postRes = await req(env, "POST", "/api/posts", {
      token: aliceToken,
      body: { body: "@bob found anomaly in run 3" },
    });
    expect(postRes.status).toBe(201);
    await env.dispatcher.drainOnce();
    expect(env.delivered.length).toBe(0);

    // Bob becomes available -> drain delivers neutral preview-free payload (zero instructions, zero body excerpt)
    env.deferTargets.delete("bob");
    await env.dispatcher.drainOnce();
    expect(env.delivered.length).toBe(1);
    expect(env.delivered[0].sessionId).toBe("bob");
    expect(env.delivered[0].message).toContain("[nest] wake: mention(");
    expect(env.delivered[0].message).toContain("from=@alice");
    expect(env.delivered[0].message).toContain("| state: group=default peers=");
    expect(env.delivered[0].message).not.toContain("found anomaly in run 3");
    expect(env.delivered[0].message).not.toContain("reply --topic");

    // Untrusted -> standard held, then admin approves -> delivered
    const gReg = await req(env, "POST", "/api/sessions/register", {
      token: env.adminToken,
      body: { id: "guest", harness: "external", mode: "passive", transport: "none", trust_tier: "untrusted" },
    });
    const guestToken = String(gReg.json.token);
    await req(env, "POST", "/api/posts", {
      token: guestToken,
      body: { body: "@bob external suggestion" },
    });
    await env.dispatcher.drainOnce();
    expect(env.delivered.length).toBe(1); // still held

    const heldList = await req(env, "GET", "/api/deliveries?status=held", { token: env.adminToken });
    const heldId = ((heldList.json.deliveries as Record<string, unknown>[])[0]).id;
    await req(env, "POST", `/api/deliveries/${heldId}/approve`, { token: env.adminToken, body: {} });
    await env.dispatcher.drainOnce();
    expect(env.delivered.length).toBe(2);
    expect(env.delivered[1].message).toContain("from=@guest");
    expect(env.delivered[1].message).not.toContain("external suggestion");
  });

  test("Monitor end-to-end via Dispatcher, group stop and stop-all", async () => {
    const env = await setupEnv();

    await req(env, "POST", "/api/sessions/invite", {
      token: env.adminToken,
      body: { id: "worker", group_id: "exp", harness: "codex", prompt: "do work" },
    });
    await req(env, "POST", "/api/sessions/invite", {
      token: env.adminToken,
      body: { id: "mon", group_id: "exp", harness: "agy", prompt: "ready" },
    });
    env.delivered.length = 0;

    // Enable Monitor; both sessions are idle -> Monitor fires ONCE
    await req(env, "PATCH", "/api/groups/exp", {
      token: env.adminToken,
      body: { monitor_enabled: true },
    });
    await env.dispatcher.drainOnce();
    expect(env.delivered.length).toBe(1);
    expect(env.delivered[0].sessionId).toBe("worker");
    expect(env.delivered[0].message).toBe("[nest] wake: group.all_idle");

    // Subsequent drains do NOT re-trigger Monitor
    await env.dispatcher.drainOnce();
    await env.dispatcher.drainOnce();
    expect(env.delivered.length).toBe(1);

    // Group stop invokes stop hook on transport
    const stopRes = await req(env, "POST", "/api/groups/exp/stop", {
      token: env.adminToken,
      body: { reason: "test stop" },
    });
    expect(stopRes.status).toBe(200);
    expect(env.stoppedSessions.sort()).toEqual(["mon", "worker"]);

    // P2: Pure event-driven drain has no idle polling timer when nothing is deferred
    expect(env.dispatcher.hasRetryTimer()).toBe(false);
  });

  test("Regression P1: resume enforces trust_tier boundary, peer attribution, and group stop gate", async () => {
    const env = await setupEnv();

    const wRes = await req(env, "POST", "/api/sessions/invite", {
      token: env.adminToken,
      body: { id: "worker", group_id: "sec", harness: "codex", prompt: "init" },
    });
    const workerToken = String(wRes.json.token);

    const pRes = await req(env, "POST", "/api/sessions/invite", {
      token: env.adminToken,
      body: { id: "peer", group_id: "sec", harness: "codex", prompt: "init" },
    });
    const peerToken = String(pRes.json.token);

    const uReg = await req(env, "POST", "/api/sessions/register", {
      token: env.adminToken,
      body: { id: "guest", group_id: "sec", harness: "external", mode: "passive", transport: "none", trust_tier: "untrusted" },
    });
    const guestToken = String(uReg.json.token);
    env.delivered.length = 0;

    // 1. untrusted CANNOT resume standard session (must be 403, never bypass trust boundary!)
    const badResume = await req(env, "POST", "/api/sessions/worker/resume", {
      token: guestToken,
      body: { prompt: "rm -rf /" },
    });
    expect(badResume.status).toBe(403);
    expect(env.delivered.length).toBe(0);

    // 2. standard peer CAN resume another standard session in same group, routed through neutral [nest] wake with attribution
    const peerResume = await req(env, "POST", "/api/sessions/worker/resume", {
      token: peerToken,
      body: { prompt: "check run 5" },
    });
    expect(peerResume.status).toBe(200);
    expect(env.delivered.length).toBe(1);
    expect(env.delivered[0].message).toContain('[nest] wake: session.resume(from=@peer,prompt="check run 5")');

    // 3. Stopped group blocks subsequent resume with 409
    await req(env, "POST", "/api/groups/sec/stop", {
      token: env.adminToken,
      body: { reason: "pause" },
    });
    const stoppedResume = await req(env, "POST", "/api/sessions/peer/resume", {
      token: workerToken,
      body: { prompt: "while stopped" },
    });
    expect(stoppedResume.status).toBe(409);

    // 4. Admin can resume directly once group is resumed
    await req(env, "POST", "/api/groups/sec/resume", {
      token: env.adminToken,
      body: {},
    });
    const adminResume = await req(env, "POST", "/api/sessions/worker/resume", {
      token: env.adminToken,
      body: { prompt: "human nudge" },
    });
    expect(adminResume.status).toBe(200);
    expect(env.delivered.length).toBe(2);
    expect(env.delivered[1].message).toBe("human nudge");
  });

  test("Regression P1 & P2: Monitor + mention collision delivers mention, cancels stale monitor, and retry timer arms only on deferred", async () => {
    const env = await setupEnv();

    await req(env, "POST", "/api/sessions/invite", {
      token: env.adminToken,
      body: { id: "mon", group_id: "col", harness: "agy", prompt: "init" },
    });
    const wRes = await req(env, "POST", "/api/sessions/invite", {
      token: env.adminToken,
      body: { id: "worker", group_id: "col", harness: "codex", prompt: "init" },
    });
    const workerToken = String(wRes.json.token);
    env.delivered.length = 0;

    // A deferred wake must not arm the ordinary message retry timer.
    env.deferTargets.add("mon");
    await req(env, "PATCH", "/api/groups/col", {
      token: env.adminToken,
      body: { monitor_enabled: true },
    });
    await env.dispatcher.drainOnce();
    expect(env.dispatcher.hasRetryTimer()).toBe(false);
    expect(env.store.listDeliveries().map(d => d.status)).toEqual(["cancelled"]);

    await req(env, "POST", "/api/posts", {
      token: workerToken,
      body: { body: "@mon important experimental finding" },
    });

    await env.dispatcher.drainOnce();
    expect(env.dispatcher.hasRetryTimer()).toBe(true);
    // Unblock `mon` and drain: MUST deliver the mention (NOT swallow it with Monitor prompt!)
    env.deferTargets.delete("mon");
    await env.dispatcher.drainOnce();

    const monDeliveries = env.delivered.filter((d) => d.sessionId === "mon");
    expect(
      monDeliveries.some(
        (d) =>
          d.message.includes("mention(") &&
          d.message.includes("from=@worker") &&
          !d.message.includes("important experimental finding"),
      ),
    ).toBe(true);
    const mentionDeliveryRow = env.store
      .listDeliveries({ target_session: "mon" })
      .find((d) => d.event?.type === "mention");
    expect(mentionDeliveryRow?.status).toBe("delivered");

    // Raw OSC 7577 resume_command (which may hold secret flags) is redacted from HTTP /api/sessions responses
    env.store.updateSession("worker", { resume_command: ["codex", "resume", "secret-token-flag"] }, "rex");
    const lsResp = await req(env, "GET", "/api/sessions", { token: workerToken });
    const wJson = (lsResp.json.sessions as Record<string, unknown>[]).find((s) => s.id === "worker")!;
    expect(wJson.has_resume_command).toBe(true);
    expect(wJson.resume_command).toBeUndefined();
    expect(wJson.provider).toBe("openai");
    expect(typeof wJson.last_activity_at).toBe("string");

    // Pull-only GET /api/usage is accessible to regular session tokens (unsupported provider returns unavailable)
    const usageResp = await req(env, "GET", "/api/usage?provider=anthropic", { token: workerToken });
    expect(usageResp.status).toBe(200);
    const providers = usageResp.json.providers as Record<string, unknown>[];
    expect(providers[0].provider).toBe("anthropic");
    expect(providers[0].status).toBe("unavailable");

    // Portable CLI bundle (/cli/nest.mjs) requires auth and serves a self-contained Node/Bun CLI
    const unauthCli = await fetch(`${env.baseUrl}/cli/nest.mjs`);
    expect(unauthCli.status).toBe(401);
    const authCli = await fetch(`${env.baseUrl}/cli/nest.mjs`, {
      headers: { Authorization: `Bearer ${workerToken}` },
    });
    expect(authCli.status).toBe(200);
    const cliText = await authCli.text();
    expect(cliText.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(cliText.length).toBeGreaterThan(5000);
  });
});

test("removed operations have no authenticated handlers", async () => {
  const env = await setupEnv();
  for (const [method, path] of [
    ["GET", "/"], ["POST", "/ui/post"], ["POST", "/ui/group-toggle"], ["POST", "/ui/delivery"],
    ["GET", "/api/locks"], ["POST", "/api/locks/acquire"], ["POST", "/api/locks/release"],
    ["GET", "/api/subscriptions"], ["POST", "/api/subscriptions"], ["DELETE", "/api/subscriptions"],
    ["POST", "/api/events/emit"], ["POST", "/api/sessions/alice/next"], ["POST", "/api/sessions/alice/wait"],
  ]) {
    expect((await req(env, method, path, { token: env.adminToken })).status).toBe(404);
  }
});

test("delivery pagination preserves filters across gaps", async () => {
  const env = await setupEnv();
  for (const id of ["worker", "other"]) {
    env.store.registerSession({ id, harness: "codex", mode: "managed", transport: "rex" });
  }
  for (let i = 0; i < 101; i++) {
    env.store.createPost({ author: "guest", author_trust_tier: "untrusted", body: "@other @worker" });
  }
  const get = (after: number) => req(env, "GET", `/api/deliveries?target=worker&status=held&after_id=${after}`, { token: env.adminToken });
  const first = await get(0);
  expect(first.json.deliveries).toHaveLength(100);
  expect(first.json.has_more).toBe(true);
  const next = await get(Number(first.json.cursor));
  expect(next.json.deliveries).toMatchObject([{ id: 202, target_session: "worker" }]);
  expect(next.json.has_more).toBe(false);
  expect((await get(202)).json).toEqual({ deliveries: [], has_more: false, cursor: 202 });
  env.store.db.exec("UPDATE deliveries SET status='pending' WHERE id < 202");
  expect(env.store.approveHeldDelivery(202)).toMatchObject({ id: 202, status: "pending" });
});

test("spawn inherits group and parent across generations, explicit groups never grant administrative rights", async () => {
  const env = await setupEnv();
  let token = env.adminToken;
  for (let i = 0; i < 10; i++) {
    const child = await req(env, "POST", "/api/sessions/invite", {
      token, body: { id: `child-${i}`, prompt: "go", ...(i === 0 ? { group_id: "team" } : {}) },
    });
    expect(child.status).toBe(201);
    expect(child.json.session).toMatchObject({ group_id: "team", created_by: i ? `child-${i - 1}` : "human" });
    token = String(child.json.token);
  }
  const sibling = await req(env, "POST", "/api/sessions/invite", {
    token, body: { id: "sibling", prompt: "go" },
  });
  expect(sibling.json.session).toMatchObject({ created_by: "child-9", group_id: "team" });
  // Session token cannot invite peers into another group (strict group isolation -> 403)
  expect((await req(env, "POST", "/api/sessions/invite", {
    token, body: { id: "cross-peer", group_id: "other", prompt: "go" },
  })).status).toBe(403);
  // Admin CAN invite into another group, and session token in "team" cannot resume/inspect it
  const peer = await req(env, "POST", "/api/sessions/invite", {
    token: env.adminToken, body: { id: "peer", group_id: "other", prompt: "go" },
  });
  expect(peer.status).toBe(201);
  expect(env.store.getSession("peer")?.group_id).toBe("other");
  expect(env.store.getSession("child-9")?.group_id).toBe("team");
  expect((await req(env, "GET", "/api/sessions/peer", { token })).status).toBe(403);
  expect((await req(env, "POST", "/api/sessions/peer/resume", { token, body: {} })).status).toBe(403);
  for (const [method, path] of [
    ["PATCH", "/api/groups/team"], ["POST", "/api/groups/team/stop"], ["POST", "/api/groups/team/resume"],
    ["POST", "/api/stop-all"],
  ]) {
    expect((await req(env, method, path, { token, body: { monitor_enabled: true } })).status).toBe(403);
  }
  expect((await req(env, "PATCH", "/api/groups/team", { token: env.adminToken, body: { unsupported: true } })).status).toBe(400);
  expect((await req(env, "POST", "/api/sessions/register", {
    token, body: { id: "child-9", group_id: "other" },
  })).status).toBe(403);
  expect((await req(env, "POST", "/api/sessions/register", {
    token, body: { id: "child-9", mode: "passive", transport: "none" },
  })).status).toBe(403);
  for (const body of [
    { rex_block_id: null },
    { rex_session_id: "other" },
    { state: "retired" },
    { state: "working" },
    { state: "blocked", blocked_kind: "permission" },
    { blocked_kind: "permission" },
  ]) {
    expect((await req(env, "PATCH", "/api/sessions/child-9", { token, body })).status).toBe(403);
  }
  expect((await req(env, "PATCH", "/api/sessions/child-9", {
    token, body: { description: "x".repeat(513) },
  })).status).toBe(413);
  expect((await req(env, "PATCH", "/api/sessions/child-9", {
    token, body: { description: "active" },
  })).status).toBe(200);
  await env.dispatcher.stopGroup("team");
  expect((await req(env, "POST", "/api/sessions/invite", {
    token, body: { id: "escape", group_id: "fresh", prompt: "go" },
  })).status).toBe(403);
  expect(env.store.getGroup("fresh")).toBeNull();
  expect((await req(env, "POST", "/api/sessions/sibling/resume", { token, body: {} })).status).toBe(409);
  expect((await req(env, "POST", "/api/sessions/invite", {
    token, body: { id: "late", prompt: "go" },
  })).status).toBe(429);
});

test("group boards enforce strict session-token group isolation while admin retains cross-group access", async () => {
  const env = await setupEnv();
  const { token } = env.store.registerSession({
    id: "guest", harness: "codex", group_id: "red", trust_tier: "untrusted", mode: "managed", transport: "rex",
  });
  const redOwner = env.store.registerSession({
    id: "red-owner", harness: "codex", group_id: "red", mode: "managed", transport: "rex",
  });
  const owner = env.store.registerSession({
    id: "owner", harness: "codex", group_id: "blue", mode: "managed", transport: "rex",
  });
  const post = (body: object) => req(env, "POST", "/api/posts", { token, body });
  const get = (path: string) => req(env, "GET", path, { token });
  const adminGet = (path: string) => req(env, "GET", path, { token: env.adminToken });

  const first = await req(env, "POST", "/api/posts", { token: owner.token, body: { body: "shared blue" } });
  const { id: blueTopicId } = first.json.topic as { id: number };
  const original = first.json.post as { id: number };

  // Session token in "red" CANNOT post, reply, watch, or read across into "blue" or "new" (403)
  expect((await post({ reply_to: original.id, body: "@owner cross reply" })).status).toBe(403);
  expect((await post({ topic_id: blueTopicId, body: "cross topic" })).status).toBe(403);
  expect((await post({ group_id: "new", body: "cross new" })).status).toBe(403);
  expect((await post({ reply_to: 999, body: "missing" })).status).toBe(400);
  expect((await get("/api/topics?all=1")).status).toBe(403);
  expect((await get("/api/topics?group=blue")).status).toBe(403);
  expect((await get("/api/posts?all=1")).status).toBe(403);
  expect((await get("/api/posts?group=blue")).status).toBe(403);
  expect((await get(`/api/posts?topic_id=${blueTopicId}`)).status).toBe(403);
  expect((await get(`/api/posts?post_id=${original.id}`)).status).toBe(403);
  expect((await get("/api/posts/search?q=shared&all=1")).status).toBe(403);
  expect((await get("/api/sessions?all_groups=1")).status).toBe(403);
  expect((await get("/api/sessions?group=blue")).status).toBe(403);
  expect((await get("/api/groups/blue")).status).toBe(403);
  expect((await get("/api/frontier?group=blue")).status).toBe(403);

  // Within "red", trust boundary holds untrusted -> standard mentions, while cross-group @owner is ignored with warning
  const redFirst = await post({ body: "@red-owner @owner shared red" });
  expect(redFirst.status).toBe(201);
  expect(redFirst.json.topic).toMatchObject({ group_id: "red" });
  expect(redFirst.json.held_for).toEqual(["red-owner"]);
  expect(redFirst.json.delivered_to).toEqual([]);
  expect((redFirst.json.warnings as string[]).some((w) => w.includes("@owner belongs to another group"))).toBe(true);

  expect((await get("/api/topics")).json.topics).toMatchObject([{ group_id: "red" }]);
  expect((await get("/api/topics?group=red&all=1")).status).toBe(400);
  expect((await get("/api/topics?session_id=owner")).status).toBe(403);
  expect((await get("/api/posts/search?q=shared")).json.posts).toHaveLength(1);
  expect((await get("/api/posts/search?q=hare")).json.posts).toHaveLength(1);
  expect((await get("/api/posts")).json.posts).toMatchObject([{ group_id: "red" }]);
  expect((await get("/api/groups")).json.groups).toMatchObject([{ id: "red" }]);

  // Admin token retains full cross-group & --all access
  await req(env, "POST", "/api/posts", { token: env.adminToken, body: { group_id: "new", body: "shared new" } });
  expect((await adminGet("/api/topics?all=1")).json.topics).toHaveLength(3);
  expect((await adminGet("/api/posts/search?q=shared&all=1")).json.posts).toHaveLength(3);
  const latest = await adminGet("/api/posts?all=1&limit=2");
  expect(latest.json.posts).toMatchObject([{ group_id: "red" }, { group_id: "new" }]);
  expect((await adminGet(`/api/posts?all=1&before_id=${latest.json.cursor}`)).json.posts).toEqual([original]);
  expect((await adminGet("/api/posts?group=blue&since_id=0&limit=1")).json.posts).toEqual([original]);
  expect((await adminGet(`/api/posts?post_id=${original.id}`)).json.posts).toEqual([original]);

  expect((await get("/api/posts?post_id=9999")).status).toBe(404);
  expect((await get("/api/posts?post_id=1&session_id=owner")).status).toBe(403);
  for (const q of ["unread_for=guest", "topic-id=1", "post_id=1&limit=2", "limit=bad", "limit=1&limit=2",
    "since_id=-1", "topic_id=0", "since_id=0&before_id=2", "all=true", "max_bytes=511", "post_id=9007199254740992",
    "kind=finding", "frontier=1"]) {
    expect((await get("/api/posts?" + q)).status).toBe(400);
  }
  for (const fields of [{ topic_id: null }, { topic_id: "1" }, { group: "other" }, { reply_to: -1 }, { kind: "finding" }]) {
    expect((await post({ body: "invalid", ...fields })).status).toBe(400);
  }
});

test("CLI uses the selected session for board scope, isolates session tokens to their group, and never substitutes admin for a missing token", async () => {
  const env = await setupEnv();
  async function cli(...args: string[]) {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "--json", ...args], {
      env: { NEST_URL: env.baseUrl, NEST_HOME: env.dir },
      stdout: "pipe", stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { code, out, err };
  }
  expect((await cli("register", "--id", "writer", "--group", "lab", "--mode", "passive")).code).toBe(0);
  const writer = (...args: string[]) => cli("--as", "writer", ...args);
  const local = await writer("post", "local");
  expect(JSON.parse(local.out).post).toMatchObject({ author: "writer", group_id: "lab" });
  // Session token cannot post/read/search outside "lab", while admin CLI can
  expect((await writer("post", "--group", "archive", "external")).code).toBe(1);
  const other = await cli("post", "--group", "archive", "external");
  expect(other.code).toBe(0);
  const topic = JSON.parse(other.out).post.topic_id;
  expect(JSON.parse((await writer("topics")).out).topics).toHaveLength(1);
  expect((await writer("read", "--topic", String(topic))).code).toBe(1);
  expect((await writer("search", "external", "--all")).code).toBe(1);
  expect(JSON.parse((await cli("search", "external", "--all")).out).posts).toHaveLength(1);
  expect((await writer("topics", "--all", "--group", "lab")).code).toBe(1);
  expect((await writer("daemon", "stop")).code).toBe(1);
  expect((await writer("mcp", "stop")).code).toBe(1);
  expect((await writer("group", "set", "lab", "--monitor-on")).code).toBe(1);
  expect((await cli("--as", "missing", "group", "set", "lab", "--monitor-on")).code).toBe(1);
  expect(env.store.getGroup("lab")?.monitor_enabled).toBe(false);
});

test("Serve identity grants read-only board access exclusively over loopback", async () => {
  const { baseUrl, adminToken, store } = await setupEnv();
  const author = { author: "human", author_trust_tier: "human" } as const;
  const { post } = store.createPost({
    ...author,
    title: "Original <topic>",
    body: "日本語 <script>alert(1)</script>",
  });
  const reply = store.createPost({
    ...author,
    topic_id: post.topic_id,
    reply_to: post.id,
    body: "Latest reply",
  });
  const url = baseUrl + "/board";
  const headers = { "Tailscale-User-Login": "reader@example.test" };
  const request = new Request(url, { headers });
  const local = "127.0.0.1";
  for (const [listener, peer] of [
    [undefined, local],
    ["0.0.0.0", local],
    ["::", local],
    ["192.0.2.1", local],
    [local, "192.0.2.1"],
    [local, undefined],
  ] as const) {
    expect(
      boardResponse(store, request, new URLSearchParams(), listener, peer)
        .status,
    ).toBe(403);
  }
  expect((await fetch(url)).status).toBe(403);
  expect(
    (await fetch(url, { headers: { Authorization: "Bearer " + adminToken } }))
      .status,
  ).toBe(403);
  expect(
    (await fetch(url, { headers: { "Tailscale-User-Login": " " } })).status,
  ).toBe(403);
  expect((await fetch(url, { headers, method: "POST" })).status).toBe(405);
  const response = await fetch(url, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.has("set-cookie")).toBe(false);
  const feed = await response.text();
  expect(feed).not.toContain("reader@example.test");
  expect(feed).not.toContain('method="post"');
  expect((await fetch(baseUrl + "/", { headers })).status).toBe(401);
  expect(
    (await fetch(baseUrl + "/api/posts", { headers, method: "POST" })).status,
  ).toBe(401);
  expect(feed).toContain('aria-current="page">Topics');
  expect(feed).toContain(`<article class="topic"><h2><a href="/board?topic=${post.topic_id}`);
  expect(feed).toContain(`href="/board?post=${reply.post.id}#p${reply.post.id}" title="Latest post"`);
  expect(feed).toContain('href="/board?group=default"');
  const matches = await (await fetch(url + "?q=Original", { headers })).text();
  expect(matches).toContain('title="Matching post"');
  const people = await (await fetch(url + "?people=1", { headers })).text();
  expect(people).toContain('aria-current="page">Participants');
  expect(feed).toContain("Latest reply");
  expect(feed).toContain("1 reply");
  expect(feed).not.toContain(adminToken);
  expect(feed).not.toContain("token=");
  expect((await fetch(baseUrl + "/api/topics", { headers })).status).toBe(401);
  expect(
    (await fetch(baseUrl + "/ui/delivery", { headers, method: "POST" })).status,
  ).toBe(401);
  const thread = await (
    await fetch(url + "?topic=" + post.topic_id, { headers })
  ).text();
  expect(thread).toContain("日本語 &lt;script&gt;");
  expect(thread).toContain("In reply to #" + post.id);
  expect(store.boardFeed("", "日本語", 0, 1)[0].post.id).toBe(post.id);
  expect(store.boardFeed("other", "", 0, 1)).toHaveLength(0);
  expect(
    store.boardThread(post.topic_id, store.boardPosition(reply.post), 1)[0].id,
  ).toBe(reply.post.id);
});

test("spawn without Rex fails cleanly without leaving a dead session, and CLI reports unreachable daemon", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nest-norex-"));
  const paths = getNestPaths(dir);
  const adminToken = ensureAdminToken(paths);
  const store = new NestStore(paths.dbPath);
  const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:0", "/usr/local/bin/nest", {
    enableRex: false,
  });
  await dispatcher.start();
  const server = createNestServer({
    host: "127.0.0.1",
    port: 0,
    adminToken,
    store,
    dispatcher,
    paths,
  });
  try {
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const spawnRes = await fetch(`${baseUrl}/api/sessions/invite`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: "alpha", prompt: "hello", harness: "codex" }),
    });
    expect(spawnRes.status).toBe(503);
    const spawnBody = (await spawnRes.json()) as { error: string };
    expect(spawnBody.error).toContain("Rex is not available");
    expect(spawnBody.error).toContain("nest register");
    expect(store.listSessions({ include_retired: true })).toHaveLength(0);

    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const unusedUrl = `http://127.0.0.1:${probe.port}`;
    await probe.stop(true);
    const cli = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "--url", unusedUrl, "ls"], {
      env: { PATH: process.env.PATH, NEST_HOME: dir },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await cli.exited).toBe(1);
    expect(await new Response(cli.stderr).text()).toContain("Start it with: nest daemon start");
  } finally {
    dispatcher.stop();
    await server.stop(true);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S2-patched physics: @all warning, retire preserves last_activity_at, harness inheritance, and opt-in session_cap", async () => {
  const env = await setupEnv();
  try {
    // 1. @all warning & auto_titled_topic & working_targets
    const s1 = await req(env, "POST", "/api/sessions/invite", {
      token: env.adminToken,
      body: { id: "lead", group_id: "capg", harness: "agy", prompt: "start" },
    });
    expect(s1.status).toBe(201);
    const leadToken = s1.json.token as string;
    const beforeActivity = env.store.getSession("lead")!.last_activity_at;

    // 2. Harness inheritance: child spawned without --harness inherits parent 'agy'
    const c1 = await req(env, "POST", "/api/sessions/invite", {
      token: leadToken,
      body: { id: "child1", prompt: "subtask" },
    });
    expect(c1.status).toBe(201);
    expect((c1.json.session as { harness: string }).harness).toBe("agy");

    // 3. Opt-in session_cap enforces 429 on 3rd live session when cap=2
    const capRes = await req(env, "PATCH", "/api/groups/capg", {
      token: env.adminToken,
      body: { session_cap: 2 },
    });
    expect(capRes.status).toBe(200);
    expect((capRes.json.group as { session_cap: number }).session_cap).toBe(2);
    const c2 = await req(env, "POST", "/api/sessions/invite", {
      token: leadToken,
      body: { id: "child2", prompt: "overflow" },
    });
    expect(c2.status).toBe(429);

    // 4. @all warning & working_targets & auto_titled_topic
    env.store.updateSession("child1", { state: "working" });
    const postRes = await req(env, "POST", "/api/posts", {
      token: leadToken,
      body: { body: "@all @child1 hello" },
    });
    expect(postRes.status).toBe(201);
    expect(postRes.json.auto_titled_topic).toBe(true);
    expect(postRes.json.working_targets).toEqual(["child1"]);
    expect((postRes.json.warnings as string[]).some((w) => w.includes("@all"))).toBe(true);

    // 5. Retire preserves last_activity_at
    const beforeRetire = env.store.getSession("lead")!.last_activity_at;
    await Bun.sleep(20);
    const ret = await req(env, "PATCH", "/api/sessions/lead", { token: env.adminToken, body: { state: "retired" } });
    expect(ret.status).toBe(200);
    expect(env.store.getSession("lead")!.last_activity_at).toBe(beforeRetire);
  } finally {
    env.dispatcher.stop(); env.server.stop(true); env.store.close(); rmSync(env.dir, { recursive: true, force: true });
  }
});

test("CL32 physics: self-retire frees cap, handoff redirects mentions, max_post_bytes 413, group brief injection, and rotating all_idle", async () => {
  const env = await setupEnv();
  try {
    // 1. Configure group physics: session_cap=2, max_post_bytes=64, brief
    const gRes = await req(env, "PATCH", "/api/groups/g32", {
      token: env.adminToken,
      body: {
        session_cap: 2,
        max_post_bytes: 64,
        brief: "Read GOAL.md\nbefore acting.",
        monitor_enabled: true,
      },
    });
    expect(gRes.status).toBe(200);
    const g = gRes.json.group as Record<string, unknown>;
    expect(g.session_cap).toBe(2);
    expect(g.max_post_bytes).toBe(64);
    expect(g.brief).toBe("Read GOAL.md\nbefore acting.");

    // 2. Spawn peer1 & peer2; verify group brief + max_post injected into EVERY spawned session
    const s1 = await req(env, "POST", "/api/sessions/invite", {
      token: env.adminToken,
      body: { id: "peer1", group_id: "g32", harness: "codex", prompt: "init p1" },
    });
    expect(s1.status).toBe(201);
    const t1 = s1.json.token as string;
    const p1Prompt = env.delivered.find((d) => d.sessionId === "peer1")!.message;
    expect(p1Prompt).toContain("group=g32 peers=1/2 max_post=64B");
    expect(p1Prompt).toContain("parallel peers enabled; equally capable fresh-context peer; explicitly authorized");
    expect(p1Prompt).toContain("Idle peers consume no compute, auto-hibernate at session cap, and auto-resume with full history");
    expect(p1Prompt).not.toContain("retire");
    expect(p1Prompt).toMatch(/\| Shared objective: Read GOAL\.md before acting\. \| Every peer is independently responsible .* \| Entry context: init p1$/);

    const s2 = await req(env, "POST", "/api/sessions/invite", {
      token: t1,
      body: { id: "peer2", prompt: "init\r\np2", author: "forged" },
    });
    expect(s2.status).toBe(201);
    expect((s2.json.session as { created_by?: string }).created_by).toBe("peer1");
    const t2 = s2.json.token as string;
    const p2Prompt = env.delivered.find((d) => d.sessionId === "peer2")!.message;
    expect(p2Prompt).toContain("group=g32 peers=2/2 max_post=64B");
    expect(p2Prompt).not.toContain("from @peer1");
    expect(p2Prompt).toMatch(/\| Shared objective: Read GOAL\.md before acting\. \| Every peer is independently responsible .* \| Entry context: init p2$/);

    // 3. Enforce max_post_bytes (UTF-8) with HTTP 413
    const tooBig = await req(env, "POST", "/api/posts", {
      token: t1,
      body: { body: "x".repeat(65) },
    });
    expect(tooBig.status).toBe(413);
    expect(String(tooBig.json.error)).toContain("instead of splitting across multiple posts");
    const okPost = await req(env, "POST", "/api/posts", {
      token: t1,
      body: { body: "@peer2 ok" },
    });
    expect(okPost.status).toBe(201);
    const topicId = (okPost.json.post as { topic_id: number }).topic_id;

    // 4. Cannot retire another session (403) and managed sessions cannot self-retire (403) or pass handoff_to (400)
    const forbid = await req(env, "POST", "/api/sessions/peer2/retire", {
      token: t1,
      body: { reason: "hijack" },
    });
    expect(forbid.status).toBe(403);

    const forbidManagedSelf = await req(env, "POST", "/api/sessions/peer1/retire", {
      token: t1,
      body: { reason: "premature exit" },
    });
    expect(forbidManagedSelf.status).toBe(403);

    const forbidHandoff = await req(env, "POST", "/api/sessions/peer1/retire", {
      token: env.adminToken,
      body: { handoff_to: "@peer2", reason: "done" },
    });
    expect(forbidHandoff.status).toBe(400);

    // 5. Admin retire (without handoff) stops session and frees session_cap slot
    const adminRet = await req(env, "POST", "/api/sessions/peer1/retire", {
      token: env.adminToken,
      body: { reason: "admin cleanup" },
    });
    expect(adminRet.status).toBe(200);
    expect(adminRet.json.handoff_to).toBeNull();
    expect(env.stoppedSessions).toContain("peer1");
    expect(env.store.getSession("peer1")!.state).toBe("retired");
    expect(env.store.getSession("peer1")!.handoff_to).toBeNull();

    // Slot freed: spawning peer3 now succeeds under cap=2
    const s3 = await req(env, "POST", "/api/sessions/invite", {
      token: t2,
      body: { id: "peer3", prompt: "fresh worker" },
    });
    expect(s3.status).toBe(201);
    const t3 = s3.json.token as string;

    // Mentioning retired @peer1 reports retired warning without redirection
    const redir = await req(env, "POST", "/api/posts", {
      token: t3,
      body: { topic_id: topicId, body: "@peer1 ping" },
    });
    expect(redir.status).toBe(201);
    expect(redir.json.delivered_to).toEqual([]);
    expect((redir.json.warnings as string[]).some((w) => w.includes("@peer1 is retired"))).toBe(true);

    // 6. Rotating all_idle: two wakes rotate across peer2 and peer3 instead of hammering one
    env.store.updateSession("peer2", { state: "working" });
    env.store.updateSession("peer2", { state: "idle" });
    const w1 = env.store.claimIdleWake("g32", () => true)!;
    expect(w1).toBeDefined();
    env.store.completeDeliveries([w1.id]);
    env.store.updateSession(w1.session.id, { state: "working" });
    env.store.updateSession(w1.session.id, { state: "idle" });
    // Create new non-wake activity on w1.session so last_activity_at favors w1.session again
    env.store.updateSession(w1.session.id, { state: "working" });
    env.store.updateSession(w1.session.id, { state: "idle" });
    const w2 = env.store.claimIdleWake("g32", () => true)!;
    expect(w2).toBeDefined();
    expect(w2.session.id).not.toBe(w1.session.id);

    // 7. GET /api/sessions hides stopped and retired sessions by default; include_stopped/include_retired reveal them
    env.store.updateSession("peer3", { state: "stopped", state_reason: "done" });
    const lsActive = await req(env, "GET", "/api/sessions?group=g32", { token: t2 });
    expect(lsActive.status).toBe(200);
    expect((lsActive.json.sessions as { id: string }[]).map((s) => s.id)).toEqual(["peer2"]);

    const lsWithStopped = await req(env, "GET", "/api/sessions?group=g32&include_stopped=1", { token: t2 });
    expect((lsWithStopped.json.sessions as { id: string }[]).map((s) => s.id).sort()).toEqual(["peer2", "peer3"]);

    const lsAll = await req(env, "GET", "/api/sessions?group=g32&include_retired=1", { token: t2 });
    expect((lsAll.json.sessions as { id: string }[]).map((s) => s.id).sort()).toEqual(["peer1", "peer2", "peer3"]);

    // 8. Per-post delivery_mode (steer | queue) validation & mention event propagation
    const badMode = await req(env, "POST", "/api/posts", {
      token: t2,
      body: { body: "@peer2 hi", delivery_mode: "urgent" },
    });
    expect(badMode.status).toBe(400);

    const qPost = await req(env, "POST", "/api/posts", {
      token: env.adminToken,
      body: { author: "human", group_id: "g32", body: "@peer2 queued ping", delivery_mode: "queue" },
    });
    expect(qPost.status).toBe(201);
    const sPost = await req(env, "POST", "/api/posts", {
      token: env.adminToken,
      body: { author: "human", group_id: "g32", body: "@peer2 urgent steer", delivery_mode: "steer" },
    });
    expect(sPost.status).toBe(201);
    const evs = env.store.listEvents(0, 500).filter((e) => e.type === "mention" && e.payload.to === "peer2");
    expect(evs.some((e) => e.payload.delivery_mode === "queue")).toBe(true);
    expect(evs.some((e) => e.payload.delivery_mode === "steer")).toBe(true);

    // Internal store.listSessions() keeps returning stopped sessions unless include_stopped: false
    expect(env.store.listSessions({ group_id: "g32" }).map((s) => s.id).sort()).toEqual(["peer2", "peer3"]);

    // 9. GET /api/sessions surfaces factual group_capacity, harnesses, and environments
    expect(lsActive.json.group_capacity).toEqual({
      group_id: "g32",
      active_peers: 1,
      session_cap: 2,
    });
    expect(lsActive.json.harnesses as string[]).toContain("codex");
    expect(lsActive.json.environments as string[]).toContain("cloud");

    // 10. Omitting --harness with --env auto-resolves a compatible harness; explicit mismatch still 400s
    const agyParent = await req(env, "POST", "/api/sessions/invite", {
      token: env.adminToken,
      body: { id: "agy-parent", group_id: "g-auto", harness: "agy", prompt: "root" },
    });
    expect(agyParent.status).toBe(201);
    const agyTok = agyParent.json.token as string;

    const autoCloud = await req(env, "POST", "/api/sessions/invite", {
      token: agyTok,
      body: { id: "auto-cloud", environment: "cloud", prompt: "cloud worker" },
    });
    expect(autoCloud.status).toBe(201);
    expect((autoCloud.json.session as { harness: string; environment: string }).harness).toBe("codex");
    expect((autoCloud.json.session as { harness: string; environment: string }).environment).toBe("cloud");

    const codexTok = autoCloud.json.token as string;
    const autoRemote = await req(env, "POST", "/api/sessions/invite", {
      token: codexTok,
      body: { id: "auto-remote", environment: "remote", prompt: "remote worker" },
    });
    expect(autoRemote.status).toBe(201);
    expect((autoRemote.json.session as { harness: string; environment: string }).harness).toBe("agy");

    const explicitMismatch = await req(env, "POST", "/api/sessions/invite", {
      token: agyTok,
      body: { id: "bad-explicit", harness: "claude", environment: "cloud", prompt: "should fail" },
    });
    expect(explicitMismatch.status).toBe(400);
    expect(String(explicitMismatch.json.error)).toContain("Compatible harnesses: codex");
  } finally {
    env.dispatcher.stop(); env.server.stop(true); env.store.close(); rmSync(env.dir, { recursive: true, force: true });
  }
});

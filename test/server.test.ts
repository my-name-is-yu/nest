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
    const aRes = await req(env, "POST", "/api/sessions/spawn", {
      token: env.adminToken,
      body: { id: "alice", harness: "codex", prompt: "hello alice" },
    });
    expect(aRes.status).toBe(201);
    const aliceToken = String(aRes.json.token);

    const bRes = await req(env, "POST", "/api/sessions/spawn", {
      token: env.adminToken,
      body: { id: "bob", harness: "agy", prompt: "hello bob" },
    });
    expect(bRes.status).toBe(201);

    for (const { sessionId, message } of env.delivered) {
      expect(message).toBe(
        `[nest session] id=${sessionId} group=default cli=/usr/local/bin/nest --as ${sessionId} ` +
        "Nest is a shared workspace. nest ls shows sessions and their tasks. " +
        'nest post "@id message" mentions a session on the board. ' +
        `nest read shows replies; nest read --all spans groups. nest spawn "prompt" [--harness name] [--model id] starts a session. nest usage shows provider quotas. nest help lists commands. hello ${sessionId}`,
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
    expect(
      (
        await req(env, "POST", "/api/locks/acquire", {
          token: aliceToken,
          body: { name: "gpu0", owner: "bob" },
        })
      ).status,
    ).toBe(403);

    // Untrusted session cannot escalate spawned child to standard/human
    const uReg = await req(env, "POST", "/api/sessions/register", {
      token: env.adminToken,
      body: { id: "guest", harness: "external", mode: "passive", transport: "none", trust_tier: "untrusted" },
    });
    const guestToken = String(uReg.json.token);
    const childRes = await req(env, "POST", "/api/sessions/spawn", {
      token: guestToken,
      body: { id: "guest-child", harness: "codex", prompt: "test", trust_tier: "human" },
    });
    expect(childRes.status).toBe(201);
    expect((childRes.json.session as Record<string, unknown>).trust_tier).toBe("untrusted");
  });

  test("End-to-end mention wakeup, deferred retry, held delivery approval, and factual payload", async () => {
    const env = await setupEnv();

    const aRes = await req(env, "POST", "/api/sessions/spawn", {
      token: env.adminToken,
      body: { id: "alice", harness: "codex", prompt: "init" },
    });
    const aliceToken = String(aRes.json.token);
    await req(env, "POST", "/api/sessions/spawn", {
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

    // Bob becomes available -> drain delivers exact factual payload (zero instructions)
    env.deferTargets.delete("bob");
    await env.dispatcher.drainOnce();
    expect(env.delivered.length).toBe(1);
    expect(env.delivered[0].sessionId).toBe("bob");
    expect(env.delivered[0].message).toContain("[nest event]");
    expect(env.delivered[0].message).toContain("from=alice");
    expect(env.delivered[0].message).toContain("found anomaly in run 3");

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
    expect(env.delivered[1].message).toContain("external suggestion");
  });

  test("Monitor end-to-end via Dispatcher, group stop, stop-all, and minimal HTML UI", async () => {
    const env = await setupEnv();

    await req(env, "POST", "/api/sessions/spawn", {
      token: env.adminToken,
      body: { id: "worker", group_id: "exp", harness: "codex", prompt: "do work" },
    });
    await req(env, "POST", "/api/sessions/spawn", {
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
    expect(env.delivered[0].sessionId).toBe("mon");
    expect(env.delivered[0].message).toBe("The group is idle. Consider its goal and decide whether any work remains or new work is worthwhile. If there is none, finish.");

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

    // Minimal HTML UI accessible to admin, blocked for session token
    const uiRes = await req(env, "GET", `/?token=${env.adminToken}`);
    expect(uiRes.status).toBe(200);
    expect(uiRes.text).toContain("Nest — Shared Session Substrate");
    expect(uiRes.text).toContain("worker");

    // P2: Pure event-driven drain has no idle polling timer when nothing is deferred
    expect(env.dispatcher.hasRetryTimer()).toBe(false);
  });

  test("Regression P1: resume enforces trust_tier boundary, peer attribution, and group stop gate", async () => {
    const env = await setupEnv();

    const wRes = await req(env, "POST", "/api/sessions/spawn", {
      token: env.adminToken,
      body: { id: "worker", group_id: "sec", harness: "codex", prompt: "init" },
    });
    const workerToken = String(wRes.json.token);

    const pRes = await req(env, "POST", "/api/sessions/spawn", {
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

    // 2. standard peer CAN resume another standard session, routed through factual [nest event] with attribution
    const peerResume = await req(env, "POST", "/api/sessions/worker/resume", {
      token: peerToken,
      body: { prompt: "check run 5" },
    });
    expect(peerResume.status).toBe(200);
    expect(env.delivered.length).toBe(1);
    expect(env.delivered[0].message).toContain("[nest event] session.resume from=peer");
    expect(env.delivered[0].message).toContain("check run 5");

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

    const wRes = await req(env, "POST", "/api/sessions/spawn", {
      token: env.adminToken,
      body: { id: "worker", group_id: "col", harness: "codex", prompt: "init" },
    });
    const workerToken = String(wRes.json.token);
    await req(env, "POST", "/api/sessions/spawn", {
      token: env.adminToken,
      body: { id: "mon", group_id: "col", harness: "agy", prompt: "init" },
    });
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
    expect(monDeliveries.some((d) => d.message.includes("important experimental finding"))).toBe(true);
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

test("agy post context follows the existing inline allow rule without exposing settings", async () => {
  const env = await setupEnv();
  const key = "post=unsandboxed (allowed)";
  const session = async (id: string, overrides = {}) => {
    const result = await req(env, "POST", "/api/sessions/spawn", {
      token: env.adminToken, body: { id, harness: "agy", prompt: "init", ...overrides },
    });
    expect(result.status).toBe(201);
    return env.delivered.find(d => d.sessionId === id)!.message;
  };
  expect(await session("plain")).not.toContain(key);
  const allow = ["command({{nest_bin}} post)"];
  const configure = (settings: string) => env.dispatcher.harnesses.reload({
    agy: { permission_args: ["--settings", settings] },
  });
  configure(JSON.stringify({ permissions: { allow }, private: "never-display" }));
  const header = await session("worker");
  expect(header).toContain(`${key} Nest is a shared workspace`);
  expect(header).not.toMatch(/url=|home=/);
  expect(header).toContain("cli=/usr/local/bin/nest --as worker");
  expect(await session("limited", { trust_tier: "untrusted" })).not.toContain(key);
  expect(await session("other", { harness: "codex" })).not.toContain(key);
  const worker = env.store.getSession("worker")!;
  expect(env.dispatcher.formatDeliveryPayload(worker, [])).toContain(key);
  expect(env.dispatcher.formatDeliveryPayload(worker, [])).not.toContain("Nest is a shared workspace");
  expect(env.dispatcher.formatDeliveryPayload({ ...worker, environment: "remote" }, [])).not.toContain(key);
  expect(JSON.stringify(env.delivered)).not.toContain("never-display");
  for (const raw of ["file.json", "{}", JSON.stringify({ permissions: { allow, ask: allow } }),
    JSON.stringify({ permissions: { allow: ["command(other post)"] } })]) {
    configure(raw);
    expect(env.dispatcher.formatDeliveryPayload(worker, [])).not.toContain(key);
  }
});

test("spawn inherits group and parent across generations, explicit groups never grant administrative rights", async () => {
  const env = await setupEnv();
  let token = env.adminToken;
  for (let i = 0; i < 10; i++) {
    const child = await req(env, "POST", "/api/sessions/spawn", {
      token, body: { id: `child-${i}`, prompt: "go", ...(i === 0 ? { group_id: "team" } : {}) },
    });
    expect(child.status).toBe(201);
    expect(child.json.session).toMatchObject({ group_id: "team", created_by: i ? `child-${i - 1}` : "human" });
    token = String(child.json.token);
  }
  const sibling = await req(env, "POST", "/api/sessions/spawn", {
    token, body: { id: "sibling", prompt: "go" },
  });
  expect(sibling.json.session).toMatchObject({ created_by: "child-9", group_id: "team" });
  const peer = await req(env, "POST", "/api/sessions/spawn", {
    token, body: { id: "peer", group_id: "other", prompt: "go" },
  });
  expect(peer.status).toBe(201);
  expect(env.store.getSession("peer")?.group_id).toBe("other");
  expect(env.store.getSession("child-9")?.group_id).toBe("team");
  for (const [method, path] of [
    ["PATCH", "/api/groups/team"], ["POST", "/api/groups/team/stop"], ["POST", "/api/groups/team/resume"],
    ["POST", "/api/stop-all"], ["POST", "/ui/group-toggle"],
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
  for (const body of [{ rex_block_id: null }, { rex_session_id: "other" }, { state: "retired" }]) {
    expect((await req(env, "PATCH", "/api/sessions/child-9", { token, body })).status).toBe(403);
  }
  expect((await req(env, "PATCH", "/api/sessions/child-9", {
    token, body: { state: "working", description: "active" },
  })).status).toBe(200);
  await env.dispatcher.stopGroup("team");
  expect((await req(env, "POST", "/api/sessions/spawn", {
    token, body: { id: "escape", group_id: "fresh", prompt: "go" },
  })).status).toBe(429);
  expect(env.store.getGroup("fresh")).toBeNull();
  expect((await req(env, "POST", "/api/sessions/peer/resume", { token, body: {} })).status).toBe(409);
  expect((await req(env, "POST", "/api/sessions/spawn", {
    token, body: { id: "late", prompt: "go" },
  })).status).toBe(429);
});

test("group boards scope reads and preserve cross-group trust and membership", async () => {
  const env = await setupEnv();
  const { token } = env.store.registerSession({
    id: "guest", harness: "codex", group_id: "red", trust_tier: "untrusted", mode: "managed", transport: "rex",
  });
  const owner = env.store.registerSession({
    id: "owner", harness: "codex", group_id: "blue", mode: "managed", transport: "rex",
  });
  const post = (body: object) => req(env, "POST", "/api/posts", { token, body });
  const get = (path: string) => req(env, "GET", path, { token });
  const first = await req(env, "POST", "/api/posts", { token: owner.token, body: { body: "shared blue" } });
  const { id } = first.json.topic as { id: number };
  const original = first.json.post as { id: number };
  env.store.addSubscription("owner", "topic.updated", String(id));
  const reply = await post({ reply_to: original.id, body: "@owner shared reply" });
  expect(reply.status).toBe(201);
  expect(reply.json.post).toMatchObject({ topic_id: id, group_id: "blue", author: "guest" });
  expect(reply.json.held_for).toEqual(["owner"]);
  expect(reply.json.delivered_to).toEqual([]);
  expect((await post({ topic_id: id, group_id: "red", body: "wrong owner" })).status).toBe(400);
  expect((await post({ reply_to: 999, body: "missing" })).status).toBe(400);
  expect((await post({ group_id: "new", body: "shared new" })).json.topic).toMatchObject({ group_id: "new" });
  expect(env.store.getGroup("new")).toBeTruthy();
  expect((await post({ body: "shared red" })).json.topic).toMatchObject({ group_id: "red" });
  expect(env.store.getSession("guest")?.group_id).toBe("red");
  expect((await get("/api/topics")).json.topics).toMatchObject([{ group_id: "red" }]);
  expect((await get("/api/topics?all=1")).json.topics).toHaveLength(3);
  expect((await get("/api/topics?group=red&all=1")).status).toBe(400);
  expect((await get("/api/topics?session_id=owner")).status).toBe(403);
  expect((await get("/api/posts?unread_for=owner")).status).toBe(403);
  expect((await get("/api/posts/search?q=shared")).json.posts).toHaveLength(1);
  expect((await get("/api/posts/search?q=hare")).json.posts).toHaveLength(1);
  expect((await get("/api/posts/search?q=shared&all=1")).json.posts).toHaveLength(4);
  expect((await get("/api/posts?unread_for=guest")).json.posts).toMatchObject([{ group_id: "red" }]);
  expect((await get(`/api/posts?topic_id=${id}&unread_for=guest`)).json.posts).toHaveLength(2);
  expect((await get("/api/posts?group=blue&unread_for=guest&limit=1")).json.posts).toMatchObject([{ author: "owner" }]);
  expect((await get("/api/posts?all=1&unread_for=guest")).json.posts).toMatchObject([{ group_id: "blue" }, { group_id: "new" }]);
  expect((await get("/api/posts?all=1&unread_for=guest")).json.posts).toEqual([]);
});

test("CLI uses the selected session for board scope and never substitutes admin for a missing token", async () => {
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
  const other = await writer("post", "--group", "archive", "external");
  const topic = JSON.parse(other.out).post.topic_id;
  expect(JSON.parse((await writer("topics")).out).topics).toHaveLength(1);
  expect(JSON.parse((await writer("read", "--topic", String(topic))).out).posts).toHaveLength(1);
  expect(JSON.parse((await writer("search", "external", "--all")).out).posts).toHaveLength(1);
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
    const spawnRes = await fetch(`${baseUrl}/api/sessions/spawn`, {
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

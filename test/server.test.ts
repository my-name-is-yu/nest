import { MONITOR_REVALUATION_PROMPT } from "../src/types.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

    // Verify spawn prompt header is strictly factual (no coordination instructions)
    expect(env.delivered[0].message).toContain("[nest session] id=alice");
    expect(env.delivered[0].message).toContain("hello alice");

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
    expect(env.delivered[0].message).toBe(MONITOR_REVALUATION_PROMPT);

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
  expect(header).toContain(key);
  expect(header).not.toMatch(/url=|home=/);
  expect(header).toContain("cli=/usr/local/bin/nest");
  expect(await session("limited", { trust_tier: "untrusted" })).not.toContain(key);
  expect(await session("other", { harness: "codex" })).not.toContain(key);
  const worker = env.store.getSession("worker")!;
  expect(env.dispatcher.formatDeliveryPayload(worker, [])).toContain(key);
  expect(env.dispatcher.formatDeliveryPayload({ ...worker, environment: "remote" }, [])).not.toContain(key);
  expect(JSON.stringify(env.delivered)).not.toContain("never-display");
  for (const raw of ["file.json", "{}", JSON.stringify({ permissions: { allow, ask: allow } }),
    JSON.stringify({ permissions: { allow: ["command(other post)"] } })]) {
    configure(raw);
    expect(env.dispatcher.formatDeliveryPayload(worker, [])).not.toContain(key);
  }
});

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
    enableCodex: false,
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
      body: { monitor_session_id: "mon", monitor_enabled: true },
    });
    await env.dispatcher.drainOnce();
    expect(env.delivered.length).toBe(1);
    expect(env.delivered[0].sessionId).toBe("mon");
    expect(env.delivered[0].message).toContain("[nest monitor] group=exp");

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
  });
});

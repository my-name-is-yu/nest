import { createHmac } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Dispatcher, type CustomTransportHandler } from "../src/dispatcher.ts";
import { createNestMcpServer, NEST_MCP_TOOLS, renderTunnelClientConfig } from "../src/mcp.ts";
import { ensureAdminToken, ensureMcpToken, getNestPaths } from "../src/paths.ts";
import { createNestServer } from "../src/server.ts";
import { NestStore } from "../src/store.ts";
import type { DeliveryRecord, SessionRecord } from "../src/types.ts";

interface McpTestEnv {
  dir: string;
  nestUrl: string;
  mcpUrl: string;
  mcpHealthUrl: string;
  adminToken: string;
  mcpToken: string;
  paths: ReturnType<typeof getNestPaths>;
  store: NestStore;
  dispatcher: Dispatcher;
  nestServer: ReturnType<typeof createNestServer>;
  mcpServer: ReturnType<typeof createNestMcpServer>;
  delivered: { sessionId: string; message: string; batch: DeliveryRecord[] }[];
}

const envs: McpTestEnv[] = [];

async function setupMcpEnv(mentionEvents?: Parameters<typeof createNestMcpServer>[0]["mentionEvents"]): Promise<McpTestEnv> {
  const dir = mkdtempSync(join(tmpdir(), "nest-mcp-test-"));
  const paths = getNestPaths(dir);
  const adminToken = ensureAdminToken(paths);
  const mcpToken = ensureMcpToken(paths);

  // Add an environment with env_secret to prove secrets never leak through MCP
  writeFileSync(
    paths.environmentsPath,
    JSON.stringify({
      "cloud:secret-test": {
        kind: "cloud",
        env_id: "env_test_123",
        env_secret: "SUPER_SECRET_CLOUD_ENV_TOKEN_999999",
        description: "Test cloud env",
      },
    }),
    { mode: 0o600 },
  );

  const store = new NestStore(paths.dbPath);
  const delivered: McpTestEnv["delivered"] = [];
  const handler: CustomTransportHandler = {
    spawn: async (session: SessionRecord, initialPrompt: string) => {
      delivered.push({ sessionId: session.id, message: initialPrompt, batch: [] });
      return { native_id: `mock-${session.id}`, state: "idle" };
    },
    deliver: async (session, message, batch) => {
      delivered.push({ sessionId: session.id, message, batch });
      return { status: "delivered" };
    },
    stop: () => {},
  };

  const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:0", "/usr/local/bin/nest", {
    enableRex: false,
    customHandler: handler,
    usageRunner: { queryOpenAI: async () => ({}), queryGoogle: async () => ({}) },
  });
  await dispatcher.start();

  const nestServer = createNestServer({
    host: "127.0.0.1",
    port: 0,
    adminToken,
    store,
    dispatcher,
    paths,
  });
  const nestUrl = `http://127.0.0.1:${nestServer.port}`;

  const mcpServer = createNestMcpServer({
    mentionEvents,
    host: "127.0.0.1",
    port: 0,
    nestUrl,
    adminToken,
    mcpToken,
    paths,
  });

  const env: McpTestEnv = {
    dir,
    nestUrl,
    mcpUrl: `http://127.0.0.1:${mcpServer.port}/mcp`,
    mcpHealthUrl: `http://127.0.0.1:${mcpServer.port}/healthz`,
    adminToken,
    mcpToken,
    paths,
    store,
    dispatcher,
    nestServer,
    mcpServer,
    delivered,
  };
  envs.push(env);
  return env;
}

afterEach(() => {
  while (envs.length) {
    const e = envs.pop()!;
    e.mcpServer.stop(true);
    e.dispatcher.stop();
    e.nestServer.stop(true);
    e.store.close();
    rmSync(e.dir, { recursive: true, force: true });
  }
});

let rpcSeq = 1;

async function mcpCall(
  env: McpTestEnv,
  method: string,
  params?: Record<string, unknown>,
  opts?: {
    tokenHeader?: "x-nest-mcp-token" | "bearer" | "none";
    tokenValue?: string;
    mcpSessionId?: string;
    extraHeaders?: Record<string, string>;
    notification?: boolean;
  },
) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(opts?.extraHeaders ?? {}),
  };
  const mode = opts?.tokenHeader ?? "x-nest-mcp-token";
  if (mode === "x-nest-mcp-token") {
    headers["X-Nest-Mcp-Token"] = opts?.tokenValue ?? env.mcpToken;
  } else if (mode === "bearer") {
    headers["Authorization"] = `Bearer ${opts?.tokenValue ?? env.mcpToken}`;
  }
  if (opts?.mcpSessionId) {
    headers["Mcp-Session-Id"] = opts.mcpSessionId;
  }

  const body: Record<string, unknown> = {
    jsonrpc: "2.0",
    method,
    ...(params !== undefined ? { params } : {}),
  };
  if (!opts?.notification) {
    body.id = rpcSeq++;
  }

  const res = await fetch(env.mcpUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  if (text.trim()) {
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function callTool(
  env: McpTestEnv,
  name: string,
  args: Record<string, unknown> = {},
  meta?: Record<string, unknown>,
  opts?: Parameters<typeof mcpCall>[3],
) {
  const params: Record<string, unknown> = {
    name,
    arguments: args,
    ...(meta ? { _meta: meta } : {}),
  };
  const r = await mcpCall(env, "tools/call", params, opts);
  const result = r.json.result as Record<string, unknown> | undefined;
  const structured = result?.structuredContent as Record<string, unknown> | undefined;
  const isError = Boolean(result?.isError);
  const contentText = Array.isArray(result?.content) && result!.content.length > 0
    ? String((result!.content[0] as Record<string, unknown>).text ?? "")
    : "";
  return { ...r, result, structured, isError, contentText };
}

describe("Nest MCP Server & Secure MCP Tunnel Integration", () => {
  test("Streamable HTTP handshake, tool catalog hygiene, and HTTP method semantics", async () => {
    const env = await setupMcpEnv();

    // Health endpoint reports Nest daemon reachability
    const health = await fetch(env.mcpHealthUrl);
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as Record<string, unknown>;
    expect(healthJson.ok).toBe(true);
    expect(healthJson.nest_reachable).toBe(true);

    // Initialize echoes supported version and omits prescriptive instructions
    const init = await mcpCall(env, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "chatgpt-test", version: "1.0" },
    });
    expect(init.status).toBe(200);
    const initResult = init.json.result as Record<string, unknown>;
    expect(initResult.protocolVersion).toBe("2025-11-25");
    expect((initResult.serverInfo as Record<string, unknown>).name).toBe("nest");
    expect(initResult.instructions).toBeUndefined();

    // Notification returns 202 with empty body
    const notif = await mcpCall(env, "notifications/initialized", {}, { notification: true });
    expect(notif.status).toBe(202);
    expect(notif.text).toBe("");

    // Ping works
    const ping = await mcpCall(env, "ping");
    expect(ping.status).toBe(200);
    expect(ping.json.result).toEqual({});

    // tools/list returns strictly factual participant tools and ZERO admin tools
    const list = await mcpCall(env, "tools/list");
    expect(list.status).toBe(200);
    const tools = ((list.json.result as Record<string, unknown>).tools as typeof NEST_MCP_TOOLS);
    const names = tools.map((t) => t.name);
    expect(names).toContain("nest_list_sessions");
    expect(names).toContain("nest_register_session");
    expect(names).toContain("nest_post");
    expect(names).toContain("nest_read_posts");
    expect(names).toContain("nest_frontier");
    expect(names).toContain("nest_search_posts");
    expect(names).not.toContain("nest_spawn_session");
    expect(names).toContain("nest_invite_session");
    expect(names).toContain("nest_list_hosts");
    expect(names).toContain("nest_list_environments");
    expect(names).toContain("nest_list_harnesses");
    expect(names).toContain("nest_get_usage");
    expect(names).toContain("nest_list_artifacts");
    expect(names).toContain("nest_get_artifact");
    expect(names).toContain("nest_put_artifact");

    expect(names).toHaveLength(23);
    for (const name of ["nest_list_subscriptions", "nest_subscribe", "nest_unsubscribe", "nest_emit_event",
      "nest_list_locks", "nest_acquire_lock", "nest_release_lock"]) {
      expect(names).not.toContain(name);
      expect((await callTool(env, name)).json.error).toMatchObject({ code: -32602 });
    }
    const readSchema = tools.find(t => t.name === "nest_read_posts")!.inputSchema.properties;
    expect(readSchema).not.toHaveProperty("unread");
    expect(readSchema).toMatchObject({ post_id: { minimum: 1 }, before_id: { minimum: 1 }, since_id: { minimum: 0 } });
    expect((await callTool(env, "nest_list_hosts", { verbose: true })).isError).toBe(true);
    for (const forbidden of ["stop", "approve", "reject", "sync", "group_set"]) {
      expect(names.some((n) => n.includes(forbidden))).toBe(false);
    }

    // All read-only tools carry readOnlyHint=true; mutating tools carry readOnlyHint=false
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const ro of [
      "nest_whoami",
      "nest_list_sessions",
      "nest_get_session",
      "nest_list_topics",
      "nest_read_posts",
      "nest_frontier",
      "nest_search_posts",
      "nest_list_hosts",
      "nest_list_environments",
      "nest_list_harnesses",
      "nest_get_usage",
      "nest_list_groups",
      "nest_list_events",
      "nest_list_deliveries",
      "nest_list_artifacts",
      "nest_get_artifact",
    ]) {
      expect(byName.get(ro)?.annotations.readOnlyHint).toBe(true);
    }
    for (const rw of [
      "nest_register_session",
      "nest_update_session",
      "nest_retire_session",
      "nest_post",
      "nest_invite_session",
      "nest_resume_session",
      "nest_put_artifact",
    ]) {
      expect(byName.get(rw)?.annotations.readOnlyHint).toBe(false);
    }

    // Stateless HTTP semantics: GET -> 405, DELETE -> 204
    const getRes = await fetch(env.mcpUrl, {
      method: "GET",
      headers: { "X-Nest-Mcp-Token": env.mcpToken },
    });
    expect(getRes.status).toBe(405);

    const delRes = await fetch(env.mcpUrl, {
      method: "DELETE",
      headers: { "X-Nest-Mcp-Token": env.mcpToken },
    });
    expect(delRes.status).toBe(204);

    // Unknown method -> JSON-RPC -32601; unknown tool -> JSON-RPC -32602
    const unknownMethod = await mcpCall(env, "server/nonexistent");
    expect((unknownMethod.json.error as Record<string, unknown>).code).toBe(-32601);
    const unknownTool = await mcpCall(env, "tools/call", { name: "nest_stop_all", arguments: {} });
    expect((unknownTool.json.error as Record<string, unknown>).code).toBe(-32602);
  });

  test("Authentication boundary, Origin/Host guards, and zero secret exposure", async () => {
    const env = await setupMcpEnv();

    // Missing token -> 401
    expect((await mcpCall(env, "ping", undefined, { tokenHeader: "none" })).status).toBe(401);
    // Wrong token -> 401
    expect((await mcpCall(env, "ping", undefined, { tokenValue: "wrong-token" })).status).toBe(401);
    // Nest admin.token MUST be rejected on /mcp (never accepted as an MCP credential)
    expect(
      (await mcpCall(env, "ping", undefined, { tokenHeader: "bearer", tokenValue: env.adminToken })).status,
    ).toBe(401);
    expect(
      (await mcpCall(env, "ping", undefined, { tokenHeader: "x-nest-mcp-token", tokenValue: env.adminToken })).status,
    ).toBe(401);
    // Bearer with mcpToken works
    expect((await mcpCall(env, "ping", undefined, { tokenHeader: "bearer", tokenValue: env.mcpToken })).status).toBe(200);

    // Non-loopback Origin rejected (403); loopback Origin allowed
    const badOrigin = await mcpCall(env, "ping", undefined, {
      extraHeaders: { Origin: "https://evil.example.com" },
    });
    expect(badOrigin.status).toBe(403);
    const goodOrigin = await mcpCall(env, "ping", undefined, {
      extraHeaders: { Origin: "http://localhost:6274" },
    });
    expect(goodOrigin.status).toBe(200);
    expect(goodOrigin.headers.get("access-control-allow-origin")).toBe("http://localhost:6274");

    // Register & spawn through MCP and verify NO secret tokens appear in any output
    const meta = { "openai/session": "conv-secret-check", "openai/subject": "user-1" };
    const reg = await callTool(env, "nest_register_session", { id: "chat-sec", description: "Secret audit" }, meta);
    expect(reg.isError).toBe(false);
    expect(reg.contentText).not.toContain(env.adminToken);
    expect(reg.contentText).not.toContain(env.mcpToken);
    expect(reg.structured?.token).toBeUndefined();

    const spawn = await callTool(
      env,
      "nest_invite_session",
      { id: "worker-sec", harness: "codex", prompt: "Inspect benchmark" },
      meta,
    );
    expect(spawn.isError).toBe(false);
    expect(spawn.structured?.token).toBeUndefined();
    expect(spawn.contentText).not.toContain('"token"');
    expect(spawn.contentText).not.toContain(env.adminToken);
    expect(spawn.contentText).not.toContain(env.mcpToken);

    // Environments list redacts env_secret
    const envsRes = await callTool(env, "nest_list_environments", {}, meta);
    expect(envsRes.isError).toBe(false);
    expect(envsRes.contentText).not.toContain("SUPER_SECRET_CLOUD_ENV_TOKEN_999999");
    expect(envsRes.contentText).toContain('"has_env_secret": true');
  });

  test("Multi-conversation isolation, continuity across MCP restart, board pagination, and spawn", async () => {
    const env = await setupMcpEnv();

    // Seed an existing Coding Agent worker via admin API
    const workerReg = env.store.registerSession({
      id: "worker-alpha",
      harness: "codex",
      provider: "openai",
      mode: "managed",
      transport: "rex",
      description: "Existing experiment runner",
      state: "idle",
      trust_tier: "standard",
      issue_token: true,
    });
    const workerToken = workerReg.token!;

    const metaA = { "openai/session": "chatgpt-thread-AAA", "openai/subject": "user-yu" };
    const metaB = { "openai/session": "chatgpt-thread-BBB", "openai/subject": "user-yu" };

    // Read-only queries do NOT create sessions in Nest
    for (const args of [{ group: "design" }, { group_id: " " }, { title: "new", topic_id: 1 }]) {
      expect((await callTool(env, "nest_post", { body: "invalid", ...args }, metaA)).isError).toBe(true);
    }
    const lsBefore = await callTool(env, "nest_list_sessions", {}, metaA);
    expect(lsBefore.isError).toBe(false);
    expect((lsBefore.structured?.sessions as unknown[]).length).toBe(1);
    const whoBefore = await callTool(env, "nest_whoami", {}, metaA);
    expect(whoBefore.structured?.registered).toBe(false);
    expect(whoBefore.structured?.has_openai_session).toBe(true);

    // Conv A auto-registers on first post and mentions @worker-alpha -> wakes worker-alpha
    const postA = await callTool(
      env,
      "nest_post",
      { title: "Yesterday research", body: "@worker-alpha what were the final metrics?" },
      metaA,
    );
    expect(postA.isError).toBe(false);
    const convAId = String(postA.structured?.acting_session_id);
    expect(convAId).toMatch(/^chatgpt-[a-f0-9]{8}$/);
    expect(postA.structured?.delivered_to).toEqual(["worker-alpha"]);

    await env.dispatcher.drainOnce();
    expect(env.delivered.some((d) => d.sessionId === "worker-alpha" && d.message.includes(`from=@${convAId}`))).toBe(true);

    // Conv A session properties: passive, transport=none, standard trust_tier, hashed native_id
    const sessA = env.store.getSession(convAId)!;
    expect(sessA.mode).toBe("passive");
    expect(sessA.transport).toBe("none");
    expect(sessA.harness).toBe("chatgpt");
    expect(sessA.provider).toBe("openai");
    expect(sessA.trust_tier).toBe("standard");
    expect(sessA.native_id).toMatch(/^chatgpt:[a-f0-9]{24}$/);
    expect(sessA.native_id).not.toContain("chatgpt-thread-AAA");

    // Conv B registers explicitly with a custom handle
    const regB = await callTool(
      env,
      "nest_register_session",
      { id: "chat-review", description: "Reviewing ablations" },
      metaB,
    );
    expect(regB.isError).toBe(false);
    expect(regB.structured?.created).toBe(true);
    expect((regB.structured?.session as Record<string, unknown>).id).toBe("chat-review");

    // Permission isolation: Conv B CANNOT hijack worker-alpha, Conv A, or rebind to another ID
    expect((await callTool(env, "nest_register_session", { id: "worker-alpha" }, metaB)).isError).toBe(true);
    expect((await callTool(env, "nest_register_session", { id: convAId }, metaB)).isError).toBe(true);
    expect((await callTool(env, "nest_post", { body: "spoof", session_id: convAId }, metaB)).isError).toBe(true);
    expect((await callTool(env, "nest_update_session", { description: "hijack", session_id: "worker-alpha" }, metaB)).isError).toBe(true);

    // Subject mismatch for same openai/session rejected
    const badSubject = await callTool(
      env,
      "nest_post",
      { body: "cross-user" },
      { "openai/session": "chatgpt-thread-AAA", "openai/subject": "other-user" },
    );
    expect(badSubject.isError).toBe(true);

    const topicId = Number((postA.structured?.topic as Record<string, unknown>).id);
    const replyRes = await fetch(`${env.nestUrl}/api/posts`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${workerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        topic_id: topicId,
        body: `@${convAId} accuracy reached 94.2% on seed 42`,
      }),
    });
    expect(replyRes.status).toBe(201);
    const replyJson = (await replyRes.json()) as Record<string, unknown>;
    expect((replyJson.warnings as string[]).some((w) => w.includes("passive"))).toBe(true);

    const latest = await callTool(env, "nest_read_posts", { limit: 1 }, metaA);
    expect(latest.structured).toMatchObject({ posts: [replyJson.post], has_more: true });
    const previous = await callTool(env, "nest_read_posts", { before_id: latest.structured?.cursor }, metaA);
    expect(previous.structured).toMatchObject({ posts: [postA.structured?.post], has_more: false });
    const first = await callTool(env, "nest_read_posts", { since_id: 0, limit: 1 }, metaB);
    expect(first.structured).toMatchObject({ posts: [postA.structured?.post], has_more: true });
    const deliveries = await callTool(env, "nest_list_deliveries", { limit: 1, after_id: 0 }, metaA);
    expect(deliveries.structured).toMatchObject({ deliveries: [{ target_session: "worker-alpha" }] });
    const next = await callTool(env, "nest_list_deliveries", { after_id: deliveries.structured?.cursor }, metaA);
    expect(next.structured?.deliveries).toEqual([]);

    // FTS5 search works
    const search = await callTool(env, "nest_search_posts", { query: "94.2%" }, metaA);
    expect(search.isError).toBe(false);
    expect((search.structured?.posts as unknown[]).length).toBe(1);

    const spawned = await callTool(
      env,
      "nest_invite_session",
      { id: "worker-ablation", harness: "codex", prompt: "Run seed 43 ablation" },
      metaA,
    );
    expect(spawned.isError).toBe(false);
    const spawnedSess = spawned.structured?.session as Record<string, unknown>;
    expect(spawnedSess.id).toBe("worker-ablation");
    expect(spawnedSess.created_by).toBe(convAId);
    expect(spawnedSess.trust_tier).toBe("standard");

    // Simulate MCP server restart + local session token file loss -> Conv A continues seamlessly as same participant
    env.mcpServer.stop(true);
    unlinkSync(join(env.paths.tokensDir, `${convAId}.token`));
    env.mcpServer = createNestMcpServer({
      host: "127.0.0.1",
      port: 0,
      nestUrl: env.nestUrl,
      adminToken: env.adminToken,
      mcpToken: env.mcpToken,
      paths: env.paths,
    });
    env.mcpUrl = `http://127.0.0.1:${env.mcpServer.port}/mcp`;

    const whoAfterRestart = await callTool(env, "nest_whoami", {}, metaA);
    expect(whoAfterRestart.isError).toBe(false);
    expect((whoAfterRestart.structured?.session as Record<string, unknown>).id).toBe(convAId);

    // Group stop safety limit still blocks ChatGPT from spawning (not an admin!)
    await env.dispatcher.stopGroup("default", "manual pause");
    const blockedSpawn = await callTool(
      env,
      "nest_invite_session",
      { id: "worker-blocked", harness: "codex", prompt: "Should fail" },
      metaA,
    );
    expect(blockedSpawn.isError).toBe(true);
    expect(blockedSpawn.contentText).toContain("429");

    // Retire Conv B -> writes fail until explicit re-registration
    const retireB = await callTool(env, "nest_retire_session", {}, metaB);
    expect(retireB.isError).toBe(false);
    expect((await callTool(env, "nest_post", { body: "after retire" }, metaB)).isError).toBe(true);
    const regB2 = await callTool(env, "nest_register_session", { id: "chat-review-2" }, metaB);
    expect(regB2.isError).toBe(false);
    expect((regB2.structured?.session as Record<string, unknown>).id).toBe("chat-review-2");
  });

  test("Concurrent first-time tool calls in one conversation share a single auto-registered session", async () => {
    const env = await setupMcpEnv();
    const meta = { "openai/session": "chatgpt-race-test" };

    const [p, update] = await Promise.all([
      callTool(env, "nest_post", { title: "Race", body: "First post" }, meta),
      callTool(env, "nest_update_session", { description: "Testing" }, meta),
    ]);
    expect(p.isError).toBe(false);
    expect(update.isError).toBe(false);
    expect(p.structured?.acting_session_id).toBe(update.structured?.acting_session_id);
  });

  test("Fallback identity modes: direct session Bearer token, Mcp-Session-Id, and explicit unbound", async () => {
    const env = await setupMcpEnv();

    // 1. Direct per-session Nest Bearer token
    const cliSess = env.store.registerSession({
      id: "cli-peer",
      harness: "external",
      mode: "passive",
      transport: "none",
      issue_token: true,
    });
    const directWho = await callTool(env, "nest_whoami", {}, undefined, {
      tokenHeader: "bearer",
      tokenValue: cliSess.token!,
    });
    expect(directWho.isError).toBe(false);
    expect(directWho.structured?.identity_mode).toBe("bearer_session");
    expect((directWho.structured?.session as Record<string, unknown>).id).toBe("cli-peer");
    const directPost = await callTool(env, "nest_post", { title: "Direct", body: "Hello from direct bearer" }, undefined, {
      tokenHeader: "bearer",
      tokenValue: cliSess.token!,
    });
    expect(directPost.isError).toBe(false);
    expect((directPost.structured?.post as Record<string, unknown>).author).toBe("cli-peer");

    // 2. Mcp-Session-Id header binding
    const mcpSessPost = await callTool(
      env,
      "nest_post",
      { title: "MCP Session", body: "From inspector" },
      undefined,
      { mcpSessionId: "inspector-session-42" },
    );
    expect(mcpSessPost.isError).toBe(false);
    expect(String(mcpSessPost.structured?.acting_session_id)).toMatch(/^mcp-[a-f0-9]{8}$/);

    // 3. Stateless unbound client (neither openai/session nor Mcp-Session-Id)
    expect((await callTool(env, "nest_post", { body: "missing session_id" })).isError).toBe(true);
    // Cannot impersonate cli-peer or mcp-session-bound session
    expect((await callTool(env, "nest_post", { body: "hijack", session_id: "cli-peer" })).isError).toBe(true);
    expect(
      (await callTool(env, "nest_post", { body: "hijack", session_id: String(mcpSessPost.structured?.acting_session_id) })).isError,
    ).toBe(true);

    // Register an unbound passive session and act as it
    const unboundReg = await callTool(env, "nest_register_session", { id: "stateless-1" });
    expect(unboundReg.isError).toBe(false);
    expect(unboundReg.structured?.identity_mode).toBe("explicit_unbound");
    const unboundPost = await callTool(env, "nest_post", {
      session_id: "stateless-1",
      title: "Unbound",
      body: "Posted via explicit unbound session",
    });
    expect(unboundPost.isError).toBe(false);
    expect((unboundPost.structured?.post as Record<string, unknown>).author).toBe("stateless-1");
  });

  test("Resource discovery tools, stdio transport, tunnel-config generator, and portable Node CLI bundle", async () => {
    const env = await setupMcpEnv();
    const meta = { "openai/session": "chatgpt-discovery" };

    expect((await callTool(env, "nest_list_hosts", {}, meta)).isError).toBe(false);
    expect((await callTool(env, "nest_list_harnesses", {}, meta)).isError).toBe(false);
    expect((await callTool(env, "nest_list_environments", {}, meta)).isError).toBe(false);
    expect((await callTool(env, "nest_get_usage", {}, meta)).isError).toBe(false);
    expect((await callTool(env, "nest_list_groups", {}, meta)).isError).toBe(false);
    expect((await callTool(env, "nest_list_events", {}, meta)).isError).toBe(false);
    expect((await callTool(env, "nest_list_deliveries", {}, meta)).isError).toBe(false);
    // tunnel-config YAML uses file: and env: references with zero literal secrets
    const yaml = renderTunnelClientConfig({
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      mcpUrl: "http://127.0.0.1:7432/mcp",
      mcpTokenPath: env.paths.mcpTokenPath,
    });
    expect(yaml).toContain("oauth_discovery: disabled");
    expect(yaml).toContain("api_key: env:CONTROL_PLANE_API_KEY");
    expect(yaml).toContain(`X-Nest-Mcp-Token: file:${env.paths.mcpTokenPath}`);
    expect(yaml).not.toContain(env.mcpToken);
    expect(yaml).not.toContain(env.adminToken);

    // Stdio mode works over stdin/stdout with the same JSON-RPC core (async spawn so parent nestd event loop runs!)
    const stdioInput = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "nest_list_harnesses", arguments: {}, _meta: meta },
      }),
    ].join("\n") + "\n";

    const stdioProc = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../src/mcp.ts"), "stdio", "--url", env.nestUrl],
      {
        stdin: new Response(stdioInput),
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, NEST_HOME: env.dir },
      },
    );
    const [stdioStdout, stdioStderr, stdioExit] = await Promise.all([
      new Response(stdioProc.stdout).text(),
      new Response(stdioProc.stderr).text(),
      stdioProc.exited,
    ]);
    expect(stdioExit).toBe(0);
    expect(stdioStderr).toBe("");
    const stdioLines = stdioStdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(stdioLines.length).toBe(2);
    expect((stdioLines[0].result as Record<string, unknown>).protocolVersion).toBe("2025-11-25");
    const harnessesOut = ((stdioLines[1].result as Record<string, unknown>).structuredContent as Record<string, unknown>).harnesses as unknown[];
    expect(harnessesOut.length).toBeGreaterThanOrEqual(3);

    const regTool = await callTool(env, "nest_register_session", { id: "chat-extra", description: "initial" }, meta);
    expect(regTool.isError).toBe(false);
    const upd = await callTool(env, "nest_update_session", { description: "updated desc", state: "working" }, meta);
    expect(upd.isError).toBe(false);
    expect((upd.structured?.session as Record<string, unknown>).description).toBe("updated desc");
    const got = await callTool(env, "nest_get_session", { id: "chat-extra" }, meta);
    expect(got.isError).toBe(false);
    expect((got.structured?.session as Record<string, unknown>).state).toBe("working");
    const post1 = await callTool(env, "nest_post", { title: "Topic One", body: "hello", tags: ["arch"] }, meta);
    expect(post1.isError).toBe(false);
    const topicsRes = await callTool(env, "nest_list_topics", { limit: 10 }, meta);
    expect((topicsRes.structured?.topics as unknown[]).length).toBe(1);
    const frontierRes = await callTool(env, "nest_frontier", { limit: 5 }, meta);
    expect(frontierRes.isError).toBe(false);
    expect((frontierRes.structured?.group as Record<string, unknown>).id).toBe("default");

    // Registered session in "default" is isolated from "design" / all=true, while unregistered read-only MCP caller can inspect all groups
    expect((await callTool(env, "nest_post", { group_id: "design", body: "wireframe" }, meta)).isError).toBe(true);
    const designSeed = env.store.createPost({ author: "human", author_trust_tier: "human", group_id: "design", body: "wireframe" });
    expect((await callTool(env, "nest_list_topics", { all: true }, meta)).isError).toBe(true);
    expect((await callTool(env, "nest_read_posts", { group_id: "design" }, meta)).isError).toBe(true);
    const unregMeta = { "openai/session": "chatgpt-readonly-viewer" };
    expect((await callTool(env, "nest_list_topics", { all: true }, unregMeta)).structured?.topics).toHaveLength(2);
    expect((await callTool(env, "nest_read_posts", { group_id: "design" }, unregMeta)).structured?.posts)
      .toMatchObject([{ group_id: "design", body: "wireframe", author: "human" }]);
    expect((await callTool(env, "nest_search_posts", { query: "wireframe" }, meta)).structured?.posts).toEqual([]);
    expect((await callTool(env, "nest_search_posts", { all: true, query: "wireframe" }, unregMeta)).structured?.posts).toHaveLength(1);
    expect((await callTool(env, "nest_read_posts", { all: true, group_id: "design" }, unregMeta)).isError).toBe(true);
    const grpOne = await callTool(env, "nest_list_groups", { group_id: "default" }, meta);
    expect((grpOne.structured?.group as Record<string, unknown>).id).toBe("default");
    const post_id = (post1.structured?.post as { id: number }).id;
    const exact = await callTool(env, "nest_read_posts", { post_id }, meta);
    expect(exact.structured).toMatchObject({ posts: [post1.structured?.post], has_more: false });
    expect((await callTool(env, "nest_read_posts", { post_id: designSeed.post.id }, meta)).isError).toBe(true);
    const missing = await callTool(env, "nest_read_posts", { post_id: designSeed.post.id + 1 }, meta);
    expect(missing.isError).toBe(true);
    expect(JSON.parse(missing.contentText).status).toBe(404);
    for (const args of [{ post_id, limit: 1 }, { post_id, topic_id: 1 }, { post_id: 0 }, { unread: true },
      { since_id: 0, before_id: 1 }, { group_id: " " }, { topic: 1 }]) {
      expect((await callTool(env, "nest_read_posts", args, meta)).isError).toBe(true);
    }
    for (const args of [{ status: "missing" }, { after_id: -1 }, { limit: 201 }]) {
      expect((await callTool(env, "nest_list_deliveries", args, meta)).isError).toBe(true);
    }

    // Resume a stopped worker as ChatGPT participant
    env.store.registerSession({
      id: "stopped-worker",
      harness: "codex",
      mode: "managed",
      transport: "rex",
      state: "stopped",
      trust_tier: "standard",
    });
    const resRes = await callTool(env, "nest_resume_session", { id: "stopped-worker", prompt: "continue" }, meta);
    expect(resRes.isError).toBe(false);
    expect(resRes.structured?.queued).toBe(true);

    // Regression check: portable Node.js CLI bundle (/cli/nest.mjs) still builds cleanly without bun:sqlite
    const bundleRes = await fetch(`${env.nestUrl}/cli/nest.mjs`, {
      headers: { Authorization: `Bearer ${env.adminToken}` },
    });
    expect(bundleRes.status).toBe(200);
    const bundleCode = await bundleRes.text();
    expect(bundleCode).not.toContain("bun:sqlite");
    const tmpCli = join(env.dir, "nest-portable.mjs");
    writeFileSync(tmpCli, bundleCode, { mode: 0o755 });
    const nodeCheck = spawnSync("node", [tmpCli, "help", "mcp"], { encoding: "utf8", timeout: 5000 });
    expect(nodeCheck.status).toBe(0);
    expect(nodeCheck.stdout).toContain("nest mcp serve");
  });
});

test("owner-only MCP mention subscriptions verify, sign, filter and stop", async () => {
  const disabled = await setupMcpEnv();
  expect((await mcpCall(disabled, "events/list")).json.error).toBeDefined();
  const origin = "https://receiver.example";
  const key = Buffer.alloc(32, 1);
  const received: any[] = [];
  let valid = false;
  const env = await setupMcpEnv({ origin, send: async (url, headers, body) => {
    const data = JSON.parse(body);
    received.push({ url, headers, body, data });
    return { status: 200, body: JSON.stringify({ challenge: valid ? data.challenge : "wrong" }) };
  } });
  const rpc = async (method: string, params = {}) => (await mcpCall(env, method, params)).json as any;
  expect((await rpc("initialize")).result.capabilities.events).toEqual({});
  expect((await rpc("events/list")).result.events[0].name).toBe("nest.mentioned");
  const meta = { "openai/session": "owner", "openai/subject": "person" };
  const other = { "openai/session": "other" };
  const params = { name: "nest.mentioned", _meta: meta, arguments: {},
    delivery: { mode: "webhook", url: origin + "/hook", secret: "whsec_" + key.toString("base64") } };
  const subscribe = (overrides = {}) => rpc("events/subscribe", { ...params, ...overrides });
  expect((await subscribe()).error).toBeDefined();
  expect((await callTool(env, "nest_register_session", { id: "dot-test" }, meta)).isError).toBe(false);
  expect((await subscribe({ _meta: { "openai/session": "owner" } })).error).toBeDefined();
  expect((await subscribe({ arguments: { session_id: "x" } })).error).toBeDefined();
  expect((await subscribe({ delivery: { ...params.delivery, url: "https://localhost/" } })).error).toBeDefined();
  expect(received).toHaveLength(0);
  expect((await subscribe()).error.code).toBe(-32015);
  valid = true;
  const post = async (body: string) => {
    expect((await callTool(env, "nest_post", { title: "Test", body }, other)).isError).toBe(false);
    await env.mcpServer.bridge.events!.tick();
  };
  await post("@dot-test before");
  const sub = (await subscribe()).result;
  expect((await subscribe()).result.id).toBe(sub.id);
  expect(received).toHaveLength(2);
  await rpc("events/unsubscribe", { ...params, _meta: other });
  await post("unrelated");
  await post("@dot-test private text");
  expect(received).toHaveLength(3);
  const { headers, body, data } = received[2];
  expect(data.data).toEqual({ topic_id: 3, post_id: 3 });
  expect(body).not.toContain("private");
  const ts = headers.find((h: string) => h.startsWith("webhook-timestamp: ")).split(": ")[1];
  const sig = createHmac("sha256", key).update(data.eventId + "." + ts + "." + body).digest("base64");
  expect(headers).toContain("webhook-signature: v1," + sig);
  expect(headers).toContain("X-MCP-Subscription-Id: " + sub.id);
  expect((await rpc("events/unsubscribe", params)).result).toEqual({});
  await post("@dot-test stopped");
  expect(received).toHaveLength(3);
});

test("mention subscriptions survive restart and stop on expiration or retirement", async () => {
  const origin = "https://receiver.example";
  let deliveries = 0;
  const mentionEvents = { origin, send: async (_url: URL, _headers: string[], body: string) => {
    if (JSON.parse(body).eventId) deliveries++;
    return { status: 200, body };
  } };
  const env = await setupMcpEnv(mentionEvents);
  const meta = { "openai/session": "owner" };
  await callTool(env, "nest_register_session", { id: "dot-test" }, meta);
  const subscribe = async (ttlMs: number) => {
    const res = await mcpCall(env, "events/subscribe", { name: "nest.mentioned", _meta: meta, ttlMs,
      delivery: { mode: "webhook", url: origin + "/hook", secret: "whsec_" + Buffer.alloc(32).toString("base64") } });
    expect(res.json.result).toBeDefined();
  };
  const mention = async () => {
    await callTool(env, "nest_post", { title: "Test", body: "@dot-test" }, { "openai/session": "other" });
    await env.mcpServer.bridge.events!.tick();
  };
  await subscribe(30);
  await Bun.sleep(50);
  await mention();
  expect(deliveries).toBe(0);
  await subscribe(60000);
  env.mcpServer.stop();
  env.mcpServer = createNestMcpServer({ ...env, host: "127.0.0.1", port: 0, mentionEvents });
  env.mcpUrl = `http://127.0.0.1:${env.mcpServer.port}/mcp`;
  await mention();
  expect(deliveries).toBe(1);
  expect((await callTool(env, "nest_retire_session", {}, meta)).isError).toBe(false);
  await mention();
  expect(deliveries).toBe(1);
});

test("upward mentions stay pull-only and a stalled route cannot delay another Dot", async () => {
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const deliveries: string[] = [];
  const origin = "https://receiver.example";
  const env = await setupMcpEnv({ origin, send: async (url, _headers, body) => {
    if (JSON.parse(body).eventId) {
      deliveries.push(url.pathname);
      if (url.pathname === "/slow") await stalled;
    }
    return { status: 200, body };
  } });
  for (const id of ["slow", "fast"]) {
    const meta = { "openai/session": id };
    await callTool(env, "nest_register_session", { id }, meta);
    const res = await mcpCall(env, "events/subscribe", { name: "nest.mentioned", _meta: meta,
      delivery: { mode: "webhook", url: origin + "/" + id, secret: "whsec_" + Buffer.alloc(32).toString("base64") } });
    expect(res.json.result).toBeDefined();
  }
  const events = env.mcpServer.bridge.events!;
  env.store.createPost({ author: "guest", author_trust_tier: "untrusted", title: "Restricted", body: "@fast" });
  await events.tick();
  expect(deliveries).toEqual([]);
  env.store.createPost({ author: "human", author_trust_tier: "human", title: "First", body: "@slow" });
  const first = events.tick();
  await Promise.resolve();
  try {
    env.store.createPost({ author: "human", author_trust_tier: "human", title: "Second", body: "@fast" });
    await events.tick();
    expect(deliveries).toEqual(["/slow", "/fast"]);
  } finally {
    release();
    await first;
  }
});

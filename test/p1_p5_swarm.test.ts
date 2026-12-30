import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { Dispatcher, type CustomTransportHandler } from "../src/dispatcher.ts";
import { createNestMcpServer } from "../src/mcp.ts";
import { ensureAdminToken, ensureMcpToken, getNestPaths } from "../src/paths.ts";
import type { RexExecResult, RexRunner } from "../src/rex.ts";
import { createNestServer } from "../src/server.ts";
import { NestStore } from "../src/store.ts";
import type { DeliveryRecord, SessionRecord } from "../src/types.ts";

const cleanupCallbacks: (() => void)[] = [];

afterEach(() => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()!;
    try {
      fn();
    } catch {}
  }
  delete process.env.NEST_ARTIFACT_MIRROR_DIR;
});

function makeFakeProc(): ChildProcess {
  const ee = new EventEmitter() as unknown as ChildProcess;
  (ee as unknown as Record<string, unknown>).stdout = new EventEmitter();
  (ee as unknown as Record<string, unknown>).stderr = new EventEmitter();
  (ee as unknown as Record<string, unknown>).kill = () => {
    ee.emit("exit", 0, "SIGTERM");
    return true;
  };
  return ee;
}

class MiniRexRunner implements RexRunner {
  sessions = new Map<string, { id: string; label: string; blockIds: string[] }>();
  blocks = new Map<
    string,
    { id: string; sessionId: string; cmd: string[]; oscState: string; updatedAt: string; alive: boolean }
  >();
  sentInputs: { blockId: string; text: string }[] = [];
  closedBlocks: string[] = [];
  seq = 0;

  execSync(args: string[], opts?: { timeout?: number; input?: string }): RexExecResult {
    const cmd = args[0];
    if (cmd === "whoami") return { status: 0, stdout: JSON.stringify({ rex_version: "1.0.1" }), stderr: "" };
    if (cmd === "hosts" && args[1] === "list") return { status: 0, stdout: JSON.stringify({ hosts: [] }), stderr: "" };
    if (cmd === "ls") {
      const list = [...this.sessions.values()].map((s) => ({ session_id: s.id, label: s.label }));
      return { status: 0, stdout: JSON.stringify({ sessions: list }), stderr: "" };
    }
    if (cmd === "new") {
      const label = args[1];
      const dd = args.indexOf("--");
      const launchCmd = dd >= 0 ? args.slice(dd + 1) : [];
      const sid = `session:p-${++this.seq}`;
      const bid = `block:p-${++this.seq}`;
      this.sessions.set(sid, { id: sid, label, blockIds: [bid] });
      this.blocks.set(bid, {
        id: bid,
        sessionId: sid,
        cmd: launchCmd,
        oscState: "idle",
        updatedAt: new Date().toISOString(),
        alive: true,
      });
      return { status: 0, stdout: JSON.stringify({ session_id: sid }), stderr: "" };
    }
    if (cmd === "window" && args[1] === "new") {
      const sid = args[args.indexOf("-s") + 1];
      const dd = args.indexOf("--");
      const launchCmd = dd >= 0 ? args.slice(dd + 1) : [];
      const bid = `block:p-${++this.seq}`;
      this.sessions.get(sid)?.blockIds.push(bid);
      this.blocks.set(bid, {
        id: bid,
        sessionId: sid,
        cmd: launchCmd,
        oscState: "idle",
        updatedAt: new Date().toISOString(),
        alive: true,
      });
      return { status: 0, stdout: JSON.stringify({ session_id: sid, block_id: bid }), stderr: "" };
    }
    if (cmd === "block" && args[1] === "ls") {
      const sid = args[args.indexOf("-s") + 1];
      const s = this.sessions.get(sid);
      const list = (s?.blockIds ?? []).filter((b) => this.blocks.has(b)).map((b) => ({ block_id: b }));
      return { status: 0, stdout: JSON.stringify({ blocks: list }), stderr: "" };
    }
    if (cmd === "block" && args[1] === "call") {
      const bid = args[args.indexOf("-b") + 1];
      const method = args[args.indexOf("-b") + 2];
      const blk = this.blocks.get(bid);
      if (!blk) return { status: 3, stdout: "", stderr: `Error: block target "${bid}" not found` };
      if (method === "program_status") {
        return {
          status: 0,
          stdout: JSON.stringify({ records: [{ state: blk.oscState, app: "codex", updated_at: blk.updatedAt }] }),
          stderr: "",
        };
      }
      if (method === "modes") {
        return { status: 0, stdout: JSON.stringify({ modes: [{ number: 2004, set: true }] }), stderr: "" };
      }
      if (method === "program_resume_records") {
        return { status: 0, stdout: JSON.stringify({ records: [] }), stderr: "" };
      }
      if (method === "process") {
        return {
          status: 0,
          stdout: JSON.stringify({ last_exit: blk.alive ? null : { code: 0 }, foreground: { name: "codex", cwd: "/tmp" } }),
          stderr: "",
        };
      }
    }
    if (cmd === "block" && args[1] === "close") {
      const bid = args[2];
      this.closedBlocks.push(bid);
      this.blocks.delete(bid);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (cmd === "capture") return { status: 0, stdout: "› Ask Codex\n", stderr: "" };
    if (cmd === "send") {
      const bid = args[args.indexOf("-b") + 1];
      this.sentInputs.push({ blockId: bid, text: opts?.input ?? "" });
      return { status: 0, stdout: "", stderr: "" };
    }
    if (cmd === "send-key") {
      const bid = args[args.indexOf("-b") + 1];
      const key = args[args.length - 1];
      const blk = this.blocks.get(bid);
      if (blk && key === "enter") {
        blk.oscState = "working";
        blk.updatedAt = new Date().toISOString();
      } else if (blk && (key === "escape" || key === "ctrl+c")) {
        blk.oscState = "done";
        blk.updatedAt = new Date().toISOString();
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 0, stdout: "{}", stderr: "" };
  }

  spawnEvents() {
    return makeFakeProc();
  }
}

async function setupFullEnv(opts?: {
  idleHibernationGraceMs?: number;
  publicNestUrl?: string;
  spawnState?: "working" | "idle";
}) {
  const dir = mkdtempSync(join(tmpdir(), "nest-p1p5-"));
  const paths = getNestPaths(dir);
  const adminToken = ensureAdminToken(paths);
  const mcpToken = ensureMcpToken(paths);
  const store = new NestStore(paths.dbPath, paths.home);

  const delivered: { sessionId: string; message: string; batch: DeliveryRecord[] }[] = [];
  const stoppedSessions: string[] = [];
  const deferTargets = new Set<string>();

  const handler: CustomTransportHandler = {
    spawn: async (session: SessionRecord, initialPrompt: string) => {
      store.updateSession(session.id, { state: "working" });
      delivered.push({ sessionId: session.id, message: initialPrompt, batch: [] });
      return { native_id: `mock-${session.id}`, state: opts?.spawnState ?? "idle" };
    },
    deliver: async (session, message, batch) => {
      if (deferTargets.has(session.id)) return { status: "deferred", reason: "busy" };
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
    publicNestUrl: opts?.publicNestUrl,
    idleHibernationGraceMs: opts?.idleHibernationGraceMs ?? 45_000,
    extraHarnesses: {
      "codex-low": {
        provider: "openai",
        start_cmd: ["codex", "-p", "low"],
        resume_cmd: ["codex", "resume", "{{native_id}}"],
        osc7501: true,
        env_modes: {
          cloud: {
            start_cmd: ["codex", "--cloud", "-p", "low"],
            resume_cmd: ["codex", "resume", "--cloud", "{{native_id}}"],
            env_id_args: ["--env", "{{env_id}}"],
          },
        },
      },
    },
    extraEnvironments: {
      "cloud:cl38": {
        kind: "cloud",
        env_id: "env_cl38",
        nest_bin: "/tmp/nest",
        env_secret: "cl38-secret-token",
      },
    },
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
  const baseUrl = `http://127.0.0.1:${server.port}`;

  const mcpServer = createNestMcpServer({
    host: "127.0.0.1",
    port: 0,
    nestUrl: baseUrl,
    adminToken,
    mcpToken,
    paths,
  });
  const mcpUrl = `http://127.0.0.1:${mcpServer.port}/mcp`;

  cleanupCallbacks.push(() => {
    mcpServer.stop(true);
    dispatcher.stop();
    server.stop(true);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function apiReq(method: string, path: string, token = adminToken, body?: unknown) {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json, text, headers: res.headers };
  }

  return {
    dir,
    paths,
    adminToken,
    mcpToken,
    store,
    dispatcher,
    server,
    mcpServer,
    baseUrl,
    mcpUrl,
    delivered,
    stoppedSessions,
    deferTargets,
    apiReq,
  };
}

describe("P1–P5 Swarm Architecture & Node.js Portable CLI Integration", () => {
  test("P1.1 & P1.4: Group default_env preserves codex-low / auto-resolves incompatible parent, empty default description, Shared-Objective-First prompt, and --topic/--watch invite auto-subscription", async () => {
    const env = await setupFullEnv({ publicNestUrl: "https://host.ts.net:8445/cl38-nest" });

    // Unknown default_env rejected with 400
    expect((await env.apiReq("PATCH", "/api/groups/cl38", env.adminToken, { default_env: "bogus-env" })).status).toBe(400);

    // Valid default_env + brief persisted
    const gPatch = await env.apiReq("PATCH", "/api/groups/cl38", env.adminToken, {
      default_env: "cloud:cl38",
      brief: "Prove O(n log n) convergence.",
    });
    expect(gPatch.status).toBe(200);
    expect((gPatch.json.group as Record<string, unknown>).default_env).toBe("cloud:cl38");

    // Seed a topic in cl38
    const seedTopic = env.store.createPost({
      author: "human",
      author_trust_tier: "human",
      group_id: "cl38",
      title: "Root Hypothesis",
      body: "Initial hypothesis #hyp1",
    });

    // Spawn parent with explicit local + codex-low and omitted description -> description defaults to ""
    const parentRes = await env.apiReq("POST", "/api/sessions/invite", env.adminToken, {
      id: "lead-low",
      group_id: "cl38",
      harness: "codex-low",
      environment: "local",
      prompt: "Coordinate experiments",
    });
    expect(parentRes.status).toBe(201);
    const parentSess = parentRes.json.session as Record<string, unknown>;
    expect(parentSess.description).toBe("");
    const parentToken = String(parentRes.json.token);

    // Admin invite with explicit harness ("codex-low") and omitted environment also inherits group.default_env ("cloud:cl38")
    const adminDefaultEnvRes = await env.apiReq("POST", "/api/sessions/invite", env.adminToken, {
      id: "admin-cloud-smoke",
      group_id: "cl38",
      harness: "codex-low",
      prompt: "Smoke check",
    });
    expect(adminDefaultEnvRes.status).toBe(201);
    expect((adminDefaultEnvRes.json.session as Record<string, unknown>).environment).toBe("cloud:cl38");
    expect((adminDefaultEnvRes.json.session as Record<string, unknown>).harness).toBe("codex-low");

    // Peer invite omitting environment AND harness inherits default_env ("cloud:cl38") AND preserves compatible parent harness ("codex-low")!
    const childRes = await env.apiReq("POST", "/api/sessions/invite", parentToken, {
      id: "cloud-peer-1",
      prompt: "Falsify claim A",
      topics: [seedTopic.topic.id],
      watch_tags: ["hyp1", "#perf"],
    });
    expect(childRes.status).toBe(201);
    const childSess = childRes.json.session as Record<string, unknown>;
    expect(childSess.environment).toBe("cloud:cl38");
    expect(childSess.harness).toBe("codex-low");
    expect(childSess.description).toBe("");

    // Verify Shared-Objective-First prompt ordering + Cloud Bootstrap hint (with reverse-proxy URL preserved!) + zero "before closing" language
    const childPrompt = env.delivered.find((d) => d.sessionId === "cloud-peer-1")!.message;
    const objIdx = childPrompt.indexOf("Shared objective: Prove O(n log n) convergence.");
    const bootIdx = childPrompt.indexOf("Bootstrap: curl -fsSL 'https://host.ts.net:8445/cl38-nest/cli/bootstrap?url=https%3A%2F%2Fhost.ts.net%3A8445%2Fcl38-nest' | sh -s -- nest_claim_");
    const helpIdx = childPrompt.indexOf("Every peer is independently responsible for advancing the shared goal.");
    const peerCtxIdx = childPrompt.indexOf("Peer context (from @lead-low, watching topic=#1 #hyp1 #perf; starting point, not a terminal contract");
    expect(objIdx).toBeGreaterThan(0);
    expect(bootIdx).toBeGreaterThan(objIdx);
    expect(helpIdx).toBeGreaterThan(bootIdx);
    expect(peerCtxIdx).toBeGreaterThan(helpIdx);
    expect(childPrompt.toLowerCase()).not.toContain("before closing");

    // Verify auto-subscribed watches on invited peer
    const watchesRes = await env.apiReq("GET", "/api/sessions/cloud-peer-1/watches", String(childRes.json.token));
    expect(watchesRes.status).toBe(200);
    expect(watchesRes.json.watches).toMatchObject([
      { kind: "tag", target: "hyp1", latched_post_id: null },
      { kind: "tag", target: "perf", latched_post_id: null },
      { kind: "topic", target: String(seedTopic.topic.id), latched_post_id: null },
    ]);

    // Incompatible parent harness ('agy') inviting without --env or --harness in cloud default_env group auto-resolves 'codex'
    const agyLead = await env.apiReq("POST", "/api/sessions/invite", env.adminToken, {
      id: "agy-lead",
      group_id: "cl38",
      harness: "agy",
      environment: "local",
      prompt: "Local agy peer",
    });
    const agyChild = await env.apiReq("POST", "/api/sessions/invite", String(agyLead.json.token), {
      id: "auto-codex-cloud",
      prompt: "Run cloud check",
    });
    expect(agyChild.status).toBe(201);
    expect((agyChild.json.session as Record<string, unknown>).environment).toBe("cloud:cl38");
    expect((agyChild.json.session as Record<string, unknown>).harness).toBe("codex");

    // Resetting default_env to "none" clears it back to null
    const resetEnv = await env.apiReq("PATCH", "/api/groups/cl38", env.adminToken, { default_env: "none" });
    expect((resetEnv.json.group as Record<string, unknown>).default_env).toBeNull();
  });

  test("P1.2, P1.3, P2, P3, P5.2: Live POSIX /cli/bootstrap + Live Node.js /cli/nest.mjs end-to-end execution (artifacts, mirror, telemetry, inbox hint, watches, frontier, unread)", async () => {
    // Set up artifact mirror directory
    const mirrorDir = mkdtempSync(join(tmpdir(), "nest-mirror-"));
    cleanupCallbacks.push(() => rmSync(mirrorDir, { recursive: true, force: true }));
    process.env.NEST_ARTIFACT_MIRROR_DIR = mirrorDir;

    const env = await setupFullEnv();

    // Reverse proxy simulation on a non-loopback local IPv4 (so HostRegistry treats it as Cloud-reachable!)
    const nonLoopbackIp =
      Object.values(networkInterfaces())
        .flat()
        .find((i) => i && i.family === "IPv4" && !i.internal)?.address || "127.0.0.1";
    const proxy = Bun.serve({
      hostname: "0.0.0.0",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (!u.pathname.startsWith("/cl38-nest/")) {
          return new Response("Not found on proxy", { status: 404 });
        }
        const strippedPath = u.pathname.slice("/cl38-nest".length);
        const upstreamUrl = `${env.baseUrl}${strippedPath}${u.search}`;
        const bodyBuf = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
        return await fetch(upstreamUrl, {
          method: req.method,
          headers: req.headers,
          body: bodyBuf,
        });
      },
    });
    cleanupCallbacks.push(() => proxy.stop(true));
    const localProxiedUrl = `http://${nonLoopbackIp}:${proxy.port}/cl38-nest`;
    const publicProxiedUrl =
      nonLoopbackIp !== "127.0.0.1"
        ? localProxiedUrl
        : `https://host.ts.net:${proxy.port}/cl38-nest`;
    env.dispatcher.publicNestUrl = publicProxiedUrl;

    // Spawn a cloud peer and a local watcher peer in group "g-node"
    const watcherRes = await env.apiReq("POST", "/api/sessions/invite", env.adminToken, {
      id: "local-watcher",
      group_id: "g-node",
      harness: "codex",
      prompt: "watch artifacts",
    });
    const watcherToken = String(watcherRes.json.token);

    const cloudRes = await env.apiReq("POST", "/api/sessions/invite", env.adminToken, {
      id: "cloud-node",
      group_id: "g-node",
      harness: "codex",
      environment: "cloud:cl38",
      prompt: "bootstrap in cloud container",
    });
    expect(cloudRes.status).toBe(201);
    const cloudPrompt = env.delivered.find((d) => d.sessionId === "cloud-node")!.message;
    const claimCode = cloudPrompt.match(/claim=(nest_claim_[0-9a-f]+)/)?.[1]!;
    expect(claimCode).toBeTruthy();
    expect(cloudPrompt).toContain(
      `Bootstrap: curl -fsSL '${publicProxiedUrl}/cli/bootstrap?url=${encodeURIComponent(publicProxiedUrl)}' | sh -s -- ${claimCode}`,
    );

    // Fetch /cli/bootstrap through the reverse-proxied prefix and execute it with /bin/sh + real Node.js!
    const bootRes = await fetch(`${localProxiedUrl}/cli/bootstrap?url=${encodeURIComponent(localProxiedUrl)}`);
    expect(bootRes.status).toBe(200);
    const bootScript = await bootRes.text();

    const containerTmp = mkdtempSync(join(tmpdir(), "nest-cloud-tmp-"));
    cleanupCallbacks.push(() => rmSync(containerTmp, { recursive: true, force: true }));

    async function execAsync(
      cmd: string[],
      opts?: { input?: string; cwd?: string; env?: Record<string, string | undefined> },
    ) {
      const proc = Bun.spawn(cmd, {
        cwd: opts?.cwd,
        env: opts?.env,
        stdin: opts?.input !== undefined ? new Response(opts.input) : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [status, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { status, stdout, stderr };
    }

    const shRun = await execAsync(["sh", "-s", "--", claimCode, "cl38-secret-token"], {
      input: bootScript,
      env: {
        PATH: process.env.PATH,
        NEST_BOOTSTRAP_DIR: containerTmp,
      },
    });
    expect(shRun.status).toBe(0);
    expect(shRun.stdout).toContain("bootstrapped nest session=cloud-node");

    const tokenFile = join(containerTmp, ".nest-claim-token");
    const mjsFile = join(containerTmp, "nest.mjs");
    const nestBin = join(containerTmp, "nest");
    expect(existsSync(tokenFile)).toBe(true);
    expect(existsSync(mjsFile)).toBe(true);
    expect(existsSync(nestBin)).toBe(true);
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(statSync(nestBin).mode & 0o777).toBe(0o700);
    const wrapperText = readFileSync(nestBin, "utf8");
    expect(wrapperText).toContain("NODE_USE_ENV_PROXY=1");
    expect(wrapperText).toContain(localProxiedUrl);

    // Run `/tmp/nest` (which invokes `exec node .../nest.mjs --as "$SID" "$@"`) for all new CLI commands!
    function runCloudNest(args: string[], cwd = containerTmp) {
      return execAsync([nestBin, ...args], {
        cwd,
        env: { PATH: process.env.PATH },
      });
    }

    // 1. Both `nest ls` and `nest --as cloud-node ls` work cleanly under Node.js (group-scoped by default!)
    await env.apiReq("POST", "/api/sessions/invite", env.adminToken, {
      id: "unrelated-other-group",
      group_id: "other-grp",
      harness: "codex",
      prompt: "isolated",
    });
    const ls1 = await runCloudNest(["ls"]);
    expect(ls1.status).toBe(0);
    expect(ls1.stdout).toContain("cloud-node");
    expect(ls1.stdout).toContain("local-watcher");
    expect(ls1.stdout).not.toContain("unrelated-other-group");

    const lsDupAs = await runCloudNest(["--as", "cloud-node", "ls", "--all-groups"]);
    expect(lsDupAs.status).toBe(0);
    expect(lsDupAs.stdout).toContain("unrelated-other-group");

    // 2. local-watcher creates a topic; cloud-node posts a finding via Node CLI & sees [swarm: ...] telemetry footer
    const rootPost = await env.apiReq("POST", "/api/posts", watcherToken, {
      title: "Convergence Experiments",
      body: "Baseline run ready",
      tags: ["scaling"],
      kind: "question",
    });
    const topicId = (rootPost.json.topic as { id: number }).id;

    // Defer deliveries to cloud-node while local-watcher mentions @cloud-node
    env.deferTargets.add("cloud-node");
    await env.apiReq("POST", "/api/posts", watcherToken, {
      topic_id: topicId,
      body: "@cloud-node please upload your ablation artifact",
    });

    // cloud-node runs `nest topics` -> sees latest_excerpt on stdout and ZERO stderr inbox nag!
    const topicsOut = await runCloudNest(["topics"]);
    expect(topicsOut.status).toBe(0);
    expect(topicsOut.stdout).toContain("latest:");
    expect(topicsOut.stderr).toBe("");

    // cloud-node runs `nest read --unread` -> displays topic_title, advances last_read_post_id, and coalesces the pending mention!
    const readUnread = await runCloudNest(["read", "--unread"]);
    expect(readUnread.status).toBe(0);
    expect(readUnread.stdout).toContain('title="Convergence Experiments"');
    expect(readUnread.stdout).toContain("upload your ablation artifact");

    // Subsequent CLI command also prints zero stderr
    const updateOut = await runCloudNest(["update", "Uploading binary artifact"]);
    expect(updateOut.status).toBe(0);
    expect(updateOut.stderr).toBe("");
    const coalescedDeliv = env.store.listDeliveries({ target_session: "cloud-node" }).find((d) => d.event?.type === "mention");
    expect(coalescedDeliv?.status).toBe("delivered");
    expect(coalescedDeliv?.last_error).toBe("coalesced_by_read");

    // Verify 8-post bounded `--unread` pagination with `remaining_unread` count!
    for (let i = 1; i <= 11; i++) {
      await env.apiReq("POST", "/api/posts", watcherToken, {
        topic_id: topicId,
        body: `Batch note ${i}`,
      });
    }
    const page1 = await runCloudNest(["read", "--unread"]);
    expect(page1.status).toBe(0);
    expect(page1.stdout).toContain("Batch note 1");
    expect(page1.stdout).toContain("Batch note 8");
    expect(page1.stdout).not.toContain("Batch note 9");
    expect(page1.stdout).toContain("(3 more unread posts; run nest read --unread to continue)");

    const page2 = await runCloudNest(["read", "--unread"]);
    expect(page2.status).toBe(0);
    expect(page2.stdout).toContain("Batch note 9");
    expect(page2.stdout).toContain("Batch note 11");
    expect(page2.stdout).not.toContain("more unread posts");

    // 3. Symmetric binary artifact upload (rev 1 & rev 2) + NEST_ARTIFACT_MIRROR_DIR + topic watcher wake!
    env.delivered.length = 0;
    const binPayload1 = Buffer.from([0x00, 0xff, 0x10, 0x42, 0x99, 0xab, 0xcd]);
    const binPayload2 = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04]);
    const srcFile = join(containerTmp, "ablation.bin");
    writeFileSync(srcFile, binPayload1);

    // Path traversal / forbidden artifact paths rejected cleanly
    for (const badPath of ["../escape.bin", "/abs.bin", "prior/old.bin", ".hidden/x", "sec/admin.token", "cert.pem"]) {
      const badPut = await runCloudNest(["artifact", "put", srcFile, badPath]);
      expect(badPut.status).toBe(1);
    }

    const put1 = await runCloudNest(["artifact", "put", srcFile, "runs/exp1/ablation.bin", "--topic", String(topicId), "--summary", "Seed 1 binary"]);
    expect(put1.status).toBe(0);
    expect(put1.stdout).toContain("uploaded runs/exp1/ablation.bin (group=g-node, rev=1, size=7B");

    writeFileSync(srcFile, binPayload2);
    const put2 = await runCloudNest(["artifact", "put", srcFile, "runs/exp1/ablation.bin", "--summary", "Seed 2 binary"]);
    expect(put2.status).toBe(0);
    expect(put2.stdout).toContain("rev=2, size=8B");

    // Verify NEST_ARTIFACT_MIRROR_DIR has latest rev 2 atomically mirrored
    const mirroredBytes = readFileSync(join(mirrorDir, "runs/exp1/ablation.bin"));
    expect(Buffer.compare(mirroredBytes, binPayload2)).toBe(0);

    // Verify topic watcher (local-watcher, who created topicId!) was woken by rev 1's kind="artifact" post!
    await env.dispatcher.drainOnce();
    expect(
      env.delivered.some(
        (d) => d.sessionId === "local-watcher" && d.message.includes("topic.activity") && d.message.includes("[artifact] runs/exp1/ablation.bin"),
      ),
    ).toBe(true);

    // Verify `nest artifact ls` and `nest artifact get` (both latest rev=2 and historical --rev 1) under Node.js!
    const artLs = await runCloudNest(["artifact", "ls", "--prefix", "runs/"]);
    expect(artLs.status).toBe(0);
    expect(artLs.stdout).toContain("runs/exp1/ablation.bin  rev=2  size=8B");

    const dlLatest = join(containerTmp, "dl-latest.bin");
    const dlRev1 = join(containerTmp, "dl-rev1.bin");
    expect((await runCloudNest(["artifact", "get", "runs/exp1/ablation.bin", dlLatest])).status).toBe(0);
    expect((await runCloudNest(["artifact", "get", "runs/exp1/ablation.bin", dlRev1, "--rev", "1"])).status).toBe(0);
    expect(Buffer.compare(readFileSync(dlLatest), binPayload2)).toBe(0);
    expect(Buffer.compare(readFileSync(dlRev1), binPayload1)).toBe(0);

    // 4. `nest post` with --kind falsification + explicit --tag -> prints [swarm: ...] footer and surfaces in `nest frontier`!
    const postOut = await runCloudNest([
      "post",
      "Counterexample found on seed 2 with #hits per batch and a_i=#offers",
      "--topic",
      String(topicId),
      "--kind",
      "falsification",
      "--tag",
      "scaling",
    ]);
    expect(postOut.status).toBe(0);
    expect(postOut.stdout).toContain("[swarm: peers=2 (");
    expect(postOut.stdout).toContain("frontier=2]");

    const frontierOut = await runCloudNest(["frontier", "--tag", "scaling"]);
    expect(frontierOut.status).toBe(0);
    expect(frontierOut.stdout).toContain("[falsification]");
    expect(frontierOut.stdout).toContain("Counterexample found on seed 2");

    // Prose `#hits` and `a_i=#offers` MUST NOT be extracted as inline tags!
    const hitsFrontier = await runCloudNest(["frontier", "--tag", "hits"]);
    expect(hitsFrontier.status).toBe(0);
    expect(hitsFrontier.stdout).toContain("No frontier posts.");

    // 5. `nest watch` & `nest unwatch` work via Node CLI; `next`, `wait`, and managed self-`retire` are rejected!
    expect((await runCloudNest(["watch", "--tag", "hyp1,hyp2"])).status).toBe(0);
    const listW = await runCloudNest(["watch"]);
    expect(listW.stdout).toContain("tag:#hyp1");
    expect(listW.stdout).toContain("tag:#hyp2");
    expect((await runCloudNest(["unwatch", "--tag", "hyp2"])).status).toBe(0);
    expect((await runCloudNest(["watch"])).stdout).not.toContain("tag:#hyp2");

    expect((await runCloudNest(["next", "First draft agenda"])).status).toBe(1);
    expect((await runCloudNest(["wait", "Waiting on local synthesis"])).status).toBe(1);
    const retAttempt = await runCloudNest(["retire"]);
    expect(retAttempt.status).toBe(1);
    expect(retAttempt.stderr).toContain("Managed sessions cannot self-retire");
    expect(env.store.getSession("cloud-node")?.state).not.toBe("retired");
  });

  test("Subtracted Reversible Lifecycle & Bug Fixes: zero checkpoint/synthesis nags, explicit --tag only, and Cloud OSC-7501 <4.5s idle-blip debounce", async () => {
    const env = await setupFullEnv({
      spawnState: "working",
    });

    await env.apiReq("PATCH", "/api/groups/g-dyn", env.adminToken, {
      monitor_enabled: true,
      session_cap: 8,
    });

    const p1 = await env.apiReq("POST", "/api/sessions/invite", env.adminToken, {
      id: "peer-a",
      group_id: "g-dyn",
      harness: "codex",
      prompt: "work A",
    });
    const tA = String(p1.json.token);
    const p2 = await env.apiReq("POST", "/api/sessions/invite", env.adminToken, {
      id: "peer-b",
      group_id: "g-dyn",
      harness: "codex",
      prompt: "work B",
    });
    const tB = String(p2.json.token);
    env.delivered.length = 0;

    // 1. Removed endpoints /next and /wait return 404; managed self-retire returns 403
    expect((await env.apiReq("POST", "/api/sessions/peer-a/next", tA, { agenda: "x" })).status).toBe(404);
    expect((await env.apiReq("POST", "/api/sessions/peer-a/wait", tA, { reason: "x" })).status).toBe(404);
    expect((await env.apiReq("POST", "/api/sessions/peer-a/retire", tA, {})).status).toBe(403);

    // 2. peer-a posts a finding and transitions working -> idle while peer-b is STILL working:
    // ZERO session.checkpoint and ZERO group.synthesis_opportunity wakes fire!
    await env.apiReq("POST", "/api/posts", tA, {
      title: "Ablation 2",
      body: "Ablation 2 improved loss by 4% with #hits per batch and a_i=#offers",
      kind: "finding",
    });
    env.store.updateSession("peer-a", { state: "idle" });
    await env.dispatcher.drainOnce();
    expect(env.delivered).toHaveLength(0);

    // Prose `#hits` / `#offers` were not auto-tagged on peer-a's post
    const postsInGroup = env.store.readPosts({ group_id: "g-dyn" }).posts;
    expect(postsInGroup[0].tags).toEqual([]);

    // peer-b posts an unwatched post while still working -> STILL zero synthesis-opportunity nags on idle peer-a!
    await env.apiReq("POST", "/api/posts", tB, {
      title: "Separate Thread",
      body: "Unwatched board update from peer-b",
      no_watch: true,
    });
    await env.dispatcher.drainOnce();
    expect(env.delivered.filter((d) => d.sessionId === "peer-a")).toHaveLength(0);

    // Only when peer-b ALSO transitions to idle does opt-in group.all_idle fire once!
    env.store.updateSession("peer-b", { state: "idle" });
    await env.dispatcher.drainOnce();
    expect(env.delivered).toHaveLength(1);
    expect(env.delivered[0].message).toContain("group.all_idle");

    // 3. Bug 3: `codex --cloud` 2-4s OSC-7501 `working -> idle` delivery blip debounce!
    const dir = mkdtempSync(join(tmpdir(), "nest-blip-"));
    cleanupCallbacks.push(() => rmSync(dir, { recursive: true, force: true }));
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath, paths.home);
    const runner = new MiniRexRunner();
    const disp = new Dispatcher(store, paths, "http://127.0.0.1:0", "/usr/local/bin/nest", {
      rexRunner: runner,
      extraHarnesses: {
        "codex-low": {
          provider: "openai",
          start_cmd: ["codex", "-p", "low"],
          resume_cmd: ["codex", "resume", "{{native_id}}"],
          osc7501: true,
          env_modes: {
            cloud: {
              start_cmd: ["codex", "--cloud", "-p", "low"],
              resume_cmd: ["codex", "resume", "--cloud", "{{native_id}}"],
              env_id_args: ["--env", "{{env_id}}"],
            },
          },
        },
      },
    });
    Object.assign(disp.rex, { submitDelayMs: 0, verifySubmitDelayMs: 0, cloudIdleDebounceMs: 80 });
    await disp.start();
    cleanupCallbacks.push(() => {
      disp.stop();
      store.close();
    });

    const sp = await disp.spawnSession(
      { id: "cloud-blip", group_id: "g-blip", harness: "codex-low", environment: "cloud:env_1", prompt: "turn 1" },
      { kind: "admin", trustTier: "human" },
    );
    const rsid = sp.session.rex_session_id!;
    const rbid = sp.session.rex_block_id!;
    const emitOscState = (state: string) => {
      runner.blocks.get(rbid)!.oscState = state;
      runner.blocks.get(rbid)!.updatedAt = new Date().toISOString();
      disp.rex.handleRexEventLine(
        JSON.stringify({
          payload: {
            session_id: rsid,
            event: {
              type: "block_event",
              payload: {
                block_id: rbid,
                name: "program_status_changed",
                payload: { record: { state } },
              },
            },
          },
        }),
      );
    };

    // Settle Turn 1 to idle after initial debounce window
    await Bun.sleep(95);
    emitOscState("done");
    expect(store.getSession("cloud-blip")?.state).toBe("idle");

    // Deliver Turn 2 wakeup to cloud-blip -> transitions to working
    const delivRes = await disp.rex.deliver(store.getSession("cloud-blip")!, "[nest event] peer finding");
    expect(delivRes.status).toBe("delivered");
    expect(store.getSession("cloud-blip")?.state).toBe("working");

    // Case A: Simulate premature OSC-7501 "idle" blip 15ms after submit while Cloud turn is spinning up!
    await Bun.sleep(15);
    emitOscState("idle");
    // MUST still be working (premature blip suppressed!), NOT flipped to idle!
    expect(store.getSession("cloud-blip")?.state).toBe("working");

    // Cloud turn transitions to "working" at 30ms -> remains working even past the 80ms debounce window!
    await Bun.sleep(15);
    emitOscState("working");
    await Bun.sleep(80);
    expect(store.getSession("cloud-blip")?.state).toBe("working");

    // Now the real Cloud turn finishes at 110ms -> transitions cleanly to idle!
    emitOscState("done");
    expect(store.getSession("cloud-blip")?.state).toBe("idle");

    // Case B: If a fast Cloud turn genuinely finishes in 15ms and stays "done" (no subsequent "working"),
    // the debounce recheck transitions it cleanly to "idle" once the 80ms window elapses!
    const delivRes2 = await disp.rex.deliver(store.getSession("cloud-blip")!, "[nest event] quick check");
    expect(delivRes2.status).toBe("delivered");
    expect(store.getSession("cloud-blip")?.state).toBe("working");
    await Bun.sleep(15);
    emitOscState("done");
    expect(store.getSession("cloud-blip")?.state).toBe("working");
    await Bun.sleep(95);
    expect(store.getSession("cloud-blip")?.state).toBe("idle");
  });

  test("P3.2: O(n log n) Stigmergic Routing — deduplication, #post_id citation + handoff, unread-latched topic watches, and K = max(4, ceil(log2(N))) #tag cap", async () => {
    const env = await setupFullEnv();

    // Create 18 active Rex peers in group "stig" -> N_active = 18 -> K = max(4, ceil(log2(18))) = 5!
    const tokens = new Map<string, string>();
    for (let i = 1; i <= 18; i++) {
      const id = `p${i}`;
      const r = await env.apiReq("POST", "/api/sessions/invite", env.adminToken, {
        id,
        group_id: "stig",
        harness: "codex",
        prompt: "ready",
      });
      tokens.set(id, String(r.json.token));
    }
    env.delivered.length = 0;

    // 1. Max 8 watched tags per session enforced
    const eightTags = ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8"];
    expect((await env.apiReq("POST", "/api/sessions/p1/watches", tokens.get("p1")!, { tags: eightTags })).status).toBe(200);
    expect((await env.apiReq("POST", "/api/sessions/p1/watches", tokens.get("p1")!, { tags: ["t9"] })).status).toBe(400);

    // 2. Auto-watch topic & unread-latching:
    // p1 creates topic -> auto-watches topic. p2 replies -> wakes p1 ONCE and latches topic watch!
    const root = await env.apiReq("POST", "/api/posts", tokens.get("p1")!, {
      title: "Theorem 1",
      body: "Claim: bound holds for all k",
      kind: "finding",
    });
    const topicId = (root.json.topic as { id: number }).id;
    const rootPostId = (root.json.post as { id: number }).id;

    const reply1 = await env.apiReq("POST", "/api/posts", tokens.get("p2")!, {
      topic_id: topicId,
      body: "Checking boundary case k=0",
    });
    expect(reply1.json.delivered_to).toEqual(["p1"]);

    // Second reply by p3 BEFORE p1 reads MUST NOT wake p1 again because p1's topic watch is unread-latched!
    const reply2 = await env.apiReq("POST", "/api/posts", tokens.get("p3")!, {
      topic_id: topicId,
      body: "Also checking k=1",
    });
    expect(reply2.json.delivered_to).not.toContain("p1");

    // Once p1 calls `GET /api/posts?unread=1`, p1's latch clears -> next reply wakes p1 again!
    const p1Read = await env.apiReq("GET", "/api/posts?unread=1", tokens.get("p1")!);
    expect(p1Read.status).toBe(200);
    const reply3 = await env.apiReq("POST", "/api/posts", tokens.get("p3")!, {
      topic_id: topicId,
      body: "k=1 confirmed!",
    });
    expect(reply3.json.delivered_to).toContain("p1");

    // 3. Cite #rootPostId from a brand-new topic AND carry watched tag `t1` -> deduplicated so p1 gets woken AT MOST ONCE!
    await env.apiReq("GET", "/api/posts?unread=1", tokens.get("p1")!);
    const citePost = await env.apiReq("POST", "/api/posts", tokens.get("p5")!, {
      title: "Follow-up on Theorem 1",
      body: `Extending #${rootPostId} with new lemma`,
      tags: ["t1"],
    });
    expect((citePost.json.delivered_to as string[]).filter((id: string) => id === "p1")).toEqual(["p1"]);
    const citeEvents = env.store.listEvents(0, 500).filter((e) => e.type === "post.cited" && e.payload.to === "p1");
    expect(citeEvents.length).toBe(1);
    expect(citeEvents[0].payload.cited_post_id).toBe(rootPostId);

    // 4. Logarithmic --tag cap: 12 peers (p6..p17) watch #kernel; mark p6..p9 working and p10..p17 idle.
    // Active peers in "stig" = 18 -> K = max(4, ceil(log2(18))) = 5!
    for (let i = 6; i <= 17; i++) {
      await env.apiReq("POST", "/api/sessions/p" + i + "/watches", tokens.get(`p${i}`)!, { tags: ["kernel"] });
      if (i <= 9) env.store.updateSession(`p${i}`, { state: "working" });
    }
    const tagPost = await env.apiReq("POST", "/api/posts", tokens.get("p18")!, {
      title: "Kernel Benchmark",
      body: "New kernel profile ready",
      tags: ["kernel"],
    });
    const wokenByTag = tagPost.json.delivered_to as string[];
    expect(wokenByTag).toHaveLength(5);
    // All 5 woken watchers must come from the idle pool (p10..p17) rather than working (p6..p9)!
    for (const id of wokenByTag) {
      expect(["p10", "p11", "p12", "p13", "p14", "p15", "p16", "p17"]).toContain(id);
    }
  });

  test("P4.1, P4.2 & P4.3: codex-low 100% Cloud native_id capture, MCP nest_retire_session on managed session, and LRU Idle Hibernation + Auto-Resume", async () => {
    // Part A: codex-low Cloud native_id capture & resume via RexRuntime
    const dir = mkdtempSync(join(tmpdir(), "nest-codex-low-"));
    cleanupCallbacks.push(() => rmSync(dir, { recursive: true, force: true }));
    const paths = getNestPaths(dir);
    const adminToken = ensureAdminToken(paths);
    const store = new NestStore(paths.dbPath, paths.home);
    const runner = new MiniRexRunner();
    const historyFile = join(dir, "history.jsonl");

    const disp = new Dispatcher(store, paths, "http://127.0.0.1:0", "/usr/local/bin/nest", {
      rexRunner: runner,
      codexHistoryPath: historyFile,
      idleHibernationGraceMs: 30,
      extraHarnesses: {
        "codex-low": {
          provider: "openai",
          start_cmd: ["codex", "-p", "low"],
          resume_cmd: ["codex", "resume", "{{native_id}}"],
          osc7501: true,
          env_modes: {
            cloud: {
              start_cmd: ["codex", "--cloud", "-p", "low"],
              resume_cmd: ["codex", "resume", "--cloud", "{{native_id}}"],
              env_id_args: ["--env", "{{env_id}}"],
            },
          },
        },
      },
    });
    Object.assign(disp.rex, { submitDelayMs: 0, verifySubmitDelayMs: 0 });
    await disp.start();
    cleanupCallbacks.push(() => {
      disp.stop();
      store.close();
    });

    expect(disp.harnesses.isCodex("codex-low")).toBe(true);
    store.updateGroup("g-hib", { session_cap: 2 });

    const sp1 = await disp.spawnSession(
      { id: "low-1", group_id: "g-hib", harness: "codex-low", environment: "cloud:env_1", prompt: "cloud low 1" },
      { kind: "admin", trustTier: "human" },
    );
    const uuid1 = "11111111-2222-3333-4444-555555555555";
    writeFileSync(
      historyFile,
      JSON.stringify({
        session_id: uuid1,
        ts: Math.floor(Date.now() / 1000),
        text: runner.sentInputs[0].text.replace(/^\x1b\[200~(.*)\x1b\[201~$/, "$1"),
      }) + "\n",
    );
    expect(await disp.rex.tryCaptureCodexCloudNativeId("low-1")).toBe(uuid1);
    expect(store.getSession("low-1")?.native_id).toBe(uuid1);

    const sp2 = await disp.spawnSession(
      { id: "low-2", group_id: "g-hib", harness: "codex-low", environment: "cloud:env_1", prompt: "cloud low 2" },
      { kind: "admin", trustTier: "human" },
    );
    const uuid2 = "22222222-3333-4444-5555-666666666666";
    writeFileSync(
      historyFile,
      JSON.stringify({
        session_id: uuid2,
        ts: Math.floor(Date.now() / 1000),
        text: runner.sentInputs[1].text.replace(/^\x1b\[200~(.*)\x1b\[201~$/, "$1"),
      }) + "\n",
    );
    expect(await disp.rex.tryCaptureCodexCloudNativeId("low-2")).toBe(uuid2);

    // Transition low-2 to idle first, then low-1 20ms later so pure LRU (oldest updated_at) selects low-2 for hibernation!
    for (const blk of runner.blocks.values()) blk.oscState = "done";
    store.updateSession("low-2", { state: "idle" });
    await Bun.sleep(20);
    store.updateSession("low-1", { state: "idle" });

    await Bun.sleep(45); // exceed idleHibernationGraceMs (30ms)

    // Spawning low-3 at session_cap=2 automatically hibernates LRU idle low-2 (freeing 1 slot) and succeeds!
    const sp3 = await disp.spawnSession(
      { id: "low-3", group_id: "g-hib", harness: "codex-low", environment: "cloud:env_1", prompt: "cloud low 3" },
      { kind: "admin", trustTier: "human" },
    );
    expect(sp3.session.id).toBe("low-3");
    expect(store.getSession("low-2")).toMatchObject({
      state: "stopped",
      stop_outcome: "hibernated",
    });
    expect(store.countActiveRexSessions("g-hib")).toBe(2);

    // Now make low-1 idle past grace window and send an @low-2 mention -> auto-hibernates low-1 and auto-resumes low-2 with `codex resume --cloud <uuid2>`!
    for (const blk of runner.blocks.values()) blk.oscState = "done";
    store.updateSession("low-1", { state: "idle" });
    await Bun.sleep(45);

    const mentionPost = store.createPost({
      author: "low-3",
      author_trust_tier: "standard",
      group_id: "g-hib",
      title: "Wake Hibernated Peer",
      body: "@low-2 need your follow-up analysis",
    });
    expect(mentionPost.delivered_to).toEqual(["low-2"]);
    await disp.drainOnce();

    expect(store.getSession("low-1")).toMatchObject({
      state: "stopped",
      stop_outcome: "hibernated",
    });
    expect(store.getSession("low-2")?.state).toBe("working");
    expect(store.getSession("low-2")?.stop_outcome).toBeNull();
    const resumedBlocks = [...runner.blocks.values()];
    expect(resumedBlocks.some((b) => b.cmd.slice(-4).join(" ") === `codex resume --cloud ${uuid2}`)).toBe(true);

    // Part B: MCP nest_retire_session on a managed session (authenticated via direct session Bearer token) + MCP artifacts
    const full = await setupFullEnv();
    const m1 = await full.apiReq("POST", "/api/sessions/invite", full.adminToken, {
      id: "mcp-managed-1",
      group_id: "g-mcp",
      harness: "codex",
      prompt: "managed 1",
    });
    const m2 = await full.apiReq("POST", "/api/sessions/invite", full.adminToken, {
      id: "mcp-managed-2",
      group_id: "g-mcp",
      harness: "codex",
      prompt: "managed 2",
    });
    const m1Token = String(m1.json.token);

    // Put & Get artifact via MCP tools
    const mcpPut = await fetch(full.mcpUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${m1Token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "nest_put_artifact",
          arguments: { path: "notes/summary.md", content: "# Finding\nVerified!", summary: "Summary doc" },
        },
      }),
    });
    const mcpPutJson = (await mcpPut.json()) as { result: { isError?: boolean; structuredContent: Record<string, unknown> } };
    expect(mcpPutJson.result.isError).toBeUndefined();

    const mcpGet = await fetch(full.mcpUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${String(m2.json.token)}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "nest_get_artifact",
          arguments: { path: "notes/summary.md" },
        },
      }),
    });
    const mcpGetJson = (await mcpGet.json()) as { result: { structuredContent: { content: string; rev: number } } };
    expect(mcpGetJson.result.structuredContent.content).toBe("# Finding\nVerified!");
    expect(mcpGetJson.result.structuredContent.rev).toBe(1);

    // Managed Rex session calling MCP nest_retire_session is rejected (403), preserving reversible idle/hibernation
    const mcpRetire = await fetch(full.mcpUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${m1Token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "nest_retire_session",
          arguments: { reason: "completed MCP work" },
        },
      }),
    });
    const mcpRetireJson = (await mcpRetire.json()) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    expect(mcpRetireJson.result.isError).toBe(true);
    expect(mcpRetireJson.result.content[0].text).toContain("Managed sessions cannot self-retire");
    expect(full.store.getSession("mcp-managed-1")?.state).not.toBe("retired");
  });

  test("Edge cases: --unread --watched filtering, symmetric default-dest & stdout '-' artifact get, --all-revs, repeatable CLI flags, and legacy SQLite schema migration", async () => {
    const env = await setupFullEnv();

    // Build standalone Node CLI bundle directly via `bun build --target=node src/cli.ts` and run under `node`
    const cliBuild = Bun.spawnSync(["bun", "build", "--target=node", join(import.meta.dir, "../src/cli.ts")]);
    expect(cliBuild.exitCode).toBe(0);
    const cliCode = cliBuild.stdout.toString();
    expect(cliCode).not.toContain("bun:sqlite");
    const nodeCliPath = join(env.dir, "nest-node-built.mjs");
    writeFileSync(nodeCliPath, cliCode);

    async function nodeCli(args: string[], token = env.adminToken, asSession?: string, cwd = env.dir) {
      const fullArgs = [
        nodeCliPath,
        "--url",
        env.baseUrl,
        "--token",
        token,
        ...(asSession ? ["--as", asSession] : []),
        ...args,
      ];
      const proc = Bun.spawn(["node", ...fullArgs], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [status, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).arrayBuffer(),
        new Response(proc.stderr).text(),
      ]);
      return {
        status,
        stdoutBuf: Buffer.from(stdout),
        stdout: Buffer.from(stdout).toString("utf8"),
        stderr,
      };
    }

    // 1. `nest group set --default-env` & `nest group ls` under `node`
    expect((await nodeCli(["group", "set", "g-edge", "--default-env", "cloud:cl38"])).status).toBe(0);
    const gls1 = await nodeCli(["group", "ls"]);
    expect(gls1.stdout).toContain("default_env=cloud:cl38");
    expect((await nodeCli(["group", "set", "g-edge", "--default-env", "none"])).status).toBe(0);
    expect((await nodeCli(["group", "ls"])).stdout).not.toContain("default_env=cloud:cl38");

    // 2. Seed two topics; invite peer via Node CLI with repeatable `--topic` and `--watch`
    const t1Res = await env.apiReq("POST", "/api/posts", env.adminToken, {
      group_id: "g-edge",
      title: "Topic Alpha",
      body: "Alpha root",
    });
    const t2Res = await env.apiReq("POST", "/api/posts", env.adminToken, {
      group_id: "g-edge",
      title: "Topic Beta",
      body: "Beta root",
    });
    const t3Res = await env.apiReq("POST", "/api/posts", env.adminToken, {
      group_id: "g-edge",
      title: "Unwatched Noise",
      body: "Noise root",
    });
    const tid1 = (t1Res.json.topic as { id: number }).id;
    const tid2 = (t2Res.json.topic as { id: number }).id;
    const tid3 = (t3Res.json.topic as { id: number }).id;

    const invOut = await nodeCli([
      "invite",
      "Watch alpha and beta",
      "--id",
      "edge-reader",
      "--group",
      "g-edge",
      "--harness",
      "codex",
      "--topic",
      String(tid1),
      "--topic",
      String(tid2),
      "--watch",
      "sig1",
      "--watch",
      "sig2",
    ]);
    expect(invOut.status).toBe(0);
    const readerTok = readFileSync(join(env.paths.tokensDir, "edge-reader.token"), "utf8").trim();

    // Advance cursor past initial 3 posts, then add 1 unwatched noise post and 1 watched tag post
    await nodeCli(["read", "--unread"], readerTok, "edge-reader");
    await env.apiReq("POST", "/api/posts", env.adminToken, {
      topic_id: tid3,
      body: "Unwatched chatter in topic 3",
    });
    await env.apiReq("POST", "/api/posts", env.adminToken, {
      topic_id: tid3,
      body: "Important sig2 signal inside topic 3",
      tags: ["sig2"],
    });

    const watchedUnread = await nodeCli(["read", "--unread", "--watched"], readerTok, "edge-reader");
    expect(watchedUnread.status).toBe(0);
    expect(watchedUnread.stdout).toContain("Important sig2 signal");
    expect(watchedUnread.stdout).not.toContain("Unwatched chatter in topic 3");

    // 3. Symmetric default-dest `artifact put <rel>` -> `artifact get <rel>` (no dest_file) + `artifact get <rel> -` (stdout) + `--all-revs`
    const wsA = mkdtempSync(join(tmpdir(), "nest-wsa-"));
    const wsB = mkdtempSync(join(tmpdir(), "nest-wsb-"));
    cleanupCallbacks.push(() => {
      rmSync(wsA, { recursive: true, force: true });
      rmSync(wsB, { recursive: true, force: true });
    });
    mkdirSync(join(wsA, "tables"), { recursive: true });
    writeFileSync(join(wsA, "tables/res.csv"), "k,loss\n1,0.5\n");
    expect((await nodeCli(["artifact", "put", "tables/res.csv"], readerTok, "edge-reader", wsA)).status).toBe(0);
    writeFileSync(join(wsA, "tables/res.csv"), "k,loss\n1,0.4\n2,0.3\n");
    expect((await nodeCli(["artifact", "put", "tables/res.csv"], readerTok, "edge-reader", wsA)).status).toBe(0);

    const allRevsOut = await nodeCli(["artifact", "ls", "--all-revs"], readerTok, "edge-reader", wsB);
    expect(allRevsOut.status).toBe(0);
    expect(allRevsOut.stdout).toContain("rev=2");
    expect(allRevsOut.stdout).toContain("rev=1");

    // Default dest_file materializes `tables/res.csv` inside wsB
    expect((await nodeCli(["artifact", "get", "tables/res.csv"], readerTok, "edge-reader", wsB)).status).toBe(0);
    expect(readFileSync(join(wsB, "tables/res.csv"), "utf8")).toBe("k,loss\n1,0.4\n2,0.3\n");

    // `-` streams raw bytes to stdout
    const pipeGet = await nodeCli(["artifact", "get", "tables/res.csv", "-", "--rev", "1"], readerTok, "edge-reader", wsB);
    expect(pipeGet.status).toBe(0);
    expect(pipeGet.stdout).toBe("k,loss\n1,0.5\n");

    // >16 MiB (18 MiB) streaming artifact put & get via Node.js portable CLI
    const streamIn = join(wsA, "large-18mb.bin");
    const streamBuf = Buffer.alloc(18 * 1024 * 1024, 0x42);
    streamBuf[0] = 0x99;
    streamBuf[streamBuf.length - 1] = 0x77;
    writeFileSync(streamIn, streamBuf);
    const streamPut = await nodeCli(["artifact", "put", streamIn, "blobs/large-18mb.bin", "--json"], readerTok, "edge-reader", wsA);
    expect(streamPut.status).toBe(0);
    const streamPutJson = JSON.parse(streamPut.stdout) as { artifact: { size_bytes: number; sha256: string } };
    expect(streamPutJson.artifact.size_bytes).toBe(18 * 1024 * 1024);
    const streamOut = join(wsB, "large-18mb-out.bin");
    const streamGet = await nodeCli(["artifact", "get", "blobs/large-18mb.bin", streamOut], readerTok, "edge-reader", wsB);
    expect(streamGet.status).toBe(0);
    const gotBuf = readFileSync(streamOut);
    expect(gotBuf.length).toBe(18 * 1024 * 1024);
    expect(gotBuf[0]).toBe(0x99);
    expect(gotBuf[gotBuf.length - 1]).toBe(0x77);

    // 4. Legacy SQLite DB migration test (pre-P1..P5 DB lacking new columns & tables)
    const legacyDir = mkdtempSync(join(tmpdir(), "nest-legacy-p1p5-"));
    cleanupCallbacks.push(() => rmSync(legacyDir, { recursive: true, force: true }));
    const legacyDbPath = join(legacyDir, "nest.sqlite");
    const initStore = new NestStore(legacyDbPath, legacyDir);
    initStore.registerSession({ id: "old-peer", harness: "codex", mode: "managed", transport: "rex" });
    initStore.createPost({ author: "old-peer", author_trust_tier: "standard", title: "Legacy", body: "Pre-upgrade post" });
    initStore.db.exec(`
      DROP TABLE session_watches;
      DROP TABLE artifacts;
      ALTER TABLE groups DROP COLUMN default_env;
      ALTER TABLE sessions DROP COLUMN idle_intent;
      ALTER TABLE sessions DROP COLUMN work_epoch_seq;
      ALTER TABLE sessions DROP COLUMN checkpoint_epoch_seq;
      ALTER TABLE sessions DROP COLUMN last_read_post_id;
      ALTER TABLE posts DROP COLUMN kind;
      ALTER TABLE posts DROP COLUMN tags_json;
      ALTER TABLE posts DROP COLUMN refs_json;
    `);
    initStore.close();

    const migrated = new NestStore(legacyDbPath, legacyDir);
    cleanupCallbacks.push(() => migrated.close());
    expect(migrated.getGroup("default")?.default_env).toBeNull();
    expect(migrated.getSession("old-peer")?.last_read_post_id).toBe(0);
    expect(migrated.readPosts({ group_id: "default" }).posts[0]).toMatchObject({
      body: "Pre-upgrade post",
      kind: "note",
      tags: [],
      refs: [],
    });
    expect(migrated.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

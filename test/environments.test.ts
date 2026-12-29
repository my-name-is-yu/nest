import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Dispatcher } from "../src/dispatcher.ts";
import { EnvironmentRegistry } from "../src/environments.ts";
import { HarnessRegistry } from "../src/harnesses.ts";
import { ensureAdminToken, getNestPaths } from "../src/paths.ts";
import type { RexExecResult, RexRunner } from "../src/rex.ts";
import { createNestServer } from "../src/server.ts";
import { NestStore } from "../src/store.ts";
import type { SessionRecord } from "../src/types.ts";

const cleanupDirs: string[] = [];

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

function makeDummySession(overrides: Partial<SessionRecord>): SessionRecord {
  const now = new Date().toISOString();
  return {
    id: "cloud-worker",
    group_id: "g1",
    host: "local",
    host_status: "online",
    environment: "local",
    harness: "codex",
    provider: "openai",
    mode: "managed",
    transport: "rex",
    native_id: null,
    resume_command: null,
    rex_session_id: null,
    rex_block_id: null,
    cwd: "/tmp/shared-repo",
    model: null,
    description: "test",
    state: "idle",
    blocked_kind: null,
    state_reason: null,
    stop_outcome: null,
    trust_tier: "standard",
    created_by: "human",
    handoff_to: null,
    last_activity_at: now,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

class CloudMockRexRunner implements RexRunner {
  sessions = new Map<string, { id: string; label: string; blockIds: string[] }>();
  blocks = new Map<
    string,
    { id: string; sessionId: string; cmd: string[]; oscState: string; updatedAt: string; alive: boolean }
  >();
  sentInputs: { blockId: string; text: string }[] = [];
  sentKeys: { blockId: string; key: string; at: number }[] = [];
  closedBlocks: { blockId: string; at: number }[] = [];
  statusPollsAfterInterrupt = 0;
  interruptStarted = false;
  ignoreInterrupts = false;
  timeoutProgramStatusOnInterrupt = false;
  exitLocalCliOnInterrupt = false;
  seq = 0;

  execSync(args: string[], opts?: { timeout?: number; input?: string }): RexExecResult {
    const cmd = args[0];
    if (cmd === "whoami") {
      return { status: 0, stdout: JSON.stringify({ rex_version: "1.0.1" }), stderr: "" };
    }
    if (cmd === "hosts" && args[1] === "list") {
      return { status: 0, stdout: JSON.stringify({ hosts: [] }), stderr: "" };
    }
    if (cmd === "ls") {
      const list = [...this.sessions.values()].map((s) => ({ session_id: s.id, label: s.label }));
      return { status: 0, stdout: JSON.stringify({ sessions: list }), stderr: "" };
    }
    if (cmd === "new") {
      const label = args[1];
      const dd = args.indexOf("--");
      const launchCmd = dd >= 0 ? args.slice(dd + 1) : [];
      const sid = `session:cloud-${++this.seq}`;
      const bid = `block:cloud-${++this.seq}`;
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
      const bid = `block:cloud-${++this.seq}`;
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
        if (this.interruptStarted && this.timeoutProgramStatusOnInterrupt) {
          return { status: 1, stdout: "", stderr: "context deadline exceeded", timedOut: true };
        }
        if (this.interruptStarted && this.exitLocalCliOnInterrupt) {
          blk.alive = false;
          return { status: 0, stdout: JSON.stringify({ records: [{ state: "working", app: "codex", updated_at: blk.updatedAt }] }), stderr: "" };
        }
        if (this.interruptStarted && !this.ignoreInterrupts) {
          this.statusPollsAfterInterrupt++;
          // Simulate Cloud turn taking 2 poll ticks (~500ms) after Escape+Ctrl-C to finish cancelling
          if (this.statusPollsAfterInterrupt >= 2) {
            blk.oscState = "done";
          }
        }
        return {
          status: 0,
          stdout: JSON.stringify({
            records: [{ state: blk.oscState, app: "codex", updated_at: blk.updatedAt }],
          }),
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
          stdout: JSON.stringify({
            last_exit: blk.alive ? null : { code: 0 },
            foreground: { name: "codex", cwd: "/tmp/repo" },
          }),
          stderr: "",
        };
      }
    }
    if (cmd === "block" && args[1] === "close") {
      const bid = args[2];
      this.closedBlocks.push({ blockId: bid, at: Date.now() });
      this.blocks.delete(bid);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (cmd === "block" && args[1] === "rename") {
      return { status: 0, stdout: "", stderr: "" };
    }
    if (cmd === "capture") {
      return { status: 0, stdout: "› Ask Codex to do anything\n", stderr: "" };
    }
    if (cmd === "send") {
      const bid = args[args.indexOf("-b") + 1];
      this.sentInputs.push({ blockId: bid, text: opts?.input ?? "" });
      return { status: 0, stdout: "", stderr: "" };
    }
    if (cmd === "send-key") {
      const bid = args[args.indexOf("-b") + 1];
      const key = args[args.length - 1];
      this.sentKeys.push({ blockId: bid, key, at: Date.now() });
      const blk = this.blocks.get(bid);
      if (key === "enter" && blk) {
        blk.oscState = "working";
        blk.updatedAt = new Date().toISOString();
      } else if (key === "escape" || key === "ctrl+c") {
        this.interruptStarted = true;
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 0, stdout: "{}", stderr: "" };
  }

  spawnEvents() {
    return makeFakeProc();
  }
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const d = cleanupDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("Phase 5 — Environments, Codex Cloud & Host/Harness/Environment Separation", () => {
  test("EnvironmentRegistry resolves built-ins, parameterized cloud:<env_id>/remote:<project>, and custom environments.json aliases", () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-env-reg-"));
    cleanupDirs.push(dir);
    const cfgPath = join(dir, "environments.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        "cloud:research": {
          kind: "cloud",
          env_id: "env_res_42",
          nest_url: "https://nest.example.test:8445",
          nest_bin: "/tmp/nest",
          interrupt_wait_ms: 1500,
          description: "Saved Codex Cloud research container",
        },
      }),
    );

    const reg = new EnvironmentRegistry(cfgPath);
    expect(reg.resolve()?.name).toBe("local");
    expect(reg.resolve("cloud")?.kind).toBe("cloud");
    expect(reg.resolve("remote")?.kind).toBe("remote");

    const alias = reg.resolve("cloud:research")!;
    expect(alias.kind).toBe("cloud");
    expect(alias.env_id).toBe("env_res_42");
    expect(alias.nest_url).toBe("https://nest.example.test:8445");
    expect(alias.interrupt_wait_ms).toBe(1500);

    const adhocCloud = reg.resolve("cloud:env_adhoc_99")!;
    expect(adhocCloud.kind).toBe("cloud");
    expect(adhocCloud.env_id).toBe("env_adhoc_99");

    const adhocRemote = reg.resolve("remote:my-gcp-project")!;
    expect(adhocRemote.kind).toBe("remote");
    expect(adhocRemote.env_id).toBe("my-gcp-project");

    expect(reg.resolve("unknown-runtime")).toBeNull();
  });

  test("HarnessRegistry.buildCommand builds clean codex --cloud & agy --remote-agent commands without local flags, and scopes --last per environment", () => {
    const harnesses = new HarnessRegistry();
    const envs = new EnvironmentRegistry(undefined, {
      "cloud:research": { kind: "cloud", env_id: "env_res_1" },
    });

    const codexCfg = harnesses.get("codex")!;
    const agyCfg = harnesses.get("agy")!;
    const claudeCfg = harnesses.get("claude")!;

    // Default Codex Cloud: must NOT include local `-a never` or `-s workspace-write` (rejected by codex --cloud)
    const cloudSess = makeDummySession({ environment: "cloud", trust_tier: "untrusted" });
    expect(harnesses.buildCommand(codexCfg, cloudSess, "start", { envConfig: envs.resolve("cloud") })).toEqual([
      "codex",
      "--cloud",
    ]);

    // Named alias with env_id + model
    const researchSess = makeDummySession({ environment: "cloud:research", model: "gpt-5.4" });
    expect(
      harnesses.buildCommand(codexCfg, researchSess, "start", { envConfig: envs.resolve("cloud:research") }),
    ).toEqual(["codex", "--cloud", "--env", "env_res_1", "-m", "gpt-5.4"]);

    // Resume with explicit native_id succeeds; Cloud resume WITHOUT native_id MUST fail with resume_unavailable (NEVER --last!)
    const withId = makeDummySession({ environment: "cloud", native_id: "6b2e0265-089c-83ec-8a9e-9572ad67e0af" });
    expect(harnesses.buildCommand(codexCfg, withId, "resume", { envConfig: envs.resolve("cloud") })).toEqual([
      "codex",
      "resume",
      "--cloud",
      "6b2e0265-089c-83ec-8a9e-9572ad67e0af",
    ]);
    expect(() =>
      harnesses.buildCommand(codexCfg, cloudSess, "resume", {
        peerCountInSameCwd: 0,
        envConfig: envs.resolve("cloud"),
      }),
    ).toThrow(/resume_unavailable/);
    expect(() =>
      harnesses.buildCommand(codexCfg, researchSess, "resume", {
        peerCountInSameCwd: 0,
        envConfig: envs.resolve("cloud:research"),
      }),
    ).toThrow(/resume_unavailable/);

    // agy remote environment
    const remoteSess = makeDummySession({ harness: "agy", environment: "remote:proj-alpha" });
    expect(
      harnesses.buildCommand(agyCfg, remoteSess, "start", { envConfig: envs.resolve("remote:proj-alpha") }),
    ).toEqual(["agy", "--no-server", "--mode", "auto", "--remote-agent", "--project", "proj-alpha"]);

    // Unsupported harness/environment pair
    expect(harnesses.supportsEnvironment(claudeCfg, envs.resolve("cloud"))).toBe(false);
    expect(() =>
      harnesses.buildCommand(claudeCfg, makeDummySession({ harness: "claude", environment: "cloud" }), "start", {
        envConfig: envs.resolve("cloud"),
      }),
    ).toThrow(/does not support environment/);
  });

  test("Store shared-cwd peer check does NOT weaken guard across different environments on same host", () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-env-store-"));
    cleanupDirs.push(dir);
    const store = new NestStore(join(dir, "nest.db"));
    try {
      store.registerSession({
        id: "cloud-env-a",
        harness: "codex",
        host: "local",
        environment: "cloud:a",
        mode: "managed",
        transport: "rex",
        cwd: "/tmp/repo",
      });
      store.registerSession({
        id: "cloud-env-b",
        harness: "codex",
        host: "local",
        environment: "cloud:b",
        mode: "managed",
        transport: "rex",
        cwd: "/tmp/repo",
      });
      // Different environments in the same cwd MUST still see each other as peers!
      expect(store.listPeersInSameCwd("cloud-env-a", "codex", "/tmp/repo", "local").length).toBe(1);
    } finally {
      store.close();
    }
  });

  test("End-to-end API & RexRuntime: /api/environments, cloud spawn/validation, interrupt-grace stopSession, and cloud resume", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-env-e2e-"));
    cleanupDirs.push(dir);
    const paths = getNestPaths(dir);
    const adminToken = ensureAdminToken(paths);
    const store = new NestStore(paths.dbPath);
    const runner = new CloudMockRexRunner();

    const codexHistory = join(dir, "codex-history.jsonl");
    const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:0", "/usr/local/bin/nest", {
      rexRunner: runner,
      codexHistoryPath: codexHistory,
      extraEnvironments: {
        "cloud:research": {
          kind: "cloud",
          env_id: "env_research_7",
          nest_url: "https://nest.example.ts.net:8445",
          nest_bin: "/tmp/nest",
          interrupt_wait_ms: 1500,
        },
      },
    });
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).submitDelayMs = 0;
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).verifySubmitDelayMs = 0;
    await dispatcher.start();

    const srv = createNestServer({
      store,
      dispatcher,
      paths,
      adminToken,
      host: "127.0.0.1",
      port: 0,
    });
    const baseUrl = `http://127.0.0.1:${srv.port}`;
    const headers = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" };

    try {
      // 1. GET /api/environments lists built-ins + alias
      const envResp = await fetch(`${baseUrl}/api/environments`, { headers });
      expect(envResp.status).toBe(200);
      const envData = (await envResp.json()) as { environments: { name: string }[] };
      expect(envData.environments.map((e) => e.name)).toContain("local");
      expect(envData.environments.map((e) => e.name)).toContain("cloud");
      expect(envData.environments.map((e) => e.name)).toContain("cloud:research");

      // 2. Reject unknown environment & unsupported harness/environment pair (HTTP 400)
      const badEnv = await fetch(`${baseUrl}/api/sessions/invite`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "hi", harness: "codex", environment: "k8s-unknown" }),
      });
      expect(badEnv.status).toBe(400);

      const badPair = await fetch(`${baseUrl}/api/sessions/invite`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "hi", harness: "claude", environment: "cloud" }),
      });
      expect(badPair.status).toBe(400);

      // 3. Spawn codex on cloud:research -> invokes `codex --cloud --env env_research_7` with cloud nest_url + /tmp/nest
      const sp = await fetch(`${baseUrl}/api/sessions/invite`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "cloud-1",
          group_id: "g-cloud",
          harness: "codex",
          environment: "cloud:research",
          prompt: "Run experiment 7",
        }),
      });
      expect(sp.status).toBe(201);
      const spData = (await sp.json()) as { session: SessionRecord };
      expect(spData.session.environment).toBe("cloud:research");
      expect(spData.session.host).toBe("local");

      const launchedBlock = [...runner.blocks.values()][0];
      expect(launchedBlock.cmd).toContain("NEST_URL=https://nest.example.ts.net:8445");
      expect(launchedBlock.cmd.slice(-4)).toEqual(["codex", "--cloud", "--env", "env_research_7"]);
      expect(launchedBlock.cmd).not.toContain("-a");
      expect(runner.sentInputs[0].text).toContain("env=cloud:research");
      expect(runner.sentInputs[0].text).toContain("url=https://nest.example.ts.net:8445");
      expect(runner.sentInputs[0].text).toContain("cli='/tmp/nest'");

      // 4. Stopping a cloud session BEFORE native_id is captured -> resume MUST return HTTP 409 resume_unavailable (NEVER --last!)
      const stopResp = await fetch(`${baseUrl}/api/groups/g-cloud/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ reason: "test-cloud-stop" }),
      });
      expect(stopResp.status).toBe(200);
      const stopData = (await stopResp.json()) as { stopped_sessions: string[]; failed_sessions: unknown[] };
      expect(stopData.stopped_sessions).toEqual(["cloud-1"]);
      expect(stopData.failed_sessions).toEqual([]);

      const interruptKeys = runner.sentKeys
        .filter((k) => k.key !== "enter")
        .map((k) => k.key);
      expect(interruptKeys).toEqual(["escape", "escape", "ctrl+c"]);
      expect(runner.statusPollsAfterInterrupt).toBeGreaterThanOrEqual(2);
      expect(runner.closedBlocks.length).toBe(1);

      await fetch(`${baseUrl}/api/groups/g-cloud/resume`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      const refusedResume = await fetch(`${baseUrl}/api/sessions/cloud-1/resume`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      expect(refusedResume.status).toBe(409);
      expect(await refusedResume.text()).toContain("resume_unavailable");

      // 5. When Codex records its persistent Cloud thread UUID in history.jsonl, Nest captures exact native_id
      //    and resumes with `codex resume --cloud <exact-uuid>` (zero --last ambiguity)!
      const exactUuid = "6b2e0265-089c-83ec-8a9e-9572ad67e0af";
      writeFileSync(
        codexHistory,
        JSON.stringify({
          session_id: exactUuid,
          ts: Math.floor(Date.now() / 1000),
          // Codex history contains the submitted text without terminal paste framing.
          text: runner.sentInputs[0].text.replace(/^\x1b\[200~(.*)\x1b\[201~$/, "$1"),
        }) + "\n",
      );
      const captured = await dispatcher.rex.tryCaptureCodexCloudNativeId("cloud-1");
      expect(captured).toBe(exactUuid);
      expect(store.getSession("cloud-1")?.native_id).toBe(exactUuid);

      const resResp = await fetch(`${baseUrl}/api/sessions/cloud-1/resume`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      expect(resResp.status).toBe(200);
      const reopened = [...runner.blocks.values()][0];
      expect(reopened.cmd.slice(-4)).toEqual(["codex", "resume", "--cloud", exactUuid]);
      const resumeMsg = runner.sentInputs[runner.sentInputs.length - 1].text;
      expect(resumeMsg).toContain("url=https://nest.example.ts.net:8445");
      expect(resumeMsg).toContain("cli='/tmp/nest'");
    } finally {
      srv.stop(true);
      dispatcher.stop();
      store.close();
    }
  });

  test("Regression P1 #5 & P2 #6: Cloud NEST_URL prefers publicNestUrl (never 127.0.0.1), one-time per-session claim prevents impersonation & wakes local/remote peers, and unconfirmed/detach stops are reported truthfully", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-cloud-auth-stop-"));
    cleanupDirs.push(dir);
    const paths = getNestPaths(dir);
    const adminToken = ensureAdminToken(paths);
    const store = new NestStore(paths.dbPath);
    const runner = new CloudMockRexRunner();

    // Case A: Loopback-only daemon (NO publicNestUrl, NO env.nest_url) MUST NOT inject 127.0.0.1 into Cloud prompt
    const loopbackDisp = new Dispatcher(store, paths, "http://127.0.0.1:7431", "/usr/local/bin/nest", {
      rexRunner: runner,
    });
    (loopbackDisp.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).submitDelayMs = 0;
    (loopbackDisp.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).verifySubmitDelayMs = 0;
    await loopbackDisp.start();
    const lbSpawn = await loopbackDisp.spawnSession(
      { id: "cloud-loopback", group_id: "g-lb", harness: "codex", environment: "cloud", prompt: "test lb" },
      { kind: "admin", trustTier: "human" },
    );
    expect(lbSpawn.callback_reachable).toBe(false);
    expect(lbSpawn.callback_note).toContain("No non-loopback Nest URL");
    expect(runner.sentInputs[0].text).not.toContain("127.0.0.1");
    expect(runner.sentInputs[0].text).not.toContain("claim=");
    loopbackDisp.stop();

    // Case B: Daemon with publicNestUrl (and NO env.nest_url!) -> Cloud receives publicNestUrl + single-use claim code!
    const runner2 = new CloudMockRexRunner();
    const store2 = new NestStore(join(dir, "nest2.sqlite"));
    const paths2 = getNestPaths(join(dir, "h2"));
    const admin2 = ensureAdminToken(paths2);
    const disp2 = new Dispatcher(store2, paths2, "http://127.0.0.1:0", "/usr/local/bin/nest", {
      rexRunner: runner2,
      publicNestUrl: "https://nest.example.ts.net:8445",
      extraEnvironments: {
        "cloud:shared-team": {
          kind: "cloud",
          env_id: "env_shared_9",
          env_secret: "net-secret-xyz",
          interrupt_wait_ms: 400,
        },
      },
    });
    (disp2.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).submitDelayMs = 0;
    (disp2.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).verifySubmitDelayMs = 0;
    await disp2.start();

    const srv2 = createNestServer({
      store: store2,
      dispatcher: disp2,
      paths: paths2,
      adminToken: admin2,
      host: "127.0.0.1",
      port: 0,
    });
    const base2 = `http://127.0.0.1:${srv2.port}`;
    const adminHeaders = { Authorization: `Bearer ${admin2}`, "Content-Type": "application/json" };

    try {
      // Register an auto-wake local peer so we can test Cloud -> local wake!
      await fetch(`${base2}/api/sessions/register`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          id: "mini-peer",
          group_id: "g-shared",
          host: "local",
          harness: "codex",
          mode: "attached",
          transport: "rex",
          rex_session_id: "session:mini-1",
          rex_block_id: "block:mini-1",
          state: "idle",
        }),
      });

      // Spawn two Cloud sessions in the SAME shared environment
      const sp1 = await fetch(`${base2}/api/sessions/invite`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          id: "cloud-1",
          group_id: "g-shared",
          harness: "codex",
          environment: "cloud:shared-team",
          prompt: "worker 1",
        }),
      });
      expect(sp1.status).toBe(201);
      const sp1Body = (await sp1.json()) as { callback_reachable: boolean };
      expect(sp1Body.callback_reachable).toBe(true);

      const sp2 = await fetch(`${base2}/api/sessions/invite`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          id: "cloud-2",
          group_id: "g-shared",
          harness: "codex",
          environment: "cloud:shared-team",
          prompt: "worker 2",
        }),
      });
      expect(sp2.status).toBe(201);

      const prompt1 = runner2.sentInputs[0].text;
      const prompt2 = runner2.sentInputs[1].text;
      expect(prompt1).toContain("url=https://nest.example.ts.net:8445");
      expect(prompt1).not.toContain("127.0.0.1");
      const claim1 = prompt1.match(/claim=(nest_claim_[0-9a-f]+)/)?.[1]!;
      const claim2 = prompt2.match(/claim=(nest_claim_[0-9a-f]+)/)?.[1]!;
      expect(claim1).toBeTruthy();
      expect(claim2).toBeTruthy();
      expect(claim1).not.toBe(claim2);

      // 1. Unused claim code can download portable /cli/nest.mjs
      const cliDl = await fetch(`${base2}/cli/nest.mjs`, {
        headers: { Authorization: `Bearer ${claim1}` },
      });
      expect(cliDl.status).toBe(200);
      expect(await cliDl.text()).toContain("#!/usr/bin/env node");

      // 2. Claim exchange requires X-Nest-Env-Secret when configured on environment
      const badSecret = await fetch(`${base2}/api/auth/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: claim1 }),
      });
      expect(badSecret.status).toBe(401);

      // 3. Valid claim exchange returns per-session token bound to cloud-1, and burns claim1 (single-use!)
      const okClaim1 = await fetch(`${base2}/api/auth/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Nest-Env-Secret": "net-secret-xyz" },
        body: JSON.stringify({ code: claim1 }),
      });
      expect(okClaim1.status).toBe(200);
      const c1Data = (await okClaim1.json()) as { session_id: string; token: string };
      expect(c1Data.session_id).toBe("cloud-1");
      expect(c1Data.token.length).toBeGreaterThan(20);

      // Replay MUST fail (401)
      const replay = await fetch(`${base2}/api/auth/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Nest-Env-Secret": "net-secret-xyz" },
        body: JSON.stringify({ code: claim1 }),
      });
      expect(replay.status).toBe(401);

      // 4. Per-session identity: cloud-1 can post as cloud-1 (waking @mini-peer) & spawn local child,
      //    but CANNOT impersonate cloud-2 (HTTP 403)!
      const c1Headers = { Authorization: `Bearer ${c1Data.token}`, "Content-Type": "application/json" };
      const postOk = await fetch(`${base2}/api/posts`, {
        method: "POST",
        headers: c1Headers,
        body: JSON.stringify({ title: "Cloud Findings", body: "@mini-peer Cloud-1 finished check" }),
      });
      expect(postOk.status).toBe(201);
      const postData = (await postOk.json()) as { post: { author: string }; delivered_to: string[] };
      expect(postData.post.author).toBe("cloud-1");
      expect(postData.delivered_to).toContain("mini-peer");

      const impersonate = await fetch(`${base2}/api/posts`, {
        method: "POST",
        headers: c1Headers,
        body: JSON.stringify({ author: "cloud-2", title: "Spoof", body: "fake" }),
      });
      expect(impersonate.status).toBe(403);

      // Cloud-1 can spawn a local session via Nest API
      const cloudSpawnsLocal = await fetch(`${base2}/api/sessions/invite`, {
        method: "POST",
        headers: c1Headers,
        body: JSON.stringify({ id: "local-from-cloud", harness: "codex", prompt: "follow up locally" }),
      });
      expect(cloudSpawnsLocal.status).toBe(201);
      expect(store2.getSession("local-from-cloud")?.created_by).toBe("cloud-1");

      // 5. Honest stop confirmation: when Cloud turn ignores interrupts and stays working past interrupt_wait_ms,
      //    stop MUST report stop_unconfirmed (NOT stopped!) and leave session state="unknown" with factual reason!
      runner2.ignoreInterrupts = true;
      const unconfStop = await fetch(`${base2}/api/groups/g-shared/stop`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ reason: "mid-turn-halt" }),
      });
      expect(unconfStop.status).toBe(200);
      const uBody = (await unconfStop.json()) as {
        stopped_sessions: string[];
        unconfirmed_sessions: { session_id: string; reason: string }[];
        stop_results: { session_id: string; outcome: string }[];
      };
      expect(uBody.stopped_sessions).toEqual(["local-from-cloud"]);
      expect(uBody.unconfirmed_sessions.map((u) => u.session_id).sort()).toEqual(["cloud-1", "cloud-2"]);
      expect(store2.getSession("cloud-1")?.state).toBe("unknown");
      expect(store2.getSession("cloud-1")?.state_reason).toContain("stop_unconfirmed:");

      // 6. Explicit detach_only closes Rex block without sending interrupt keys and reports detached
      await fetch(`${base2}/api/groups/g-detach/resume`, { method: "POST", headers: adminHeaders, body: "{}" }).catch(() => {});
      await fetch(`${base2}/api/sessions/invite`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ id: "cloud-det", group_id: "g-detach", harness: "codex", environment: "cloud", prompt: "bg job" }),
      });
      const keysBeforeDetach = runner2.sentKeys.length;
      const detResp = await fetch(`${base2}/api/groups/g-detach/stop`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ reason: "leave-running", detach_only: true }),
      });
      expect(detResp.status).toBe(200);
      const detData = (await detResp.json()) as { detached_sessions: string[]; stopped_sessions: string[] };
      expect(detData.detached_sessions).toEqual(["cloud-det"]);
      expect(detData.stopped_sessions).toEqual([]);
      expect(runner2.sentKeys.length).toBe(keysBeforeDetach); // NO interrupt keys sent!
      expect(store2.getSession("cloud-det")?.state).toBe("unknown");
      expect(store2.getSession("cloud-det")?.state_reason).toContain("detached:");
    } finally {
      srv2.stop(true);
      disp2.stop();
      store2.close();
      store.close();
    }
  });

  test("Regression Review #1: Cloud stop never reports stopped on program_status timeout, local CLI exit, re-run group stop, stop-all, or daemon restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-cloud-stop-exact-"));
    cleanupDirs.push(dir);
    const paths = getNestPaths(dir);
    const adminToken = ensureAdminToken(paths);
    const store = new NestStore(paths.dbPath);
    const runner = new CloudMockRexRunner();

    const makeDispatcher = (s: NestStore, r: CloudMockRexRunner) => {
      const d = new Dispatcher(s, paths, "http://127.0.0.1:0", "/usr/local/bin/nest", {
        rexRunner: r,
        publicNestUrl: "https://nest.example.ts.net:8445",
        extraEnvironments: {
          "cloud:fast-timeout": {
            kind: "cloud",
            env_id: "env_fast",
            interrupt_wait_ms: 350,
          },
        },
      });
      (d.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).submitDelayMs = 0;
      (d.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).verifySubmitDelayMs = 0;
      return d;
    };

    const disp1 = makeDispatcher(store, runner);
    await disp1.start();
    const srv1 = createNestServer({
      store,
      dispatcher: disp1,
      paths,
      adminToken,
      host: "127.0.0.1",
      port: 0,
    });
    const base1 = `http://127.0.0.1:${srv1.port}`;
    const headers = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" };

    try {
      await fetch(`${base1}/api/sessions/invite`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "cloud-timeout",
          group_id: "g-timeout",
          harness: "codex",
          environment: "cloud:fast-timeout",
          prompt: "long job",
        }),
      });
      runner.timeoutProgramStatusOnInterrupt = true;
      const toResp = await fetch(`${base1}/api/groups/g-timeout/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ reason: "timeout-stop" }),
      });
      expect(toResp.status).toBe(200);
      const toData = (await toResp.json()) as {
        stopped_sessions: string[];
        status_unavailable_sessions?: { session_id: string; reason: string }[];
        stop_results: { session_id: string; outcome: string }[];
      };
      expect(toData.stopped_sessions).not.toContain("cloud-timeout");
      expect(toData.stop_results.find((x) => x.session_id === "cloud-timeout")?.outcome).toBe("status_unavailable");
      expect(toData.status_unavailable_sessions?.map((x) => x.session_id)).toEqual(["cloud-timeout"]);
      expect(store.getSession("cloud-timeout")?.state).toBe("unknown");
      expect(store.getSession("cloud-timeout")?.stop_outcome).toBe("status_unavailable");
      runner.timeoutProgramStatusOnInterrupt = false;
      runner.interruptStarted = false;

      await fetch(`${base1}/api/sessions/invite`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "cloud-cli-exit",
          group_id: "g-cli-exit",
          harness: "codex",
          environment: "cloud:fast-timeout",
          prompt: "local cli dies",
        }),
      });
      runner.exitLocalCliOnInterrupt = true;
      const exitStopResp = await fetch(`${base1}/api/groups/g-cli-exit/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ reason: "cli-exit-stop" }),
      });
      const exitStopData = (await exitStopResp.json()) as {
        stopped_sessions: string[];
        unconfirmed_sessions: { session_id: string }[];
        stop_results: { session_id: string; outcome: string }[];
      };
      expect(exitStopData.stopped_sessions).not.toContain("cloud-cli-exit");
      expect(exitStopData.unconfirmed_sessions.map((x) => x.session_id)).toEqual(["cloud-cli-exit"]);
      expect(exitStopData.stop_results[0].outcome).toBe("stop_unconfirmed");
      expect(store.getSession("cloud-cli-exit")?.state).toBe("unknown");
      runner.exitLocalCliOnInterrupt = false;
      runner.interruptStarted = false;

      const spEv = await fetch(`${base1}/api/sessions/invite`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "cloud-rex-exit-ev",
          group_id: "g-ev",
          harness: "codex",
          environment: "cloud:fast-timeout",
          prompt: "local tui crashes",
        }),
      });
      const spEvData = (await spEv.json()) as { session: SessionRecord };
      disp1.rex.handleRexEventLine(
        JSON.stringify({
          type: "session_event",
          payload: {
            session_id: spEvData.session.rex_session_id,
            event: {
              type: "block_event",
              payload: {
                block_id: spEvData.session.rex_block_id,
                name: "child_exited",
                payload: { exit_code: 1 },
              },
            },
          },
        }),
        "local",
      );
      expect(store.getSession("cloud-rex-exit-ev")?.state).toBe("unknown");
      expect(store.getSession("cloud-rex-exit-ev")?.stop_outcome).toBe("stop_unconfirmed");

      for (const id of ["cloud-stale-idle", "cloud-undated-idle"]) {
        const spStale = await fetch(`${base1}/api/sessions/invite`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            id,
            group_id: id,
            harness: "codex",
            environment: "cloud:fast-timeout",
            prompt: "cloud container still initializing",
          }),
        });
        const spStaleData = (await spStale.json()) as { session: SessionRecord };
        // Simulate OSC still showing stale pre-submit "idle" while Nest knows a turn is in flight
        const staleBlk = runner.blocks.get(spStaleData.session.rex_block_id!)!;
        staleBlk.oscState = "idle";
        if (id === "cloud-undated-idle") staleBlk.updatedAt = "";
        runner.ignoreInterrupts = true;
        const staleStop = (await (
          await fetch(`${base1}/api/groups/${id}/stop`, {
            method: "POST",
            headers,
            body: JSON.stringify({ reason: "stale-idle-stop" }),
          })
        ).json()) as { stopped_sessions: string[]; unconfirmed_sessions: { session_id: string }[] };
        expect(staleStop.stopped_sessions).toEqual([]);
        expect(staleStop.unconfirmed_sessions.map((x) => x.session_id)).toEqual([id]);
        runner.ignoreInterrupts = false;
        runner.interruptStarted = false;
      }

      await fetch(`${base1}/api/sessions/invite`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "cloud-unconf",
          group_id: "g-rerun",
          harness: "codex",
          environment: "cloud:fast-timeout",
          prompt: "ignores interrupt",
        }),
      });
      runner.ignoreInterrupts = true;
      const firstStop = (await (
        await fetch(`${base1}/api/groups/g-rerun/stop`, {
          method: "POST",
          headers,
          body: JSON.stringify({ reason: "first-stop" }),
        })
      ).json()) as { stopped_sessions: string[]; unconfirmed_sessions: { session_id: string }[] };
      expect(firstStop.stopped_sessions).toEqual([]);
      expect(firstStop.unconfirmed_sessions.map((x) => x.session_id)).toEqual(["cloud-unconf"]);
      runner.ignoreInterrupts = false;
      runner.interruptStarted = false;

      // Also create a detached Cloud session
      await fetch(`${base1}/api/sessions/invite`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "cloud-detached",
          group_id: "g-det2",
          harness: "codex",
          environment: "cloud:fast-timeout",
          prompt: "detach me",
        }),
      });
      const detStop = (await (
        await fetch(`${base1}/api/groups/g-det2/stop`, {
          method: "POST",
          headers,
          body: JSON.stringify({ reason: "detach", detach_only: true }),
        })
      ).json()) as { detached_sessions: string[]; stopped_sessions: string[] };
      expect(detStop.detached_sessions).toEqual(["cloud-detached"]);
      expect(detStop.stopped_sessions).toEqual([]);

      // Re-run group stop immediately (rex_block_id is now null!) -> MUST NOT become stopped!
      const secondStop = (await (
        await fetch(`${base1}/api/groups/g-rerun/stop`, {
          method: "POST",
          headers,
          body: JSON.stringify({ reason: "second-stop" }),
        })
      ).json()) as { stopped_sessions: string[]; unconfirmed_sessions: { session_id: string }[] };
      expect(secondStop.stopped_sessions).toEqual([]);
      expect(secondStop.unconfirmed_sessions.map((x) => x.session_id)).toEqual(["cloud-unconf"]);
      expect(store.getSession("cloud-unconf")?.state).toBe("unknown");
      expect(store.getSession("cloud-unconf")?.stop_outcome).toBe("stop_unconfirmed");

      // Re-run group stop on detached group -> MUST stay detached, NOT stopped!
      const secondDet = (await (
        await fetch(`${base1}/api/groups/g-det2/stop`, {
          method: "POST",
          headers,
          body: JSON.stringify({ reason: "second-stop-after-detach" }),
        })
      ).json()) as { stopped_sessions: string[]; detached_sessions: string[] };
      expect(secondDet.stopped_sessions).toEqual([]);
      expect(secondDet.detached_sessions).toEqual(["cloud-detached"]);
      expect(store.getSession("cloud-detached")?.state).toBe("unknown");
      expect(store.getSession("cloud-detached")?.stop_outcome).toBe("detached");
    } finally {
      srv1.stop(true);
      disp1.stop();
      store.close();
    }

    // Simulate FULL Daemon restart against the same SQLite DB + run stop-all and group stop!
    const storeRestarted = new NestStore(paths.dbPath);
    const runner2 = new CloudMockRexRunner();
    const disp2 = makeDispatcher(storeRestarted, runner2);
    await disp2.start();
    const srv2 = createNestServer({
      store: storeRestarted,
      dispatcher: disp2,
      paths,
      adminToken,
      host: "127.0.0.1",
      port: 0,
    });
    const base2 = `http://127.0.0.1:${srv2.port}`;
    try {
      const stopAllResp = (await (
        await fetch(`${base2}/api/stop-all`, {
          method: "POST",
          headers,
          body: JSON.stringify({ reason: "after-restart" }),
        })
      ).json()) as {
        detached_sessions: { session_id: string }[];
        unconfirmed_sessions: { session_id: string }[];
        status_unavailable_sessions?: { session_id: string }[];
      };
      expect(stopAllResp.unconfirmed_sessions.map((x) => x.session_id)).toContain("cloud-unconf");
      expect(stopAllResp.unconfirmed_sessions.map((x) => x.session_id)).toContain("cloud-cli-exit");
      expect(stopAllResp.detached_sessions.map((x) => x.session_id)).toContain("cloud-detached");
      expect(stopAllResp.status_unavailable_sessions?.map((x) => x.session_id)).toContain("cloud-timeout");

      expect(storeRestarted.getSession("cloud-unconf")?.state).toBe("unknown");
      expect(storeRestarted.getSession("cloud-detached")?.state).toBe("unknown");
      expect(storeRestarted.getSession("cloud-timeout")?.state).toBe("unknown");
    } finally {
      srv2.stop(true);
      disp2.stop();
      storeRestarted.close();
    }
  });

  test("Regression Review #2: Secret fields in environments.json & harnesses.json (including unknown future secret keys) NEVER leak via API, events, or CLI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-secret-redact-"));
    cleanupDirs.push(dir);
    const paths = getNestPaths(dir);
    const adminToken = ensureAdminToken(paths);

    // Write environments.json with env_secret AND arbitrary future secret keys!
    writeFileSync(
      paths.environmentsPath,
      JSON.stringify({
        "cloud:vault": {
          kind: "cloud",
          env_id: "env_vault_1",
          nest_url: "https://nest.example.ts.net:8445",
          env_secret: "SUPER-SECRET-ENV-999",
          vpn_auth_key: "tskey-auth-FUTURE-SECRET-777",
          custom_api_token: "sk-FUTURE-SECRET-888",
          description: "Secret-protected cloud env",
        },
      }),
    );
    writeFileSync(
      paths.harnessesPath,
      JSON.stringify({
        "secret-agent": {
          start_cmd: ["echo", "hi"],
          provider: "custom",
          env: {
            SECRET_API_KEY: "HARNESS-ENV-SECRET-555",
          },
          env_modes: {
            cloud: {
              start_cmd: ["echo", "cloud"],
              future_cloud_token: "CLOUD-MODE-SECRET-444",
            },
          },
        },
      }),
    );

    const store = new NestStore(paths.dbPath);
    const runner = new CloudMockRexRunner();
    const disp = new Dispatcher(store, paths, "http://127.0.0.1:0", "/usr/local/bin/nest", {
      rexRunner: runner,
    });
    (disp.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).submitDelayMs = 0;
    (disp.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).verifySubmitDelayMs = 0;
    await disp.start();

    const srv = createNestServer({
      store,
      dispatcher: disp,
      paths,
      adminToken,
      host: "127.0.0.1",
      port: 0,
    });
    const base = `http://127.0.0.1:${srv.port}`;
    const headers = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" };

    try {
      // Spawn a session in cloud:vault so sessions/events/UI are all populated
      const sp = await fetch(`${base}/api/sessions/invite`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "vault-1",
          group_id: "g-vault",
          harness: "codex",
          environment: "cloud:vault",
          prompt: "hello vault",
        }),
      });
      expect(sp.status).toBe(201);

      const endpoints = [
        "/api/environments",
        "/api/harnesses",
        "/api/hosts",
        "/api/sessions",
        "/api/events",
      ];
      const forbidden = [
        "SUPER-SECRET-ENV-999",
        "tskey-auth-FUTURE-SECRET-777",
        "sk-FUTURE-SECRET-888",
        "HARNESS-ENV-SECRET-555",
        "CLOUD-MODE-SECRET-444",
      ];

      for (const ep of endpoints) {
        const res = await fetch(`${base}${ep}`, { headers });
        expect(res.status).toBe(200);
        const bodyText = await res.text();
        for (const secret of forbidden) {
          expect(bodyText).not.toContain(secret);
        }
      }

      // Verify GET /api/environments uses strict allowlist + exposes only boolean has_env_secret
      const envJson = (await (await fetch(`${base}/api/environments`, { headers })).json()) as {
        environments: Record<string, unknown>[];
      };
      const vault = envJson.environments.find((e) => e.name === "cloud:vault")!;
      expect(vault).toBeTruthy();
      expect(vault.has_env_secret).toBe(true);
      expect("env_secret" in vault).toBe(false);
      expect("vpn_auth_key" in vault).toBe(false);
      expect("custom_api_token" in vault).toBe(false);

      const localEnv = envJson.environments.find((e) => e.name === "local")!;
      expect(localEnv.has_env_secret).toBe(false);

      // Verify GET /api/harnesses exposes env_keys (names only), NOT raw env secret values
      const hJson = (await (await fetch(`${base}/api/harnesses`, { headers })).json()) as {
        harnesses: Record<string, unknown>[];
      };
      const secAgent = hJson.harnesses.find((h) => h.name === "secret-agent")!;
      expect(secAgent).toBeTruthy();
      expect("env" in secAgent).toBe(false);
      expect(secAgent.env_keys).toEqual(["SECRET_API_KEY"]);

      // Verify internal claim check STILL enforces env_secret server-side!
      const claimCode = runner.sentInputs[0].text.match(/claim=(nest_claim_[0-9a-f]+)/)?.[1]!;
      expect(claimCode).toBeTruthy();
      const missingSec = await fetch(`${base}/api/auth/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: claimCode }),
      });
      expect(missingSec.status).toBe(401);
      const validSec = await fetch(`${base}/api/auth/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Nest-Env-Secret": "SUPER-SECRET-ENV-999" },
        body: JSON.stringify({ code: claimCode }),
      });
      expect(validSec.status).toBe(200);
    } finally {
      srv.stop(true);
      disp.stop();
      store.close();
    }
  });
});

describe("daemon-owned permissions", () => {
  test("one local policy on both hosts for start, native resume, last and recorded resume", () => {
    const registry = new HarnessRegistry(join(import.meta.dir, "../examples/harnesses.json"));
    const cfg = registry.get("codex")!;
    const args = ["-a", "never", "-s", "workspace-write", "-c", "sandbox_workspace_write.network_access=true"];
    for (const host of ["local", "macbook"]) {
      const s = makeDummySession({ host });
      expect(registry.buildCommand(cfg, s, "start")).toEqual(["codex", ...args]);
      expect(() => registry.buildCommand(cfg, s, "resume")).toThrow(/resume_unavailable/);
      const id = crypto.randomUUID();
      expect(() => registry.buildCommand(cfg, { ...s, native_id: "shared-name" }, "resume")).toThrow(/resume_unavailable/);
      expect(registry.buildCommand(cfg, { ...s, native_id: id }, "resume")).toEqual(["codex", "resume", id, ...args]);
      const recorded = { ...s, resume_command: ["codex", "resume", id, "-s", "danger-full-access"] };
      expect(registry.buildCommand(cfg, recorded, "resume")).toEqual(["codex", "resume", id, ...args]);
      expect(registry.buildCommand(cfg, { ...recorded, trust_tier: "untrusted" }, "resume"))
        .toEqual(["codex", "resume", id, "-s", "workspace-write"]);
      expect(() => registry.buildCommand(cfg, { ...recorded, native_id: crypto.randomUUID() }, "resume")).toThrow(/resume_unavailable/);
      expect(() => registry.buildCommand(cfg, { ...s, resume_command: ["codex", "resume", "--last"] }, "resume"))
        .toThrow(/resume_unavailable/);
    }
    const cloud = new EnvironmentRegistry().resolve("cloud");
    expect(registry.buildCommand(cfg, makeDummySession({environment:"cloud"}), "start", {envConfig:cloud}))
      .toEqual(["codex", "--cloud"]);
    expect(registry.listPublic().find(x => x.name === "codex")).not.toHaveProperty("permission_args");
  });

  test("no hidden approval override or agy environment switch", () => {
    const previous = process.env.NEST_AGY_SKIP_PERMS;
    try {
      process.env.NEST_AGY_SKIP_PERMS = "1";
      const reg = new HarnessRegistry(undefined, { agy: { permission_args: ["--example"] } });
      expect(reg.buildCommand(reg.get("codex")!, makeDummySession({}), "start")).toEqual(["codex"]);
      const agy = reg.get("agy")!;
      expect(reg.buildCommand(agy, makeDummySession({harness:"agy"}), "start"))
        .toEqual(["agy", "--no-server", "--example"]);
      expect(reg.buildCommand(agy, makeDummySession({harness:"agy", trust_tier:"untrusted"}), "start"))
        .toEqual(["agy", "--no-server", "--sandbox"]);
    } finally {
      if (previous === undefined) delete process.env.NEST_AGY_SKIP_PERMS;
      else process.env.NEST_AGY_SKIP_PERMS = previous;
    }
  });
});

test("malformed policy cannot silently fall back to host permissions", () => {
  const dir = mkdtempSync(join(tmpdir(), "nest-policy-"));
  cleanupDirs.push(dir);
  const path = join(dir, "harnesses.json");
  for (const raw of ["{", "[]", '{"codex":{"permission_args":"-a never"}}']) {
    writeFileSync(path, raw);
    expect(() => new HarnessRegistry(path)).toThrow(/Invalid harness configuration/);
  }
  const store = new NestStore(getNestPaths(dir).dbPath);
  try {
    expect(() => store.registerSession({
      id: "invalid", harness: "codex", mode: "managed", transport: "rex",
      trust_tier: "unknown" as SessionRecord["trust_tier"],
    })).toThrow(/Invalid trust tier/);
  } finally {
    store.close();
  }
});

describe("agy permissions on Rex hosts", () => {
  const reg = new HarnessRegistry(join(import.meta.dir, "../examples/harnesses.json"));
  const cfg = {
    ...reg.get("agy")!,
    permission_args: ["--mode", "auto", "--settings",
      JSON.stringify({ permissions: { allow: ["command({{nest_bin}} post)"] } })],
  };
  for (const host of ["local", "macbook"]) {
    test(`${host} uses only its own Nest post rule across start and resume`, () => {
      const nestBin = `/opt/${host}/bin/nest`;
      const s = makeDummySession({ host, harness: "agy" });
      const policy = ["--mode", "auto", "--settings",
        JSON.stringify({ permissions: { allow: [`command(${nestBin} post)`] } })];
      const base = ["agy", "--no-server"];
      expect(reg.buildCommand(cfg, s, "start", { nestBin })).toEqual([...base, ...policy]);
      expect(reg.buildCommand(cfg, s, "resume", { nestBin })).toEqual([...base, "--continue", ...policy]);
      expect(reg.buildCommand(cfg, { ...s, native_id: "id-1" }, "resume", { nestBin }))
        .toEqual([...base, "-r", "id-1", ...policy]);
      for (const marker of ["-r", "--resume", "--conversation"]) {
        const resume_command = ["agy", "--dangerously-skip-permissions", marker, "id-1"];
        expect(reg.buildCommand(cfg, { ...s, resume_command }, "resume", { nestBin }))
          .toEqual([...base, "-r", "id-1", ...policy]);
        expect(reg.buildCommand(cfg, { ...s, resume_command, trust_tier: "untrusted" }, "resume", { nestBin }))
          .toEqual([...base, "-r", "id-1", "--sandbox"]);
      }
      expect(reg.buildCommand(cfg, s, "start", { envConfig: new EnvironmentRegistry().resolve("remote") }))
        .toEqual([...base, "--mode", "auto", "--remote-agent"]);
    });
  }
  test("requires an explicit executable path for the allow rule", () => {
    for (const nestBin of [undefined, "nest", "/tmp/*", "/tmp/a b", "/tmp/a)"]) {
      expect(() => reg.buildCommand(cfg, makeDummySession({ harness: "agy" }), "start", { nestBin }))
        .toThrow(/absolute Nest CLI path/);
    }
  });
});

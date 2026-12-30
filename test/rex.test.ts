import { MONITOR_REVALUATION_PROMPT } from "../src/types.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { Dispatcher } from "../src/dispatcher.ts";
import { HarnessRegistry } from "../src/harnesses.ts";
import { getNestPaths } from "../src/paths.ts";
import { RexRuntime, type RexExecResult, type RexRunner } from "../src/rex.ts";
import { NestStore } from "../src/store.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface MockBlock {
  sessionId: string;
  blockId: string;
  alive: boolean;
  oscState: string | null;
  oscApp: string | null;
  oscMsg: string | null;
  oscUpdatedAt: string;
  resumeRecords: Record<string, unknown>[];
  fgName: string | null;
  cwd: string;
  capture: string;
  sentTexts: string[];
  sentKeys: string[];
  cmd: string[];
}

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

function createMockRex() {
  let seq = 0;
  const sessions = new Map<string, { id: string; label: string; blockIds: string[] }>();
  const blocks = new Map<string, MockBlock>();
  const closedBlocks: string[] = [];
  let nextBlockDefaults: Partial<MockBlock> = {
    oscState: "idle",
    oscUpdatedAt: "2026-12-25T13:00:00.000000+09:00",
    resumeRecords: [],
    capture: "› Ask Codex to do anything\n",
  };
  let processErrorOverride: RexExecResult | null = null;
  let closeErrorOverride: RexExecResult | null = null;
  let sendKeyOverride: ((blk: MockBlock, key: string, callCount: number) => RexExecResult | null) | null = null;
  let onSendKeyHook: ((blk: MockBlock, key: string) => void) | null = null;
  let sendKeyCalls = 0;
  let spawnCount = 0;

  const runner: RexRunner = {
    execSync(args, opts): RexExecResult {
      const cmd = args[0];
      if (cmd === "whoami") {
        return { status: 0, stdout: JSON.stringify({ rex_version: "1.0.1" }), stderr: "" };
      }
      if (cmd === "ls") {
        return {
          status: 0,
          stdout: JSON.stringify({
            sessions: [...sessions.values()].map((s) => ({ session_id: s.id, label: s.label })),
          }),
          stderr: "",
        };
      }
      if (cmd === "new") {
        spawnCount++;
        const label = args[1];
        const cwdIdx = args.indexOf("--cwd");
        const cwd = cwdIdx >= 0 ? args[cwdIdx + 1] : "/tmp";
        const ddIdx = args.indexOf("--");
        const launchCmd = ddIdx >= 0 ? args.slice(ddIdx + 1) : [];
        const sid = `session:mock-${++seq}`;
        const bid = `block:mock-${++seq}`;
        sessions.set(sid, { id: sid, label, blockIds: [bid] });
        blocks.set(bid, {
          sessionId: sid,
          blockId: bid,
          alive: true,
          oscState: nextBlockDefaults.oscState ?? "idle",
          oscApp: nextBlockDefaults.oscApp ?? "codex",
          oscMsg: nextBlockDefaults.oscMsg ?? null,
          oscUpdatedAt: nextBlockDefaults.oscUpdatedAt ?? "2026-12-25T13:00:00.000000+09:00",
          resumeRecords: nextBlockDefaults.resumeRecords ? [...nextBlockDefaults.resumeRecords] : [],
          fgName: nextBlockDefaults.fgName ?? "codex",
          cwd,
          capture: nextBlockDefaults.capture ?? "› Ask Codex to do anything\n",
          sentTexts: [],
          sentKeys: [],
          cmd: launchCmd,
        });
        return { status: 0, stdout: JSON.stringify({ session_id: sid }), stderr: "" };
      }
      if (cmd === "window" && args[1] === "new") {
        spawnCount++;
        const sIdx = args.indexOf("-s");
        const sid = args[sIdx + 1];
        const cwdIdx = args.indexOf("--cwd");
        const cwd = cwdIdx >= 0 ? args[cwdIdx + 1] : "/tmp";
        const ddIdx = args.indexOf("--");
        const launchCmd = ddIdx >= 0 ? args.slice(ddIdx + 1) : [];
        const bid = `block:mock-${++seq}`;
        sessions.get(sid)!.blockIds.push(bid);
        blocks.set(bid, {
          sessionId: sid,
          blockId: bid,
          alive: true,
          oscState: nextBlockDefaults.oscState ?? "idle",
          oscApp: nextBlockDefaults.oscApp ?? "codex",
          oscMsg: nextBlockDefaults.oscMsg ?? null,
          oscUpdatedAt: nextBlockDefaults.oscUpdatedAt ?? "2026-12-25T13:00:00.000000+09:00",
          resumeRecords: nextBlockDefaults.resumeRecords ? [...nextBlockDefaults.resumeRecords] : [],
          fgName: nextBlockDefaults.fgName ?? "codex",
          cwd,
          capture: nextBlockDefaults.capture ?? "› Ask Codex to do anything\n",
          sentTexts: [],
          sentKeys: [],
          cmd: launchCmd,
        });
        return { status: 0, stdout: JSON.stringify({ window_id: `win-${seq}` }), stderr: "" };
      }
      if (cmd === "block" && args[1] === "ls") {
        const sid = args[args.indexOf("-s") + 1];
        const s = sessions.get(sid);
        const list = (s?.blockIds ?? []).filter((b) => blocks.has(b)).map((b) => ({ block_id: b }));
        return { status: 0, stdout: JSON.stringify({ blocks: list }), stderr: "" };
      }
      if (cmd === "block" && args[1] === "rename") {
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd === "block" && args[1] === "close") {
        if (closeErrorOverride) return closeErrorOverride;
        const bid = args[2];
        if (!blocks.has(bid)) {
          return { status: 3, stdout: "", stderr: `Error: block target "${bid}" not found` };
        }
        closedBlocks.push(bid);
        blocks.delete(bid);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd === "block" && args[1] === "call") {
        const bid = args[args.indexOf("-b") + 1];
        const method = args[args.indexOf("-b") + 2];
        if (method === "process" && processErrorOverride) return processErrorOverride;
        const blk = blocks.get(bid);
        if (!blk) {
          return { status: 3, stdout: "", stderr: `Error: block target "${bid}" not found` };
        }
        if (method === "modes") {
          return { status: 0, stdout: JSON.stringify({ modes: [{ number: 2004, set: true }] }), stderr: "" };
        }
        if (method === "program_status") {
          const recs = blk.oscState
            ? [{ state: blk.oscState, app: blk.oscApp, msg: blk.oscMsg, updated_at: blk.oscUpdatedAt }]
            : [];
          return { status: 0, stdout: JSON.stringify({ records: recs }), stderr: "" };
        }
        if (method === "program_resume_records") {
          return { status: 0, stdout: JSON.stringify({ records: blk.resumeRecords }), stderr: "" };
        }
        if (method === "process") {
          return {
            status: 0,
            stdout: JSON.stringify({
              last_exit: blk.alive ? null : { code: 0 },
              foreground: { name: blk.fgName, cwd: blk.cwd },
            }),
            stderr: "",
          };
        }
      }
      if (cmd === "capture") {
        const bid = args[args.indexOf("-b") + 1];
        const blk = blocks.get(bid);
        return { status: blk ? 0 : 1, stdout: blk?.capture ?? "", stderr: "" };
      }
      if (cmd === "send") {
        const bid = args[args.indexOf("-b") + 1];
        const blk = blocks.get(bid);
        if (!blk) return { status: 1, stdout: "", stderr: "no block" };
        const input = opts?.input ?? args[args.length - 1];
        blk.sentTexts.push(input.replace(/^\x1b\[200~(.*)\x1b\[201~\r$/, "$1"));
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd === "send-key") {
        const bid = args[args.indexOf("-b") + 1];
        const key = args[args.length - 1];
        const blk = blocks.get(bid);
        if (!blk) return { status: 1, stdout: "", stderr: "no block" };
        sendKeyCalls++;
        if (sendKeyOverride) {
          const custom = sendKeyOverride(blk, key, sendKeyCalls);
          if (custom) return custom;
        }
        blk.sentKeys.push(key);
        onSendKeyHook?.(blk, key);
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
    spawnEvents() {
      return makeFakeProc();
    },
  };

  return {
    runner,
    sessions,
    blocks,
    closedBlocks,
    getSpawnCount: () => spawnCount,
    setProcessError(err: RexExecResult | null) {
      processErrorOverride = err;
    },
    setCloseError(err: RexExecResult | null) {
      closeErrorOverride = err;
    },
    setSendKeyOverride(fn: ((blk: MockBlock, key: string, callCount: number) => RexExecResult | null) | null) {
      sendKeyCalls = 0;
      sendKeyOverride = fn;
    },
    setOnSendKey(fn: ((blk: MockBlock, key: string) => void) | null) {
      onSendKeyHook = fn;
    },
    setNextBlock(d: Partial<MockBlock>) {
      nextBlockDefaults = { ...nextBlockDefaults, ...d };
    },
  };
}

describe("Unified Rex Runtime & Config-Driven Harnesses", () => {
  test("Adding a brand-new Coding Agent via harnesses.json works with zero code changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-harness-"));
    tempDirs.push(dir);
    const cfgPath = join(dir, "harnesses.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        "my-future-agent": {
          start_cmd: ["future-cli", "--tui"],
          resume_cmd: ["future-cli", "--resume", "{{native_id}}"],
          resume_last_cmd: ["future-cli", "--continue"],
          model_args: ["--model", "{{model}}"],
          untrusted_args: ["--read-only"],
          osc7501: false,
          app_names: ["future-cli"],
        },
      }),
    );

    const reg = new HarnessRegistry(cfgPath);
    const cfg = reg.get("my-future-agent")!;
    expect(cfg).toBeTruthy();
    expect(cfg.osc7501).toBe(false);
    expect(reg.matchByAppName(null, "future-cli")?.name).toBe("my-future-agent");

    const fakeSession = {
      id: "s1",
      group_id: "g1",
      host: "local",
      host_status: "online" as const,
      environment: "local",
      harness: "my-future-agent",
      provider: null,
      mode: "managed" as const,
      transport: "rex" as const,
      native_id: "conv-99",
      resume_command: null,
      rex_session_id: null,
      rex_block_id: null,
      cwd: "/tmp",
      model: "v5",
      description: "",
      state: "idle" as const,
      blocked_kind: null,
      state_reason: null,
      stop_outcome: null,
      trust_tier: "untrusted" as const,
      created_by: "human",
      handoff_to: null,
      last_activity_at: "",
      created_at: "",
      updated_at: "",
    };

    const warnings: string[] = [];
    const opts = { onWarning: (message: string) => warnings.push(message) };
    const plain = { ...cfg, model_args: [] };
    reg.buildCommand(plain, fakeSession, "resume", opts);
    reg.buildCommand(plain, { ...fakeSession, model: null }, "start", opts);
    expect(reg.buildCommand({ ...plain, start_cmd: ["future-cli", "--model={{model}}"] }, fakeSession, "start", opts))
      .toContain("--model=v5");
    expect(reg.buildCommand(cfg, fakeSession, "start", opts)).toEqual([
      "future-cli", "--tui", "--model", "v5", "--read-only",
    ]);
    expect(warnings).toEqual([]);
    reg.buildCommand(plain, fakeSession, "start", opts);
    expect(warnings).toEqual([expect.stringContaining("Requested model ignored")]);
    expect(reg.buildCommand(cfg, fakeSession, "resume")).toEqual([
      "future-cli", "--resume", "conv-99", "--model", "v5", "--read-only",
    ]);
    expect(reg.buildCommand(cfg, { ...fakeSession, native_id: null }, "resume")).toEqual([
      "future-cli", "--continue", "--model", "v5", "--read-only",
    ]);
  });

  test("OSC 7501 working deferral, blocked startup modal auto-queue, OSC 7577 resume, and quota halt stall detection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-rex-unit-"));
    tempDirs.push(dir);
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath);
    const mock = createMockRex();

    const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:7431", "/usr/local/bin/nest", {
      rexRunner: mock.runner,
      extraHarnesses: { agy: { startup_timeout_ms: 350 } },
    });
    // Zero submit/verify delay for fast deterministic test
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).submitDelayMs = 0;
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).verifySubmitDelayMs = 0;
    await dispatcher.start();

    // 1. Spawn agy hitting "Trust this folder?" (blocked) -> MUST NOT type into modal; queues session.init!
    mock.setNextBlock({
      oscState: "blocked",
      oscApp: "antigravity",
      oscMsg: "Trust this folder?",
      capture: "Do you trust the contents of this project?\n> Yes, I trust this folder\n",
    });
    const spBlocked = await dispatcher.spawnSession(
      { id: "agy-trust", harness: "agy", prompt: "Analyze experiment 1", group_id: "g1" },
      { kind: "admin", trustTier: "human" },
    );
    expect(spBlocked.session.state).toBe("blocked");
    const blk1 = mock.blocks.get(spBlocked.session.rex_block_id!)!;
    expect(blk1.sentTexts.length).toBe(0); // ZERO keys sent into trust modal!

    // Human clicks "Yes, I trust this folder" in Rex -> OSC 7501 emits idle -> initial prompt auto-delivers!
    blk1.oscState = "idle";
    blk1.oscMsg = null;
    blk1.capture = ">\n";
    dispatcher.rex.handleRexEventLine(
      JSON.stringify({
        type: "session_event",
        payload: {
          session_id: blk1.sessionId,
          event: {
            type: "block_event",
            payload: {
              block_id: blk1.blockId,
              name: "program_status_changed",
              payload: { record: { state: "idle", app: "antigravity" } },
            },
          },
        },
      }),
    );
    await dispatcher.drainOnce();
    expect(blk1.sentTexts.length).toBe(1);
    expect(blk1.sentTexts[0]).toContain("Analyze experiment 1");
    expect(blk1.sentKeys).toEqual(["enter"]);

    // 2. While working, incoming @mention MUST defer non-destructively (not overwrite/steer active turn!)
    blk1.oscState = "working";
    store.createPost({ author: "human", author_trust_tier: "human", body: "@agy-trust Follow-up task 2" });
    await dispatcher.drainOnce();
    expect(blk1.sentTexts.length).toBe(1); // still deferred!
    expect(dispatcher.hasRetryTimer()).toBe(true);

    // OSC 7501 emits "done" -> drains deferred Follow-up task 2 immediately!
    blk1.oscState = "done";
    dispatcher.rex.handleRexEventLine(
      JSON.stringify({
        type: "session_event",
        payload: {
          session_id: blk1.sessionId,
          event: {
            type: "block_event",
            payload: {
              block_id: blk1.blockId,
              name: "program_status_changed",
              payload: { record: { state: "done", app: "antigravity" } },
            },
          },
        },
      }),
    );
    await dispatcher.drainOnce();
    expect(blk1.sentTexts.length).toBe(2);
    expect(blk1.sentTexts[1]).toContain("[nest] wake: mention(");
    expect(blk1.sentTexts[1]).not.toContain("Follow-up task 2");

    // 3. Official Rex OSC 7577 program_resume_changed (no command in event) -> calls program_resume_records!
    blk1.resumeRecords = [
      {
        source: "detected",
        program: "agy",
        command: ["agy", "--no-server", "--mode", "auto"],
      },
      {
        chosen: true,
        trusted: true,
        program: "agy",
        rule: "agy",
        command: ["agy", "--no-server", "--mode", "auto", "-r", "conv-osc7577-abc"],
      },
    ];
    dispatcher.rex.handleRexEventLine(
      JSON.stringify({
        type: "session_event",
        payload: {
          session_id: blk1.sessionId,
          event: {
            type: "block_event",
            payload: {
              block_id: blk1.blockId,
              name: "program_resume_changed",
              payload: {
                reason: "report",
                records: [
                  { owner: { pid: 100, name: "agy" }, program: "agy", chosen: true, trusted: true, rule: "agy" },
                ],
              },
            },
          },
        },
      }),
    );
    expect(store.getSession("agy-trust")!.resume_command).toEqual([
      "agy", "--no-server", "--mode", "auto", "-r", "conv-osc7577-abc",
    ]);

    // owner_exited must NOT wipe out the captured resume command!
    blk1.resumeRecords = [];
    dispatcher.rex.handleRexEventLine(
      JSON.stringify({
        type: "session_event",
        payload: {
          session_id: blk1.sessionId,
          event: {
            type: "block_event",
            payload: {
              block_id: blk1.blockId,
              name: "program_resume_changed",
              payload: { reason: "owner_exited", records: [] },
            },
          },
        },
      }),
    );
    expect(store.getSession("agy-trust")!.resume_command).toEqual([
      "agy", "--no-server", "--mode", "auto", "-r", "conv-osc7577-abc",
    ]);

    // 4. Quota exhaustion line on screen during working -> done marks blocked(quota) and wakes Monitor!
    mock.setNextBlock({ oscState: "idle", oscApp: "codex", capture: "› Ask Codex\n" });
    const spMon = await dispatcher.spawnSession(
      { id: "mon-g1", harness: "codex", prompt: "standby", group_id: "g1" },
      { kind: "admin", trustTier: "human" },
    );
    const monBlk = mock.blocks.get(spMon.session.rex_block_id!)!;
    store.updateSession("mon-g1", { state: "idle" }, "test");
    store.updateGroup("g1", { monitor_enabled: true });

    blk1.oscState = "done";
    blk1.capture = "Error: Quota exceeded for Gemini Models (5h limit reached).\n>\n";
    dispatcher.rex.handleRexEventLine(
      JSON.stringify({
        type: "session_event",
        payload: {
          session_id: blk1.sessionId,
          event: {
            type: "block_event",
            payload: {
              block_id: blk1.blockId,
              name: "program_status_changed",
              payload: { record: { state: "done", app: "antigravity" } },
            },
          },
        },
      }),
    );
    await dispatcher.drainOnce();
    const afterQuota = store.getSession("agy-trust")!;
    expect(afterQuota.state).toBe("blocked");
    expect(afterQuota.blocked_kind).toBe("quota");
    expect(afterQuota.state_reason).toContain("Quota exceeded");
    // Monitor was woken once despite agy-trust being in blocked(quota)!
    expect(monBlk.sentTexts.some((t) => t.includes(MONITOR_REVALUATION_PROMPT))).toBe(true);

    // Regression P1: `nest sync` MUST preserve blocked:quota & state_reason while OSC stays done/idle
    dispatcher.syncAll({ importRex: false });
    const afterSync = store.getSession("agy-trust")!;
    expect(afterSync.state).toBe("blocked");
    expect(afterSync.blocked_kind).toBe("quota");
    expect(afterSync.state_reason).toContain("Quota exceeded");

    store.updateSession("mon-g1", { state: "idle" }, "test");
    const monBefore = monBlk.sentTexts.length;
    store.createPost({ author: "human", author_trust_tier: "human", body: "@agy-trust progress check?" });
    await dispatcher.drainOnce();
    expect(store.listDeliveries({ status: "pending", target_session: "agy-trust" }).length).toBe(1);
    expect(monBlk.sentTexts.length).toBe(monBefore);

    // Once the block actually starts working again, `nest sync` reflects recovery cleanly
    blk1.oscState = "working";
    dispatcher.syncAll({ importRex: false });
    expect(store.getSession("agy-trust")!.state).toBe("working");
    expect(store.getSession("agy-trust")!.blocked_kind).toBeNull();

    dispatcher.stop();
    store.close();
  });

  test("Attached human pane input-conflict guard, non-OSC-7501 fallback, and managed reopen on resume", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-rex-unit2-"));
    tempDirs.push(dir);
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath);
    const mock = createMockRex();

    const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:7431", "/usr/local/bin/nest", {
      rexRunner: mock.runner,
      extraHarnesses: {
        plaincli: {
          start_cmd: ["plain-cli"],
          resume_last_cmd: ["plain-cli", "--continue"],
          osc7501: false,
          startup_delay_ms: 10,
          send_cooldown_ms: 10,
          blocked_patterns: ["Allow command\\?"],
        },
      },
    });
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).submitDelayMs = 0;
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).verifySubmitDelayMs = 0;
    await dispatcher.start();

    // 1. Human-attached Codex pane with half-typed human input -> MUST defer to avoid clobbering input!
    mock.sessions.set("session:human", { id: "session:human", label: "my-work", blockIds: ["block:human-1"] });
    mock.blocks.set("block:human-1", {
      sessionId: "session:human",
      blockId: "block:human-1",
      alive: true,
      oscState: "idle",
      oscApp: "codex",
      oscMsg: null,
      oscUpdatedAt: "2026-12-25T13:00:00.000000+09:00",
      resumeRecords: [],
      fgName: "codex",
      cwd: "/fixture/work",
      capture: "› half typed human sentence...",
      sentTexts: [],
      sentKeys: [],
      cmd: ["codex"],
    });
    const syncRes = dispatcher.syncAll({ importRex: true, groupId: "human-grp" });
    expect(syncRes.rex.imported.length).toBe(1);
    const attachedId = syncRes.rex.imported[0];

    store.createPost({ author: "human", author_trust_tier: "human", body: `@${attachedId} FYI check result` });
    await dispatcher.drainOnce();
    expect(mock.blocks.get("block:human-1")!.sentTexts.length).toBe(0); // deferred while human is typing!

    // Human submits / clears prompt -> empty prompt matches -> delivery proceeds!
    mock.blocks.get("block:human-1")!.capture = "› Ask Codex to do anything\n";
    await dispatcher.drainOnce();
    expect(mock.blocks.get("block:human-1")!.sentTexts.length).toBe(1);

    // group stop MUST NEVER close human's attached block!
    await dispatcher.stopGroup("human-grp", "test");
    expect(mock.closedBlocks).not.toContain("block:human-1");

    // 2. Non-OSC-7501 harness spawns as "unknown", respects blocked_patterns, and auto-reopens on deliver after exit
    mock.setNextBlock({ oscState: null, oscApp: null, fgName: "plain-cli", capture: "plain-cli ready>\n" });
    const spPlain = await dispatcher.spawnSession(
      { id: "plain-1", harness: "plaincli", prompt: "hello plain", group_id: "g2" },
      { kind: "admin", trustTier: "human" },
    );
    expect(spPlain.session.state).toBe("unknown");
    const plainBlk = mock.blocks.get(spPlain.session.rex_block_id!)!;
    expect(plainBlk.sentTexts[0]).toContain("hello plain");

    // Simulate block closing, then @mention triggers auto-reopen with resume_last_cmd in the SAME Rex session!
    mock.blocks.delete(plainBlk.blockId);
    store.createPost({ author: "human", author_trust_tier: "human", body: "@plain-1 wake up after exit" });
    await dispatcher.drainOnce();
    const reopened = store.getSession("plain-1")!;
    expect(reopened.rex_session_id).toBe(plainBlk.sessionId);
    expect(reopened.rex_block_id).not.toBe(plainBlk.blockId);
    const newBlk = mock.blocks.get(reopened.rex_block_id!)!;
    expect(newBlk.cmd).toContain("--continue");
    expect(newBlk.sentTexts[0]).toContain("[nest] wake: mention(");
    expect(newBlk.sentTexts[0]).not.toContain("wake up after exit");

    // stopGroup must close managed block AND mark even idle managed sessions as stopped
    store.updateSession("plain-1", { state: "idle" }, "test");
    await dispatcher.stopGroup("g2", "cleanup");
    expect(store.getSession("plain-1")!.state).toBe("stopped");
    expect(mock.closedBlocks).toContain(newBlk.blockId);

    dispatcher.stop();
    store.close();
  });

  test("Regression P1 #1: Shared cwd refuses unsafe --last fallback unless OSC 7577 resume_command or native_id is present", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-rex-p1-resume-"));
    tempDirs.push(dir);
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath);
    const mock = createMockRex();

    const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:7431", "/usr/local/bin/nest", {
      rexRunner: mock.runner,
    });
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).submitDelayMs = 0;
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).verifySubmitDelayMs = 0;
    await dispatcher.start();

    // Two Codex sessions sharing the exact same repo cwd!
    const spA = await dispatcher.spawnSession(
      { id: "repo-a", harness: "codex", prompt: "Work A", group_id: "g-repo", cwd: dir },
      { kind: "admin", trustTier: "human" },
    );
    await dispatcher.spawnSession(
      { id: "repo-b", harness: "codex", prompt: "Work B", group_id: "g-repo", cwd: dir },
      { kind: "admin", trustTier: "human" },
    );

    // repo-a closes WITHOUT OSC 7577 resume_command or native_id -> MUST refuse --last fallback!
    const blkA = spA.session.rex_block_id!;
    mock.blocks.delete(blkA);
    store.updateSession("repo-a", { state: "stopped" }, "test");
    const spawnBefore = mock.getSpawnCount();

    const admin = { kind: "admin", trustTier: "human" } as const;
    await expect(dispatcher.resumeSession("repo-a", admin)).rejects.toThrow(/resume_unavailable/);
    expect(mock.getSpawnCount()).toBe(spawnBefore);

    // Once OSC 7577 resume_command IS recorded, reopening in the SAME shared cwd succeeds with exact argv!
    store.updateSession(
      "repo-a",
      { resume_command: ["codex", "resume", "019b1234-3333-7444-8111-123456789012", "-a", "never"] },
      "rex",
    );
    await dispatcher.resumeSession("repo-a", admin, "resume exact now");
    await dispatcher.drainOnce();
    expect(mock.getSpawnCount()).toBe(spawnBefore + 1);
    const reopenedBlk = mock.blocks.get(store.getSession("repo-a")!.rex_block_id!)!;
    expect(reopenedBlk.cmd).toContain("019b1234-3333-7444-8111-123456789012");
    expect(reopenedBlk.cmd).not.toContain("--last");

    dispatcher.stop();
    store.close();
  });

  test("Regression P1 #2: Fast turn (<verifySubmitDelayMs) with REAL delays does NOT resend Enter or revert to working", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-rex-p1-fast-"));
    tempDirs.push(dir);
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath);
    const mock = createMockRex();

    const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:7431", "/usr/local/bin/nest", {
      rexRunner: mock.runner,
    });
    // Enable REAL non-zero delays so the submit verification path actually executes!
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).submitDelayMs = 15;
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).verifySubmitDelayMs = 120;
    await dispatcher.start();

    let fastMode = true;
    let tsTick = 1;
    mock.setOnSendKey((blk, key) => {
      if (key !== "enter" || !fastMode) return;
      // Simulate agent starting working at +10ms and finishing done at +30ms (BEFORE 120ms check!)
      setTimeout(() => {
        blk.oscState = "working";
        blk.oscUpdatedAt = `2026-12-25T13:00:0${++tsTick}.000000+09:00`;
        dispatcher.rex.handleRexEventLine(
          JSON.stringify({
            type: "session_event",
            payload: {
              session_id: blk.sessionId,
              event: {
                type: "block_event",
                payload: {
                  block_id: blk.blockId,
                  name: "program_status_changed",
                  payload: { record: { state: "working", app: "codex", updated_at: blk.oscUpdatedAt } },
                },
              },
            },
          }),
        );
      }, 10);
      setTimeout(() => {
        blk.oscState = "done";
        blk.oscUpdatedAt = `2026-12-25T13:00:0${++tsTick}.000000+09:00`;
        dispatcher.rex.handleRexEventLine(
          JSON.stringify({
            type: "session_event",
            payload: {
              session_id: blk.sessionId,
              event: {
                type: "block_event",
                payload: {
                  block_id: blk.blockId,
                  name: "program_status_changed",
                  payload: { record: { state: "done", app: "codex", updated_at: blk.oscUpdatedAt } },
                },
              },
            },
          }),
        );
      }, 30);
    });

    // Fast Turn 1 on spawn -> must finish as idle with exactly 1 Enter key!
    const sp = await dispatcher.spawnSession(
      { id: "fast-codex", harness: "codex", prompt: "quick task 1", group_id: "g-fast" },
      { kind: "admin", trustTier: "human" },
    );
    const blk = mock.blocks.get(sp.session.rex_block_id!)!;
    expect(blk.sentKeys).toEqual(["enter"]);
    expect(store.getSession("fast-codex")!.state).toBe("idle");

    // Fast Turn 2 via mention delivery -> must ALSO stay idle with 1 additional Enter (total 2)!
    store.createPost({ author: "human", author_trust_tier: "human", body: "@fast-codex quick task 2" });
    await dispatcher.drainOnce();
    expect(blk.sentKeys).toEqual(["enter", "enter"]);
    expect(store.getSession("fast-codex")!.state).toBe("idle");

    // Flip side: when paste-burst truly swallows Enter (zero OSC status change), retry Enter DOES fire!
    fastMode = false;
    store.createPost({ author: "human", author_trust_tier: "human", body: "@fast-codex swallowed enter" });
    await dispatcher.drainOnce();
    expect(blk.sentKeys.length).toBe(4); // initial Enter + 1 retry Enter!

    dispatcher.stop();
    store.close();
  });

  test.each(["codex", "codex-low"])("long local Codex startup frames one paste and never retries Enter on unchanged idle (%s)", async (harness) => {
    const dir = mkdtempSync(join(tmpdir(), "nest-rex-paste-"));
    tempDirs.push(dir);
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath);
    const mock = createMockRex();
    const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:7431", "/usr/local/bin/nest", {
      rexRunner: mock.runner,
      extraHarnesses: { "codex-low": { start_cmd: ["codex", "-p", "cl32-low"], osc7501: true } },
    });
    Object.assign(dispatcher.rex, { submitDelayMs: 0, verifySubmitDelayMs: 5 });
    await dispatcher.start();
    const spawn = (id: string, prompt: string) => dispatcher.spawnSession(
      { id, harness, prompt, group_id: "g-paste" },
      { kind: "admin", trustTier: "human" },
    );
    try {
      const prompt = "x".repeat(3335);
      const sp = await spawn("long-first", prompt);
      const blk = mock.blocks.get(sp.session.rex_block_id!)!;
      expect(blk.sentTexts).toHaveLength(1);
      expect(blk.sentTexts[0].startsWith("\x1b[200~[nest session]")).toBe(true);
      expect(blk.sentTexts[0].endsWith(prompt + "\x1b[201~")).toBe(true);
      expect(blk.sentKeys).toEqual(["enter"]);
      await expect(spawn("escape-first", prompt + "\x1b[201~")).rejects.toThrow("Cannot safely paste");
      for (const other of mock.blocks.values()) {
        if (other !== blk) expect([other.sentTexts, other.sentKeys]).toEqual([[], []]);
      }
    } finally {
      dispatcher.stop();
      store.close();
    }
  });

  test("Regression P1 #3 & #4: Process query timeout never duplicates session; failed block close never marks stopped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-rex-p1-errors-"));
    tempDirs.push(dir);
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath);
    const mock = createMockRex();

    const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:7431", "/usr/local/bin/nest", {
      rexRunner: mock.runner,
    });
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).submitDelayMs = 0;
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).verifySubmitDelayMs = 0;
    await dispatcher.start();

    const sp = await dispatcher.spawnSession(
      { id: "safe-1", harness: "codex", prompt: "init", group_id: "g-err" },
      { kind: "admin", trustTier: "human" },
    );
    const origBlockId = sp.session.rex_block_id!;
    store.updateSession("safe-1", { state: "idle" }, "test");

    // #3: Process RPC timeout -> MUST defer without spawning duplicate!
    const spawnsBefore = mock.getSpawnCount();
    mock.setProcessError({ status: 1, stdout: "", stderr: "", timedOut: true, error: "ETIMEDOUT" });
    store.createPost({ author: "human", author_trust_tier: "human", body: "@safe-1 ping during timeout" });
    await dispatcher.drainOnce();
    expect(mock.getSpawnCount()).toBe(spawnsBefore);
    expect(store.getSession("safe-1")!.rex_block_id).toBe(origBlockId);
    const pend = store.listDeliveries({ status: "pending", target_session: "safe-1" });
    expect(pend.length).toBe(1);
    expect(pend[0].last_error).toContain("deferring without reopen");

    // Clear timeout -> delivers cleanly to original block!
    mock.setProcessError(null);
    await dispatcher.drainOnce();
    expect(mock.blocks.get(origBlockId)!.sentTexts.length).toBe(2);
    expect(store.getSession("safe-1")!.state).toBe("working");

    // #4: Failed block close -> MUST NOT mark session as stopped in DB!
    mock.setCloseError({ status: 1, stdout: "", stderr: "server error: close refused" });
    const stopFail = await dispatcher.stopGroup("g-err", "manual");
    expect(stopFail.failed_sessions.length).toBe(1);
    expect(stopFail.failed_sessions[0].session_id).toBe("safe-1");
    expect(store.getSession("safe-1")!.state).toBe("working"); // NOT falsely marked stopped!
    expect(store.listEvents(0, 100).some((e) => e.group_id === "g-err" && e.type === "session.stop_failed")).toBe(true);

    // Clear close error -> retry stop succeeds and marks stopped!
    mock.setCloseError(null);
    const stopOk = await dispatcher.stopGroup("g-err", "manual-retry");
    expect(stopOk.failed_sessions.length).toBe(0);
    expect(stopOk.stopped_sessions).toContain("safe-1");
    expect(store.getSession("safe-1")!.state).toBe("stopped");

    dispatcher.stop();
    store.close();
  });

  test("Regression P1 #3 & precision: Failed initial/retry Enter rolls back working state; prose mentioning rate limit is not a false quota block", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-rex-p1-enter-"));
    tempDirs.push(dir);
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath);
    const mock = createMockRex();

    const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:7431", "/usr/local/bin/nest", {
      rexRunner: mock.runner,
    });
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).submitDelayMs = 0;
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).verifySubmitDelayMs = 0;
    await dispatcher.start();

    const sp = await dispatcher.spawnSession(
      { id: "enter-test", harness: "codex", prompt: "init", group_id: "g-enter" },
      { kind: "admin", trustTier: "human" },
    );
    const blk = mock.blocks.get(sp.session.rex_block_id!)!;
    store.updateSession("enter-test", { state: "idle" }, "test");

    // Enable real submit verification delay
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).submitDelayMs = 10;
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).verifySubmitDelayMs = 60;

    // Case A: Initial send-key Enter fails -> MUST return failed and roll back state to idle (NOT working!)
    mock.setSendKeyOverride((_b, key) =>
      key === "enter" ? { status: 1, stdout: "", stderr: "rex send-key failed (initial)" } : null,
    );
    const resInitFail = await dispatcher.rex.deliver(store.getSession("enter-test")!, "msg A");
    expect(resInitFail.status).toBe("failed");
    expect(store.getSession("enter-test")!.state).toBe("idle");

    // Case B: Initial send-key succeeds (no OSC movement), retry send-key fails -> MUST return failed and roll back to idle!
    mock.setSendKeyOverride((_b, key, count) =>
      key === "enter" && count === 2
        ? { status: 1, stdout: "", stderr: "rex send-key failed (retry)" }
        : null,
    );
    const resRetryFail = await dispatcher.rex.deliver(store.getSession("enter-test")!, "msg B");
    expect(resRetryFail.status).toBe("failed");
    expect(resRetryFail.reason).toContain("retry");
    expect(store.getSession("enter-test")!.state).toBe("idle");

    // Case C: Ordinary prose mentioning "rate limit" and "usage limit" on done MUST NOT trigger false blocked:quota
    mock.setSendKeyOverride(null);
    store.updateSession("enter-test", { state: "working" }, "test");
    blk.oscState = "done";
    blk.capture =
      "I analyzed the API rate limit and usage limit documentation and compared how providers document limit behavior.\n› Ask Codex to do anything\n";
    dispatcher.rex.handleRexEventLine(
      JSON.stringify({
        type: "session_event",
        payload: {
          session_id: blk.sessionId,
          event: {
            type: "block_event",
            payload: {
              block_id: blk.blockId,
              name: "program_status_changed",
              payload: { record: { state: "done", app: "codex" } },
            },
          },
        },
      }),
    );
    expect(store.getSession("enter-test")!.state).toBe("idle");
    expect(store.getSession("enter-test")!.blocked_kind).toBeNull();

    dispatcher.stop();
    store.close();
  });
});

describe("quota and runtime lifecycle", () => {
  const admin = { kind: "admin", trustTier: "human" } as const;
  const reason = "Usage limit reached";
  async function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "nest-quota-"));
    tempDirs.push(dir);
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath);
    const mock = createMockRex();
    const d = new Dispatcher(store, paths, "http://127.0.0.1:7431", "/bin/nest", { rexRunner: mock.runner });
    Object.assign(d.rex, { submitDelayMs: 0, verifySubmitDelayMs: 60 });
    await d.start();
    function emitStatus(b: MockBlock, state: string, msg: string | null = null) {
      d.rex.handleRexEventLine(JSON.stringify({ type: "session_event", payload: {
        session_id: b.sessionId, event: { type: "block_event", payload: {
          block_id: b.blockId, name: "program_status_changed", payload: { record: { state, msg } },
        } },
      } }));
    }
    function status(b: MockBlock, state: string, msg: string | null = null, emit = true) {
      b.oscState = state;
      b.oscMsg = msg;
      b.oscUpdatedAt = new Date().toISOString();
      if (emit) emitStatus(b, state, msg);
    }
    const spawn = (id: string) => d.spawnSession({ id, group_id: "q", harness: "codex", prompt: id, cwd: "/tmp/" + id }, admin);
    const close = () => { d.stop(); store.close(); };
    return { d, mock, store, spawn, status, emitStatus, close };
  }

  test("stale idle during a wake cannot turn its OSC start into new work", async () => {
    const { d, store, mock, spawn, status, emitStatus, close } = await fixture();
    try {
      const { session } = await spawn("worker");
      const b = mock.blocks.get(session.rex_block_id!)!;
      const wakes = () => b.sentTexts.filter(text => text === MONITOR_REVALUATION_PROMPT).length;
      status(b, "done");
      store.updateGroup("q", { monitor_enabled: true });
      await d.drainOnce();
      expect(wakes()).toBe(1);
      status(b, "working", null, false);
      emitStatus(b, "idle");
      expect(store.getSession(session.id)?.state).toBe("working");
      status(b, "working");
      status(b, "done");
      await d.drainOnce();
      expect(wakes()).toBe(1);
      status(b, "working");
      status(b, "done");
      await d.drainOnce();
      expect(wakes()).toBe(2);
      status(b, "working");
      emitStatus(b, "done");
      status(b, "working");
      status(b, "done");
      await d.drainOnce();
      expect(wakes()).toBe(3);
    } finally { close(); }
  });

  test("concurrent drains skip a vanished block and never reopen a stopped or missing target", async () => {
    const { d, store, mock, spawn, status, close } = await fixture();
    try {
      const a = (await spawn("ready")).session;
      const b = (await spawn("missing")).session;
      const c = (await spawn("closed")).session;
      const ready = mock.blocks.get(a.rex_block_id!)!;
      status(ready, "done");
      status(mock.blocks.get(b.rex_block_id!)!, "done");
      mock.blocks.delete(b.rex_block_id!);
      mock.blocks.delete(c.rex_block_id!);
      store.updateSession("closed", { state: "stopped", stop_outcome: "stopped" });
      store.updateGroup("q", { monitor_enabled: true });
      await Promise.all(Array.from({ length: 8 }, () => d.drainOnce()));
      expect(ready.sentTexts.filter(t => t === MONITOR_REVALUATION_PROMPT)).toHaveLength(1);
      status(ready, "done");
      await d.drainOnce();
      expect(store.listDeliveries().map(x => [x.target_session, x.status])).toEqual([["ready", "delivered"]]);
      expect(mock.getSpawnCount()).toBe(3);
    } finally { close(); }
  });

  test("a target stopped after selection is never sent input or reopened", async () => {
    const { d, store, mock, spawn, status, close } = await fixture();
    try {
      const { session } = await spawn("worker");
      const block = mock.blocks.get(session.rex_block_id!)!;
      status(block, "done");
      store.onEvent(ev => {
        if (ev.type !== "group.all_idle") return;
        store.updateSession("worker", { state: "stopped", stop_outcome: "stopped" });
        mock.blocks.delete(block.blockId);
      });
      store.updateGroup("q", { monitor_enabled: true });
      await d.drainOnce();
      expect(mock.getSpawnCount()).toBe(1);
      expect(block.sentTexts).toHaveLength(1);
      expect(store.listDeliveries().map(d => d.status)).toEqual(["cancelled"]);
      expect(d.hasRetryTimer()).toBe(false);
    } finally { close(); }
  });

  test("fresh Rex working status vetoes an otherwise idle group", async () => {
    const { d, store, mock, spawn, status, close } = await fixture();
    try {
      for (const id of ["first", "latest"]) {
        const { session } = await spawn(id);
        status(mock.blocks.get(session.rex_block_id!)!, "done");
      }
      const block = mock.blocks.get(store.getSession("latest")!.rex_block_id!)!;
      status(block, "working", null, false);
      store.updateGroup("q", { monitor_enabled: true });
      await d.drainOnce();
      expect(store.getSession("latest")!.state).toBe("working");
      expect(store.listDeliveries()).toHaveLength(0);
      status(block, "done");
      await d.drainOnce();
      expect(store.listDeliveries().map(d => d.target_session)).toEqual(["first"]);
    } finally { close(); }
  });

  for (const state of ["working", "blocked", "screen"] as const) {
    test("older Rex " + state + " vetoes a newer idle target even before OSC arrives", async () => {
      const { d, store, mock, spawn, status, close } = await fixture();
      try {
        const a = (await spawn("older")).session;
        const b = (await spawn("latest")).session;
        const older = mock.blocks.get(a.rex_block_id!)!;
        const latest = mock.blocks.get(b.rex_block_id!)!;
        status(older, "done");
        status(latest, "done");
        if (state === "screen") older.capture = "Approve command?";
        else status(older, state, state === "blocked" ? "Approve this command" : null, false);
        store.updateGroup("q", { monitor_enabled: true });
        await d.drainOnce();
        expect(store.listDeliveries()).toHaveLength(0);
        expect(latest.sentTexts).toHaveLength(1);
        expect(store.getSession("older")!.state).toBe(state === "screen" ? "blocked" : state);
        older.capture = "› Ask Codex";
        status(older, "done");
        await d.drainOnce();
        expect(store.listDeliveries().map(x => x.status)).toEqual(["delivered"]);
      } finally { close(); }
    });
  }

  test("vanished selected block falls back once before input, without a reopen", async () => {
    const { d, store, mock, spawn, status, close } = await fixture();
    try {
      const a = (await spawn("older")).session;
      const b = (await spawn("latest")).session;
      const latest = mock.blocks.get(b.rex_block_id!)!;
      status(mock.blocks.get(a.rex_block_id!)!, "done");
      status(latest, "done");
      store.onEvent(ev => {
        if (ev.type === "group.all_idle") mock.blocks.delete(a.rex_block_id!);
      });
      store.updateGroup("q", { monitor_enabled: true });
      await Promise.all([d.drainOnce(), d.drainOnce()]);
      expect(latest.sentTexts.at(-1)).toBe(MONITOR_REVALUATION_PROMPT);
      expect(mock.getSpawnCount()).toBe(2);
      status(latest, "done");
      await d.drainOnce();
      const rows = store.listDeliveries();
      expect(rows.map(x => [x.target_session, x.status])).toEqual([["older", "cancelled"], ["latest", "delivered"]]);
      expect(new Set(rows.map(x => x.event_seq)).size).toBe(1);
    } finally { close(); }
  });

  test("malformed terminal modes reject the wake before writing and allow another target", async () => {
    const { d, store, mock, spawn, status, close } = await fixture();
    try {
      const a = (await spawn("older")).session;
      const b = (await spawn("latest")).session;
      const older = mock.blocks.get(a.rex_block_id!)!;
      const latest = mock.blocks.get(b.rex_block_id!)!;
      status(older, "done");
      status(latest, "done");
      const exec = mock.runner.execSync;
      mock.runner.execSync = (args, opts) =>
        args.includes("modes") && args.includes(older.blockId)
          ? { status: 0, stdout: '{"modes":[{"number":2004,"set":"false"}]}', stderr: "" }
          : exec(args, opts);
      store.updateGroup("q", { monitor_enabled: true });
      await d.drainOnce();
      expect(older.sentTexts).not.toContain(MONITOR_REVALUATION_PROMPT);
      expect(latest.sentTexts.at(-1)).toBe(MONITOR_REVALUATION_PROMPT);
      expect(store.listDeliveries().map(x => x.status)).toEqual(["cancelled", "delivered"]);
    } finally { close(); }
  });

  test("wake and submit share one write even when a mention arrives immediately afterward", async () => {
    const { d, store, mock, spawn, status, close } = await fixture();
    try {
      const { session } = await spawn("worker");
      const b = mock.blocks.get(session.rex_block_id!)!;
      status(b, "done");
      const writes: string[] = [];
      const exec = mock.runner.execSync;
      mock.runner.execSync = (args, opts) => {
        const result = exec(args, opts);
        if (args[0] === "send") {
          writes.push(opts!.input!);
          if (writes.length === 1) queueMicrotask(() => {
            store.updateGroup("q", { monitor_enabled: false });
            store.createPost({ author: "human", author_trust_tier: "human", body: "@worker new request" });
            status(b, "done");
          });
        }
        return result;
      };
      store.updateGroup("q", { monitor_enabled: true });
      await d.drainOnce();
      await d.drainOnce();
      expect(writes[0]).toBe("\x1b[200~" + MONITOR_REVALUATION_PROMPT + "\x1b[201~\r");
      expect(writes[1]).toContain("[nest] wake: mention(");
      expect(writes[1]).not.toContain("new request");
      expect(writes[1]).not.toContain(MONITOR_REVALUATION_PROMPT);
    } finally { close(); }
  });

  test("ambiguous wake write never retries, changes recipient, or arms a timer", async () => {
    const { d, store, mock, spawn, status, close } = await fixture();
    try {
      for (const id of ["one", "two"]) {
        const { session } = await spawn(id);
        status(mock.blocks.get(session.rex_block_id!)!, "done");
      }
      let attempts = 0;
      let target!: MockBlock;
      const exec = mock.runner.execSync;
      mock.runner.execSync = (args, opts) => {
        if (args[0] !== "send") return exec(args, opts);
        target = mock.blocks.get(args[args.indexOf("-b") + 1])!;
        attempts++;
        return { status: 1, stdout: "", stderr: "timed out", timedOut: true };
      };
      store.updateGroup("q", { monitor_enabled: true });
      await d.drainOnce();
      await d.drainOnce();
      status(target, "working");
      status(target, "done");
      await d.drainOnce();
      expect(attempts).toBe(1);
      expect(store.listDeliveries().map(d => d.status)).toEqual(["cancelled"]);
      expect(d.hasRetryTimer()).toBe(false);
    } finally { close(); }
  });

  test("duplicate spawn preserves the original block, group and token", async () => {
    const { d, mock, store, spawn, close } = await fixture();
    try {
      const original = await spawn("worker");
      await expect(d.spawnSession({
        id: " Worker ", group_id: "other", harness: "codex", prompt: "collision",
      }, admin)).rejects.toMatchObject({ status: 409 });
      await expect(spawn("worker")).rejects.toMatchObject({ status: 409 });
      expect(store.getSessionByToken(original.token)).toEqual(original.session);
      expect(mock.getSpawnCount()).toBe(1);
      await d.stopGroup("q");
      expect(mock.blocks.size).toBe(0);
    } finally { close(); }
  });

  test("late OSC from a closed block cannot revive a stopped worker", async () => {
    const { d, mock, store, spawn, status, close } = await fixture();
    try {
      const { session } = await spawn("worker");
      const old = mock.blocks.get(session.rex_block_id!)!;
      await d.stopGroup("q");
      store.resumeGroup("q");
      status(old, "working");
      expect(store.getSession("worker")).toMatchObject({ state: "stopped", stop_outcome: "stopped" });
    } finally { close(); }
  });

  for (const mode of ["spawn", "resume", "queued"] as const) {
    test("stop wins during submit verification: " + mode, async () => {
      const { d, mock, store, spawn, close } = await fixture();
      try {
        if (mode !== "spawn") {
          const { session } = await spawn("worker");
          mock.blocks.delete(session.rex_block_id!);
          store.updateSession("worker", { state: "stopped", stop_outcome: "stopped", native_id: crypto.randomUUID() });
        }
        Object.assign(d.rex, { verifySubmitDelayMs: 400 });
        let submitted!: () => void;
        const entered = new Promise<void>(resolve => { submitted = resolve; });
        mock.setOnSendKey((_, key) => { if (key === "enter") submitted(); });
        if (mode === "queued") {
          store.emitTargetedEvent({ type: "session.resume", source: "peer", source_trust_tier: "standard", target_session: "worker", payload: {} });
        }
        const operation = mode === "spawn" ? spawn("worker")
          : mode === "resume" ? d.resumeSession("worker", admin) : d.drainOnce();
        const result = operation.then(() => 200, err => err.status);
        await entered;
        if (mode === "resume") await d.stopAll();
        else await d.stopGroup("q");
        store.resumeGroup("q");
        const code = await result;
        expect(store.getSession("worker")).toMatchObject({ state: "stopped", stop_outcome: "stopped" });
        expect(mock.blocks.size).toBe(0);
        expect(code).toBe(mode === "queued" ? 200 : 409);
        if (mode === "queued") {
          expect(store.listDeliveries({ target_session: "worker" }).map(x => x.status)).toEqual(["cancelled"]);
        }
      } finally { close(); }
    });
  }

  for (const outcome of ["detached", "stop_unconfirmed"] as const) {
    test("late launch cannot overwrite " + outcome, async () => {
      const { d, store, spawn, close } = await fixture();
      try {
        d.rex.stopSession = async () => ({ ok: true, outcome });
        const result = spawn("worker").then(() => 200, err => err.status);
        await d.stopGroup("q");
        await result;
        expect(store.getSession("worker")).toMatchObject({
          state: "unknown", stop_outcome: outcome, rex_block_id: null, rex_session_id: null,
        });
      } finally { close(); }
    });
  }

  for (const emit of [true, false]) {
    test("10ms quota after submit retains reason and wakes Monitor once, event=" + emit, async () => {
      const { d, mock, store, spawn, status, close } = await fixture();
      try {
        await spawn("mon");
        store.updateSession("mon", { state: "idle" });
        store.updateGroup("q", { monitor_enabled: true });
        mock.setOnSendKey((b, key) => {
          if (key === "enter" && b.sentTexts[0].includes("id=worker ")) setTimeout(() => status(b, "done", reason, emit), 10);
        });
        const { session } = await spawn("worker");
        await d.drainOnce();
        expect([session.state, session.blocked_kind, session.state_reason]).toEqual(["blocked", "quota", reason]);
        expect(store.listDeliveries({ target_session: "worker" })).toHaveLength(0);
        const mon = mock.blocks.get(store.getSession("mon")!.rex_block_id!)!;
        expect(mon.sentTexts.filter(t => t.includes(MONITOR_REVALUATION_PROMPT))).toHaveLength(1);
      } finally { close(); }
    });
  }

  test("queued reopen submits exactly once even if the new turn immediately hits quota", async () => {
    const { d, mock, store, spawn, status, close } = await fixture();
    try {
      const { session } = await spawn("worker");
      mock.blocks.delete(session.rex_block_id!);
      store.updateSession("worker", { state: "stopped", stop_outcome: "stopped", native_id: crypto.randomUUID() });
      mock.setOnSendKey(b => { setTimeout(() => status(b, "blocked", reason), 10); });
      store.emitTargetedEvent({ type: "session.resume", source: "peer", source_trust_tier: "standard", target_session: "worker", payload: {} });
      await d.drainOnce();
      const current = store.getSession("worker")!;
      expect(current.blocked_kind).toBe("quota");
      expect(current.state_reason).toBe(reason);
      expect(store.listDeliveries({ target_session: "worker" }).map(x => x.status)).toEqual(["delivered"]);
      expect(mock.blocks.get(current.rex_block_id!)!.sentKeys).toEqual(["enter"]);
    } finally { close(); }
  });

  test("pending quota avoids all Rex probes until recovery", async () => {
    const { d, mock, store, spawn, status, close } = await fixture();
    try {
      const { session } = await spawn("worker");
      const b = mock.blocks.get(session.rex_block_id!)!;
      status(b, "done", reason);
      let probes = 0;
      const original = mock.runner.execSync;
      mock.runner.execSync = (args, opts) => { probes++; return original(args, opts); };
      store.createPost({ author: "human", author_trust_tier: "human", body: "@worker later" });
      await d.drainOnce();
      await d.drainOnce();
      expect(probes).toBe(0);
      expect(d.hasRetryTimer()).toBe(false);
      expect(store.listDeliveries({ target_session: "worker", status: "pending" })).toHaveLength(1);
      status(b, "idle");
      await d.drainOnce();
      expect(b.sentTexts).toHaveLength(2);
      expect(b.sentTexts[1]).toContain("[nest] wake: mention(");
      expect(b.sentTexts[1]).not.toContain("later");
    } finally { close(); }
  });

  test("pre-submit quota queues one init and manual resume delivers it exactly once", async () => {
    const { d, mock, store, spawn, close } = await fixture();
    try {
      mock.setNextBlock({ oscState: "blocked", oscMsg: reason });
      const { session } = await spawn("worker");
      const b = mock.blocks.get(session.rex_block_id!)!;
      await d.drainOnce();
      expect(b.sentTexts).toHaveLength(0);
      expect(store.listDeliveries({ target_session: "worker" }).map(x => x.event?.type)).toEqual(["session.init"]);
      expect(d.hasRetryTimer()).toBe(false);
      b.oscState = "idle";
      b.oscMsg = null;
      await d.resumeSession("worker", admin);
      await d.drainOnce();
      expect(b.sentTexts).toHaveLength(1);
      expect(b.sentTexts[0]).toStartWith("[nest session] id=worker ");
      expect(store.listDeliveries({ target_session: "worker", status: "delivered" })).toHaveLength(1);
    } finally { close(); }
  });

  test("admin reopen keeps unsent input, but never requeues a submitted approval wait", async () => {
    const { d, mock, store, spawn, status, close } = await fixture();
    try {
      const { session } = await spawn("worker");
      mock.blocks.delete(session.rex_block_id!);
      store.updateSession("worker", { state: "stopped", stop_outcome: "stopped", native_id: crypto.randomUUID() });
      mock.setNextBlock({ oscState: "blocked", oscMsg: reason });
      const reopened = await d.resumeSession("worker", admin, "resume once");
      expect(reopened.queued).toBe(true);
      const b = mock.blocks.get(reopened.session.rex_block_id!)!;
      expect(b.sentTexts).toEqual([]);
      status(b, "idle");
      await d.drainOnce();
      expect(b.sentTexts).toEqual(["resume once"]);
      mock.setNextBlock({ oscState: "idle", oscMsg: null });
      mock.setOnSendKey(block => { setTimeout(() => status(block, "blocked", "Approve this command"), 10); });
      const approval = await spawn("approval");
      expect(approval.session.blocked_kind).toBe("permission");
      expect(approval.session.state_reason).toBe("Approve this command");
      expect(store.listDeliveries({ target_session: "approval" })).toHaveLength(0);
    } finally { close(); }
  });

  test("manual resume preserves fast quota and uncertain submit cannot cause replay", async () => {
    const { d, mock, store, spawn, status, close } = await fixture();
    try {
      const { session } = await spawn("worker");
      mock.blocks.delete(session.rex_block_id!);
      store.updateSession("worker", { state: "stopped", stop_outcome: "stopped", native_id: crypto.randomUUID() });
      mock.setOnSendKey(b => { setTimeout(() => status(b, "done", reason), 10); });
      const resumed = await d.resumeSession("worker", admin, "manual");
      expect(resumed.session.blocked_kind).toBe("quota");
      expect(resumed.session.state_reason).toBe(reason);
      expect(store.listDeliveries({ target_session: "worker" })).toHaveLength(0);
      mock.blocks.delete(resumed.session.rex_block_id!);
      store.updateSession("worker", { state: "stopped", stop_outcome: "stopped", native_id: crypto.randomUUID() });
      mock.setSendKeyOverride(() => ({ status: 1, timedOut: true, stderr: "timed out", stdout: "" }));
      store.emitTargetedEvent({ type: "session.resume", source: "peer", source_trust_tier: "standard", target_session: "worker", payload: {} });
      await d.drainOnce();
      expect(store.listDeliveries({ target_session: "worker" }).map(x => x.status)).toEqual(["failed"]);
      expect(d.hasRetryTimer()).toBe(false);
    } finally { close(); }
  });

  test("two distinct stopped workers can resume concurrently", async () => {
    const { d, mock, store, spawn, close } = await fixture();
    try {
      for (const id of ["one", "two"]) {
        const { session } = await spawn(id);
        mock.blocks.delete(session.rex_block_id!);
        store.updateSession(id, { state: "stopped", stop_outcome: "stopped", native_id: crypto.randomUUID() });
      }
      await Promise.all([d.resumeSession("one", admin), d.resumeSession("two", admin)]);
      expect(mock.getSpawnCount()).toBe(4);
    } finally { close(); }
  });

  for (const state of ["done", "error"]) {
    test("restart parks a missed quota " + state, async () => {
      const { d, store, mock, spawn, status, close } = await fixture();
      try {
        const { session } = await spawn("worker");
        d.stop();
        const block = mock.blocks.get(session.rex_block_id!)!;
        status(block, state, state === "done" ? reason : null, false);
        if (state === "error") block.capture = reason;
        store.createPost({ author: "human", author_trust_tier: "human", body: "@worker pending" });
        await d.start();
        await d.drainOnce();
        expect(store.getSession("worker")).toMatchObject({ state: "blocked", blocked_kind: "quota" });
        expect(block.sentTexts).toHaveLength(1);
        expect(store.listDeliveries()[0].status).toBe("pending");
      } finally { close(); }
    });
  }

  test("closing a newly reopened block during queued resume never launches twice", async () => {
    const { d, store, mock, spawn, close } = await fixture();
    try {
      const { session } = await spawn("worker");
      mock.blocks.delete(session.rex_block_id!);
      store.updateSession("worker", { state: "stopped", native_id: crypto.randomUUID() });
      mock.setOnSendKey(b => {
        mock.blocks.delete(b.blockId);
        d.rex.handleRexEventLine(JSON.stringify({ type: "session_event", payload: {
          session_id: b.sessionId, event: { type: "block_closed", payload: { block_id: b.blockId } },
        } }));
      });
      store.emitTargetedEvent({ type: "session.resume", source: "peer", source_trust_tier: "standard", target_session: "worker", payload: {} });
      await d.drainOnce();
      await d.drainOnce();
      expect(store.getSession("worker")!.state).toBe("stopped");
      expect(store.listDeliveries()[0].status).toBe("cancelled");
      expect(mock.getSpawnCount()).toBe(2);
    } finally { close(); }
  });

  test("ambiguous missing method during recovery does not stop or cancel", async () => {
    const { d, store, mock, spawn, close } = await fixture();
    try {
      await spawn("worker");
      d.stop();
      mock.setProcessError({ status: 1, stdout: "", stderr: "block call: method not found" });
      store.createPost({ author: "human", author_trust_tier: "human", body: "@worker pending" });
      await d.start();
      await d.drainOnce();
      expect(store.getSession("worker")!.state).toBe("working");
      expect(store.listDeliveries()[0].status).toBe("pending");
    } finally { close(); }
  });

  test("startup reconciles missed local closes and idle transitions", async () => {
    const { d, store, mock, spawn, close } = await fixture();
    try {
      const gone = await spawn("gone");
      const live = await spawn("live");
      d.stop();
      mock.blocks.delete(gone.session.rex_block_id!);
      mock.blocks.get(live.session.rex_block_id!)!.oscState = "idle";
      await d.start();
      expect(store.getSession("gone")!.state).toBe("stopped");
      expect(store.getSession("live")!.state).toBe("idle");
    } finally { close(); }
  });

  test("Rex block_closed cancels queued work only for the matching block and host", async () => {
    const { d, store, spawn, close } = await fixture();
    try {
      const { session } = await spawn("worker");
      const event = JSON.stringify({ type: "session_event", payload: {
        session_id: session.rex_session_id, event: { type: "block_closed", payload: { block_id: session.rex_block_id } },
      } });
      const post = () => store.createPost({ author: "human", author_trust_tier: "human", body: "@worker update" });
      post();
      d.rex.handleRexEventLine(event, "other");
      expect(store.getSession("worker")!.state).toBe("working");
      d.rex.handleRexEventLine(event);
      expect(store.getSession("worker")!.state).toBe("stopped");
      expect(post().warnings.join()).toContain("stopped");
      await d.drainOnce();
      expect(store.listDeliveries({ target_session: "worker" }).map(x => x.status)).toEqual(["cancelled"]);
    } finally { close(); }
  });

  test("ordinary mention cannot reopen a stopped worker alongside another worker", async () => {
    const { d, mock, store, spawn, close } = await fixture();
    try {
      const { session } = await spawn("old");
      mock.blocks.delete(session.rex_block_id!);
      store.updateSession("old", { state: "stopped", stop_outcome: "stopped", native_id: "old-id" });
      await spawn("replacement");
      store.createPost({ author: "human", author_trust_tier: "human", body: "@old wake" });
      await d.drainOnce();
      expect(mock.getSpawnCount()).toBe(2);
      expect(store.listDeliveries({ target_session: "old" })).toHaveLength(0);
    } finally { close(); }
  });
});

test("mixed stop outcomes use the same reasons for each result, session and aggregate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nest-mixed-"));
  tempDirs.push(dir);
  const paths = getNestPaths(dir);
  const store = new NestStore(paths.dbPath);
  const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:0", "/bin/nest", { enableRex: false });
  try {
    const outcomes = ["stopped", "detached", "status_unavailable", "stop_unconfirmed", "stop_failed"] as const;
    for (const [index] of outcomes.entries()) {
      store.registerSession({ id: "s" + index, group_id: "team", mode: "managed", transport: "rex", harness: "codex" });
    }
    dispatcher.rex.stopSession = async session => {
      const outcome = outcomes[Number(session.id.slice(1))];
      return { ok: outcome !== "stop_failed", outcome };
    };
    const response = await dispatcher.stopGroup("team");
    expect(response.stopped_sessions).toEqual(["s0"]);
    expect(response.detached_sessions).toEqual(["s1"]);
    expect(response.stop_results).toHaveLength(5);
    for (const result of response.stop_results) {
      if (result.outcome === "stopped") continue;
      const stateReason = store.getSession(result.session_id)!.state_reason;
      expect(stateReason).toContain(result.reason);
      if (result.outcome === "status_unavailable") expect(response.status_unavailable_sessions[0].reason).toBe(result.reason);
      if (result.outcome === "stop_unconfirmed") expect(response.unconfirmed_sessions[0].reason).toBe(result.reason);
      if (result.outcome === "stop_failed") expect(response.failed_sessions[0].error).toBe(result.reason);
    }
  } finally { dispatcher.stop(); store.close(); }
});

test("wakeup notifications stay neutral and preview-free, report factual group state, and quote the CLI", () => {
  const dir = mkdtempSync(join(tmpdir(), "nest-mentions-"));
  tempDirs.push(dir);
  const paths = getNestPaths(dir);
  const store = new NestStore(paths.dbPath);
  const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:0", "/a b/it's/nest", { enableRex: false });
  try {
    const { session } = store.registerSession({ id: "worker", mode: "managed", transport: "rex", harness: "codex" });
    const send = (text: string, tags?: string[]) =>
      store.createPost({ author: "human", author_trust_tier: "human", body: text, tags }).post;
    const full = send("@worker secret body one " + "x".repeat(132), ["exp"]);
    const clipped = send("@worker secret body two " + "x".repeat(131) + "😀");
    const batch = store.listDeliveries({ target_session: session.id });
    const message = dispatcher.formatDeliveryPayload(session, batch);
    expect(message).toContain("[nest] wake: ");
    expect(message).toContain(`mention(post=#${full.id},topic=#${full.topic_id},from=@human,tags=#exp)`);
    expect(message).toContain(`mention(post=#${clipped.id},topic=#${clipped.topic_id},from=@human)`);
    expect(message).toContain("| state: group=default peers=0_working,1_idle topics=2 posts=2 unread=2 artifacts=0");
    expect(message).toContain("cli='/a b/it'\\''s/nest' --as worker");
    expect(message).not.toContain("secret body");
    expect(message).not.toContain("truncated");
    expect(message).not.toContain("reply --topic");
    expect(message).not.toContain("\\ud83d");
  } finally { dispatcher.stop(); store.close(); }
});

test("per-post delivery_mode overrides working_delivery (queue defers on send harness, steer sends on defer harness)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nest-deliver-mode-"));
  tempDirs.push(dir);
  const paths = getNestPaths(dir);
  const store = new NestStore(paths.dbPath);
  const mock = createMockRex();
  const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:0", "nest", {
    rexRunner: mock.runner,
    extraHarnesses: {
      "send-harness": { start_cmd: ["codex"], osc7501: true, working_delivery: "send" },
    },
  });
  Object.assign(dispatcher.rex, { submitDelayMs: 0, verifySubmitDelayMs: 0 });
  await dispatcher.start();
  try {
    const admin = { kind: "admin", trustTier: "human" } as const;
    const spDefer = await dispatcher.spawnSession({ id: "w-defer", harness: "codex", prompt: "init" }, admin);
    const spSend = await dispatcher.spawnSession({ id: "w-send", harness: "send-harness", prompt: "init" }, admin);
    const blkDefer = mock.blocks.get(spDefer.session.rex_block_id!)!;
    const blkSend = mock.blocks.get(spSend.session.rex_block_id!)!;
    blkDefer.oscState = "working";
    blkSend.oscState = "working";

    // 1. delivery_mode="queue" defers even on a working_delivery="send" harness
    store.createPost({ author: "human", author_trust_tier: "human", body: "@w-send queued msg", delivery_mode: "queue" });
    await dispatcher.drainOnce();
    expect(blkSend.sentTexts).toHaveLength(1);

    // 2. delivery_mode="steer" delivers immediately even on a working_delivery="defer" harness
    store.createPost({ author: "human", author_trust_tier: "human", body: "@w-defer steered msg", delivery_mode: "steer" });
    await dispatcher.drainOnce();
    expect(blkDefer.sentTexts).toHaveLength(2);
    expect(blkDefer.sentTexts[1]).toContain("[nest] wake: mention(");
  } finally { dispatcher.stop(); store.close(); }
});

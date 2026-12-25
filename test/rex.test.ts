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
  let nextBlockDefaults: Partial<MockBlock> = { oscState: "idle", capture: "› Ask Codex to do anything\n" };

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
        const bid = args[2];
        closedBlocks.push(bid);
        blocks.delete(bid);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd === "block" && args[1] === "call") {
        const bid = args[args.indexOf("-b") + 1];
        const method = args[args.indexOf("-b") + 2];
        const blk = blocks.get(bid);
        if (!blk) return { status: 1, stdout: "", stderr: "not found" };
        if (method === "program_status") {
          const recs = blk.oscState
            ? [{ state: blk.oscState, app: blk.oscApp, msg: blk.oscMsg }]
            : [];
          return { status: 0, stdout: JSON.stringify({ records: recs }), stderr: "" };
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
        blk.sentTexts.push(opts?.input ?? args[args.length - 1]);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd === "send-key") {
        const bid = args[args.indexOf("-b") + 1];
        const key = args[args.length - 1];
        const blk = blocks.get(bid);
        if (!blk) return { status: 1, stdout: "", stderr: "no block" };
        blk.sentKeys.push(key);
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
      harness: "my-future-agent",
      mode: "managed" as const,
      transport: "rex" as const,
      native_id: "conv-99",
      rex_session_id: null,
      rex_block_id: null,
      cwd: "/tmp",
      model: "v5",
      description: "",
      state: "idle" as const,
      trust_tier: "untrusted" as const,
      created_by: "human",
      spawn_depth: 0,
      last_read_seq: 0,
      turns_used: 0,
      created_at: "",
      updated_at: "",
    };

    expect(reg.buildCommand(cfg, fakeSession, "start")).toEqual([
      "future-cli", "--tui", "--model", "v5", "--read-only",
    ]);
    expect(reg.buildCommand(cfg, fakeSession, "resume")).toEqual([
      "future-cli", "--resume", "conv-99", "--model", "v5", "--read-only",
    ]);
    expect(reg.buildCommand(cfg, { ...fakeSession, native_id: null }, "resume")).toEqual([
      "future-cli", "--continue", "--model", "v5", "--read-only",
    ]);
  });

  test("OSC 7501 working deferral, blocked startup modal auto-queue, and turn budget enforcement", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-rex-unit-"));
    tempDirs.push(dir);
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath);
    const mock = createMockRex();

    const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:7431", "/usr/local/bin/nest", {
      rexRunner: mock.runner,
      extraHarnesses: { agy: { startup_timeout_ms: 350 } },
    });
    // Zero submit delay for fast unit tests
    (dispatcher.rex as unknown as { submitDelayMs: number }).submitDelayMs = 0;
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

    // OSC 7501 emits "done" -> increments turns_used, drains deferred Follow-up task 2 immediately!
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
    expect(store.getSession("agy-trust")!.turns_used).toBe(1);
    expect(blk1.sentTexts.length).toBe(2);
    expect(blk1.sentTexts[1]).toContain("Follow-up task 2");

    // 3. OSC 7577 capture stores native_id automatically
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
              payload: { record: { id: "conv-osc7577-abc" } },
            },
          },
        },
      }),
    );
    expect(store.getSession("agy-trust")!.native_id).toBe("conv-osc7577-abc");

    // 4. max_turns=2 budget auto-stops group and closes managed block!
    store.updateGroup("g1", { max_turns: 2 });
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
    await Bun.sleep(250);
    expect(store.getGroup("g1")!.stopped).toBe(true);
    expect(mock.closedBlocks).toContain(blk1.blockId);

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
    (dispatcher.rex as unknown as { submitDelayMs: number }).submitDelayMs = 0;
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
      fgName: "codex",
      cwd: "/Users/yuyoshimuta",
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
    expect(newBlk.sentTexts[0]).toContain("wake up after exit");

    // stopGroup must close managed block AND mark even idle managed sessions as stopped
    store.updateSession("plain-1", { state: "idle" }, "test");
    await dispatcher.stopGroup("g2", "cleanup");
    expect(store.getSession("plain-1")!.state).toBe("stopped");
    expect(mock.closedBlocks).toContain(newBlk.blockId);

    dispatcher.stop();
    store.close();
  });
});

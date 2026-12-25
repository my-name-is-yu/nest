import { MONITOR_REVALUATION_PROMPT } from "../src/types.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { Dispatcher } from "../src/dispatcher.ts";
import { getNestPaths } from "../src/paths.ts";
import type { RexExecResult, RexRunner } from "../src/rex.ts";
import { NestStore } from "../src/store.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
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

interface RemoteMockBlock {
  hostKey: string;
  sessionId: string;
  blockId: string;
  alive: boolean;
  oscState: string;
  app: string;
  cwd: string;
  cmd: string[];
  sentTexts: string[];
  sentKeys: string[];
}

function createMultiHostMockRex() {
  let seq = 0;
  const hostOnline = new Map<string, boolean>([
    ["local", true],
    ["https://mb.tail.ts.net", true],
  ]);
  const sessions = new Map<string, { hostKey: string; id: string; label: string; blockIds: string[] }>();
  const blocks = new Map<string, RemoteMockBlock>();
  const seenServerFlags: (string | null)[] = [];
  let failRemoteSendKeyWithTimeout = false;

  const runner: RexRunner = {
    execSync(rawArgs, opts): RexExecResult {
      let hostKey = "local";
      let args = rawArgs;
      if (rawArgs[0] === "-S" && rawArgs[1]) {
        hostKey = rawArgs[1];
        args = rawArgs.slice(2);
      }
      seenServerFlags.push(hostKey === "local" ? null : hostKey);

      if (!hostOnline.get(hostKey)) {
        return { status: 1, stdout: "", stderr: "dial tcp: connection refused (host asleep)", timedOut: true };
      }

      const cmd = args[0];
      if (cmd === "whoami") {
        return { status: 0, stdout: JSON.stringify({ rex_version: "1.0.1", endpoint: hostKey }), stderr: "" };
      }
      if (cmd === "hosts" && args[1] === "list") {
        return {
          status: 0,
          stdout: JSON.stringify({ hosts: [{ label: "macbook", endpoint: "https://mb.tail.ts.net" }] }),
          stderr: "",
        };
      }
      if (cmd === "ls") {
        const list = [...sessions.values()]
          .filter((s) => s.hostKey === hostKey)
          .map((s) => ({ session_id: s.id, label: s.label }));
        return { status: 0, stdout: JSON.stringify({ sessions: list }), stderr: "" };
      }
      if (cmd === "new") {
        const label = args[1];
        const ddIdx = args.indexOf("--");
        const launchCmd = ddIdx >= 0 ? args.slice(ddIdx + 1) : [];
        const cwdIdx = args.indexOf("--cwd");
        const cwd = cwdIdx >= 0 ? args[cwdIdx + 1] : "/Users/remote";
        const sid = `session:${hostKey === "local" ? "loc" : "mb"}-${++seq}`;
        const bid = `block:${hostKey === "local" ? "loc" : "mb"}-${++seq}`;
        sessions.set(sid, { hostKey, id: sid, label, blockIds: [bid] });
        blocks.set(bid, {
          hostKey,
          sessionId: sid,
          blockId: bid,
          alive: true,
          oscState: "idle",
          app: launchCmd.includes("agy") ? "antigravity" : "codex",
          cwd,
          cmd: launchCmd,
          sentTexts: [],
          sentKeys: [],
        });
        return { status: 0, stdout: JSON.stringify({ session_id: sid }), stderr: "" };
      }
      if (cmd === "block" && args[1] === "ls") {
        const sid = args[args.indexOf("-s") + 1];
        const s = sessions.get(sid);
        const list = (s?.blockIds ?? []).filter((b) => blocks.has(b)).map((b) => ({ block_id: b }));
        return { status: 0, stdout: JSON.stringify({ blocks: list }), stderr: "" };
      }
      if (cmd === "block" && args[1] === "call") {
        const bid = args[args.indexOf("-b") + 1];
        const method = args[args.indexOf("-b") + 2];
        const blk = blocks.get(bid);
        if (!blk || blk.hostKey !== hostKey) {
          return { status: 3, stdout: "", stderr: `Error: block target "${bid}" not found` };
        }
        if (method === "modes") {
          return { status: 0, stdout: JSON.stringify({ modes: [{ number: 2004, set: true }] }), stderr: "" };
        }
        if (method === "program_status") {
          return {
            status: 0,
            stdout: JSON.stringify({ records: [{ state: blk.oscState, app: blk.app, updated_at: "2026-12-25T14:00:00Z" }] }),
            stderr: "",
          };
        }
        if (method === "program_resume_records") {
          return { status: 0, stdout: JSON.stringify({ records: [] }), stderr: "" };
        }
        if (method === "process") {
          return {
            status: 0,
            stdout: JSON.stringify({
              last_exit: blk.alive ? null : { code: 0 },
              foreground: { name: blk.app, cwd: blk.cwd },
            }),
            stderr: "",
          };
        }
      }
      if (cmd === "capture") {
        return { status: 0, stdout: "› Ask Codex to do anything\n", stderr: "" };
      }
      if (cmd === "send") {
        const bid = args[args.indexOf("-b") + 1];
        const blk = blocks.get(bid);
        if (!blk) return { status: 1, stdout: "", stderr: "not found" };
        blk.sentTexts.push(opts?.input ?? "");
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd === "send-key") {
        if (hostKey !== "local" && failRemoteSendKeyWithTimeout) {
          return { status: 1, stdout: "", stderr: "context deadline exceeded", timedOut: true };
        }
        const bid = args[args.indexOf("-b") + 1];
        const blk = blocks.get(bid);
        if (!blk) return { status: 1, stdout: "", stderr: "not found" };
        blk.sentKeys.push(args[args.length - 1]);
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
    blocks,
    sessions,
    seenServerFlags,
    setOnline(hostKey: string, online: boolean) {
      hostOnline.set(hostKey, online);
    },
    setFailRemoteSendKey(v: boolean) {
      failRemoteSendKeyWithTimeout = v;
    },
  };
}

describe("Multi-Host Rex (Phase 2): Discovery, Remote Spawn, Sleep/Offline Separation & Reconciliation", () => {
  test("Auto-discovers Rex hosts, spawns on remote host with NEST_TOKEN + Tailnet URL, preserves state on sleep/offline, reconciles on wake, and never auto-resends uncertain deliveries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-multihost-"));
    tempDirs.push(dir);
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath);
    const mock = createMultiHostMockRex();

    const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:7431", "/local/bin/nest", {
      rexRunner: mock.runner,
      publicNestUrl: "https://yumac-mini.tail940ec4.ts.net:8445",
      extraHosts: {
        macbook: {
          endpoint: "https://mb.tail.ts.net",
          nest_bin: "/Users/yu/dev/nest/bin/nest",
          default_cwd: "/Users/yu/work",
        },
      },
    });
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).submitDelayMs = 0;
    (dispatcher.rex as unknown as { submitDelayMs: number; verifySubmitDelayMs: number }).verifySubmitDelayMs = 0;
    await dispatcher.start();

    // 1. Check hosts report lists both local and macbook as online
    const hosts = dispatcher.rex.checkHosts({ verbose: true });
    expect(hosts.map((h) => h.name)).toContain("local");
    expect(hosts.map((h) => h.name)).toContain("macbook");
    expect(hosts.find((h) => h.name === "local")!.resources?.cpu_cores).toBeGreaterThan(0);

    // 2. Spawn Monitor on local + Worker on macbook
    const spMon = await dispatcher.spawnSession(
      { id: "mon-mini", host: "local", harness: "codex", prompt: "monitor", group_id: "g-multi" },
      { kind: "admin", trustTier: "human" },
    );
    store.updateSession("mon-mini", { state: "idle" }, "test");
    const monBlk = mock.blocks.get(spMon.session.rex_block_id!)!;

    const spMb = await dispatcher.spawnSession(
      { id: "beta-mb", host: "macbook", harness: "agy", prompt: "run study", group_id: "g-multi" },
      { kind: "admin", trustTier: "human" },
    );
    expect(spMb.session.host).toBe("macbook");
    expect(spMb.session.host_status).toBe("online");
    expect(spMb.session.state).toBe("working");
    const mbBlk = mock.blocks.get(spMb.session.rex_block_id!)!;
    // Remote launch injects reachable Tailnet URL & session token directly (NOT local NEST_HOME!)
    expect(mbBlk.cmd.some((a) => a === "NEST_URL=https://yumac-mini.tail940ec4.ts.net:8445")).toBe(true);
    expect(mbBlk.cmd.some((a) => a.startsWith("NEST_TOKEN="))).toBe(true);
    expect(mbBlk.cmd.some((a) => a.startsWith("NEST_HOME="))).toBe(false);

    store.updateGroup("g-multi", { monitor_enabled: true });

    // 3. MacBook goes to sleep (offline)!
    mock.setOnline("https://mb.tail.ts.net", false);
    const hostsOffline = dispatcher.rex.checkHosts();
    expect(hostsOffline.find((h) => h.name === "macbook")!.status).toBe("offline");

    // Session MUST preserve its last observed state ("working") while host_status is "offline" (NEVER marked stopped!)
    const mbWhileAsleep = store.getSession("beta-mb")!;
    expect(mbWhileAsleep.state).toBe("working");
    expect(mbWhileAsleep.host_status).toBe("offline");

    // Monitor wakes ONCE because no online session is progressing
    await dispatcher.drainOnce();
    expect(monBlk.sentTexts.some((t) => t.includes(MONITOR_REVALUATION_PROMPT))).toBe(true);

    // Mentioning beta-mb while MacBook is asleep defers cleanly without duplicating/reopening
    const blocksBefore = mock.blocks.size;
    store.createPost({ author: "human", author_trust_tier: "human", body: "@beta-mb ping while asleep" });
    await dispatcher.drainOnce();
    expect(mock.blocks.size).toBe(blocksBefore);
    expect(store.listDeliveries({ status: "pending", target_session: "beta-mb" }).length).toBe(1);

    // 4. MacBook wakes back up! Actual Rex state is now "idle" -> reconciliation updates state and drains queued mention!
    mbBlk.oscState = "idle";
    mock.setOnline("https://mb.tail.ts.net", true);
    dispatcher.rex.probeHost("macbook");
    expect(store.getSession("beta-mb")!.host_status).toBe("online");
    expect(store.getSession("beta-mb")!.state).toBe("idle");

    // 5. Uncertain delivery protection: if remote host times out during send-key submit, mark permanently failed (no blind duplicate resend!)
    mock.setFailRemoteSendKey(true);
    await dispatcher.drainOnce();
    const failed = store.listDeliveries({ status: "failed", target_session: "beta-mb" });
    expect(failed.length).toBe(1);
    expect(failed[0].last_error).toContain("Delivery uncertain");
    expect(store.getSession("beta-mb")!.host_status).toBe("offline");

    dispatcher.stop();
    store.close();
  });

  test("Regression P1 #4: Vanished remote host NEVER falls back to local on hostArgs, deliver, resume, or stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-host-vanish-"));
    tempDirs.push(dir);
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath);

    let localExecCalls = 0;
    const runner: RexRunner = {
      execSync(rawArgs): RexExecResult {
        if (rawArgs[0] !== "-S") {
          if (rawArgs[0] === "whoami") {
            return { status: 0, stdout: JSON.stringify({ rex_version: "1.0.1" }), stderr: "" };
          }
          if (rawArgs[0] === "hosts" && rawArgs[1] === "list") {
            // Simulate MacBook missing from rex hosts list after daemon restart
            return { status: 0, stdout: JSON.stringify({ hosts: [] }), stderr: "" };
          }
          localExecCalls++;
        }
        return { status: 0, stdout: "{}", stderr: "" };
      },
      spawnEvents() {
        return makeFakeProc();
      },
    };

    // Pre-existing session in DB that belonged to "macbook" before daemon restart
    store.registerSession({
      id: "mb-research",
      group_id: "g-vanish",
      host: "macbook",
      harness: "codex",
      mode: "managed",
      transport: "rex",
      rex_session_id: "session:mb-old",
      rex_block_id: "block:mb-old",
      cwd: "/Users/yu/research",
      state: "stopped",
    });

    const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:7431", "/local/bin/nest", {
      rexRunner: runner,
    });
    await dispatcher.start();

    try {
      // 1. hostArgs returns null for unregistered remote host (never strips -S to local)
      expect(dispatcher.rex.hostArgs("macbook", ["session", "ls"])).toBeNull();
      expect(dispatcher.rex.hostArgs("local", ["session", "ls"])).toEqual(["session", "ls"]);

      const beforeLocal = localExecCalls;

      // 2. Delivering / resuming the macbook session must NOT touch local Rex!
      const del = await dispatcher.rex.deliver(store.getSession("mb-research")!, "hello");
      expect(del.status).toBe("deferred");
      expect(del.reason).toContain("not registered");
      expect(localExecCalls).toBe(beforeLocal);

      // 3. Stopping the macbook session must fail cleanly instead of closing anything on local!
      const stop = await dispatcher.rex.stopSession(store.getSession("mb-research")!);
      expect(stop.ok).toBe(false);
      expect(stop.error).toContain("not registered");
      expect(localExecCalls).toBe(beforeLocal);

      // 4. Syncing unregistered host marks it offline without calling local Rex
      const sync = dispatcher.rex.syncLiveBlocks({ host: "macbook" });
      expect(sync.offline_hosts).toEqual(["macbook"]);
      expect(localExecCalls).toBe(beforeLocal);
    } finally {
      dispatcher.stop();
      store.close();
    }
  });
});

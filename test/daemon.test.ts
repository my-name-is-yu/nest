import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NestStore } from "../src/store.ts";

function fixture(service = "daemon") {
  const home = mkdtempSync(join(tmpdir(), "nestd-"));
  const pidPath = join(home, "nestd.pid");
  const db = join(home, "nest.sqlite");
  const guard = join(home, "no-signals.js");
  writeFileSync(guard, 'process.kill = () => { throw new Error("unexpected CLI signal"); };');
  async function cli(...args: string[]) {
    const child = Bun.spawn([process.execPath, "--preload", guard, join(import.meta.dir, "../src/cli.ts"), service, ...args], {
      env: { PATH: process.env.PATH, NEST_HOME: home, NEST_NO_REX: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: await child.exited,
      out: await new Response(child.stdout).text(),
      err: await new Response(child.stderr).text(),
    };
  }
  return { home, db, pidPath, cli };
}

test("only the home owner can recover in-flight deliveries or report startup success", async () => {
  const { home, db, pidPath, cli } = fixture();
  const first = await cli("start", "--port", "0", "--json");
  expect(first.code).toBe(0);
  const { pid, url } = JSON.parse(first.out);
  const store = new NestStore(db);
  try {
    const add = (id: string) => store.registerSession({
      id, group_id: id, mode: "managed", transport: "rex", harness: "codex", state: "idle",
    });
    add("worker");
    add("watcher");
    store.updateSession("watcher", { state: "working" });
    store.updateSession("watcher", { state: "idle" });
    store.updateGroup("watcher", { monitor_enabled: true });
    store.createPost({ author: "human", author_trust_tier: "human", body: "@worker work" });
    expect(store.claimPendingBatch("worker")).toHaveLength(1);
    expect(store.claimIdleWake("watcher", () => true)).toBeDefined();
    const before = store.listDeliveries();
    for (const port of [new URL(url).port, "0"]) {
      const result = await cli("start", "--port", port, "--json");
      expect(result.code).toBe(1);
      expect(result.out).toBe("");
      expect(store.listDeliveries()).toEqual(before);
      expect(readFileSync(pidPath, "utf8").trim()).toBe(String(pid));
      expect((await fetch(`${url}/api/health`)).ok).toBe(true);
    }
    writeFileSync(pidPath, String(process.pid));
    const refused = await cli("stop");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("owner mismatch");
    expect(readFileSync(pidPath, "utf8")).toBe(String(process.pid));
  } finally {
    store.close();
    writeFileSync(pidPath, String(pid));
    const stopped = await cli("stop");
    expect(stopped.code).toBe(0);
    expect(existsSync(pidPath)).toBe(false);
    expect(existsSync(`${pidPath}.sock`)).toBe(false);
    rmSync(home, { recursive: true, force: true });
  }
});

test("daemon stop rejects unsafe PIDs, reports denial and waits for owner cleanup", async () => {
  const { home, pidPath, cli } = fixture();
  let denied = true;
  const control = Bun.serve({
    unix: `${pidPath}.sock`,
    fetch() {
      if (denied) return new Response("denied", { status: 403 });
      setTimeout(() => unlinkSync(pidPath), 200);
      return Response.json({ pid: process.pid });
    },
  });
  try {
    for (const value of ["", "0", "1", "-1", "2.5", "1e2", "not-a-pid"]) {
      writeFileSync(pidPath, value);
      const result = await cli("stop");
      expect(result.code).toBe(1);
      expect(result.err).toContain("Invalid nestd PID");
      expect(readFileSync(pidPath, "utf8")).toBe(value);
    }
    writeFileSync(pidPath, String(process.pid));
    const rejected = await cli("stop");
    expect(rejected.code).toBe(1);
    expect(rejected.err).toContain("403 denied");
    expect(existsSync(pidPath)).toBe(true);
    denied = false;
    expect((await cli("stop")).code).toBe(0);
    expect(existsSync(pidPath)).toBe(false);
  } finally {
    await control.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("a crash releases ownership and leaves stale state safe to replace", async () => {
  const { home, pidPath, cli } = fixture();
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/daemon.ts"), "--port", "0"], {
    env: { PATH: process.env.PATH, NEST_HOME: home, NEST_NO_REX: "1" },
    stdout: "pipe",
  });
  try {
    const { value } = await child.stdout.getReader().read();
    expect(JSON.parse(new TextDecoder().decode(value)).pid).toBe(child.pid);
    child.kill("SIGKILL");
    await child.exited;
    expect((await cli("stop")).code).toBe(1);
    expect(readFileSync(pidPath, "utf8").trim()).toBe(String(child.pid));
    expect((await cli("start", "--port", "0")).code).toBe(0);
    expect((await cli("stop")).code).toBe(0);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await child.exited;
    rmSync(home, { recursive: true, force: true });
  }
});

test("MCP startup verifies its own child and stop refuses a stale PID", async () => {
  const { home, cli } = fixture("mcp");
  const path = join(home, "nest-mcp.pid");
  const first = await cli("start", "--port", "0", "--json");
  expect(first.code).toBe(0);
  const { pid, mcp_url } = JSON.parse(first.out);
  try {
    expect((await cli("start", "--port", new URL(mcp_url).port)).code).toBe(1);
    writeFileSync(path, String(process.pid));
    expect((await cli("stop")).code).toBe(1);
    expect((await fetch(new URL("/healthz", mcp_url))).ok).toBe(true);
  } finally {
    writeFileSync(path, String(pid));
    expect((await cli("stop")).code).toBe(0);
    rmSync(home, { recursive: true, force: true });
  }
});

import { expect, test, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getNestPaths } from "../src/paths.ts";
import { NestStore } from "../src/store.ts";
import { Dispatcher } from "../src/dispatcher.ts";
import { createNestServer } from "../src/server.ts";
import { removeTree, sha256 } from "../src/cas.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "nest-http-"));
  const paths = getNestPaths(join(root, "home")),
    store = new NestStore(paths.dbPath);
  const dispatcher = new Dispatcher(store, paths, "http://localhost", "nest", {
    enableRex: false,
    customHandler: { spawn: async () => ({ state: "working" }), deliver: async () => ({ status: "delivered" }) },
  });
  const adminToken = "test-admin";
  const server = createNestServer({ host: "127.0.0.1", port: 0, adminToken, paths, store, dispatcher });
  const origin = "http://127.0.0.1:" + server.port;
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      if (!u.pathname.startsWith("/prefix/")) return new Response("prefix dropped", { status: 404 });
      return fetch(origin + u.pathname.slice(7) + u.search, {
        method: req.method,
        headers: req.headers,
        body: req.body ? await req.arrayBuffer() : undefined,
      });
    },
  });
  const base = "http://127.0.0.1:" + proxy.port + "/prefix";
  cleanup.push(async () => {
    await proxy.stop(true);
    await server.stop(true);
    dispatcher.stop();
    store.close();
    removeTree(root);
  });
  function register(id: string) {
    return store.registerSession({
      id,
      group_id: "g",
      mode: "managed",
      transport: "rex",
      harness: "codex",
      state: "working",
    }).token!;
  }
  function request(path: string, token: string, body?: unknown) {
    return fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: "Bearer " + token },
      body: JSON.stringify(body),
    });
  }
  function entry(x: string) {
    return { path: "nested/x", size: x.length, mode: 420 as const, sha256: store.cas.putBlob(Buffer.from(x)) };
  }
  return { root, store, base, adminToken, register, request, entry };
}
test("session allowlist, mixed fetch, ungranted emit, identity and strict fork", async () => {
  const { register, request, store, entry, base } = fixture();
  const token = register("agent");
  register("private");
  const secret = entry("secret");
  store.emitWorkspace("private", [secret]);
  for (const path of [
    "sessions",
    "events",
    "groups",
    "dag",
    "deliveries",
    "traces/1/tree",
    "harvest",
    "hosts",
    "harnesses",
    "environments",
    "usage",
    "admin/sync-rex",
    "health",
    "workspace/not-real",
    "cas/no",
  ])
    expect((await request("/api/" + path, token)).status).toBe(403);
  for (const path of ["sessions/spawn", "groups/g/stop", "harvest", "admin/sync-rex", "stop-all"])
    expect((await request("/api/" + path, token, {})).status).toBe(403);
  expect((await request("/api/workspace/sync", token, { session_id: "private" })).status).toBe(403);
  expect(await (await request("/api/workspace/sync", token, {})).json()).toMatchObject({
    slots: [],
    genesis_locked: true,
  });
  expect((await request("/api/workspace/fork", token, {})).status).toBe(409);
  for (const bad of ["prompt", "description", "model"])
    expect((await request("/api/workspace/fork", token, { [bad]: "bad" })).status).toBe(400);
  expect((await request("/api/workspace/emit", token, { entries: [secret] })).status).toBe(403);
  const hash = sha256("mine");
  const put = (body: string) =>
    fetch(base + "/api/cas/blob/" + hash, { method: "PUT", body, headers: { Authorization: "Bearer " + token } });
  expect((await put("wrong")).status).toBe(400);
  expect((await put("mine")).ok).toBe(true);
  const get = () => request("/api/cas/fetch-blobs", token, { sha256s: [hash, secret.sha256] });
  expect((await get()).status).toBe(403);
  expect((await request("/api/workspace/emit", token, { entries: [entry("mine")] })).ok).toBe(true);
  expect((await get()).status).toBe(403);
  expect((await request("/api/workspace/sync", token, {})).ok).toBe(true);
  expect((await get()).ok).toBe(true);
  expect((await request("/api/workspace/fork", token, { source: "slot-0" })).ok).toBe(true);
  expect(store.listSessions().find((s) => s.created_by === "agent")?.seed_tree_hash).toBe(
    store.trace(1).tree_hash,
  );
});
test("POSIX bootstrap with Node bundle through a reverse proxy, frozen mounts, rotation and harvest", async () => {
  const { root, base, store, register, request, adminToken, entry } = fixture();
  const env = {
    PATH: process.env.PATH!,
    NEST_BOOTSTRAP_DIR: root,
    NEST_HOME: join(root, "client"),
    NEST_URL: base + "///",
  };
  async function run(cmd: string[], overrides: Record<string, string> = {}, failure = false) {
    const child = Bun.spawn(cmd, { cwd: root, env: { ...env, ...overrides }, stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code !== +failure) throw Error(cmd.join(" ") + " " + err + " " + out);
    return failure ? err : out;
  }
  for (const key of ["input_tree_hash", "seed_work_tree_hash"])
    expect((await request("/api/groups/g", adminToken, { [key]: "a".repeat(64) })).status).toBe(400);
  const bundle = join(root, "nest.mjs");
  const cli = await request("/cli/nest.mjs", adminToken);
  expect(cli.ok).toBe(true);
  writeFileSync(bundle, await cli.text());
  const admin = (...args: string[]) => run(["node", bundle, ...args], { NEST_TOKEN: adminToken });
  await admin(
    "group",
    "set",
    "g",
    "--aperture",
    "1",
    "--cooldown",
    "0",
    "--max-sessions",
    "10",
    "--max-forks",
    "5",
    "--brief",
    "objective",
  );
  expect(store.getGroup("g")).toMatchObject({
    aperture_k: 1,
    encounter_cooldown_ms: 0,
    session_cap: 10,
    max_forks: 5,
    brief: "objective",
  });
  for (const n of ["in", "seed"]) {
    mkdirSync(join(root, n));
    writeFileSync(join(root, n, n), n);
  }
  await admin("group", "seed", "g", "--input", "in", "--work", "seed");
  const token = register("node-agent");
  expect((await request("/cli/nest.mjs", token)).ok).toBe(true);
  const claim = store.createSessionClaim("node-agent", { envSecret: "bound" });
  const script = join(root, "bootstrap.sh");
  writeFileSync(script, await (await fetch(base + "/cli/bootstrap?url=" + encodeURIComponent(base))).text());
  await run(["sh", script, claim.code], { NEST_ENV_SECRET: "bound" });
  expect(store.isValidUnusedClaim(claim.code)).toBeNull();
  const ws = join(root, "nest-ws-node-agent"),
    work = join(ws, "work"),
    input = join(ws, "input");
  const sessionEnv = {
    NEST_SESSION_ID: "node-agent",
    NEST_TOKEN: readFileSync(join(root, ".nest-session-node-agent.token"), "utf8"),
    NEST_WORK_DIR: work,
    NEST_INPUT_DIR: input,
  };
  const node = (...args: string[]) => run(["node", bundle, ...args], sessionEnv);
  expect(readlinkSync(join(root, "work"))).toBe(work);
  expect(readlinkSync(join(root, "input"))).toBe(input);
  expect(statSync(input).mode & 511).toBe(0o555);
  expect(statSync(join(input, "in")).mode & 511).toBe(0o444);
  expect(readFileSync(join(work, "seed"), "utf8")).toBe("seed");
  await node("init");
  for (const name of ["alpha", "beta"]) {
    register(name);
    store.emitWorkspace(name, [entry(name)]);
  }
  expect(JSON.parse(await node("sync")).slots).toEqual([]);
  writeFileSync(join(work, "mine"), "one");
  await node("emit");
  await run([join(root, "nest"), "sync"]);
  const slot = join(work, ".nest/peers/slot-0");
  const read = () => readFileSync(join(slot, "nested/x"), "utf8");
  const first = read();
  expect(statSync(slot).mode & 511).toBe(0o555);
  expect(statSync(join(slot, "nested/x")).mode & 511).toBe(0o444);
  expect(readFileSync(slot + ".diff", "utf8")).toContain("+" + first);
  expect(JSON.parse(readFileSync(slot + ".meta", "utf8")).lineage).toBe(first);
  expect(readFileSync(join(work, ".nest/horizon"), "utf8")).toContain("nested/x");
  await node("pin", "slot-0");
  store.emitWorkspace(first, [entry("updated")]);
  expect(read()).toBe(first);
  await node("sync");
  expect(read()).toBe("updated");
  expect(readFileSync(slot + ".diff", "utf8")).toContain("-" + first);
  await node("unpin", "0");
  writeFileSync(join(work, "mine"), "two");
  await node("emit");
  await node("sync");
  expect(read()).not.toBe("updated");
  for (const key of ["--prompt", "--description"])
    expect(await run(["node", bundle, "fork", key, "no"], sessionEnv, true)).toContain("400");
  const dag = JSON.parse(await admin("dag", "--group", "g", "--json"));
  expect(dag.traces).toHaveLength(5);
  await admin("harvest", "g", "out", "--all-traces");
  expect(readFileSync(join(root, "out/latest/node-agent/mine"), "utf8")).toBe("two");
  expect(readFileSync(join(root, "out/traces/t3_node-agent_s1/mine"), "utf8")).toBe("one");
  expect(JSON.parse(readFileSync(join(root, "out/dag.json"), "utf8"))).toEqual(dag);
}, 30000);

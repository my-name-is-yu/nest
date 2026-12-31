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
    customHandler: {
      spawn: async () => ({ state: "working" }),
      deliver: async () => ({ status: "delivered" }),
    },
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
    return {
      path: "nested/x",
      size: x.length,
      mode: 420 as const,
      sha256: store.cas.putBlob(Buffer.from(x)),
    };
  }
  return { root, store, dispatcher, base, adminToken, register, request, entry };
}
test("session allowlist, mixed fetch, ungranted emit, identity and strict fork", async () => {
  const { register, request, store, entry, base } = fixture();
  const token = register("agent");
  store.registerSession({
    id: "private",
    group_id: "other",
    harness: "codex",
    mode: "managed",
    transport: "rex",
  });
  const secret = entry("secret");
  store.grant("private", secret.sha256);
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
    "admin/refresh-rex",
    "health",
    "workspace/not-real",
    "cas/no",
  ])
    expect((await request("/api/" + path, token)).status).toBe(403);
  for (const path of ["sessions/spawn", "groups/g/stop", "harvest", "admin/refresh-rex", "stop-all"])
    expect((await request("/api/" + path, token, {})).status).toBe(403);
  expect((await request("/api/workspace/log", token, { session_id: "private" })).status).toBe(403);
  for (const [op, params] of Object.entries({
    log: { since: "t1" },
    search: { pattern: "x", trace: 1 },
    pull: { trace: "1" },
    diff: { from: "seed", to: "t1" },
    fork: { source: "t1" },
  }))
    expect((await request("/api/workspace/" + op, token, params)).status).toBe(404);
  for (const bad of ["prompt", "description", "model"])
    expect((await request("/api/workspace/fork", token, { [bad]: "bad" })).status).toBe(400);
  expect((await request("/api/workspace/emit", token, { entries: [secret] })).status).toBe(403);
  const hash = sha256("mine");
  const put = (body: string) =>
    fetch(base + "/api/cas/blob/" + hash, {
      method: "PUT",
      body,
      headers: { Authorization: "Bearer " + token },
    });
  expect((await put("wrong")).status).toBe(400);
  expect((await put("mine")).ok).toBe(true);
  const get = () => request("/api/cas/fetch-blobs", token, { sha256s: [hash, secret.sha256] });
  expect((await get()).status).toBe(403);
  expect((await request("/api/workspace/emit", token, { entries: [entry("mine")] })).ok).toBe(true);
  expect((await get()).status).toBe(403);
  const reader = register("reader");
  const hashes = { sha256s: [hash] };
  expect(await (await request("/api/cas/missing", reader, hashes)).json()).toEqual({ missing: [hash] });
  expect((await request("/api/cas/fetch-blobs", reader, hashes)).status).toBe(403);
  expect((await request("/api/workspace/pull", reader, { trace: 2 })).ok).toBe(true);
  expect((await request("/api/cas/fetch-blobs", reader, hashes)).ok).toBe(true);
  expect((await request("/api/workspace/fork", token, { source: "2" })).ok).toBe(true);
  expect(store.listSessions().find((s) => s.created_by === "agent")?.seed_tree_hash).toBe(
    store.trace(2).tree_hash,
  );
});
test("POSIX bootstrap with Node bundle through a reverse proxy, read-only pulls, local comparisons and harvest", async () => {
  const { root, base, store, register, request, adminToken, entry } = fixture();
  const env = {
    PATH: process.env.PATH!,
    NEST_BOOTSTRAP_DIR: root,
    NEST_HOME: join(root, "client"),
    NEST_URL: base + "///",
  };
  async function run(cmd: string[], overrides: Record<string, string> = {}, failure = false) {
    const child = Bun.spawn(cmd, {
      cwd: root,
      env: { ...env, ...overrides },
      stdout: "pipe",
      stderr: "pipe",
    });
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
  await admin("group", "set", "g", "--max-sessions", "10", "--max-forks", "5", "--brief", "objective");
  expect(store.getGroup("g")).toMatchObject({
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
    const e = entry(name);
    store.grant(name, e.sha256);
    store.emitWorkspace(name, [e]);
  }
  expect(await node("log", "--stat")).toContain("latest=t2 showing=2");
  expect(await node("search", "ALPHA", "--fixed", "--ignore-case", "--path", "nested/*")).toContain(
    "nested/x:1: alpha",
  );
  writeFileSync(join(work, "mine"), "one");
  await node("emit");
  await run([join(root, "nest"), "pull", "t1"]);
  const dest = join(work, ".nest/traces/t1");
  expect(statSync(dest).mode & 511).toBe(0o555);
  expect(statSync(join(dest, "nested/x")).mode & 511).toBe(0o444);
  expect(statSync(dest + ".json").mode & 511).toBe(0o444);
  expect(JSON.parse(readFileSync(dest + ".json", "utf8"))).toMatchObject({ trace_id: 1, author: "alpha" });
  const e = entry("updated");
  store.grant("alpha", e.sha256);
  store.emitWorkspace("alpha", [e]);
  expect(await node("diff", "t4^", "4")).toContain("-alpha\n");
  expect(await node("diff", "seed", "t1", "--path", "nested", "--stat")).toContain("nested/x | +1");
  expect(await node("diff", "2")).toContain("# diff work -> t2");
  writeFileSync(join(work, "mine"), "two");
  expect(await node("diff", "work")).toContain("-one");
  mkdirSync(join(work, "deep"));
  writeFileSync(join(work, "deep/test.ts"), "nested");
  writeFileSync(join(work, "root.ts"), "root");
  const filtered = await node("diff", "work", "--path", "**/*.ts");
  expect(filtered).toContain("root.ts");
  expect(filtered).toContain("deep/test.ts");
  expect(filtered).not.toContain("mine");
  removeTree(join(work, "deep"));
  removeTree(join(work, "root.ts"));
  expect(await run(["node", bundle, "search", "(a+)+$"], sessionEnv, true)).toContain("400");
  expect(
    await run(["node", bundle, "log"], { ...sessionEnv, NEST_URL: base.replace("/prefix", "") }, true),
  ).toContain("HTTP 404 prefix dropped");
  expect(store.cas.has(sha256("two"))).toBe(false);
  expect(await node("diff", "1", "work", "--path", "mine")).toContain("+two");
  const emitted = JSON.parse(await node("emit", "--json")).trace;
  expect(emitted.accessed_trace_ids).toEqual([1, 2, 3, 4]);
  expect(emitted.files_count).toBe(2);
  expect(readFileSync(join(dest, "nested/x"), "utf8")).toBe("alpha");
  for (const key of ["--prompt", "--description"])
    expect(await run(["node", bundle, "fork", key, "no"], sessionEnv, true)).toContain("400");
  const dag = JSON.parse(await admin("dag", "--group", "g", "--json"));
  expect(dag.traces).toHaveLength(5);
  await admin("harvest", "g", "out", "--all-traces");
  expect(readFileSync(join(root, "out/latest/node-agent/mine"), "utf8")).toBe("two");
  expect(readFileSync(join(root, "out/traces/t3_node-agent_s1/mine"), "utf8")).toBe("one");
  expect(JSON.parse(readFileSync(join(root, "out/dag.json"), "utf8"))).toEqual(dag);
}, 30000);

async function portablePeers() {
  const { root, base, store, dispatcher, register, request, adminToken } = fixture();
  const bundle = join(root, "nest.mjs");
  writeFileSync(bundle, await (await request("/cli/nest.mjs", adminToken)).text());
  function peer(id: string) {
    const token = register(id);
    const work = join(root, id, "work");
    mkdirSync(work, { recursive: true });
    async function run(...command: string[]) {
      const child = Bun.spawn(["node", bundle, ...command, "--json"], {
        cwd: work,
        env: {
          PATH: process.env.PATH!,
          NEST_URL: base,
          NEST_SESSION_ID: id,
          NEST_TOKEN: token,
          NEST_WORK_DIR: work,
          NEST_HOME: join(root, id),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (code) throw Error(err + out);
      return JSON.parse(out);
    }
    return { work, token, run };
  }
  return { store, request, peer, dispatcher };
}

test("portable Node emit records oversized omissions locally and in a peer's metadata", async () => {
  const { peer, store, request } = await portablePeers();
  const a = peer("a");
  const skipped = [{ path: "dummy.npz", size: 3 << 20, reason: "exceeds_max_file_bytes" }];
  for (const invalid of [
    [{ ...skipped[0], path: "../bad" }],
    [{ ...skipped[0], size: -1 }],
    [{ ...skipped[0], reason: "other" }],
    Array(257).fill(skipped[0]),
  ]) {
    expect(
      (await request("/api/workspace/emit", a.token, { session_id: "a", entries: [], skipped: invalid }))
        .status,
    ).toBe(400);
  }
  for (const path of ["learner.py", "test_falsify.py"]) writeFileSync(join(a.work, path), path);
  writeFileSync(join(a.work, "dummy.npz"), Buffer.alloc(3 << 20));
  const result = await a.run("emit");
  expect(result.skipped).toEqual(skipped);
  expect(store.cas.tree(result.trace.tree_hash).map((e) => e.path)).toEqual([
    "learner.py",
    "test_falsify.py",
  ]);
  expect(JSON.parse(readFileSync(join(a.work, ".nest/skipped"), "utf8"))).toEqual(skipped);
  await expect(a.run("emit")).rejects.toThrow("Empty diff (skipped 1 oversized files)");
  const b = peer("b");
  writeFileSync(join(b.work, "own"), "own");
  await b.run("emit");
  const pulled = await b.run("pull", "1");
  expect(JSON.parse(readFileSync(pulled.path + ".json", "utf8")).skipped_files).toEqual(skipped);
  expect((await b.run("log")).traces[0].skipped).toEqual(skipped);
  expect(JSON.parse(readFileSync(join(b.work, ".nest/skipped"), "utf8"))).toEqual([]);
});

test("Node bundle wake lifecycle: partial log, deferred observation, and confirmed delivery", async () => {
  const { peer, store, dispatcher } = await portablePeers();
  const a = peer("writer"),
    b = peer("reader");
  store.updateSession("reader", { state: "idle" });
  const publish = async (value: string) => {
    writeFileSync(join(a.work, "change.ts"), value);
    await a.run("emit");
  };
  await publish("first");
  await publish("second");
  await b.run("log", "--limit", "1");
  expect(store.session("reader").env_cursor_trace_id).toBe(0);
  store.stageWakes();
  expect(store.pendingTargetSessions()).toEqual(["reader"]);
  await b.run("search", "absent", "--trace", "t1");
  await dispatcher.drainOnce();
  expect(store.listDeliveries()[0].status).toBe("cancelled");
  await publish("third");
  await dispatcher.drainOnce();
  expect(store.session("reader").env_cursor_trace_id).toBe(3);
  expect(store.inWakeTurn("reader")).toBe(true);
  expect((await b.run("diff", "work", "t3", "--path", "**/*.ts")).diff).toContain("third");
});

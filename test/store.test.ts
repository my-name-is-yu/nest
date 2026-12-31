import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, readFileSync, statSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { NestStore } from "../src/store.ts";
import {
  EMPTY_TREE_HASH,
  matchPath,
  canonical,
  sha256,
  removeTree,
  snapshot,
  diffSummary,
  materialize,
} from "../src/cas.ts";
import { getNestPaths } from "../src/paths.ts";
import { Dispatcher } from "../src/dispatcher.ts";
const clean: (() => void)[] = [];
afterEach(() => {
  while (clean.length) clean.pop()!();
});
function fixture(stop: () => Promise<void> = async () => {}) {
  const root = mkdtempSync(join(tmpdir(), "nest-v4-"));
  const paths = getNestPaths(root),
    s = new NestStore(paths.dbPath);
  const messages: string[] = [];
  const d = new Dispatcher(s, paths, "http://localhost", "nest", {
    enableRex: false,
    customHandler: {
      stop,
      spawn: async (_, text) => {
        messages.push(text);
        return { state: "working" };
      },
      deliver: async (_, text) => {
        messages.push(text);
        return { status: "delivered" };
      },
    },
  });
  clean.push(() => {
    d.stop();
    s.close();
    removeTree(root);
  });
  s.ensureGroup("g");
  function add(id: string, group_id = "g") {
    return s.registerSession({
      group_id,
      id,
      harness: "codex",
      transport: "rex",
      mode: "managed",
      state: "working",
    }).session;
  }
  function entry(text: string, path = "x") {
    const data = Buffer.from(text);
    return { path, size: data.length, mode: 420 as const, sha256: s.cas.putBlob(data) };
  }
  function emit(id: string, text = id, path = "x") {
    const e = entry(text, path);
    s.grant(id, e.sha256);
    return s.emitWorkspace(id, [e]).trace;
  }
  return { root, s, d, add, entry, emit, messages };
}
test("canonical paths, caps, ignored paths, executable modes and bounded unified diffs", () => {
  const { s, root, entry } = fixture();
  const dir = join(root, "files");
  mkdirSync(dir);
  for (const name of [".nest", ".git", "node_modules", ".venv", "__pycache__", "a.pyc", "a.pyo", ".DS_Store"])
    writeFileSync(join(dir, name), "ignore");
  symlinkSync("/etc", join(dir, "link"));
  writeFileSync(join(dir, "run"), "hello", { mode: 0o755 });
  const tree = snapshot(dir).entries;
  expect(tree).toEqual([{ ...entry("hello", "run"), mode: 493 }]);
  for (const p of ["../x", "/x", "a/../x", "a//b", ".nest/a", ".NEST/x", ".GIT/config", "a/.git/x", "a\\x"])
    expect(() => canonical([entry("x", p)])).toThrow();
  expect(() => canonical([entry("a"), entry("b", "x/foo")])).toThrow();
  expect(() => canonical([entry("a", "foo"), entry("b", "FOO")])).toThrow();
  expect(() => canonical([entry("a", "a/x"), entry("b", "A")])).toThrow();
  for (const [size, count] of [
    [(8 << 20) + 1, 1],
    [8 << 20, 5],
    [0, 513],
  ])
    expect(() =>
      canonical(Array.from({ length: count }, (_, i) => ({ ...tree[0], path: "bad" + i, size }))),
    ).toThrow(/bad/);
  expect(sha256("[]")).toBe(EMPTY_TREE_HASH);
  expect(s.cas.putTree([entry("a", "z"), entry("b")])).toBe(s.cas.putTree([entry("b"), entry("a", "z")]));
  const ro = join(root, "ro");
  for (let i = 0; i < 2; i++) materialize(ro, tree, (h) => s.cas.read(h));
  expect(statSync(join(ro, "run")).mode & 511).toBe(365);
  const diff = diffSummary([entry("before\n")], [entry("after\n")], s.cas);
  expect(diff.diff).toContain("@@ -1,1 +1,1 @@\n-before\n+after");
  expect(diff.stat).toContain("+1 -1");
  expect(diffSummary([], [entry("x\0secret")], s.cas).diff).toContain("Binary/large");
  const big = diffSummary([], [entry(("x".repeat(240) + "\n").repeat(500))], s.cas);
  expect(big.diff).toContain("diff truncated");
  expect(Buffer.byteLength(big.diff)).toBeLessThanOrEqual(65536);
});
test("local spawn and promptless forks inherit snapshots without repeated emits", async () => {
  const { s, d, root, messages, emit, entry } = fixture();
  s.updateGroup("g", {
    brief: "Shared work",
    seed_work_tree_hash: s.cas.putTree([entry("seed")]),
    max_forks: 3,
  });
  const { session } = await d.spawnSession(
    { group_id: "g", id: "parent", prompt: "private context" },
    { kind: "admin", trustTier: "human" },
  );
  expect(session.cwd).toBe(join(root, "workspaces/g/parent/work"));
  const t = emit("parent");
  await d.forkSession("parent");
  const child = s.listSessions().find((x) => x.id !== "parent")!;
  expect(readFileSync(join(child.cwd, "x"), "utf8")).toBe("parent");
  expect(emit(child.id).parent_id).toBe(t.id);
  expect(messages[1]).toContain("Shared objective: Shared work");
  expect(messages[1]).not.toMatch(/Entry context|private context|created_by/);
  await d.forkSession("parent", "clean");
  const fresh = s.listSessions().find((x) => x.id !== "parent" && x.id !== child.id)!;
  expect(readFileSync(join(fresh.cwd, "x"), "utf8")).toBe("seed");
  emit("parent", "third");
  await expect(d.forkSession("parent")).rejects.toThrow(/limit/);
});

test("LRU hibernation frees capacity while preserving snapshots", async () => {
  const { d, s, add, emit } = fixture();
  d.idleHibernationGraceMs = 0;
  for (const id of ["old", "recent"]) {
    add(id);
    emit(id);
  }
  for (const id of ["old", "recent"]) s.updateSession(id, { state: "idle", native_id: id });
  s.db.query("UPDATE sessions SET updated_at='2000-01-01T00:00:00.000Z' WHERE id='old'").run();
  s.updateGroup("g", { session_cap: 2 });
  await d.spawnSession({ id: "new", group_id: "g" }, { kind: "admin", trustTier: "human" });
  expect(s.session("old")).toMatchObject({ state: "stopped", stop_outcome: "hibernated", emit_seq: 1 });
  expect(s.session("recent").state).toBe("idle");
  expect(s.countActiveRexSessions("g")).toBe(2);
});

test("group stops run concurrently and report in session order", async () => {
  const releases: (() => void)[] = [];
  const { s, d, add } = fixture(() => new Promise<void>((resolve) => releases.push(resolve)));
  for (const id of ["a", "b", "c", "d", "e", "f"]) add(id);
  const order = s.listSessions({ group_id: "g" }).map((session) => session.id);
  const stopping = d.stopGroup("g");
  expect(releases).toHaveLength(6);
  for (const release of releases.reverse()) release();
  expect((await stopping).stop_results.map((result) => result.session_id)).toEqual(order);
});

test("tree limits skip largest files first, breaking ties by descending path", () => {
  const { root } = fixture();
  const dir = join(root, "files");
  mkdirSync(dir);
  for (const [name, size] of [
    ["a", 1],
    ["b", 4],
    ["c", 4],
  ] as const)
    writeFileSync(join(dir, name), Buffer.alloc(size));
  const limits = { NEST_MAX_TREE_FILES: "2", NEST_MAX_TREE_BYTES: "3" };
  for (const [key, value] of Object.entries(limits)) {
    const before = process.env[key];
    clean.push(() => {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    });
    process.env[key] = value;
  }
  expect(() => snapshot(dir)).toThrow();
  const snap = snapshot(dir, { autoSkip: true });
  expect(snap.entries.map((e) => e.path)).toEqual(["a"]);
  expect(snap.blobs.size).toBe(1);
  expect(snap.skipped).toEqual([
    { path: "b", size: 4, reason: "exceeds_max_tree_bytes" },
    { path: "c", size: 4, reason: "exceeds_max_tree_files" },
  ]);
});

test("history filters, immutable access records and identical peer snapshots", () => {
  const { s, add, emit } = fixture();
  add("a");
  add("b");
  add("reader");
  emit("a", "one");
  emit("a", "two");
  emit("b", "two");
  expect(() => emit("b", "two")).toThrow("Empty diff");
  s.updateSession("a", { state: "retired" });
  const log = (f: Parameters<NestStore["logWorkspace"]>[1]) =>
    s.logWorkspace("reader", f).traces.map((t) => t.id);
  expect(log({ author: "a", since: "t1" })).toEqual([2]);
  expect(log({ ancestors: 2 })).toEqual([1, 2]);
  expect(log({ leaves: true })).toEqual([2, 3]);
  expect(log({ limit: 2 })).toEqual([2, 3]);
  expect(s.logWorkspace("reader", { stat: true }).traces[1].stat).toContain("+1 -1");
  expect(log({ unaccessed: true })).toEqual([1, 2, 3]);
  s.pullWorkspace("reader", "t3");
  s.pullWorkspace("reader", 3);
  expect(log({ unaccessed: true })).toEqual([1, 2]);
  expect(s.dag("g").accesses).toContainEqual(
    expect.objectContaining({ kind: "pull", trace_id: 3, access_count: 2 }),
  );
  const first = emit("reader", "two");
  expect(first.accessed_trace_ids).toEqual([3]);
  s.diffWorkspace("reader", { from: "self", to: "1" });
  expect(emit("reader", "next").accessed_trace_ids).toEqual([1, 3, 4]);
  expect(s.trace(first.id)).toEqual(first);
});
test("search scans each path and digest once and records only surfaced versions", () => {
  const { s, entry, add, emit } = fixture();
  add("a");
  add("b");
  add("reader");
  const file = entry("A.b\nA.b", "dir/file.txt");
  s.grant("a", file.sha256);
  for (const value of ["1", "2", "3"]) {
    const n = entry(value);
    s.grant("a", n.sha256);
    s.emitWorkspace("a", [file, n]);
  }
  emit("b", "Axb", "bin");
  const search = (pattern: string, f = {}) => s.searchWorkspace("reader", { pattern, ...f }).matches;
  expect(search("a.b", { fixed: true, ignore_case: true, path: "**/*.txt" })).toEqual(
    [1, 2].map((line) => ({
      origin_trace_id: 1,
      origin_author: "a",
      latest_trace_id: 3,
      author: "a",
      path: "dir/file.txt",
      line,
      text: "A.b",
    })),
  );
  expect(emit("reader", "report").accessed_trace_ids).toEqual([1, 3]);
  expect(search("^A.b$")).toHaveLength(3);
  expect(search("file", { trace: "t2" })[0]).toMatchObject({ line: null, origin_trace_id: 2 });
  for (const filter of [{ heads: true }, { leaves: true }])
    expect(search("A", { ...filter, limit: 1 })[0].origin_trace_id).toBe(3);
  expect(search("A.b", { fixed: true, path: "bin" })).toEqual([]);
  expect(() => search("[")).toThrow();
  expect(s.listEvents().some((e) => e.type === "workspace.search")).toBe(true);
});
test("registration, own work and observed peer changes never trigger wakes", async () => {
  const { s, d, add, emit, messages } = fixture();
  add("solo");
  emit("solo");
  s.updateSession("solo", { state: "idle" });
  await d.drainOnce();
  for (const id of ["log", "pull", "diff", "search"]) expect(add(id).env_cursor_trace_id).toBe(1);
  emit("solo", "updated");
  s.logWorkspace("log", { author: "solo" });
  s.pullWorkspace("pull", 2);
  s.diffWorkspace("diff", { from: "seed", to: "t2" });
  s.searchWorkspace("search", { pattern: "updated" });
  for (const id of ["log", "pull", "diff", "search"]) s.updateSession(id, { state: "idle" });
  expect(add("late").env_cursor_trace_id).toBe(2);
  s.updateSession("late", { state: "idle" });
  await d.drainOnce();
  expect(messages).toEqual([]);
  expect(s.listDeliveries()).toEqual([]);
});
for (const state of ["idle", "stopped"] as const)
  test("unobserved change while working reaches a resting peer once: " + state, async () => {
    const { s, d, add, emit, messages } = fixture();
    add("a");
    add("b");
    emit("a");
    expect(s.listDeliveries()).toHaveLength(0);
    s.updateSession("b", {
      state,
      ...(state === "stopped" ? { stop_outcome: "hibernated" as const, native_id: "b" } : {}),
    });
    await d.drainOnce();
    expect(messages).toEqual(["[nest] wake: environment changed (b cli='nest' --as b)"]);
    expect(s.session("b").env_cursor_trace_id).toBe(1);
    s.updateSession("b", { state: "working" });
    s.updateSession("b", { state: "idle" });
    await d.drainOnce();
    expect(messages).toHaveLength(1);
    expect(s.session("b").empty_wake_streak).toBe(1);
    s.db.query("UPDATE sessions SET last_wake_at=0 WHERE id='b'").run();
    await d.drainOnce();
    expect(messages).toHaveLength(1);
    emit("a", "new change");
    await d.drainOnce();
    expect(messages).toHaveLength(2);
  });
test("two least recently woken peers per pass, exponential backoff and cutoff", () => {
  const { s, add, emit } = fixture();
  add("author");
  for (const [id, streak, elapsed] of [
    ["ready", 1, 31000],
    ["early", 1, 25000],
    ["early2", 2, 55000],
    ["ready2", 2, 61000],
    ["capped", 3, 200000],
    ["old", 0, 90000],
  ] as const) {
    add(id);
    s.updateSession(id, { state: "idle" });
    s.db
      .query("UPDATE sessions SET empty_wake_streak=?,last_wake_at=? WHERE id=?")
      .run(streak, Date.now() - elapsed, id);
  }
  emit("author");
  expect(s.stageWakes()).toBe(250);
  expect(s.pendingTargetSessions().sort()).toEqual(["old", "ready2"]);
  s.stageWakes();
  expect(s.pendingTargetSessions().sort()).toEqual(["old", "ready", "ready2"]);
  s.stageWakes();
  expect(s.listDeliveries()).toHaveLength(3);
});
test("uploads stay private until shared, including historical and seed blobs", () => {
  const { s, entry, add, emit } = fixture();
  const input = entry("input"),
    seed = entry("seed"),
    privateSeed = entry("fork");
  s.updateGroup("g", { input_tree_hash: s.cas.putTree([input]), seed_work_tree_hash: s.cas.putTree([seed]) });
  add("a");
  add("b");
  s.registerSession({
    id: "custom",
    group_id: "g",
    seed_tree_hash: s.cas.putTree([privateSeed]),
    mode: "passive",
    transport: "none",
    harness: "manual",
  });
  s.registerSession({
    id: "outside",
    group_id: "other",
    mode: "passive",
    transport: "none",
    harness: "manual",
  });
  const e = entry("early");
  s.grant("a", e.sha256);
  expect(s.allowed("b", e.sha256)).toBe(false);
  s.emitWorkspace("a", [e]);
  emit("a", "late");
  expect(s.allowed("b", privateSeed.sha256)).toBe(false);
  expect(s.allowed("custom", privateSeed.sha256)).toBe(true);
  expect(s.allowed("b", e.sha256)).toBe(false);
  s.pullWorkspace("b", 1);
  for (const file of [input, seed, e]) {
    expect(s.allowed("b", file.sha256)).toBe(true);
    expect(s.allowed("outside", file.sha256)).toBe(false);
    expect(() => s.emitWorkspace("outside", [file])).toThrow("Upload");
  }
  expect(s.emitWorkspace("b", [e]).trace.seq).toBe(1);
});
test("fork before publishing and from a historical trace", async () => {
  const { s, d, add, emit } = fixture();
  add("a");
  add("b");
  emit("a");
  emit("a", "newer");
  await d.forkSession("b");
  await d.forkSession("b", "t1");
  const child = s.listSessions().find((x) => x.seed_trace_id === 1)!;
  expect(child.seed_tree_hash).toBe(s.trace(1).tree_hash);
  expect(s.dag("g").accesses).toContainEqual(
    expect.objectContaining({ session_id: "b", kind: "pull", trace_id: 1 }),
  );
  await d.forkSession(child.id);
  expect(s.listSessions().find((x) => x.created_by === child.id)?.seed_trace_id).toBe(1);
});

test("incompatible databases fail before initialization", () => {
  const { root } = fixture();
  for (const name of ["sessions", "traces"]) {
    const path = join(root, name + ".db");
    const db = new Database(path, { create: true });
    db.exec("CREATE TABLE " + name + " (id INTEGER)");
    db.close();
    expect(() => new NestStore(path)).toThrow("Use a fresh NEST_HOME for Nest v4");
    const reopened = new Database(path);
    expect(reopened.query("SELECT name FROM sqlite_schema WHERE type='table'").values()).toEqual([[name]]);
    reopened.close();
  }
});

test("one drain has a separate two-wake budget per group", async () => {
  const { s, d, add, emit, messages } = fixture();
  for (const id of ["x", "y", "z"]) {
    add(id, id);
    add("author-" + id, id);
    emit("author-" + id);
    s.updateSession(id, { state: "idle" });
  }
  await d.drainOnce();
  expect(messages).toHaveLength(3);
});

test("wake acknowledgement is atomic, idempotent and survives reopen, requeue and blocking", () => {
  const { s, add, emit } = fixture();
  add("a");
  add("b");
  s.updateSession("b", { state: "stopped", stop_outcome: "hibernated" });
  emit("a");
  expect(s.pendingTargetSessions()).toEqual([]);
  s.stageWakes(new Set(["b"]));
  expect(s.pendingTargetSessions()).toEqual([]);
  s.stageWakes();
  s.stageWakes();
  const batch = s.claimPendingBatch("b").map((d) => d.id);
  expect(batch).toHaveLength(1);
  for (const state of ["unknown", "idle", "working", "idle"] as const) s.updateSession("b", { state });
  s.requeueOrFailDeliveries(batch, "cloud confirmation expired");
  expect(s.inWakeTurn("b")).toBe(false);
  expect(s.session("b")).toMatchObject({ env_cursor_trace_id: 0, last_wake_at: 0, empty_wake_streak: 0 });
  s.claimPendingBatch("b");
  s.cancelDeliveries(batch, "cancelled");
  s.completeDeliveries(batch);
  expect(s.session("b").env_cursor_trace_id).toBe(0);
  s.stageWakes();
  const retry = s.claimPendingBatch("b").map((d) => d.id);
  s.requeueOrFailDeliveries(retry, "failed", true);
  s.stageWakes();
  const confirmed = s.claimPendingBatch("b").map((d) => d.id);
  emit("a", "new");
  s.completeDeliveries(confirmed);
  expect(s.session("b").env_cursor_trace_id).toBe(2);
  expect(s.session("b").last_wake_at).toBeGreaterThan(0);
  s.updateSession("b", { state: "working" });
  s.updateSession("b", { state: "blocked", blocked_kind: "permission" });
  expect(s.inWakeTurn("b")).toBe(true);
  s.updateSession("b", { state: "working" });
  s.updateSession("b", { state: "idle" });
  s.completeDeliveries(confirmed);
  expect(s.inWakeTurn("b")).toBe(false);
  expect(s.session("b").empty_wake_streak).toBe(1);
});

test("a deferred wake is cancelled after a zero-hit explicit search", async () => {
  const { s, d, add, emit, messages } = fixture();
  add("a");
  add("b");
  s.updateSession("b", { state: "idle" });
  emit("a");
  s.stageWakes();
  const ids = s.claimPendingBatch("b").map((x) => x.id);
  s.updateSession("b", { state: "working" });
  s.requeueOrFailDeliveries(ids, "working");
  expect(s.searchWorkspace("b", { pattern: "absent", trace: "t1" }).matches).toEqual([]);
  s.updateSession("b", { state: "idle" });
  await d.drainOnce();
  expect(messages).toEqual([]);
  expect(s.listDeliveries()[0].status).toBe("cancelled");
  expect(emit("b").accessed_trace_ids).toEqual([1]);
});

test("partial logs retain unseen history, including omitted non-leaves", () => {
  const { s, add, emit } = fixture();
  add("a");
  add("b");
  add("reader");
  emit("a");
  emit("a", "next");
  emit("b");
  for (const filters of [
    { author: "b" },
    { ancestors: 3 },
    { since: 1 },
    { leaves: true },
    { limit: 1 },
    { unaccessed: true, limit: 1 },
  ]) {
    s.logWorkspace("reader", filters);
    expect(s.session("reader").env_cursor_trace_id).toBe(0);
  }
  s.logWorkspace("reader", { stat: true });
  expect(s.session("reader").env_cursor_trace_id).toBe(3);
  expect(emit("reader").accessed_trace_ids).toEqual([]);
});

test("two wakes per group across reentrant passes, then timer drains overflow and backoff", async () => {
  const { s, d, add, emit, messages } = fixture();
  add("a");
  for (const id of ["b", "c", "d", "e"]) {
    add(id);
    s.updateSession(id, { state: "idle" });
  }
  s.db.query("UPDATE sessions SET last_wake_at=?, empty_wake_streak=1 WHERE id='e'").run(Date.now() - 29500);
  emit("a");
  await Promise.all([d.drainOnce(), d.drainOnce()]);
  expect(messages).toHaveLength(2);
  expect(d.hasRetryTimer()).toBe(true);
  for (let i = 0; i < 100 && messages.length < 4; i++) await Bun.sleep(15);
  expect(messages).toHaveLength(4);
  expect(d.hasRetryTimer()).toBe(false);
});

test("hibernated peers compete for one slot and queued resumes retain the prompt", async () => {
  const { s, d, add, emit, messages } = fixture();
  add("a");
  for (const id of ["b", "c"]) {
    add(id);
    s.updateSession(id, { state: "stopped", stop_outcome: "hibernated", native_id: id });
  }
  s.updateGroup("g", { session_cap: 2 });
  emit("a");
  await d.drainOnce();
  expect(s.countActiveRexSessions("g")).toBe(2);
  expect(messages).toHaveLength(1);
  expect(s.pendingTargetSessions()).toHaveLength(1);
  s.updateGroup("g", { session_cap: 3 });
  await d.resumeSession("a", { kind: "session", sessionId: "b", trustTier: "standard" }, "continue here");
  expect(messages).toContain("continue here");
});

test("denied fork never consumes or grants the source", async () => {
  const { s, d, add, emit } = fixture();
  add("a");
  add("b");
  emit("a");
  for (const patch of [{ max_forks: 2 }, { max_forks: 4, session_cap: 2 }]) {
    s.updateGroup("g", patch);
    await expect(d.forkSession("b", "t1")).rejects.toThrow();
  }
  expect(s.dag("g").accesses).toEqual([]);
  expect(s.allowed("b", sha256("a"))).toBe(false);
});

test("diff work grants only returned files and search distinguishes origin from latest", () => {
  const { s, add, entry, emit } = fixture();
  for (const id of ["a", "b", "reader"]) add(id);
  const files = [entry("needle", "SRC/a.TS"), entry("hidden", "src2/b.ts")];
  for (const id of ["a", "b"]) {
    for (const e of files) s.grant(id, e.sha256);
    s.emitWorkspace(id, files);
  }
  expect(
    s.searchWorkspace("reader", { pattern: "needle", path: "src/*.ts", ignore_case: true }).matches[0],
  ).toMatchObject({ origin_author: "a", author: "b" });
  s.diffWorkspace("reader", { from: "seed", to: "t1" });
  expect(s.allowed("reader", files[0].sha256)).toBe(false);
  s.diffWorkspace("reader", { from: "work", to: "t1", path: "SRC" }, true);
  expect(s.allowed("reader", files[0].sha256)).toBe(true);
  expect(s.allowed("reader", files[1].sha256)).toBe(false);
  emit("a", "second");
  emit("a", "third");
  expect(s.diffWorkspace("a", { from: "parent^", to: "self^^" })).toMatchObject({ from: "t3", to: "t1" });
  expect(s.pullWorkspace("reader", "t4^^").trace.id).toBe(1);
  expect(s.diffWorkspace("a", { from: "self^^^", to: "self^" }).from).toBe("seed");
  expect(() => s.pullWorkspace("reader", "t4^^^^")).toThrow("Unknown trace");
});

test("bounded search rejects unsafe and oversized patterns and times out during scan", () => {
  const { s, add, emit } = fixture();
  add("a");
  emit("a", "(a+)+");
  for (const pattern of ["(a+)+", "(x{1,3})*", "(a)\\1", "(a)\\9"])
    expect(() => s.searchWorkspace("a", { pattern })).toThrow("--fixed");
  expect(s.searchWorkspace("a", { pattern: "(a+)+", fixed: true }).matches).toHaveLength(1);
  expect(() => s.searchWorkspace("a", { pattern: "x".repeat(257), fixed: true })).toThrow("256");
  const original = s.cas.read.bind(s.cas);
  s.cas.read = (hash) => {
    Bun.sleepSync(260);
    return original(hash);
  };
  expect(() => s.searchWorkspace("a", { pattern: "absent" })).toThrow("Search timed out");
});

test("path boundaries, globstar, single characters and case folding", () => {
  for (const file of ["src", "src/a.ts"]) expect(matchPath(file, "src")).toBe(true);
  expect(matchPath("src2/a.ts", "src")).toBe(false);
  for (const file of ["c.ts", "a/b/c.ts"]) expect(matchPath(file, "**/*.ts")).toBe(true);
  expect(matchPath("a/b/c.ts", "a/*.ts")).toBe(false);
  expect(matchPath("a/b/c.ts", "a/**")).toBe(true);
  expect(matchPath("A/ab.TS", "a/[a-c]?.ts", true)).toBe(true);
});

test("a registration listener cannot stage a wake while spawn is busy", async () => {
  const { s, d, emit, add } = fixture();
  add("author");
  let drain: Promise<void> | undefined;
  s.onEvent((ev) => {
    if (ev.type === "session.registered") {
      emit("author");
      drain = d.drainOnce();
    }
  });
  await d.spawnSession({ id: "busy", group_id: "g" }, { kind: "admin", trustTier: "human" });
  await drain;
  expect(s.listDeliveries()).toEqual([]);
  s.updateSession("busy", { state: "idle" });
  await d.drainOnce();
  expect(s.inWakeTurn("busy")).toBe(true);
});

test("group seed updates grant existing members, independent of other groups", () => {
  const { s, add, entry } = fixture();
  add("a");
  add("b", "other");
  const input = entry("new input"),
    seed = entry("new seed");
  s.updateGroup("g", { input_tree_hash: s.cas.putTree([input]), seed_work_tree_hash: s.cas.putTree([seed]) });
  for (const file of [input, seed]) {
    expect(s.allowed("a", file.sha256)).toBe(true);
    expect(s.allowed("b", file.sha256)).toBe(false);
  }
});

test("pending Cloud confirmation leaves wake state untouched until acknowledgement", async () => {
  const { s, add, emit, root } = fixture();
  const dispatcher = new Dispatcher(s, getNestPaths(root), "http://localhost", "nest", {
    enableRex: false,
    customHandler: { deliver: async () => ({ status: "delivered", pendingConfirm: true }) },
  });
  clean.push(() => dispatcher.stop());
  add("a");
  add("b");
  s.updateSession("b", { state: "idle" });
  emit("a");
  await dispatcher.drainOnce();
  const ids = s.listDeliveries({ status: "delivering" }).map((d) => d.id);
  expect(ids).toHaveLength(1);
  expect(s.inWakeTurn("b")).toBe(false);
  expect(s.session("b").env_cursor_trace_id).toBe(0);
  s.requeueOrFailDeliveries(ids, "unconfirmed");
  await dispatcher.drainOnce();
  s.completeDeliveries(ids);
  expect(s.inWakeTurn("b")).toBe(true);
  expect(s.session("b").env_cursor_trace_id).toBe(1);
});

test("v4 grant migration retains uploads and pulls without inheriting group-wide reads", () => {
  const { root } = fixture();
  const path = join(root, "old.db");
  const old = new NestStore(path);
  for (const id of ["author", "reader", "other"])
    old.registerSession({ id, group_id: "g", harness: "manual", mode: "passive", transport: "none" });
  const hash = old.cas.putBlob(Buffer.from("private"));
  old.grant("author", hash);
  old.emitWorkspace("author", [{ path: "file", size: 7, mode: 420, sha256: hash }]);
  old.pullWorkspace("reader", 1);
  old.db.exec(
    "ALTER TABLE session_allowed_blobs RENAME TO session_uploaded_blobs; DELETE FROM session_uploaded_blobs WHERE session_id='reader'; CREATE TABLE group_blobs(group_id TEXT,sha256 TEXT)",
  );
  old.db.query("INSERT INTO group_blobs VALUES('g',?)").run(hash);
  old.close();
  const migrated = new NestStore(path);
  try {
    for (const id of ["author", "reader"]) expect(migrated.allowed(id, hash)).toBe(true);
    expect(migrated.allowed("other", hash)).toBe(false);
  } finally {
    migrated.close();
  }
});

test("unavailable Rex denies fork without recording access", async () => {
  const { root, s, add, emit } = fixture();
  const d = new Dispatcher(s, getNestPaths(root), "http://localhost", "nest", { enableRex: false });
  clean.push(() => d.stop());
  add("a");
  add("b");
  emit("a");
  await expect(d.forkSession("b", "t1")).rejects.toThrow("Rex is not available");
  expect(s.dag("g").accesses).toHaveLength(0);
});

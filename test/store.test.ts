import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, readFileSync, statSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { NestStore, choose, clusters } from "../src/store.ts";
import { EMPTY_TREE_HASH, canonical, sha256, removeTree, snapshot, diffSummary, materialize } from "../src/cas.ts";
import { getNestPaths } from "../src/paths.ts";
import { Dispatcher } from "../src/dispatcher.ts";
const clean: (() => void)[] = [];
afterEach(() => {
  while (clean.length) clean.pop()!();
});
function fixture(k = 2, stop: () => Promise<void> = async () => {}) {
  const root = mkdtempSync(join(tmpdir(), "nest-v3-"));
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
  s.updateGroup("g", { aperture_k: k, encounter_cooldown_ms: 0 });
  function add(id: string) {
    return s.registerSession({
      group_id: "g",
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
    return s.emitWorkspace(id, [entry(text, path)]).trace;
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
test("genesis, drift reservation, exact clone and empty diff rejection, frozen sync, causal edges", async () => {
  const { s, d, add, emit } = fixture();
  for (const id of ["a", "b", "c", "d", "e"]) {
    add(id);
    emit(id);
  }
  add("z");
  expect(s.syncWorkspace("z")).toMatchObject({ genesis_locked: true, slots: [] });
  await expect(d.forkSession("z")).rejects.toThrow(/initial/);
  const parent = emit("z");
  const first = s.syncWorkspace("z").slots;
  expect(first).toHaveLength(2);
  for (let i = 0; i < 8; i++) expect(s.syncWorkspace("z").slots).toEqual(first);
  expect(() => emit("z")).toThrow(/Empty/);
  expect(() => emit("z", first[0].target_author!)).toThrow(/clone/);
  s.pin("z", "slot-0");
  expect(() => s.pin("z", 1)).toThrow(/unpinned/);
  const next = emit("z", "new");
  expect(next.parent_id).toBe(parent.id);
  expect(next.seen_trace_ids).toEqual(first.map((p) => p.trace_id!));
  const second = s.syncWorkspace("z").slots;
  expect(second[0].trace_id).toBe(first[0].trace_id);
  expect(second[1].trace_id).not.toBe(first[1].trace_id);
  expect(s.pin("z", 0, false).kind).toBe("encounter");
  s.updateGroup("g", { aperture_k: 1 });
  expect(s.syncWorkspace("z").slots).toHaveLength(1);
  expect(s.pin("z", "0").kind).toBe("pin");
});
test("renamed 95% clones form one component, cluster sampling is uniform, distinct slots first", () => {
  const { s, add, emit } = fixture();
  for (let i = 1; i <= 10; i++) {
    add("c" + i);
    emit(
      "c" + i,
      Array.from({ length: 200 }, (_, j) => (j < 190 ? "value_" + j : "run_" + i + "_" + j)).join("\n"),
      "cobalt_v" + i + ".py",
    );
  }
  add("swift");
  emit("swift", "very different", "swift.py");
  const pool = s.latest("g");
  expect(pool.every((t) => t.minhash.length === 64)).toBe(true);
  expect(clusters(pool).map((c) => c.length)).toEqual([10, 1]);
  let count = 0;
  for (let i = 0; i < 1000; i++) if (choose(pool, [], [])!.trace.author === "swift") count++;
  expect(count).toBeGreaterThan(400);
  expect(count).toBeLessThan(600);
  add("observer");
  emit("observer");
  expect(s.syncWorkspace("observer").slots.map((p) => p.target_author)).toContain("swift");
  emit("observer", "second");
  expect(s.syncWorkspace("observer").slots.map((p) => p.target_author)).toContain("swift");
  const chain = [0, 10, 20].map((n, i) => ({
    ...pool[i],
    minhash: Array.from({ length: 64 }, (_, j) => +(j < n)),
  }));
  expect(clusters([chain[0], chain[2], chain[1]])).toEqual([[chain[0], chain[1]], [chain[2]]]);
});
test("cooldown waived only once the latest trace is seen", () => {
  const { s, add, emit } = fixture(1);
  s.updateGroup("g", { encounter_cooldown_ms: 60000 });
  for (const id of ["x", "y", "z"]) {
    add(id);
    emit(id);
  }
  const initial = s.syncWorkspace("x").slots[0];
  emit("x", "changed");
  expect(s.syncWorkspace("x").slots[0].trace_id).toBe(initial.trace_id);
  s.updateGroup("g", { aperture_k: 3 });
  expect(s.syncWorkspace("y").slots.map((p) => p.trace_id)).toContain(s.session("x").latest_trace_id);
  expect(s.syncWorkspace("x").slots[0].trace_id).not.toBe(initial.trace_id);
});
for (const state of ["idle", "stopped"] as const)
  test("pin advances, coalesces and wakes " + state, async () => {
    const { s, d, add, emit, messages } = fixture(1);
    add("a");
    emit("a");
    add("b");
    emit("b");
    s.syncWorkspace("a");
    s.pin("a", 0);
    s.updateSession("a", { state, stop_outcome: state === "stopped" ? "hibernated" : null });
    emit("b", "b2");
    const t = emit("b", "b3");
    expect(s.listDeliveries()).toHaveLength(1);
    await d.drainOnce();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("pin_updated(slot-0)");
    expect(s.syncWorkspace("a").slots[0].trace_id).toBe(t.id);
    expect(s.listDeliveries()[0].status).toBe("delivered");
  });
test("oldest two encounter wakes, exponential backoff and streak cutoff", () => {
  const { s, add, emit } = fixture();
  for (const id of ["a", "b", "c", "d", "e"]) {
    add(id);
    emit(id);
  }
  for (const id of ["a", "b", "c", "d", "e"]) s.updateSession(id, { state: "idle" });
  for (const [id, n, ms] of [
    ["a", 3, 500000],
    ["b", 2, 40000],
    ["c", 1, 31000],
    ["d", 0, 10000],
    ["e", 0, 5000],
  ] as const) {
    s.db.query("UPDATE sessions SET last_wake_at=? WHERE id=?").run(Date.now() - ms, id);
    s.updateSession(id, { state: "working" });
    s.updateSession(id, { state: "idle" });
    expect(s.session(id).empty_wake_streak).toBe(0);
    for (let i = 0; i < n; i++) {
      s.db.query("UPDATE sessions SET wake_turn=1 WHERE id=?").run(id);
      s.updateSession(id, { state: "working" });
      s.updateSession(id, { state: "idle" });
    }
    expect(s.session(id).empty_wake_streak).toBe(n);
  }
  add("f");
  emit("f");
  expect(s.pendingTargetSessions().sort()).toEqual(["c", "d"]);
  expect(s.listDeliveries().every((x) => String(x.event?.payload.reason).includes("encounter_rotated"))).toBe(
    true,
  );
  s.syncWorkspace("c");
  expect(s.pendingTargetSessions()).toEqual(["d"]);
  emit("a", "recovered");
  expect(s.session("a").empty_wake_streak).toBe(0);
});
test("quiescence stages at most two cross-cluster rematches and then rests", async () => {
  const { s, d, add, emit, messages } = fixture(1);
  for (const id of ["a", "b", "c"]) {
    add(id);
    emit(id);
  }
  await d.drainOnce();
  expect(s.listDeliveries()).toHaveLength(0);
  for (const id of ["a", "b", "c"]) s.updateSession(id, { state: "idle" });
  for (let i = 0; i < 5; i++) await d.drainOnce();
  expect(messages).toHaveLength(2);
  expect(messages.every((x) => x.includes("quiescence_rematch"))).toBe(true);
  expect(s.pendingTargetSessions()).toEqual([]);
  expect(s.getGroup("g")!.last_quiescence_trace_id).toBe(3);
  expect(d.hasRetryTimer()).toBe(false);
});
test("local spawn and promptless forks inherit snapshots with new genesis, one per seq", async () => {
  const { s, d, root, messages, emit, entry } = fixture();
  s.updateGroup("g", { brief: "Shared work", seed_work_tree_hash: s.cas.putTree([entry("seed")]), max_forks: 3 });
  const { session } = await d.spawnSession(
    { group_id: "g", id: "parent", prompt: "private context" },
    { kind: "admin", trustTier: "human" },
  );
  expect(session.cwd).toBe(join(root, "workspaces/g/parent/work"));
  const t = emit("parent");
  await d.forkSession("parent");
  await expect(d.forkSession("parent")).rejects.toThrow(/one fork/);
  const child = s.listSessions().find((x) => x.id !== "parent")!;
  expect(readFileSync(join(child.cwd, "x"), "utf8")).toBe("parent");
  expect(s.syncWorkspace(child.id).genesis_locked).toBe(true);
  expect(emit(child.id).parent_id).toBe(t.id);
  expect(messages[1]).toContain("Shared objective: Shared work");
  expect(messages[1]).not.toMatch(/Entry context|private context|created_by/);
  emit("parent", "next");
  await d.forkSession("parent", "clean");
  const fresh = s.listSessions().find((x) => x.id !== "parent" && x.id !== child.id)!;
  expect(readFileSync(join(fresh.cwd, "x"), "utf8")).toBe("seed");
  emit("parent", "third");
  await expect(d.forkSession("parent")).rejects.toThrow(/limit/);
});

test("LRU hibernation frees one slot while preserving snapshots", async () => {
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

test("staged updates preserve the materialized peer for pins, emits, forks and diffs", async () => {
  const { s, d, add, emit } = fixture(1);
  add("a");
  emit("a");
  add("b");
  const first = emit("b", "original");
  s.syncWorkspace("a");
  s.updateSession("a", { state: "idle" });
  const rotated = s.session("a").last_encounter_rotated_at;
  const middle = emit("b", "middle");
  expect(s.session("a").last_encounter_rotated_at).toBe(rotated);
  expect(s.allowed("a", sha256("middle"))).toBe(false);
  expect(s.initWorkspace("a").slots[0].trace_id).toBe(first.id);
  expect(s.slot("a", 0).staged_trace_id).toBe(middle.id);
  expect(s.pin("a", 0).trace_id).toBe(first.id);
  const last = emit("b", "final");
  expect(s.slot("a", 0)).toMatchObject({ trace_id: first.id, staged_trace_id: last.id });
  expect(() => emit("a", "original")).toThrow(/clone/);
  expect(emit("a", "final").seen_trace_ids).toEqual([first.id]);
  await d.forkSession("a", "slot-0");
  expect(s.listSessions().find((p) => p.created_by === "a")?.seed_tree_hash).toBe(first.tree_hash);
  const slot = s.syncWorkspace("a").slots[0];
  expect(slot).toMatchObject({
    trace_id: last.id, prev_trace_id: first.id, staged_trace_id: null, pending_wake_rotation: 0,
  });
  expect(slot.diff).toContain("-original");
  expect(slot.diff).toContain("+final");
});

test("group stops run concurrently and report in session order", async () => {
  const releases: (() => void)[] = [];
  const { s, d, add } = fixture(2, () => new Promise<void>((resolve) => releases.push(resolve)));
  for (const id of ["a", "b", "c", "d", "e", "f"]) add(id);
  const order = s.listSessions({ group_id: "g" }).map((session) => session.id);
  const stopping = d.stopGroup("g");
  expect(releases).toHaveLength(6);
  for (const release of releases.reverse()) release();
  expect((await stopping).stop_results.map((result) => result.session_id)).toEqual(order);
});

test("retired authors leave multiple branches available to a late peer", () => {
  const { s, add, emit } = fixture(2);
  add("a");
  const old = emit("a", "original algorithm"), next = emit("a", "unrelated experiment");
  s.updateSession("a", { state: "retired" });
  add("b");
  emit("b");
  expect(s.syncWorkspace("b").slots.map((p) => p.trace_id).sort()).toEqual([old.id, next.id]);
  expect(s.dag("g").clusters.map((c) => c.trace_ids)).toEqual([[old.id], [next.id], [next.id + 1]]);
});

test("harmonic first visit, then quiescence surfaces older unseen edits against their successor", () => {
  const { s, add, emit } = fixture(1);
  add("a");
  const lines = Array.from({ length: 200 }, (_, i) => "value_" + i).join("\n");
  const old = emit("a", lines), next = emit("a", lines.replace("value_100", "replacement"));
  const pool = [next, old];
  expect(clusters(pool)).toHaveLength(1);
  let older = 0;
  for (let i = 0; i < 1500; i++) if (choose(pool, [], [])!.trace.id === old.id) older++;
  expect(older).toBeGreaterThan(400);
  expect(older).toBeLessThan(600);
  expect(choose(pool, [next], [])).toMatchObject({ rank: 1, trace: { id: old.id } });
  expect(choose(pool, pool, [], true)).toBeUndefined();
  add("b");
  emit("b");
  const random = Math.random;
  try {
    Math.random = () => 0;
    expect(s.syncWorkspace("b").slots[0].trace_id).toBe(next.id);
  } finally {
    Math.random = random;
  }
  s.updateSession("a", { state: "retired" });
  s.updateSession("b", { state: "idle" });
  s.rematch("g");
  expect(s.slots("b")[0].staged_trace_id).toBe(old.id);
  const slot = s.syncWorkspace("b").slots[0];
  expect(slot.meta).toMatchObject({ trace_id: old.id, diff_base: "trace:" + next.id, added: 1, removed: 1 });
  expect(slot.diff).toContain("-replacement\n+value_100\n");
});

test("tree limits skip largest files first, breaking ties by descending path", () => {
  const { root } = fixture();
  const dir = join(root, "files");
  mkdirSync(dir);
  for (const [name, size] of [["a", 1], ["b", 4], ["c", 4]] as const)
    writeFileSync(join(dir, name), Buffer.alloc(size));
  const limits = { NEST_MAX_TREE_FILES: "2", NEST_MAX_TREE_BYTES: "3" };
  for (const [key, value] of Object.entries(limits)) {
    const before = process.env[key];
    clean.push(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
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

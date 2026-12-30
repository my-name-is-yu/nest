import type { SkippedFile } from "./types.ts";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, renameSync, chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { structuredPatch } from "diff";

export interface CasTreeEntry {
  path: string;
  sha256: string;
  size: number;
  mode: 420 | 493;
}
export const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export const EMPTY_TREE_HASH = sha256("[]");
const excluded = new Set(
  ".git node_modules __pycache__ .pytest_cache .mypy_cache .ruff_cache .venv venv .ds_store".split(" "),
);
function ignored(name: string) {
  name = name.toLowerCase();
  return excluded.has(name) || /\.py[co]$/.test(name);
}
function publish(file: string, data: Buffer | string) {
  const tmp = file + "." + randomUUID();
  try {
    writeFileSync(tmp, data, { flag: "wx" });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}
export function digest(h: string) {
  if (typeof h !== "string" || !/^[0-9a-f]{64}$/.test(h)) throw Error("Invalid sha256");
  return h;
}
function hardFileLimit() {
  return Number(process.env.NEST_HARD_MAX_FILE_BYTES || Math.max(8 << 20, Number(process.env.NEST_MAX_FILE_BYTES || 0)));
}
export function safePath(path: string) {
  if (typeof path !== "string" || /^[a-z]:/i.test(path) || /[\\\x00-\x1f]/.test(path)) return false;
  const parts = path.toLowerCase().split("/");
  return parts[0] !== ".nest" && !parts.some((s) => !s || s === "." || s === ".." || ignored(s));
}
function cap(path: string, size: number, total: number, count: number) {
  for (const [key, n, limit] of [
    ["FILE_BYTES", size, hardFileLimit()],
    ["TREE_BYTES", total, 32 << 20],
    ["TREE_FILES", count, 512],
  ] as const)
    if (n > (key === "FILE_BYTES" ? limit : Number(process.env["NEST_MAX_" + key] || limit))) throw Error(path + " exceeds NEST_MAX_" + key);
}
export function canonical(entries: CasTreeEntry[]) {
  let total = 0;
  const paths = new Set<string>();
  const sorted = entries
    .map(({ path, sha256, size, mode }, i) => {
      const folded = path.toLowerCase();
      if (
        !safePath(path) ||
        paths.has(folded) ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        ![420, 493].includes(mode)
      )
        throw Error("Invalid entry " + path);
      paths.add(folded);
      cap(path, size, (total += size), i + 1);
      return { path, sha256: digest(sha256), size, mode };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const path of paths)
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1))
      if (paths.has(path.slice(0, i))) throw Error("Path collision " + path);
  return sorted;
}
export function snapshot(root: string, opts?: { autoSkip?: boolean }) {
  const skipped: SkippedFile[] = [];
  const files: Pick<CasTreeEntry, "path" | "size" | "mode">[] = [];
  const maxFile = Number(process.env.NEST_MAX_FILE_BYTES || (opts?.autoSkip ? 2 << 20 : 8 << 20));
  const maxBytes = Number(process.env.NEST_MAX_TREE_BYTES || 32 << 20);
  const maxFiles = Number(process.env.NEST_MAX_TREE_FILES || 512);
  const blobs = new Map<string, Buffer>(),
    entries: CasTreeEntry[] = [];
  let total = 0;
  function walk(dir: string) {
    for (const name of readdirSync(join(root, dir))) {
      if (ignored(name) || (!dir && name.toLowerCase() === ".nest")) continue;
      const path = dir ? dir + "/" + name : name,
        file = join(root, path),
        st = lstatSync(file);
      if (st.isDirectory()) walk(path);
      if (!st.isFile()) continue;
      if (!safePath(path)) throw Error("Invalid entry " + path);
      if (st.size > maxFile) {
        if (!opts?.autoSkip) throw Error(path + " exceeds NEST_MAX_FILE_BYTES");
        skipped.push({ path, size: st.size, reason: "exceeds_max_file_bytes" });
        continue;
      }
      total += st.size;
      files.push({ path, size: st.size, mode: st.mode & 0o111 ? 493 : 420 });
      if (!opts?.autoSkip) cap(path, st.size, total, files.length);
    }
  }
  if (!lstatSync(root).isDirectory()) throw Error("Expected directory " + root);
  walk("");
  if (opts?.autoSkip) {
    files.sort((a, b) => a.size - b.size || (a.path < b.path ? -1 : 1));
    while (files.length && (files.length > maxFiles || total > maxBytes)) {
      const reason = files.length > maxFiles ? "exceeds_max_tree_files" : "exceeds_max_tree_bytes";
      const { path, size } = files.pop()!;
      skipped.push({ path, size, reason });
      total -= size;
    }
    skipped.sort((a, b) => a.path < b.path ? -1 : 1);
  }
  for (const file of files) {
    const buf = readFileSync(join(root, file.path));
    if (buf.length !== file.size) throw Error("File changed during snapshot: " + file.path);
    const hash = sha256(buf);
    blobs.set(hash, buf);
    entries.push({ ...file, sha256: hash });
  }
  return { entries: canonical(entries), blobs, skipped };
}
export class Cas {
  constructor(public root: string) {
    mkdirSync(join(root, "trees"), { recursive: true });
    this.putTree([]);
  }
  private blob(h: string) {
    return join(this.root, "blobs", digest(h).slice(0, 2), h);
  }
  has(h: string) {
    return !!lstatSync(this.blob(h), { throwIfNoEntry: false });
  }
  putBlob(buf: Buffer, h = sha256(buf)) {
    cap(h, buf.length, buf.length, 1);
    if (sha256(buf) !== digest(h)) throw Error("Blob hash mismatch");
    const file = this.blob(h);
    if (existsSync(file)) return h;
    mkdirSync(dirname(file), { recursive: true });
    publish(file, buf);
    return h;
  }
  read(h: string) {
    const buf = readFileSync(this.blob(h));
    if (sha256(buf) !== h) throw Error("Corrupt blob");
    return buf;
  }
  putTree(entries: CasTreeEntry[]) {
    const sorted = canonical(entries);
    const json = JSON.stringify(sorted);
    const h = sha256(json);
    const file = join(this.root, "trees", h + ".json");
    if (existsSync(file)) return h;
    for (const e of sorted)
      if (!this.has(e.sha256) || this.read(e.sha256).length !== e.size)
        throw Error("Missing or invalid blob for " + e.path);
    publish(file, json);
    return h;
  }
  tree(h: string): CasTreeEntry[] {
    const json = readFileSync(join(this.root, "trees", digest(h) + ".json"), "utf8");
    if (sha256(json) !== h) throw Error("Corrupt tree");
    return JSON.parse(json);
  }
}
export function removeTree(root: string) {
  function unlock(p: string) {
    const s = lstatSync(p, { throwIfNoEntry: false });
    if (s?.isDirectory()) {
      chmodSync(p, 0o700);
      for (const n of readdirSync(p)) unlock(join(p, n));
    } else if (s?.isFile() && s.nlink === 1) chmodSync(p, 0o600);
  }
  unlock(root);
  rmSync(root, { recursive: true, force: true });
}
export function directory(p: string) {
  mkdirSync(p, { recursive: true });
  if (!lstatSync(p).isDirectory()) throw Error("Unsafe directory " + p);
}
export function materialize(root: string, entries: CasTreeEntry[], read: (h: string) => Buffer, ro = true) {
  root = resolve(root);
  if (root === dirname(root)) throw Error("Cannot replace filesystem root");
  const files = canonical(entries).map((e) => {
    const data = read(e.sha256);
    if (sha256(data) !== e.sha256 || data.length !== e.size) throw Error("Invalid contents " + e.path);
    return { ...e, data };
  });
  removeTree(root);
  directory(root);
  const dirs = new Set([root]);
  for (const e of files) {
    const path = join(root, e.path),
      data = e.data;
    for (let d = dirname(path); d !== root; d = dirname(d)) dirs.add(d);
    directory(dirname(path));
    writeFileSync(path, data, { flag: "wx" });
    chmodSync(path, ro ? e.mode & 0o555 : e.mode);
  }
  if (ro) for (const d of dirs) chmodSync(d, 0o555);
}
function text(buf: Buffer, max: number) {
  if (buf.length > max || buf.subarray(0, 8192).includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}
const index = (t: CasTreeEntry[]) => new Map(t.map((e) => [e.path, e]));
export function minhash(tree: CasTreeEntry[], base: CasTreeEntry[], cas: Cas) {
  const old = index(base),
    features = new Set<string>();
  for (const e of tree) {
    const same = old.get(e.path)?.sha256 === e.sha256;
    old.delete(e.path);
    if (same) continue;
    const str = text(cas.read(e.sha256), 512 << 10);
    if (str === null) {
      features.add("B:" + e.sha256);
      continue;
    }
    const lines = str
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && (l.length >= 4 || !/^(#|\/\/)/.test(l)));
    if (lines.length < 3) features.add("F:" + e.sha256);
    lines.forEach((l, i) => {
      features.add("L:" + l);
      if (i) features.add("L:" + lines[i - 1] + "\n" + l);
    });
  }
  for (const p of old.keys()) features.add("D:" + p);
  if (!features.size) features.add("TREE:" + sha256(JSON.stringify(canonical(tree))));
  const sig = Array<number>(64).fill(0xffffffff);
  // Eight disjoint uint32 words per seeded SHA-256 digest.
  for (const f of features)
    for (let i = 0; i < 64; i += 8) {
      const hash = createHash("sha256")
        .update(i + ":" + f)
        .digest();
      for (let j = 0; j < 8; j++) sig[i + j] = Math.min(sig[i + j], hash.readUInt32LE(j * 4));
    }
  return sig;
}
export function similarity(a: number[], b: number[]) {
  return a.filter((v, i) => v === b[i]).length / 64;
}

export function diffSummary(before: CasTreeEntry[], after: CasTreeEntry[], cas: Cas, slot = "slot-0") {
  const a = index(before),
    b = index(after),
    stats: string[] = [],
    output: string[] = [];
  let added = 0,
    removed = 0,
    truncated = false,
    bytes = 0;
  for (const p of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const x = a.get(p),
      y = b.get(p);
    if (x?.sha256 === y?.sha256 && x?.mode === y?.mode) continue;
    const from = x ? text(cas.read(x.sha256), 256 << 10) : "",
      to = y ? text(cas.read(y.sha256), 256 << 10) : "";
    let lines: string[] = [],
      plus = 0,
      minus = 0;
    if (from === null || to === null) {
      lines.push(`Binary/large file ${p} (${x?.size ?? 0}B -> ${y?.size ?? 0}B)`);
      stats.push(lines[0]);
    } else {
      if (x?.mode !== y?.mode) lines.push(`mode ${x?.mode.toString(8) ?? "-"} -> ${y?.mode.toString(8) ?? "-"}`);
      lines.push("--- a/" + p, "+++ b/" + p);
      const patch = structuredPatch("a/" + p, "b/" + p, from, to, "", "", { context: 3 });
      for (const h of patch.hunks) {
        lines.push(
          `@@ -${h.oldLines ? h.oldStart : h.oldStart - 1},${h.oldLines} +${h.newLines ? h.newStart : h.newStart - 1},${h.newLines} @@`,
        );
        for (const l of h.lines) {
          lines.push(l);
          if (l.startsWith("+")) plus++;
          if (l.startsWith("-")) minus++;
        }
      }
      stats.push(`${p} | +${plus} -${minus}`);
    }
    added += plus;
    removed += minus;
    if (lines.length > 300) truncated = true;
    for (const l of lines.slice(0, 300)) {
      bytes += Buffer.byteLength(l) + 1;
      if (bytes > 65536 - 128) {
        truncated = true;
        break;
      }
      output.push(l);
    }
  }
  if (truncated) output.push(`... (diff truncated; inspect full raw files in .nest/peers/${slot}/)`);
  return { diff: output.join("\n") + "\n", stat: stats.join("\n"), files: stats.length, added, removed };
}
export const renderTreeDiff = (a: CasTreeEntry[], b: CasTreeEntry[], cas: Cas, opts?: { slot?: string }) =>
  diffSummary(a, b, cas, opts?.slot).diff;
export const renderDiffStat = (a: CasTreeEntry[], b: CasTreeEntry[], cas: Cas) => diffSummary(a, b, cas).stat;

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, openSync, existsSync, lstatSync, readdirSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { getDefaultNestUrl, getNestPaths, loadLocalToken, saveSessionToken } from "./paths.ts";
import {
  canonical,
  diffSummary,
  filterTree,
  directory,
  snapshot,
  materialize,
  removeTree,
  type CasTreeEntry,
} from "./cas.ts";
import type { Trace, SessionRecord } from "./types.ts";
import { parseArgs } from "node:util";
function parseOpts(args: string[], keys: string, max = 0, min = max) {
  const options = Object.fromEntries(
    keys
      .split(" ")
      .filter(Boolean)
      .map((k) => [
        k,
        {
          type: [
            "stat",
            "leaves",
            "heads",
            "fixed",
            "unaccessed",
            "ignore-case",
            "all-traces",
            "no-rex",
            "detach-only",
          ].includes(k)
            ? ("boolean" as const)
            : ("string" as const),
        },
      ]),
  );
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  if (positionals.length < min || positionals.length > max)
    throw Error("Expected " + max + " positional arguments");
  return { opts: values, pos: positionals };
}
interface GlobalFlags {
  url: string;
  token: string | null;
  as?: string;
  json: boolean;
}

function extractGlobalFlags(argv: string[]): { flags: GlobalFlags; rest: string[] } {
  let url = getDefaultNestUrl();
  let token: string | null = null;
  let as: string | undefined = process.env.NEST_SESSION_ID || undefined;
  let json = false;
  const rest: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    if (a === "--json") json = true;
    else if (["--url", "--home", "--token", "--as"].includes(a)) {
      if (seen.has(a)) throw new Error(`Duplicate option: ${a}`);
      seen.add(a);
      const value = argv[++i];
      if (!value?.trim() || value.startsWith("--") || value === "-h")
        throw new Error(`${a} requires a value`);
      if (a === "--url") url = value.replace(/\/+$/, "");
      if (a === "--home") process.env.NEST_HOME = value;
      if (a === "--token") token = value;
      if (a === "--as") as = value;
    } else rest.push(a);
  }
  return { flags: { url, token, as, json }, rest };
}

function readServicePid(path: string, name: string): number | null {
  let value: string;
  try {
    value = readFileSync(path, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const pid = Number(value);
  if (String(pid) !== value || !Number.isSafeInteger(pid) || pid <= 1) {
    throw new Error(`Invalid ${name} PID in ${path}`);
  }
  return pid;
}

async function serviceControl(pidPath: string, pid: number, method: "GET" | "POST") {
  if (typeof Bun === "undefined") throw new Error("Local service control requires Bun");
  const response = await fetch("http://localhost/", {
    unix: `${pidPath}.sock`,
    method,
    headers: { "X-Nest-Pid": String(pid) },
    signal: AbortSignal.timeout(2000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`Service control failed: ${response.status} ${await response.text()}`);
  const info = (await response.json()) as { pid: number; url: string };
  if (info.pid !== pid) throw new Error("Service owner mismatch");
  return info;
}

async function manageService(
  flags: GlobalFlags,
  sub: "start" | "stop",
  name: "nestd" | "nest-mcp",
  pidPath: string,
  logPath: string,
  argv: string[],
): Promise<void> {
  if (sub === "stop") {
    const pid = readServicePid(pidPath, name);
    if (pid === null) {
      console.log(`${name} is not running (no pid file)`);
      return;
    }
    await serviceControl(pidPath, pid, "POST");
    for (let i = 0; i < 100; i++) {
      if (readServicePid(pidPath, name) !== pid) {
        console.log(`${name} stopped (pid ${pid})`);
        return;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Timed out waiting for ${name} (pid ${pid}) to stop`);
  }

  const logFd = openSync(logPath, "a");
  const child = spawn("bun", argv, { detached: true, stdio: ["ignore", logFd, logFd] });
  child.unref();
  for (let i = 0; i < 40; i++) {
    if (!child.pid || child.exitCode !== null || child.signalCode) break;
    try {
      const { url } = await serviceControl(pidPath, child.pid, "GET");
      const mcp = name === "nest-mcp";
      const r = await fetch(url + (mcp ? "/healthz" : "/api/health"), { signal: AbortSignal.timeout(1000) });
      if (r.ok) {
        const info = await r.json();
        const endpoint = mcp ? { mcp_url: `${url}/mcp` } : { url };
        if (flags.json) console.log(JSON.stringify({ ...info, pid: child.pid, ...endpoint }));
        else {
          const details = mcp ? `nest_reachable=${info.nest_reachable}` : `rex=${info.rex}`;
          console.log(
            `${name} started (pid ${child.pid}, ${mcp ? url + "/mcp" : url}, ${details})\nlog: ${logPath}`,
          );
        }
        return;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`${name} did not become healthy; check ${logPath}`);
}

async function handleDaemon(flags: GlobalFlags, args: string[]): Promise<void> {
  const sub = args[0] || "status";
  parseOpts(args.slice(1), sub === "run" || sub === "start" ? "host port public-url no-rex" : "");
  const paths = getNestPaths();
  const daemonScript = resolve(import.meta.dir, "./daemon.ts");

  if (sub === "run") {
    const child = spawn("bun", [daemonScript, ...args.slice(1)], { stdio: "inherit" });
    process.exitCode = await new Promise<number>((r) => child.on("exit", (code) => r(code ?? 1)));
    return;
  }

  if (sub === "start" || sub === "stop") {
    return manageService(flags, sub, "nestd", paths.pidPath, paths.logPath, [daemonScript, ...args.slice(1)]);
  }

  if (sub === "status") {
    try {
      const r = await fetch(`${flags.url}/api/health`);
      const d = await r.json();
      if (flags.json) console.log(JSON.stringify({ running: r.ok, url: flags.url, ...d }));
      else console.log(`running (${flags.url}) rex=${d.rex}`);
    } catch {
      if (flags.json) console.log(JSON.stringify({ running: false, url: flags.url }));
      else console.log(`not running (${flags.url})`);
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`Unknown daemon subcommand: ${sub}`);
}

async function handleMcp(flags: GlobalFlags, args: string[]): Promise<void> {
  const sub = args[0] || "status";
  const paths = getNestPaths();
  const mcpScript = resolve(import.meta.dir, "./mcp.ts");
  const extraArgs = args.slice(1);
  const { opts } = parseOpts(extraArgs, ["serve", "start", "status"].includes(sub) ? "host port" : "");
  const urlArgs = ["--url", flags.url];

  if (sub === "serve" || sub === "stdio") {
    const child = spawn("bun", [mcpScript, sub, ...urlArgs, ...extraArgs], { stdio: "inherit" });
    const code = await new Promise<number>((r) => child.on("exit", (c) => r(c ?? 0)));
    if (code !== 0) process.exitCode = code;
    return;
  }

  if (sub === "start" || sub === "stop") {
    return manageService(flags, sub, "nest-mcp", paths.mcpPidPath, paths.mcpLogPath, [
      mcpScript,
      "serve",
      ...urlArgs,
      ...extraArgs,
    ]);
  }

  if (sub === "status") {
    const host =
      opts.host && opts.host !== "0.0.0.0" ? String(opts.host) : process.env.NEST_MCP_HOST || "127.0.0.1";
    const port = opts.port ? String(opts.port) : process.env.NEST_MCP_PORT || "7432";
    const healthUrl = `http://${host}:${port}/healthz`;
    try {
      const r = await fetch(healthUrl);
      const d = (await r.json()) as Record<string, unknown>;
      if (flags.json)
        console.log(JSON.stringify({ running: r.ok, mcp_url: `http://${host}:${port}/mcp`, ...d }));
      else
        console.log(
          `running (http://${host}:${port}/mcp) nest_url=${d.nest_url} nest_reachable=${d.nest_reachable}`,
        );
    } catch {
      if (flags.json) console.log(JSON.stringify({ running: false, mcp_url: `http://${host}:${port}/mcp` }));
      else console.log(`not running (http://${host}:${port}/mcp)`);
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`Unknown mcp subcommand: ${sub}`);
}

const help = `Nest v4
  nest init | emit | fork [self|t<ID>|--clean]
  nest log [--since T] [--author ID] [--ancestors T] [--leaves] [--unaccessed] [--stat] [--limit N]
  nest search PATTERN [--path GLOB] [--trace T] [--leaves] [--heads] [--fixed] [--ignore-case] [--limit N]
  nest diff A [B] [--stat] [--path PREFIX_OR_GLOB]   (work, seed, parent, self, t<ID>, t<ID>^)
  nest pull T
  nest claim <code> | bootstrap <code>
  nest daemon start|run|stop|status
  nest mcp start|serve|stdio|stop|status
  nest group ls | show|stop|resume <id>
  nest group set <id> [--max-sessions N] [--max-forks N] [--default-env E] [--brief B]
  nest group seed <id> [--input DIR] [--work DIR]
  nest spawn --group ID [--id H] [--harness H] [--host X] [--env E] [--model M] [--cwd DIR] [--prompt TEXT]
  nest ls | dag | events | deliveries [--group ID] [--json]
  nest harvest <group_id> <dest_dir> [--all-traces]
  nest resume|retire <id> | stop-all | hosts | environments | harnesses | usage
  Global options: --url URL --as ID --token TOKEN --home DIR --json`;

async function main() {
  const {
    flags,
    rest: [cmd, ...args],
  } = extractGlobalFlags(process.argv.slice(2));
  if (!cmd || ["help", "-h", "--help"].includes(cmd) || args.includes("--help")) return console.log(help);
  if (cmd === "daemon") return handleDaemon(flags, args);
  if (cmd === "mcp") return handleMcp(flags, args);
  const token = flags.token || loadLocalToken(flags.as);
  const show = (data: unknown) => console.log(JSON.stringify(data, null, flags.json ? 0 : 2));
  async function api(path: string, body?: unknown) {
    const claim = path === "auth/claim";
    const r = await fetch(flags.url + "/api/" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "Content-Type": "application/json",
        ...(claim
          ? { "X-Nest-Env-Secret": process.env.NEST_ENV_SECRET || "" }
          : { Authorization: "Bearer " + (token || "") }),
      },
      body: JSON.stringify(body),
    });
    const raw = await r.text();
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw Error("HTTP " + r.status + " " + raw.slice(0, 200).replace(/\s+/g, " "));
    }
    if (!r.ok) throw Error(r.status + " " + data.error);
    return data;
  }
  const session_id = flags.as;
  async function upload({ entries, blobs }: ReturnType<typeof snapshot>) {
    const { missing } = await api("cas/missing", { session_id, sha256s: [...blobs.keys()] });
    if (missing.length)
      await api("cas/put-blobs", {
        session_id,
        blobs: Object.fromEntries(missing.map((h: string) => [h, blobs.get(h)!.toString("base64")])),
      });
    return entries;
  }
  async function download(dir: string, tree: CasTreeEntry[], readonly = true) {
    const entries = canonical(tree);
    const { blobs } = await api("cas/fetch-blobs", {
      session_id,
      sha256s: [...new Set(entries.map((e) => e.sha256))],
    });
    materialize(dir, entries, (h) => Buffer.from(blobs[h], "base64"), readonly);
  }
  if (cmd === "claim" || cmd === "bootstrap") {
    const {
      pos: [code],
    } = parseOpts(args, "", 1);
    if (cmd === "claim") {
      const data = await api("auth/claim", { code });
      saveSessionToken(getNestPaths(), data.session_id, data.token);
      return show({ session_id: data.session_id });
    }
    const r = await fetch(flags.url + "/cli/bootstrap?url=" + encodeURIComponent(flags.url));
    if (!r.ok) throw Error(await r.text());
    const sh = spawn("sh", ["-s", "--", code], { stdio: ["pipe", "inherit", "inherit"] });
    sh.stdin.end(await r.text());
    process.exitCode = await new Promise<number>((resolve) => sh.on("exit", (c) => resolve(c ?? 1)));
    return;
  }
  if (cmd === "fork") {
    if (args.length > 1 || (args.length && !/^(--clean|(?:self|parent|t?[0-9]+)\^*)$/.test(args[0])))
      throw Error("400 fork accepts only self, a trace or --clean");
    return show(
      await api("workspace/fork", {
        session_id,
        source: args[0] === "--clean" ? "clean" : (args[0] ?? "self"),
      }),
    );
  }
  const work = resolve(process.env.NEST_WORK_DIR || process.cwd());
  if (cmd === "log" || cmd === "search") {
    const log = cmd === "log";
    const { opts, pos } = parseOpts(
      args,
      log
        ? "since author ancestors leaves unaccessed stat limit"
        : "path trace leaves heads fixed ignore-case limit",
      log ? 0 : 1,
    );
    const { "ignore-case": ignore_case, ...filters } = opts;
    const data = await api("workspace/" + cmd, { session_id, ...filters, ignore_case, pattern: pos[0] });
    if (flags.json) return show(data);
    if (log) {
      console.log(
        `group=${data.group} total=${data.total} latest=${data.latest_trace_id ? "t" + data.latest_trace_id : "none"} showing=${data.traces.length}`,
      );
      for (const t of data.traces as (Trace & { stat?: string })[]) {
        const skipped = t.skipped.map((e) => e.path + " (" + e.size + "B)").join(", ");
        console.log(
          `t${t.id} author=${t.author} seq=${t.seq} parent=${t.parent_id ? "t" + t.parent_id : "seed"} accessed=[${t.accessed_trace_ids.map((n) => "t" + n)}] files=${t.files_count} bytes=${t.total_bytes} ${t.created_at}` +
            (skipped ? " [skipped: " + skipped + "]" : ""),
        );
        if (t.stat) console.log("  " + t.stat.replaceAll("\n", "\n  "));
      }
    } else
      for (const m of data.matches)
        console.log(
          `t${m.latest_trace_id} (origin t${m.origin_trace_id}, origin_author=${m.origin_author}, author=${m.author}) ${m.path}${m.line ? ":" + m.line : ""}: ${m.text}`,
        );
    return;
  }
  if (cmd === "diff") {
    const { pos, opts } = parseOpts(args, "stat path", 2, 1);
    const [from, to] = pos.length === 2 ? pos : [pos[0] === "work" ? "parent" : "work", pos[0]];
    const local = from === "work" || to === "work";
    const snap = local ? snapshot(work, { autoSkip: true }) : undefined;
    let data = await api(local ? "workspace/tree" : "workspace/diff", { session_id, from, to, ...opts });
    if (snap) {
      const dirty = filterTree(snap.entries, opts.path as string | undefined);
      const remote: CasTreeEntry[] = data.tree;
      const sha256s = [...new Set(remote.map((e) => e.sha256).filter((h) => !snap.blobs.has(h)))];
      const { blobs } = sha256s.length
        ? await api("cas/fetch-blobs", { session_id, sha256s })
        : { blobs: {} };
      const summary = diffSummary(from === "work" ? dirty : remote, to === "work" ? dirty : remote, {
        read: (h) => snap.blobs.get(h) ?? Buffer.from(blobs[h], "base64"),
      });
      data = { from: data.from, to: data.to, ...summary };
    }
    if (flags.json) return show(data);
    return console.log(
      `# diff ${data.from} -> ${data.to} (files=${data.files} +${data.added} -${data.removed})\n${opts.stat ? data.stat : data.diff}`,
    );
  }
  if (["init", "emit", "pull"].includes(cmd)) {
    const { pos } = parseOpts(args, "", cmd === "pull" ? 1 : 0);

    if (work === dirname(work)) throw Error("Cannot use filesystem root as workspace");
    const input = resolve(process.env.NEST_INPUT_DIR || join(dirname(work), "input"));
    const managed = join(work, ".nest");
    const state = join(managed, "state.json");
    if (cmd === "pull") {
      directory(work);
      directory(managed);
      const traces = join(managed, "traces");
      directory(traces);
      const { trace, tree } = await api("workspace/pull", { session_id, trace: pos[0] });
      const dest = join(traces, "t" + trace.id);
      await download(dest, tree);
      const { id, skipped, ...rest } = trace;
      const meta = { trace_id: id, ...rest, skipped_files: skipped };
      write(dest + ".json", JSON.stringify(meta, null, 2));
      if (flags.json) return show({ path: dest, ...meta });
      return console.log(
        `${dest} author=${trace.author} files=${trace.files_count} bytes=${trace.total_bytes} skipped=${skipped.length}`,
      );
    }
    const snap = cmd === "emit" ? snapshot(work, { autoSkip: true }) : undefined;
    if (snap) {
      directory(managed);
      write(join(managed, "skipped"), JSON.stringify(snap.skipped, null, 2));
    }
    const result = await api("workspace/" + cmd, {
      session_id,
      ...(snap ? { entries: await upload(snap), skipped: snap.skipped } : {}),
    });
    if (cmd === "init") {
      if (
        input === dirname(input) ||
        input === work ||
        work.startsWith(input + "/") ||
        input.startsWith(work + "/")
      )
        throw Error("Overlapping directories");
      directory(work);
      const emptyWork = !readdirSync(work).length;
      directory(managed);
      if (existsSync(input) && !existsSync(join(managed, "state.json")) && readdirSync(input).length)
        throw Error("Input directory already in use");
      await download(input, result.input_tree);
      if (emptyWork) await download(work, result.work_seed_tree, false);
    } else {
      directory(work);
    }
    directory(managed);

    function write(file: string, value: string) {
      removeTree(file);
      writeFileSync(file, value, { flag: "wx", mode: file === state ? 0o600 : 0o444 });
    }
    if (cmd === "emit") {
      const old = lstatSync(state, { throwIfNoEntry: false })?.isFile()
        ? JSON.parse(readFileSync(state, "utf8"))
        : {};
      write(
        state,
        JSON.stringify({
          ...old,
          session_id: result.trace.author,
          group_id: result.trace.group_id,
          parent_trace_id: result.trace.id,
          seq: result.trace.seq,
        }),
      );
      return show(result);
    }
    const data = {
      session_id: result.session_id,
      group_id: result.group_id,
      parent_trace_id: result.parent_trace_id,
      seq: result.emit_seq,
      input_tree_hash: result.input_tree_hash,
    };
    write(state, JSON.stringify(data, null, 2));
    return show(data);
  }
  if (cmd === "group") {
    const [sub, ...extra] = args;
    if (sub === "ls") return show(await api("groups"));
    const keys =
      sub === "set"
        ? "max-sessions max-forks default-env brief"
        : sub === "seed"
          ? "input work"
          : sub === "stop"
            ? "detach-only"
            : "";
    const {
      opts: o,
      pos: [id],
    } = parseOpts(extra, keys, 1);
    const path = "groups/" + encodeURIComponent(id);
    if (sub === "show") return show(await api(path));
    if (sub === "stop" || sub === "resume")
      return show(await api(path + "/" + sub, { detach_only: o["detach-only"] }));
    if (sub === "seed")
      return show(
        await api(path + "/seed", {
          input_tree: o.input ? await upload(snapshot(String(o.input))) : undefined,
          work_tree: o.work ? await upload(snapshot(String(o.work))) : undefined,
        }),
      );
    if (sub !== "set") throw Error("Invalid group command");
    function n(k: string) {
      if (o[k] === undefined) return;
      const value = Number(o[k]);
      if (!Number.isSafeInteger(value) || value < 0) throw Error("Invalid " + k);
      return value;
    }
    return show(
      await api(path, {
        session_cap: n("max-sessions"),
        max_forks: n("max-forks"),
        brief: o.brief,
        default_env: o["default-env"],
      }),
    );
  }
  if (cmd === "spawn") {
    const { group, env, ...other } = parseOpts(args, "group id harness host env model cwd prompt").opts;
    if (!group) throw Error("--group required");
    return show(await api("sessions/spawn", { ...other, group_id: group, environment: env }));
  }
  if (cmd === "harvest") {
    const {
      opts,
      pos: [group, dest],
    } = parseOpts(args, "all-traces", 2);
    const dag = await api("dag?group=" + encodeURIComponent(group));
    directory(dest);
    const file = join(dest, "dag.json");
    writeFileSync(file, JSON.stringify(dag, null, 2), { flag: "wx" });
    async function save(folder: string, name: string, id: number) {
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw Error("Invalid snapshot name");
      const dir = join(dest, folder);
      directory(dir);
      const target = join(dir, name);
      if (lstatSync(target, { throwIfNoEntry: false })) throw Error("Destination exists " + target);
      await download(target, (await api("traces/" + id + "/tree")).tree, false);
    }
    for (const s of dag.sessions as SessionRecord[])
      if (s.latest_trace_id) await save("latest", s.id, s.latest_trace_id);
    if (opts["all-traces"])
      for (const t of dag.traces as Trace[]) await save("traces", `t${t.id}_${t.author}_s${t.seq}`, t.id);
    return show({ dest });
  }
  if (cmd === "resume" || cmd === "retire") {
    const {
      opts,
      pos: [id],
    } = parseOpts(args, cmd === "resume" ? "prompt" : "reason", 1);
    return show(await api("sessions/" + encodeURIComponent(id) + "/" + cmd, opts));
  }
  if (cmd === "stop-all") return show(await api(cmd, {}));
  if (["dag", "events", "deliveries", "ls", "hosts", "harnesses", "environments", "usage"].includes(cmd)) {
    const { opts } = parseOpts(args, cmd === "usage" ? "provider" : "group host since limit");
    return show(
      await api(
        (cmd === "ls" ? "sessions" : cmd) + "?" + new URLSearchParams(opts as Record<string, string>),
      ),
    );
  }
  throw Error("Unknown command " + cmd);
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});

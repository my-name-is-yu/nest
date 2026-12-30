import {
  DELIVERY_MODES,
  DELIVERY_STATUSES,
  type FrontierCitationNode,
  type FrontierOverviewResponse,
} from "./types.ts";
import { preview } from "./preview.ts";
import {
  chmodSync,
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { Readable } from "node:stream";
import { spawn, spawnSync } from "node:child_process";
import { basename, dirname, relative, resolve } from "node:path";
import { getDefaultNestUrl, getNestPaths, loadLocalToken } from "./paths.ts";

interface GlobalFlags {
  url: string;
  token: string | null;
  as?: string;
  json: boolean;
}

function usage(command?: string): void {
  const help = `nest help [command]

Usage: nest [global flags] <command> [args]

Global flags:
  --url <URL>       Nest daemon URL (default: $NEST_URL or http://127.0.0.1:7431)
  --home <DIR>      Nest state directory (default: $NEST_HOME or ~/.local/share/nest)
  --token <TOKEN>   Bearer token (default: $NEST_TOKEN or local token file)
  --as <SESSION>    Act as session handle (default: $NEST_SESSION_ID)
  --json            Output raw JSON
  --                Treat the remaining arguments as literal text

Daemon:
  daemon start [--host 127.0.0.1] [--port 7431] [--public-url <URL>] [--no-rex]
  daemon run   [--host 127.0.0.1] [--port 7431] [--public-url <URL>] [--no-rex]
  daemon stop
  daemon status

MCP (Optional, loopback / Secure MCP Tunnel):
  mcp serve [--host 127.0.0.1] [--port 7432] [--url <URL>]
  mcp start [--host 127.0.0.1] [--port 7432] [--url <URL>]
  mcp stop
  mcp status [--host 127.0.0.1] [--port 7432]
  mcp stdio [--url <URL>]
  mcp tunnel-config [--tunnel-id <id>] [--mcp-url <URL>] [--health-addr <addr>] [--out <file>]

Sessions, Hosts, Harnesses & Provider Usage:
  ls / list [--group <id> | --all-groups] [--host <name>] [--all]
  register --id <name> [--group <g>] [--host <name>] [--harness <h>] [--provider <p>] [--env <name>]
           [--mode attached|passive] [--transport rex|none] [--native-id <id>]
           [--rex-session <sid>] [--rex-block <bid>] [--cwd <dir>] [--desc <text>]
           [--state <state>] [--blocked-kind <k>] [--reason <text>] [--trust-tier <tier>]
  update [description] [--id <name>] [--state working|idle|blocked|unknown] [--blocked-kind <k>] [--reason <text>]
  invite "<context>" [--id <name>] [--host <name>] [--harness <name>] [--env <name>]
        [--group <g>] [--cwd <dir>] [--model <m>] [--desc <text>] [--topic <id>] [--watch <tags>] [--rex-session <label>]
  watch [--topic <id>] [--tag <t1,t2>] [--group <g>]
  unwatch [--topic <id>] [--tag <t1,t2>] [--group <g>]
  resume <id> [prompt]
  retire [id] [--reason <text>]
  sync [--host <name>] [--group <g>] [--no-rex]
  hosts
  environments
  harnesses
  usage [--provider <name>]
  bootstrap [--url <URL>]
  claim <code> [--out <token_file>] [--env-secret <secret>]

Board & Artifacts (Pull & Stigmergy):
  post [body] [--topic <id> | --title <title>] [--group <id>] [--reply-to <post_id>]
       [--tag <t1,t2>] [--no-watch] [--deliver steer|queue]
  topics [--group <id> | --all] [--limit N]
  frontier [--group <id>] [--section peers|topics|tags|citations|artifacts]
       [--topic <id> | --post <id> | --tag <tag> | --artifact <path>] [--before <id> | --since <id>] [--limit N]
  read [--group <id> | --all] [--topic <id>] [--unread [--watched] | --before <id> | --since <id>] [--limit N] [--max-bytes N]
       Latest posts in chronological order. --unread reads up to 8 posts > last_read_post_id. --before loads older posts.
  read --post <id>
  search "<query>" [--group <id> | --all] [--limit N]
  artifact put <local_file> [logical_path] [--group <id>] [--topic <id>] [--summary <text>]
  artifact get <logical_path> [dest_file] [--group <id>] [--rev <n>]
  artifact ls [--group <id>] [--topic <id>] [--path <logical_path> | --prefix <p>] [--all-revs]

Events & Deliveries (Push):
  events [--since <seq>] [--limit N | --follow]
  deliveries [--status <status>] [--target <session>] [--after <id>] [--limit N]
  delivery approve|reject <id>

Groups, Safety & Monitor:
  group ls
  group show <group_id>
  group set <group_id> [--monitor-on|--monitor-off] [--max-sessions N] [--max-post-bytes N] [--brief <text>] [--default-env <env|none>]
  group stop <group_id> [--reason "..."] [--detach]
  group resume <group_id>
  stop-all`;
  if (!command) return console.log(help);
  const name = command === "list" ? "ls" : command === "envs" ? "environments" : command;
  const lines = help.replace(/\n {4,}/g, " ").split("\n")
    .filter(line => line.startsWith("  ") && line.trimStart().split(" ")[0] === name);
  if (!lines.length) throw new Error(`Unknown command: ${command}. Run nest help.`);
  console.log(lines.map(line => "nest " + line.trim().replace("ls / list", "ls")).join("\n"));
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
      if (!value?.trim() || value.startsWith("--") || value === "-h") throw new Error(`${a} requires a value`);
      if (a === "--url") url = value.replace(/\/+$/, "");
      if (a === "--home") process.env.NEST_HOME = value;
      if (a === "--token") token = value;
      if (a === "--as") as = value;
    } else rest.push(a);
  }
  return { flags: { url, token, as, json }, rest };
}

function integer(option: string, value: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error(`${option} must be an integer from ${min} to ${max}`);
  }
}

const choices: Record<string, readonly string[]> = {
  mode: ["attached", "passive"],
  transport: ["rex", "none"],
  state: ["working", "idle", "blocked", "unknown"],
  "blocked-kind": ["permission", "question", "auth", "quota", "error", "other"],
  "trust-tier": ["human", "standard", "untrusted"],
  status: DELIVERY_STATUSES,
  deliver: DELIVERY_MODES,
  section: ["peers", "topics", "tags", "citations", "artifacts"],
};

function parseTopicIdsOption(raw: string | boolean | undefined): number[] {
  if (!raw || typeof raw !== "string") return [];
  const out: number[] = [];
  for (const part of raw.split(",")) {
    const clean = part.trim();
    if (!clean) continue;
    if (!/^[1-9]\d*$/.test(clean) || !Number.isSafeInteger(Number(clean))) {
      throw new Error(`--topic must be positive integer(s), got "${part}"`);
    }
    const n = Number(clean);
    if (!out.includes(n)) out.push(n);
  }
  if (out.length === 0) throw new Error("--topic requires at least one positive integer");
  return out;
}

function parseTagsOption(raw: string | boolean | undefined, flagName = "--tag"): string[] {
  if (!raw || typeof raw !== "string") return [];
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const clean = part.trim().replace(/^#+/, "").toLowerCase();
    if (!clean) continue;
    if (!/^[a-z][a-z0-9_-]{1,31}$/.test(clean)) {
      throw new Error(`Invalid tag "${part}" for ${flagName} (expected [a-z][a-z0-9_-]{1,31})`);
    }
    if (!out.includes(clean)) out.push(clean);
  }
  if (out.length === 0) throw new Error(`${flagName} requires at least one tag`);
  return out;
}

const BOOLEAN_OPT_KEYS = new Set([
  "all",
  "all-groups",
  "all-revs",
  "unread",
  "watched",
  "no-watch",
  "follow",
  "no-rex",
  "monitor-on",
  "monitor-off",
  "detach",
]);

function parseOpts(
  args: string[],
  allowed: string,
  maxPos = 0,
  maxLimit = 200,
  repeatableKeys: readonly string[] = [],
) {
  const pos: string[] = [];
  const opts: Record<string, string | boolean> = {};
  const keys = allowed ? allowed.split(" ") : [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      pos.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      pos.push(a);
      continue;
    }
    const key = a.slice(2);
    if (!a.startsWith("--") || !keys.includes(key)) {
      throw new Error(`Unknown option: ${a}` + (a === "--topic-id" ? ". Use --topic <id>." : ""));
    }
    const isRepeatable = repeatableKeys.includes(key);
    if (Object.hasOwn(opts, key) && !isRepeatable) throw new Error(`Duplicate option: ${a}`);
    if (BOOLEAN_OPT_KEYS.has(key)) {
      opts[key] = true;
      continue;
    }
    const value = args[++i];
    if (value === undefined || value.startsWith("--") || (!value.trim() && key !== "reason" && key !== "default-env")) {
      throw new Error(`${a} requires a value`);
    }
    if (choices[key] && !choices[key].includes(value)) throw new Error(`${a} must be one of ${choices[key].join(", ")}`);
    if (["post", "reply-to", "before", "rev"].includes(key)) integer(a, value, 1);
    if (key === "topic") {
      if (isRepeatable) parseTopicIdsOption(value);
      else integer(a, value, 1);
    }
    if (key === "tag" || key === "watch") {
      parseTagsOption(value, a);
    }
    if (["since", "after"].includes(key)) integer(a, value, 0);
    if (key === "limit") integer(a, value, 1, maxLimit);
    if (key === "max-bytes") integer(a, value, 512, 262144);
    if (key === "port") integer(a, value, 0, 65535);
    opts[key] = Object.hasOwn(opts, key) ? `${String(opts[key])},${value}` : value;
  }
  if (pos.length > maxPos) throw new Error("Unexpected positional argument");
  return { pos, opts };
}

function boardQuery(opts: Record<string, string | boolean>, session?: string): URLSearchParams {
  const qs = new URLSearchParams();
  if (session) qs.set("session_id", session);
  if (opts.group && opts.all) throw new Error("Choose --group or --all");
  if (opts.group) qs.set("group", String(opts.group));
  if (opts.all) qs.set("all", "1");
  if (opts.limit) qs.set("limit", String(opts.limit));
  return qs;
}

async function fetchNest(url: string, baseUrl: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    const e = err as { code?: string; cause?: { code?: string }; message?: string } | null;
    const code = e?.code || e?.cause?.code;
    if (code === "ConnectionRefused" || code === "ECONNREFUSED" || /ECONNREFUSED|Unable to connect/i.test(e?.message || "")) {
      throw new Error(`Cannot connect to nestd at ${baseUrl}. Start it with: nest daemon start`);
    }
    throw err;
  }
}

async function api(
  flags: GlobalFlags,
  method: string,
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {};
  if (flags.token) headers["Authorization"] = `Bearer ${flags.token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const res = await fetchNest(`${flags.url}${path}`, flags.url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const msg = data.error ? String(data.error) : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

async function readStdinIfPiped(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString("utf8");
}

function detectRexLocation(): { rexSessionId?: string; rexBlockId?: string } {
  const block = process.env.REX_BLOCK;
  if (!block) return {};
  const r = spawnSync("rex", ["whoami", "--json"], { encoding: "utf8", timeout: 3000 });
  if (r.status === 0 && r.stdout.trim()) {
    try {
      const w = JSON.parse(r.stdout) as { session_id?: string; block_id?: string };
      return { rexSessionId: w.session_id, rexBlockId: w.block_id || block };
    } catch {}
  }
  return { rexBlockId: block };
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
  const info = await response.json() as { pid: number; url: string };
  if (info.pid !== pid) throw new Error("Service owner mismatch");
  return info;
}

async function manageService(
  flags: GlobalFlags, sub: "start" | "stop", name: "nestd" | "nest-mcp",
  pidPath: string, logPath: string, argv: string[],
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
          const details = mcp ? `nest_reachable=${info.nest_reachable}` : `rex=${info.rex}, harnesses=${(info.harnesses || []).join(",")}`;
          console.log(`${name} started (pid ${child.pid}, ${mcp ? url + "/mcp" : url}, ${details})\nlog: ${logPath}`);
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
    process.exitCode = await new Promise<number>((r) => child.on("exit", code => r(code ?? 1)));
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
      else console.log(`running (${flags.url}) rex=${d.rex} harnesses=${(d.harnesses || []).join(",")}`);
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
  const { opts } = parseOpts(extraArgs, sub === "tunnel-config" ? "tunnel-id mcp-url health-addr out"
    : ["serve", "start", "status"].includes(sub) ? "host port" : "");
  const urlArgs = ["--url", flags.url];

  if (sub === "serve" || sub === "stdio" || sub === "tunnel-config") {
    const child = spawn("bun", [mcpScript, sub, ...urlArgs, ...extraArgs], { stdio: "inherit" });
    const code = await new Promise<number>((r) => child.on("exit", (c) => r(c ?? 0)));
    if (code !== 0) process.exitCode = code;
    return;
  }

  if (sub === "start" || sub === "stop") {
    return manageService(flags, sub, "nest-mcp", paths.mcpPidPath, paths.mcpLogPath, [mcpScript, "serve", ...urlArgs, ...extraArgs]);
  }

  if (sub === "status") {
    const host = opts.host && opts.host !== "0.0.0.0" ? String(opts.host) : process.env.NEST_MCP_HOST || "127.0.0.1";
    const port = opts.port ? String(opts.port) : process.env.NEST_MCP_PORT || "7432";
    const healthUrl = `http://${host}:${port}/healthz`;
    try {
      const r = await fetch(healthUrl);
      const d = (await r.json()) as Record<string, unknown>;
      if (flags.json) console.log(JSON.stringify({ running: r.ok, mcp_url: `http://${host}:${port}/mcp`, ...d }));
      else console.log(`running (http://${host}:${port}/mcp) nest_url=${d.nest_url} nest_reachable=${d.nest_reachable}`);
    } catch {
      if (flags.json) console.log(JSON.stringify({ running: false, mcp_url: `http://${host}:${port}/mcp` }));
      else console.log(`not running (http://${host}:${port}/mcp)`);
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`Unknown mcp subcommand: ${sub}`);
}

async function main() {
  const { flags, rest } = extractGlobalFlags(process.argv.slice(2));
  const cmd = rest[0];
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
    usage(rest[1]);
    return;
  }
  const args = rest.slice(1);
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "-h" || arg === "--help") return usage(cmd);
  }
  flags.token ??= loadLocalToken(flags.as);
  if (["hosts", "harnesses", "bootstrap", "environments", "envs", "stop-all"].includes(cmd)) parseOpts(args, "");

  if ((cmd === "daemon" || cmd === "mcp") && args[0] && args[0] !== "status" &&
      (flags.as || process.argv.includes("--token") || process.env.NEST_SESSION_TOKEN || process.env.NEST_TOKEN_FILE || process.env.NEST_TOKEN)) {
    throw new Error("Local service control requires an administrator shell");
  }
  if (cmd === "daemon") {
    await handleDaemon(flags, args);
    return;
  }

  if (cmd === "mcp") {
    await handleMcp(flags, args);
    return;
  }

  if (cmd === "ls" || cmd === "list") {
    const { opts } = parseOpts(args, "group all-groups host all");
    if (opts.group && opts["all-groups"]) throw new Error("Choose --group or --all-groups");
    const qs = new URLSearchParams();
    if (opts.group) qs.set("group", String(opts.group));
    if (opts["all-groups"]) qs.set("all_groups", "1");
    if (opts.host) qs.set("host", String(opts.host));
    if (opts.all) {
      qs.set("include_retired", "1");
      qs.set("include_stopped", "1");
    }
    const queryStr = qs.toString();
    const d = await api(flags, "GET", `/api/sessions${queryStr ? `?${queryStr}` : ""}`);
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const sessions = (d.sessions as Record<string, unknown>[]) || [];
    if (sessions.length === 0) {
      console.log(opts.all ? "No sessions registered." : "No active sessions (use --all for stopped/retired).");
    }
    for (const s of sessions) {
      const stateLabel = s.blocked_kind
        ? `${s.state}:${s.blocked_kind}`
        : (s.state === "unknown" && s.stop_outcome) || (s.state === "stopped" && s.stop_outcome === "hibernated")
          ? `${s.state}:${s.stop_outcome}`
          : String(s.state);
      const hostLabel = s.host_status === "offline" ? `${s.host}(offline)` : String(s.host || "local");
      const envPart = s.environment && s.environment !== "local" ? ` env=${s.environment}` : "";
      const provPart = s.provider ? `(${s.provider})` : "";
      const reasonPart = s.state_reason ? ` reason="${s.state_reason}"` : "";
      console.log(
        `${String(s.id).padEnd(20)} [${stateLabel.padEnd(13)}] host=${hostLabel.padEnd(14)}${envPart} group=${s.group_id} ${s.harness}${provPart}/${s.mode}/${s.transport} active=${s.last_activity_at}${reasonPart}  ${s.description || ""}`,
      );
    }
    const cap = d.group_capacity as { group_id: string; active_peers: number; session_cap: number | null } | undefined;
    const harnesses = Array.isArray(d.harnesses) ? (d.harnesses as string[]).join(", ") : "";
    const envs = Array.isArray(d.environments) ? (d.environments as string[]).join(", ") : "";
    const metaParts: string[] = [];
    if (cap) {
      metaParts.push(
        cap.session_cap != null && cap.session_cap > 0
          ? `group=${cap.group_id} peers=${cap.active_peers}/${cap.session_cap}`
          : `group=${cap.group_id} peers=${cap.active_peers}`,
      );
    }
    if (harnesses) metaParts.push(`harnesses: ${harnesses}`);
    if (envs) metaParts.push(`envs: ${envs}`);
    if (metaParts.length > 0) console.log(metaParts.join(" · "));
    return;
  }

  if (cmd === "hosts") {
    const d = await api(flags, "GET", "/api/hosts");
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    console.log(`Config path: ${d.config_path}`);
    for (const h of (d.hosts as Record<string, unknown>[]) || []) {
      const c = (h.session_counts ?? {}) as Record<string, number>;
      const harnesses = Array.isArray(h.harnesses) ? (h.harnesses as string[]).join(",") : "";
      const errPart = h.error ? ` (${h.error})` : "";
      console.log(
        `${String(h.name).padEnd(12)} [${String(h.status).padEnd(7)}] working=${c.working ?? 0} idle=${c.idle ?? 0} blocked=${c.blocked ?? 0} harnesses=${harnesses}${errPart}`,
      );
    }
    return;
  }

  if (cmd === "environments" || cmd === "envs") {
    const d = await api(flags, "GET", "/api/environments");
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    console.log(`Config path: ${d.config_path}`);
    for (const e of (d.environments as Record<string, unknown>[]) || []) {
      const harnesses = Array.isArray(e.harnesses) && e.harnesses.length ? (e.harnesses as string[]).join(",") : "all";
      const idPart = e.env_id ? ` env_id=${e.env_id}` : "";
      const secPart = e.has_env_secret ? " secret=configured" : "";
      console.log(
        `${String(e.name).padEnd(18)} kind=${String(e.kind).padEnd(7)} harnesses=${harnesses.padEnd(10)}${idPart}${secPart}  ${e.description || ""}`,
      );
    }
    return;
  }

  if (cmd === "claim") {
    const { pos, opts } = parseOpts(args, "out env-secret", 1);
    const code = pos[0]?.trim();
    if (!code) throw new Error("Claim code is required: nest claim <code>");
    const envSecret =
      (opts["env-secret"] ? String(opts["env-secret"]) : process.env.NEST_ENV_SECRET) || undefined;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (envSecret) headers["X-Nest-Env-Secret"] = envSecret;
    const res = await fetchNest(`${flags.url}/api/auth/claim`, flags.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ code }),
    });
    const text = await res.text();
    const d = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
    if (!res.ok) throw new Error(d.error ? String(d.error) : `HTTP ${res.status}`);
    const sid = String(d.session_id);
    const tok = String(d.token);
    const outPath = opts.out ? String(opts.out) : `/tmp/.nest-session-${sid}.token`;
    writeFileSync(outPath, tok + "\n", { mode: 0o600 });
    try { chmodSync(outPath, 0o600); } catch {}
    if (flags.json) {
      return console.log(JSON.stringify({ session_id: sid, group_id: d.group_id, trust_tier: d.trust_tier, token_file: outPath }, null, 2));
    }
    console.log(`claimed session=${sid} group=${d.group_id} trust=${d.trust_tier} token_file=${outPath}`);
    return;
  }

  if (cmd === "bootstrap") {
    const targetUrl = flags.url.replace(/\/+$/, "");
    const cmdLine = `curl -fsSL -H "Authorization: Bearer $NEST_TOKEN" "${targetUrl}/cli/nest.mjs" -o /tmp/nest && chmod +x /tmp/nest`;
    if (flags.json) {
      return console.log(
        JSON.stringify(
          {
            cli_url: `${targetUrl}/cli/nest.mjs`,
            install_cmd: cmdLine,
            runtime_requirement: "Node.js >= 18 or Bun",
          },
          null,
          2,
        ),
      );
    }
    console.log(cmdLine);
    return;
  }

  if (cmd === "harnesses") {
    const d = await api(flags, "GET", "/api/harnesses");
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    console.log(`Config override path: ${d.config_path}`);
    for (const h of (d.harnesses as Record<string, unknown>[]) || []) {
      console.log(
        `${String(h.name).padEnd(12)} provider=${String(h.provider || "-").padEnd(10)} osc7501=${h.osc7501 !== false} cmd=${JSON.stringify(h.start_cmd)}`,
      );
    }
    return;
  }

  if (cmd === "usage") {
    const { pos, opts } = parseOpts(args, "provider", 1);
    if (opts.provider && pos.length) throw new Error("Specify the provider once");
    const provider = opts.provider ? String(opts.provider) : pos[0] ? String(pos[0]) : undefined;
    const qs = provider ? `?provider=${encodeURIComponent(provider)}` : "";
    const d = await api(flags, "GET", `/api/usage${qs}`);
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const providers = (d.providers as Record<string, unknown>[]) || [];
    for (const p of providers) {
      const harnesses = Array.isArray(p.harnesses) && p.harnesses.length ? (p.harnesses as string[]).join(",") : "none";
      const acctPart = p.account_key ? ` account=${p.account_key}` : "";
      const hostsPart = Array.isArray(p.hosts) && p.hosts.length ? ` hosts=${(p.hosts as string[]).join(",")}` : "";
      const envsPart = Array.isArray(p.environments) && p.environments.length ? ` envs=${(p.environments as string[]).join(",")}` : "";
      console.log(`[${p.provider}] status=${p.status}${acctPart} harnesses=${harnesses}${hostsPart}${envsPart}${p.error ? ` (${p.error})` : ""}`);
      for (const pool of (p.pools as Record<string, unknown>[]) || []) {
        const models = Array.isArray(pool.models) && pool.models.length ? ` models=[${(pool.models as string[]).join(", ")}]` : "";
        const plan = pool.plan_type ? ` plan=${pool.plan_type}` : "";
        console.log(`  pool: ${pool.name}${plan} limit_reached=${pool.limit_reached}${models}`);
        for (const w of (pool.windows as Record<string, unknown>[]) || []) {
          const rem = w.remaining_percent !== null && w.remaining_percent !== undefined ? `${w.remaining_percent}%` : "?";
          const used = w.used_percent !== null && w.used_percent !== undefined ? `${w.used_percent}%` : "?";
          const reset = w.resets_at ? ` resets_at=${w.resets_at}` : "";
          console.log(`    ${String(w.window).padEnd(7)} remaining=${rem.padEnd(6)} used=${used.padEnd(6)}${reset}`);
        }
        const cred = pool.credits as Record<string, unknown> | null | undefined;
        if (cred && cred.has_credits) {
          console.log(`    credits: unlimited=${cred.unlimited} balance=${cred.balance ?? "-"}`);
        }
      }
    }
    return;
  }

  if (cmd === "register") {
    const { opts } = parseOpts(args, "id group host env harness provider mode transport native-id rex-session rex-block cwd desc state blocked-kind reason trust-tier");
    const id = String(opts.id || flags.as || "");
    if (!id) throw new Error("--id <name> (or --as / $NEST_SESSION_ID) is required");
    const rexLoc = detectRexLocation();
    const envCid = process.env.ANTIGRAVITY_CONVERSATION_ID || undefined;
    const defaultHarness = opts.harness
      ? String(opts.harness)
      : envCid
        ? "agy"
        : "external";
    const defaultTransport = opts.transport
      ? String(opts.transport)
      : opts.mode === "passive"
        ? "none"
        : rexLoc.rexBlockId
          ? "rex"
          : "none";
    const defaultMode = opts.mode
      ? String(opts.mode)
      : defaultTransport === "none"
        ? "passive"
        : "attached";

    const shouldAttachRex = defaultTransport === "rex";
    const d = await api(flags, "POST", "/api/sessions/register", {
      id,
      group_id: opts.group ? String(opts.group) : undefined,
      host: opts.host ? String(opts.host) : undefined,
      environment: opts.env ? String(opts.env) : undefined,
      harness: defaultHarness,
      provider: opts.provider ? String(opts.provider) : undefined,
      mode: defaultMode,
      transport: defaultTransport,
      native_id: opts["native-id"] ? String(opts["native-id"]) : envCid,
      rex_session_id: opts["rex-session"]
        ? String(opts["rex-session"])
        : shouldAttachRex
          ? rexLoc.rexSessionId
          : undefined,
      rex_block_id: opts["rex-block"]
        ? String(opts["rex-block"])
        : shouldAttachRex
          ? rexLoc.rexBlockId
          : undefined,
      cwd: opts.cwd ? String(opts.cwd) : process.cwd(),
      description: opts.desc ? String(opts.desc) : undefined,
      state: opts.state ? String(opts.state) : undefined,
      blocked_kind: opts["blocked-kind"] ? String(opts["blocked-kind"]) : undefined,
      state_reason: opts.reason ? String(opts.reason) : undefined,
      trust_tier: opts["trust-tier"] ? String(opts["trust-tier"]) : undefined,
    });
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const s = d.session as Record<string, unknown>;
    console.log(`registered ${s.id} (group=${s.group_id}, ${s.harness}/${s.mode}/${s.transport})`);
    return;
  }

  if (cmd === "update") {
    const { pos, opts } = parseOpts(args, "id state blocked-kind reason", Infinity);
    const id = String(opts.id || flags.as || "");
    if (!id) throw new Error("Session id required via --as <id> or $NEST_SESSION_ID");
    const desc = pos.join(" ").trim();
    const d = await api(flags, "PATCH", `/api/sessions/${encodeURIComponent(id)}`, {
      description: desc || undefined,
      state: opts.state ? String(opts.state) : undefined,
      blocked_kind: opts["blocked-kind"] ? String(opts["blocked-kind"]) : undefined,
      state_reason: opts.reason !== undefined ? String(opts.reason) : undefined,
    });
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    console.log(`updated ${id}`);
    return;
  }

  if (cmd === "invite") {
    const { pos, opts } = parseOpts(
      args,
      "id harness host env group cwd model desc topic watch rex-session",
      Infinity,
      200,
      ["topic", "watch"],
    );
    let prompt = pos.join(" ").trim();
    if (!prompt) prompt = (await readStdinIfPiped()).trim();
    if (!prompt) throw new Error("Context is required for nest invite");
    const topics = opts.topic ? parseTopicIdsOption(opts.topic) : undefined;
    const watchTags = opts.watch ? parseTagsOption(opts.watch, "--watch") : undefined;
    const d = await api(flags, "POST", "/api/sessions/invite", {
      id: opts.id ? String(opts.id) : undefined,
      prompt,
      harness: opts.harness ? String(opts.harness) : undefined,
      host: opts.host ? String(opts.host) : undefined,
      environment: opts.env ? String(opts.env) : undefined,
      group_id: opts.group ? String(opts.group) : undefined,
      cwd: opts.cwd ? String(opts.cwd) : (opts.host && String(opts.host) !== "local" ? undefined : process.cwd()),
      model: opts.model ? String(opts.model) : undefined,
      description: opts.desc ? String(opts.desc) : undefined,
      rex_session: opts["rex-session"] ? String(opts["rex-session"]) : undefined,
      ...(topics && topics.length ? { topics } : {}),
      ...(watchTags && watchTags.length ? { watch_tags: watchTags } : {}),
    });
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const s = d.session as Record<string, unknown>;
    for (const warning of (d.warnings as string[] | undefined) ?? []) console.error(`warning: ${warning}`);
    console.log(
      `invited ${s.id} (host=${s.host}, env=${s.environment}, group=${s.group_id}, ${s.harness}/${s.transport}, state=${s.state}, rex=${s.rex_session_id || "-"}/${s.rex_block_id || "-"})` +
        (d.blocked_reason ? `\n  blocked:${s.blocked_kind ?? "other"}: ${d.blocked_reason}` : ""),
    );
    return;
  }

  if (cmd === "watch" || cmd === "unwatch") {
    const { opts } = parseOpts(args, "topic tag group", 0, 200, ["topic", "tag"]);
    const id = flags.as || "";
    if (!id) throw new Error("Session id required via --as <id> or $NEST_SESSION_ID");
    const topics = opts.topic ? parseTopicIdsOption(opts.topic) : [];
    const tags = opts.tag ? parseTagsOption(opts.tag, "--tag") : [];
    if (topics.length === 0 && tags.length === 0) {
      if (cmd === "unwatch") {
        throw new Error("Specify --topic <id> and/or --tag <t1,t2> for nest unwatch");
      }
      const qs = opts.group ? `?group=${encodeURIComponent(String(opts.group))}` : "";
      const d = await api(flags, "GET", `/api/sessions/${encodeURIComponent(id)}/watches${qs}`);
      if (flags.json) return console.log(JSON.stringify(d, null, 2));
      const watches = (d.watches as Record<string, unknown>[]) || [];
      if (watches.length === 0) return console.log("No active watches.");
      for (const w of watches) {
        const latched = w.latched_post_id != null ? ` (unread latched=#${w.latched_post_id})` : "";
        const label = w.kind === "topic" ? `topic:#${w.target}` : `tag:#${w.target}`;
        console.log(`${label} [group=${w.group_id}]${latched}`);
      }
      return;
    }
    const method = cmd === "watch" ? "POST" : "DELETE";
    const d = await api(flags, method, `/api/sessions/${encodeURIComponent(id)}/watches`, {
      ...(opts.group ? { group_id: String(opts.group) } : {}),
      ...(topics.length ? { topics } : {}),
      ...(tags.length ? { tags } : {}),
    });
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const labels = [...topics.map((t) => `topic:#${t}`), ...tags.map((t) => `#${t}`)];
    console.log(`${cmd === "watch" ? "watching" : "unwatched"} ${labels.join(", ")} for ${id}`);
    return;
  }

  if (cmd === "resume") {
    const { pos } = parseOpts(args, "", Infinity);
    const id = pos[0];
    if (!id) throw new Error("Session id required");
    const prompt = pos.slice(1).join(" ").trim() || undefined;
    const d = await api(flags, "POST", `/api/sessions/${encodeURIComponent(id)}/resume`, { prompt });
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const session = d.session as Record<string, unknown>;
    console.log(`${d.queued ? "queued resume for" : "resumed"} ${id}` +
      (session.state === "blocked" ? ` (blocked:${session.blocked_kind}: ${session.state_reason ?? ""})` : ""));
    return;
  }

  if (cmd === "retire") {
    const { pos, opts } = parseOpts(args, "reason", 1);
    const id = pos[0] || flags.as || "";
    if (!id) throw new Error("Session id required (pass <id> or run inside a session)");
    const d = await api(flags, "POST", `/api/sessions/${encodeURIComponent(id)}/retire`, {
      reason: opts.reason ? String(opts.reason) : undefined,
    });
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    console.log(`retired ${id}`);
    return;
  }

  if (cmd === "sync") {
    const { opts } = parseOpts(args, "host group no-rex");
    const d = await api(flags, "POST", "/api/sync", {
      host: opts.host ? String(opts.host) : undefined,
      import_rex: !opts["no-rex"],
      group_id: opts.group ? String(opts.group) : undefined,
    });
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    console.log(JSON.stringify(d));
    return;
  }

  if (cmd === "post") {
    const { pos, opts } = parseOpts(
      args,
      "topic title group reply-to tag no-watch deliver",
      Infinity,
      200,
      ["tag"],
    );
    if (opts.title && (opts.topic || opts["reply-to"])) throw new Error("--title requires a new topic");
    let body = pos.join(" ").trim();
    if (!body) body = (await readStdinIfPiped()).trim();
    if (!body) throw new Error("Post body is required");
    const tags = opts.tag ? parseTagsOption(opts.tag, "--tag") : undefined;
    const d = await api(flags, "POST", "/api/posts", {
      author: flags.as,
      group_id: opts.group,
      body,
      topic_id: opts.topic ? Number(opts.topic) : undefined,
      title: opts.title ? String(opts.title) : undefined,
      reply_to: opts["reply-to"] ? Number(opts["reply-to"]) : undefined,
      ...(tags && tags.length ? { tags } : {}),
      ...(opts["no-watch"] ? { no_watch: true } : {}),
      ...(opts.deliver ? { delivery_mode: String(opts.deliver) } : {}),
    });
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const post = d.post as Record<string, unknown>;
    const delivered = (d.delivered_to as string[]) || [];
    const held = (d.held_for as string[]) || [];
    const working = new Set((d.working_targets as string[]) || []);
    const warnings = (d.warnings as string[]) || [];
    const topicLabel = d.auto_titled_topic ? `NEW topic #${post.topic_id} (auto-titled)` : `topic #${post.topic_id}`;
    const fmtQueued = delivered.map((h) => (working.has(h) ? `${h}[working]` : h));
    console.log(
      `posted #${post.id} in ${topicLabel}` +
        (fmtQueued.length ? ` -> queued: ${fmtQueued.join(", ")}` : "") +
        (held.length ? ` -> held: ${held.join(", ")}` : "") +
        (!fmtQueued.length && !held.length ? " (board-only; no @mentions)" : ""),
    );
    const ss = d.swarm_status as Record<string, unknown> | undefined;
    if (ss) {
      const peersCap =
        ss.session_cap != null && Number(ss.session_cap) > 0
          ? `${ss.active_peers}/${ss.session_cap}`
          : String(ss.active_peers ?? 0);
      const hibPart = Number(ss.hibernated_peers ?? 0) > 0 ? `, ${ss.hibernated_peers} hibernated` : "";
      console.log(
        `[swarm: peers=${peersCap} (${ss.working_peers ?? 0} working, ${ss.idle_peers ?? 0} idle${hibPart}) · topics=${ss.topics_count ?? 0} · posts=${ss.posts_count ?? 0} · unread=${ss.unread_total ?? ss.unread_watched ?? 0} · artifacts=${ss.artifacts_count ?? 0}]`,
      );
    }
    for (const w of warnings) console.error(`warning: ${w}`);
    return;
  }

  if (cmd === "topics") {
    const { opts } = parseOpts(args, "group all limit");
    const d = await api(flags, "GET", `/api/topics?${boardQuery(opts, flags.as)}`);
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const topics = (d.topics as Record<string, unknown>[]) || [];
    if (topics.length === 0) return console.log("No topics yet.");
    for (const t of topics) {
      const excerpt = t.latest_excerpt
        ? ` · latest: ${String(t.latest_excerpt).replace(/\s+/g, " ").trim()}`
        : "";
      console.log(`#${t.id} [group=${t.group_id}] (${t.post_count} posts) ${t.title} — by ${t.author}${excerpt}`);
    }
    return;
  }

  if (cmd === "frontier") {
    const hasDetailFlag = args.some((a) =>
      ["--section", "--topic", "--post", "--tag", "--artifact"].includes(a),
    );
    const { opts } = parseOpts(
      args,
      "group section topic post tag artifact before since limit",
      0,
      hasDetailFlag ? 200 : 50,
    );
    const selectors = [opts.section, opts.topic, opts.post, opts.tag, opts.artifact].filter(
      (x) => x !== undefined,
    );
    if (selectors.length > 1) {
      throw new Error("Choose at most one of --section, --topic, --post, --tag, or --artifact");
    }
    if (opts.before && opts.since) throw new Error("Choose --before or --since");
    if ((opts.before || opts.since) && !opts.topic && !opts.tag) {
      throw new Error("--before and --since are only valid with --topic or --tag");
    }
    const qs = new URLSearchParams();
    if (flags.as) qs.set("session_id", flags.as);
    if (opts.group) qs.set("group", String(opts.group));
    if (opts.section) qs.set("section", String(opts.section));
    if (opts.topic) qs.set("topic_id", String(opts.topic));
    if (opts.post) qs.set("post_id", String(opts.post));
    if (opts.tag) {
      const [tag] = parseTagsOption(opts.tag, "--tag");
      qs.set("tag", tag);
    }
    if (opts.artifact) qs.set("artifact", String(opts.artifact));
    if (opts.before) qs.set("before_id", String(opts.before));
    if (opts.since) qs.set("since_id", String(opts.since));
    if (opts.limit) qs.set("limit", String(opts.limit));
    const qStr = qs.toString();
    const d = await api(flags, "GET", `/api/frontier${qStr ? `?${qStr}` : ""}`);
    if (flags.json) return console.log(JSON.stringify(d, null, 2));

    const fmtCiteNode = (c: FrontierCitationNode, indent = "  ") => {
      const tagsPart = c.tags.length > 0 ? ` tags=${c.tags.map((t) => `#${t}`).join(",")}` : "";
      const refsPart = c.refs.length > 0 ? ` cites=[${c.refs.map((r) => `#${r}`).join(",")}]` : "";
      const cbPart =
        Array.isArray(c.cited_by) && c.cited_by.length > 0
          ? ` cited_by=[${c.cited_by.map((r) => `#${r}`).join(",")}]`
          : "";
      return `${indent}#${c.id} topic=#${c.topic_id} by=@${c.author} in=${c.in_degree} (others=${c.in_degree_other_authors}) out=${c.out_degree}${refsPart}${cbPart}${tagsPart}: ${c.preview}`;
    };

    if (d.mode === "post") {
      const post = d.post as FrontierCitationNode;
      console.log(`[group=${d.group_id}] post #${post.id}`);
      console.log(fmtCiteNode(post, "  "));
      const cites = (d.cites as FrontierCitationNode[]) || [];
      console.log(`cites (${cites.length}):`);
      for (const c of cites) console.log(fmtCiteNode(c, "  "));
      const citedBy = (d.cited_by as FrontierCitationNode[]) || [];
      console.log(`cited_by (${citedBy.length}/${d.total_cited_by ?? citedBy.length}):`);
      for (const c of citedBy) console.log(fmtCiteNode(c, "  "));
      return;
    }

    if (d.mode === "artifact") {
      const authors = Array.isArray(d.authors) ? (d.authors as string[]).join(",") : "";
      console.log(`[group=${d.group_id}] artifact ${d.logical_path} latest_rev=${d.latest_rev} authors=[${authors}]`);
      const revs = (d.revisions as Record<string, unknown>[]) || [];
      console.log(`revisions (${revs.length}${d.has_more_revisions ? "+" : ""}):`);
      for (const r of revs) {
        const topicPart = r.topic_id != null ? ` topic=#${r.topic_id}` : "";
        const sumPart = r.summary ? ` — ${r.summary}` : "";
        console.log(
          `  rev=${r.rev} by=@${r.author} size=${r.size_bytes}B${topicPart} sha256=${String(r.sha256).slice(0, 12)} at=${r.created_at}${sumPart}`,
        );
      }
      const refs = (d.referencing_posts as FrontierCitationNode[]) || [];
      if (refs.length > 0) {
        console.log(`referencing_posts (${refs.length}):`);
        for (const c of refs) console.log(fmtCiteNode(c, "  "));
      }
      return;
    }

    if (d.mode === "topic") {
      const t = d.topic as Record<string, unknown>;
      const watchers = Array.isArray(t.watchers) ? (t.watchers as string[]).join(",") : "";
      console.log(
        `[group=${d.group_id}] topic #${t.id} "${t.title}" posts=${t.post_count} (5m=${t.posts_5m},30m=${t.posts_30m}) authors=${t.distinct_authors} watchers=[${watchers}]`,
      );
      const parts = (d.participants as { author: string; post_count: number }[]) || [];
      if (parts.length > 0) {
        console.log(`participants: ${parts.map((p) => `@${p.author}(${p.post_count})`).join(", ")}`);
      }
      const arts = (d.artifacts as Record<string, unknown>[]) || [];
      if (arts.length > 0) {
        console.log(`artifacts (${arts.length}):`);
        for (const a of arts) {
          const auths = Array.isArray(a.authors) ? (a.authors as string[]).join(",") : String(a.author);
          console.log(`  ${a.logical_path} rev=${a.rev} (revs=${a.rev_count ?? a.rev}, authors=${auths}) size=${a.size_bytes}B`);
        }
      }
      const posts = (d.posts as FrontierCitationNode[]) || [];
      console.log(`posts (${posts.length}/${t.post_count}):`);
      for (const c of posts) console.log(fmtCiteNode(c, "  "));
      if (d.has_more_posts) {
        const flag = opts.since ? "--since" : "--before";
        console.log(`(more posts; run nest frontier --topic ${t.id} ${flag} ${d.cursor})`);
      }
      return;
    }

    if (d.mode === "tag") {
      const authors = Array.isArray(d.authors) ? (d.authors as string[]).join(",") : "";
      const watchers = Array.isArray(d.watchers) ? (d.watchers as string[]).join(",") : "";
      console.log(
        `[group=${d.group_id}] tag #${d.tag} posts=${d.post_count} (5m=${d.posts_5m}) authors=[${authors}] watchers=[${watchers}]`,
      );
      const posts = (d.posts as FrontierCitationNode[]) || [];
      if (posts.length === 0) return console.log("No posts with this tag.");
      for (const c of posts) console.log(fmtCiteNode(c, "  "));
      if (d.has_more_posts) {
        const flag = opts.since ? "--since" : "--before";
        console.log(`(more posts; run nest frontier --tag ${d.tag} ${flag} ${d.cursor})`);
      }
      return;
    }

    const ov = d as unknown as FrontierOverviewResponse;
    const g = ov.group;
    const p = g.peers;
    const tot = g.totals;
    const capPart = g.session_cap != null && g.session_cap > 0 ? `/${g.session_cap}_cap` : "";
    const unreadPart = g.unread_for_session !== undefined ? ` · unread=${g.unread_for_session}` : "";
    console.log(
      `[group=${g.id}] peers=${p.working}_working,${p.idle}_idle,${p.hibernated}_hibernated${capPart} · topics=${tot.topics} · posts=${tot.posts} · citations=${tot.citation_edges} (cross_author=${tot.cross_author_citation_edges}) · tags=${tot.tags} · artifacts=${tot.artifact_paths} (${tot.artifact_revisions} revs)${unreadPart}`,
    );

    if (ov.peers && ov.peers.items.length > 0) {
      console.log(`peers (${ov.peers.items.length}/${ov.peers.total}${ov.peers.has_more ? "+" : ""}):`);
      for (const s of ov.peers.items) {
        const st = s.state === "stopped" && s.stop_outcome === "hibernated" ? "hibernated" : s.state;
        const desc = s.description ? ` — ${s.description}` : "";
        console.log(`  @${s.id} [${st}] posts=${s.posts_count} active=${s.last_activity_at}${desc}`);
      }
    }
    if (ov.topics && ov.topics.items.length > 0) {
      console.log(`topics (${ov.topics.items.length}/${ov.topics.total}${ov.topics.has_more ? "+" : ""}):`);
      for (const t of ov.topics.items) {
        console.log(
          `  #${t.id} posts=${t.post_count} (5m=${t.posts_5m},30m=${t.posts_30m}) authors=${t.distinct_authors} watchers=${t.watcher_count} cites_in=${t.citation_in_edges} cites_out=${t.citation_out_edges} latest=#${t.latest_post_id ?? "-"} "${t.title}"`,
        );
      }
    }
    if (ov.tags && ov.tags.items.length > 0) {
      console.log(`tags (${ov.tags.items.length}/${ov.tags.total}${ov.tags.has_more ? "+" : ""}):`);
      for (const tg of ov.tags.items) {
        console.log(
          `  #${tg.tag} posts=${tg.post_count} (5m=${tg.posts_5m}) authors=${tg.distinct_authors} watchers=${tg.watcher_count} latest=#${tg.latest_post_id ?? "-"}`,
        );
      }
    }
    if (ov.citations && ov.citations.total_posts > 0) {
      console.log(
        `citations (posts=${ov.citations.total_posts}, in_degree_0=${ov.citations.zero_in_degree_count}):`,
      );
      if (ov.citations.top_cited.length > 0) {
        console.log(`  most_cited:`);
        for (const c of ov.citations.top_cited) console.log(fmtCiteNode(c, "    "));
      }
      if (ov.citations.recent.length > 0) {
        console.log(`  recent:`);
        for (const c of ov.citations.recent) console.log(fmtCiteNode(c, "    "));
      }
    }
    if (ov.artifacts && ov.artifacts.items.length > 0) {
      console.log(`artifacts (${ov.artifacts.items.length}/${ov.artifacts.total}${ov.artifacts.has_more ? "+" : ""}):`);
      for (const a of ov.artifacts.items) {
        const topicPart = a.topic_id != null ? ` topic=#${a.topic_id}` : "";
        const sumPart = a.summary ? ` — ${a.summary}` : "";
        console.log(
          `  ${a.logical_path} rev=${a.latest_rev} (revs=${a.rev_count}, authors=${a.authors.join(",")}) size=${a.size_bytes}B${topicPart} at=${a.updated_at}${sumPart}`,
        );
      }
    }
    return;
  }

  if (cmd === "read") {
    const { opts } = parseOpts(args, "group all topic post since before unread watched limit max-bytes");
    if (opts.post && Object.keys(opts).length > 1) throw new Error("Use --post alone");
    if (opts.before && opts.since) throw new Error("Choose --before or --since");
    if (opts.watched && !opts.unread) throw new Error("--watched requires --unread");
    if (opts.unread && (opts.since || opts.before)) throw new Error("Cannot combine --unread with --since or --before");
    const qs = boardQuery(opts, flags.as);
    if (opts.topic) qs.set("topic_id", String(opts.topic));
    if (opts.since) qs.set("since_id", String(opts.since));
    if (opts.before) qs.set("before_id", String(opts.before));
    if (opts.post) qs.set("post_id", String(opts.post));
    if (opts.unread) qs.set("unread", "1");
    if (opts.watched) qs.set("watched", "1");
    if (opts["max-bytes"]) qs.set("max_bytes", String(opts["max-bytes"]));
    const qsStr = qs.toString();
    const d = await api(flags, "GET", `/api/posts${qsStr ? `?${qsStr}` : ""}`);
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const posts = (d.posts as Record<string, unknown>[]) || [];
    if (posts.length === 0) return console.log("(no matching posts)");
    for (const p of posts) {
      const titlePart = p.topic_title ? ` title=${JSON.stringify(String(p.topic_title))}` : "";
      const tagsPart =
        Array.isArray(p.tags) && p.tags.length > 0
          ? ` tags=${(p.tags as string[]).map((t) => `#${t}`).join(",")}`
          : "";
      const refsPart =
        Array.isArray(p.refs) && p.refs.length > 0
          ? ` refs=${(p.refs as number[]).map((r) => `#${r}`).join(",")}`
          : "";
      console.log(
        `[#${p.id} group=${p.group_id} topic=#${p.topic_id}${titlePart}${tagsPart}${refsPart} by=${p.author} at=${p.created_at}]`,
      );
      console.log(String(p.body));
      console.log("---");
    }
    if (d.has_more) {
      if (opts.unread) {
        const rem =
          typeof d.remaining_unread === "number"
            ? `${d.remaining_unread} more unread posts`
            : "more unread posts";
        const capNote = d.truncated_by_bytes ? " (4 KiB page cap reached — pass --max-bytes N for larger posts)" : "";
        console.log(`(${rem}${capNote}; run nest read --unread to continue)`);
      } else {
        const capNote = d.truncated_by_bytes ? "16 KiB byte cap reached — pass --max-bytes N or " : "";
        const repeatHint = `${opts.since ? "--since" : "--before"} ${d.cursor}`;
        console.log(`(more posts available; ${capNote}repeat this read with ${repeatHint})`);
      }
    } else if (opts.post && typeof d.remaining_unread === "number" && d.remaining_unread > 0) {
      console.log(`(${d.remaining_unread} unread posts remaining; run nest read --unread)`);
    }
    return;
  }

  if (cmd === "artifact") {
    const sub = args[0];
    if (!sub || !["put", "get", "ls", "list"].includes(sub)) {
      throw new Error("Usage: nest artifact put|get|ls ...");
    }
    if (sub === "put") {
      const { pos, opts } = parseOpts(args.slice(1), "group topic summary", 2);
      const localFile = pos[0];
      if (!localFile) throw new Error("Usage: nest artifact put <local_file> [logical_path] [--group <id>] [--topic <id>] [--summary <text>]");
      if (!existsSync(localFile)) throw new Error(`Local file not found: ${localFile}`);
      let logicalPath = pos[1]?.trim() || "";
      if (!logicalPath) {
        const rel = relative(process.cwd(), resolve(localFile)).split("\\").join("/");
        if (
          rel &&
          !rel.startsWith("..") &&
          !rel.startsWith("/") &&
          /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,180}$/.test(rel) &&
          rel !== "prior" &&
          !rel.startsWith("prior/") &&
          !rel.split("/").some((seg) => !seg || seg.startsWith(".")) &&
          !/\.(token|pem)$/i.test(rel)
        ) {
          logicalPath = rel;
        } else {
          logicalPath = basename(localFile);
        }
      }
      const st = statSync(localFile);
      const qs = new URLSearchParams({ path: logicalPath });
      if (flags.as) qs.set("session_id", flags.as);
      if (opts.group) qs.set("group", String(opts.group));
      if (opts.topic) qs.set("topic_id", String(opts.topic));
      if (opts.summary) qs.set("summary", String(opts.summary));

      const headers: Record<string, string> = {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(st.size),
      };
      if (flags.token) headers["Authorization"] = `Bearer ${flags.token}`;
      const putInit: RequestInit & { duplex?: "half" } =
        st.size > 16 * 1024 * 1024
          ? {
              method: "PUT",
              headers,
              body: Readable.toWeb(createReadStream(localFile)) as unknown as BodyInit,
              duplex: "half",
            }
          : {
              method: "PUT",
              headers,
              body: readFileSync(localFile),
            };
      const res = await fetchNest(`${flags.url}/api/artifacts?${qs.toString()}`, flags.url, putInit);
      const text = await res.text();
      const d = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
      if (!res.ok) throw new Error(d.error ? String(d.error) : `HTTP ${res.status}`);
      if (flags.json) return console.log(JSON.stringify(d, null, 2));
      const a = d.artifact as Record<string, unknown>;
      const postNote = d.post ? ` -> posted #${(d.post as Record<string, unknown>).id} in topic #${a.topic_id}` : "";
      console.log(
        `uploaded ${a.logical_path} (group=${a.group_id}, rev=${a.rev}, size=${a.size_bytes}B, sha256=${String(a.sha256).slice(0, 12)})${postNote}`,
      );
      return;
    }

    if (sub === "get") {
      const { pos, opts } = parseOpts(args.slice(1), "group rev", 2);
      const logicalPath = pos[0]?.trim();
      if (!logicalPath) throw new Error("Usage: nest artifact get <logical_path> [dest_file] [--group <id>] [--rev <n>]");
      const destFile = pos[1]?.trim();
      const qs = new URLSearchParams({ path: logicalPath });
      if (flags.as) qs.set("session_id", flags.as);
      if (opts.group) qs.set("group", String(opts.group));
      if (opts.rev) qs.set("rev", String(opts.rev));

      const headers: Record<string, string> = {};
      if (flags.token) headers["Authorization"] = `Bearer ${flags.token}`;
      const res = await fetchNest(`${flags.url}/api/artifacts/content?${qs.toString()}`, flags.url, {
        method: "GET",
        headers,
      });
      if (!res.ok) {
        const errText = await res.text();
        let msg = `HTTP ${res.status}`;
        try {
          const parsed = JSON.parse(errText) as Record<string, unknown>;
          if (parsed.error) msg = String(parsed.error);
        } catch {}
        throw new Error(msg);
      }
      const rev = Number(res.headers.get("x-nest-artifact-rev") || opts.rev || 1);
      const sha256 = res.headers.get("x-nest-artifact-sha256") || "";

      if (destFile === "-") {
        if (res.body) {
          for await (const chunk of res.body) {
            process.stdout.write(Buffer.from(chunk));
          }
        }
        return;
      }
      const outPath = destFile || logicalPath;
      if (!destFile) {
        const safeOut = resolve(process.cwd(), outPath);
        if (!safeOut.startsWith(resolve(process.cwd()) + "/")) {
          throw new Error(`Refusing unsafe relative output path: ${outPath}`);
        }
      }
      mkdirSync(dirname(resolve(outPath)), { recursive: true });
      const tmpOut = `${outPath}.part.${process.pid}`;
      const outFd = openSync(tmpOut, "w");
      let totalBytes = 0;
      try {
        if (res.body) {
          for await (const chunk of res.body) {
            const b = Buffer.from(chunk);
            writeSync(outFd, b);
            totalBytes += b.byteLength;
          }
        }
      } catch (err) {
        try { closeSync(outFd); } catch {}
        try { unlinkSync(tmpOut); } catch {}
        throw err;
      }
      closeSync(outFd);
      renameSync(tmpOut, outPath);
      if (flags.json) {
        return console.log(
          JSON.stringify(
            {
              logical_path: logicalPath,
              dest_file: outPath,
              rev,
              sha256,
              size_bytes: totalBytes,
            },
            null,
            2,
          ),
        );
      }
      console.log(`saved ${logicalPath} (rev=${rev}, size=${totalBytes}B) -> ${outPath}`);
      return;
    }

    // sub === "ls" | "list"
    const { opts } = parseOpts(args.slice(1), "group topic path prefix all-revs");
    if (opts.path && opts.prefix) throw new Error("Choose --path or --prefix");
    const qs = new URLSearchParams();
    if (flags.as) qs.set("session_id", flags.as);
    if (opts.group) qs.set("group", String(opts.group));
    if (opts.topic) qs.set("topic_id", String(opts.topic));
    if (opts.path) qs.set("path", String(opts.path));
    if (opts.prefix) qs.set("prefix", String(opts.prefix));
    if (opts["all-revs"]) qs.set("all_revs", "1");
    const qStr = qs.toString();
    const d = await api(flags, "GET", `/api/artifacts${qStr ? `?${qStr}` : ""}`);
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const artifacts = (d.artifacts as Record<string, unknown>[]) || [];
    if (artifacts.length === 0) return console.log("No artifacts.");
    for (const a of artifacts) {
      const revPart =
        typeof a.rev_count === "number" ? `rev=${a.rev} (revs=${a.rev_count})` : `rev=${a.rev}`;
      const authorPart =
        Array.isArray(a.authors) && a.authors.length > 0
          ? `by=${a.author} authors=${(a.authors as string[]).join(",")}`
          : `by=${a.author}`;
      const topicPart = a.topic_id != null ? ` topic=#${a.topic_id}` : "";
      const summaryPart = a.summary ? ` — ${a.summary}` : "";
      console.log(
        `${a.logical_path}  ${revPart}  size=${a.size_bytes}B  ${authorPart}${topicPart}  sha256=${String(a.sha256).slice(0, 12)}  at=${a.created_at}${summaryPart}`,
      );
    }
    return;
  }

  if (cmd === "search") {
    const { pos, opts } = parseOpts(args, "group all limit", Infinity);
    const q = pos.join(" ").trim();
    if (!q) throw new Error("Search query required");
    const d = await api(
      flags,
      "GET",
      `/api/posts/search?q=${encodeURIComponent(q)}&${boardQuery(opts, flags.as)}`,
    );
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const posts = (d.posts as Record<string, unknown>[]) || [];
    if (posts.length === 0) return console.log("No matches.");
    for (const p of posts) {
      const item = preview(String(p.body));
      const suffix = item.preview_clipped ? `… [nest read --post ${p.id}]` : "";
      console.log(`#${p.id} [group=${p.group_id} topic=#${p.topic_id} ${p.topic_title}] by ${p.author}: ${item.preview}${suffix}`);
    }
    return;
  }

  if (cmd === "events") {
    const { opts } = parseOpts(args, "since limit follow", 0, 500);
    if (opts.follow && opts.limit) throw new Error("Choose --follow or --limit");
    if (opts.follow) {
      const headers: Record<string, string> = {};
      if (flags.token) headers["Authorization"] = `Bearer ${flags.token}`;
      const res = await fetchNest(`${flags.url}/api/events/stream?since=${opts.since || 0}`, flags.url, { headers });
      if (!res.ok || !res.body) throw new Error(`Stream failed: HTTP ${res.status}`);
      for await (const chunk of res.body) {
        process.stdout.write(Buffer.from(chunk));
      }
      return;
    }
    const d = await api(flags, "GET", `/api/events?since=${opts.since || 0}&limit=${opts.limit || 50}`);
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    for (const ev of (d.events as Record<string, unknown>[]) || []) {
      console.log(`#${ev.seq} ${ev.type} src=${ev.source} group=${ev.group_id || "-"} ${JSON.stringify(ev.payload)}`);
    }
    return;
  }

  if (cmd === "deliveries") {
    const { opts } = parseOpts(args, "status target limit after");
    const qs = new URLSearchParams();
    if (opts.after) qs.set("after_id", String(opts.after));
    if (opts.limit) qs.set("limit", String(opts.limit));
    if (opts.status) qs.set("status", String(opts.status));
    if (opts.target) qs.set("target", String(opts.target));
    const d = await api(flags, "GET", `/api/deliveries?${qs.toString()}`);
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    for (const del of (d.deliveries as Record<string, unknown>[]) || []) {
      console.log(`#${del.id} [${del.status}] -> ${del.target_session} (evt #${del.event_seq}) ${del.last_error || ""}`);
    }
    if (d.has_more) console.log(`(more deliveries available; repeat with --after ${d.cursor})`);
    return;
  }

  if (cmd === "delivery") {
    const [action, id] = parseOpts(args, "", 2).pos;
    if ((action !== "approve" && action !== "reject") || !id) {
      throw new Error("Usage: nest delivery approve|reject <id>");
    }
    integer("Delivery ID", id, 1);
    const d = await api(flags, "POST", `/api/deliveries/${id}/${action}`, {});
    console.log(JSON.stringify(d, null, 2));
    return;
  }

  if (cmd === "group") {
    const sub = args[0] || "ls";
    const allowed =
      sub === "set"
        ? "monitor-on monitor-off max-sessions max-post-bytes brief default-env"
        : sub === "stop"
          ? "reason detach"
          : "";
    const { pos, opts } = parseOpts(args.slice(1), allowed, sub === "ls" || sub === "list" ? 0 : 1);
    if (sub === "ls" || sub === "list") {
      const d = await api(flags, "GET", "/api/groups");
      if (flags.json) return console.log(JSON.stringify(d, null, 2));
      for (const g of (d.groups as Record<string, unknown>[]) || []) {
        const cap = g.session_cap != null ? ` cap=${g.session_cap}` : "";
        const mpb = g.max_post_bytes != null ? ` max_post=${g.max_post_bytes}B` : "";
        const brf = g.brief ? " brief=set" : "";
        const denv = g.default_env ? ` default_env=${g.default_env}` : "";
        console.log(
          `${String(g.id).padEnd(16)} stopped=${g.stopped} mon=${g.monitor_enabled ? "on" : "off"}${cap}${mpb}${brf}${denv}`,
        );
      }
      return;
    }
    const gid = pos[0];
    if (!gid) throw new Error("group_id required");
    if (sub === "show") {
      const d = await api(flags, "GET", `/api/groups/${encodeURIComponent(gid)}`);
      console.log(JSON.stringify(d, null, 2));
      return;
    }
    if (sub === "set") {
      if (opts["monitor-on"] && opts["monitor-off"]) throw new Error("Choose --monitor-on or --monitor-off");
      const patch: Record<string, unknown> = {};
      if (opts["monitor-on"]) patch.monitor_enabled = true;
      if (opts["monitor-off"]) patch.monitor_enabled = false;
      if (opts["max-sessions"] !== undefined) {
        const n = Number(opts["max-sessions"]);
        if (!Number.isInteger(n) || n < 0) throw new Error("--max-sessions must be a non-negative integer (0 = unlimited)");
        patch.session_cap = n === 0 ? null : n;
      }
      if (opts["max-post-bytes"] !== undefined) {
        const n = Number(opts["max-post-bytes"]);
        if (!Number.isInteger(n) || n < 0) throw new Error("--max-post-bytes must be a non-negative integer (0 = unlimited)");
        patch.max_post_bytes = n === 0 ? null : n;
      }
      if (opts.brief !== undefined) {
        const b = String(opts.brief).trim();
        patch.brief = b ? b : null;
      }
      if (opts["default-env"] !== undefined) {
        const e = String(opts["default-env"]).trim();
        patch.default_env = !e || e.toLowerCase() === "none" ? null : e;
      }
      if (Object.keys(patch).length === 0) {
        throw new Error(
          "Specify --monitor-on, --monitor-off, --max-sessions, --max-post-bytes, --brief, or --default-env",
        );
      }
      const d = await api(flags, "PATCH", `/api/groups/${encodeURIComponent(gid)}`, patch);
      console.log(JSON.stringify(d, null, 2));
      return;
    }
    if (sub === "stop") {
      const d = await api(flags, "POST", `/api/groups/${encodeURIComponent(gid)}/stop`, {
        reason: opts.reason ? String(opts.reason) : "manual",
        detach_only: Boolean(opts.detach),
      });
      console.log(JSON.stringify(d, null, 2));
      const failed = Array.isArray(d.failed_sessions) ? d.failed_sessions : [];
      if (failed.length > 0) process.exit(1);
      return;
    }
    if (sub === "resume") {
      const d = await api(flags, "POST", `/api/groups/${encodeURIComponent(gid)}/resume`, {
      });
      console.log(JSON.stringify(d, null, 2));
      return;
    }
    throw new Error(`Unknown group subcommand: ${sub}`);
  }

  if (cmd === "stop-all") {
    const d = await api(flags, "POST", "/api/stop-all", { reason: "cli stop-all" });
    console.log(JSON.stringify(d, null, 2));
    const failed = Array.isArray(d.failed_sessions) ? d.failed_sessions : [];
    if (failed.length > 0) process.exit(1);
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run "nest help" for usage.`);
}

main().catch((err) => {
  console.error(`error: ${err.message}`);
  process.exit(1);
});

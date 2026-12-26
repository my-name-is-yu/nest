import { chmodSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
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
  ls / list [--group <id>] [--host <name>] [--all]
  register --id <name> [--group <g>] [--host <name>] [--harness <h>] [--provider <p>]
           [--mode attached|passive] [--transport rex|none] [--native-id <id>]
           [--rex-session <sid>] [--rex-block <bid>] [--cwd <dir>] [--desc <text>]
  update "<description>" [--state working|idle|blocked|unknown] [--blocked-kind <k>] [--reason <text>]
  spawn "<prompt>" [--id <name>] [--host <name>] [--harness <name>] [--env <name>]
        [--group <g>] [--cwd <dir>] [--model <m>] [--desc <text>] [--rex-session <label>]
  resume <id> [prompt]
  retire <id>
  sync [--host <name>] [--group <g>]
  hosts
  environments
  harnesses
  usage [--provider <name>]
  bootstrap [--url <URL>]
  claim <code> [--out <token_file>] [--env-secret <secret>]

Board (Pull):
  post [body] [--topic <id> | --title <title>] [--group <id>] [--reply-to <post_id>]
  topics [--group <id> | --all] [--limit N]
  read [--group <id> | --all] [--topic <id>] [--unread] [--since <id>] [--limit N] [--max-bytes N]
  search "<query>" [--group <id> | --all] [--limit N]

Events & Deliveries (Push):
  subscribe --topic <id> | --event <type> --filter <key>
  unsubscribe --topic <id> | --event <type> --filter <key>
  emit --event <type> [--target <session>] [--filter <key>] [--payload '<json>']
  events [--since <seq>] [--follow]
  deliveries [--status pending|held|failed] [--target <session>]
  delivery approve|reject <id>

Locks:
  lock acquire <name> [--ttl 3600] [--note "..."]
  lock release <name> [--force]
  lock ls

Groups, Safety & Monitor:
  group ls
  group show <group_id>
  group set <group_id> [--monitor-on|--monitor-off]
  group stop <group_id> [--reason "..."] [--detach]
  group resume <group_id>
  stop-all`;
  if (!command) return console.log(help);
  const name = command === "list" ? "ls" : command;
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

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--url" && argv[i + 1]) url = argv[++i].replace(/\/+$/, "");
    else if (a === "--home" && argv[i + 1]) process.env.NEST_HOME = argv[++i];
    else if (a === "--token" && argv[i + 1]) token = argv[++i];
    else if (a === "--as" && argv[i + 1]) as = argv[++i];
    else if (a === "--json") json = true;
    else rest.push(a);
  }
  if (!token) token = loadLocalToken(as);
  return { flags: { url, token, as, json }, rest };
}

function parseOpts(args: string[]): { pos: string[]; opts: Record<string, string | boolean> } {
  const pos: string[] = [];
  const opts: Record<string, string | boolean> = {};
  const boolFlags = new Set([
    "all",
    "unread",
    "follow",
    "force",
    "no-rex",
    "monitor-on",
    "monitor-off",
    "detach",
  ]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      pos.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (boolFlags.has(key) || !args[i + 1] || args[i + 1].startsWith("--")) {
        opts[key] = true;
      } else {
        opts[key] = args[++i];
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, opts };
}

function boardQuery(opts: Record<string, string | boolean>, session?: string): URLSearchParams {
  const qs = new URLSearchParams();
  if (session) qs.set("session_id", session);
  if (opts.group === true) throw new Error("--group requires an ID");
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
    const err = new Error(msg) as Error & { status?: number; data?: unknown };
    err.status = res.status;
    err.data = data;
    throw err;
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
    const { opts } = parseOpts(extraArgs);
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
    const { opts } = parseOpts(args);
    const qs = new URLSearchParams();
    if (opts.group) qs.set("group", String(opts.group));
    if (opts.host) qs.set("host", String(opts.host));
    if (opts.all) qs.set("include_retired", "1");
    const d = await api(flags, "GET", `/api/sessions?${qs.toString()}`);
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const sessions = (d.sessions as Record<string, unknown>[]) || [];
    if (sessions.length === 0) return console.log("No sessions registered.");
    for (const s of sessions) {
      const stateLabel = s.blocked_kind
        ? `${s.state}:${s.blocked_kind}`
        : s.state === "unknown" && s.stop_outcome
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
    const { pos, opts } = parseOpts(args);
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
    const { opts } = parseOpts(args);
    const targetUrl = (opts.url ? String(opts.url) : flags.url).replace(/\/+$/, "");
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
    const { pos, opts } = parseOpts(args);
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
    const { opts } = parseOpts(args);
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
    const { pos, opts } = parseOpts(args);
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

  if (cmd === "spawn") {
    const { pos, opts } = parseOpts(args);
    let prompt = pos.join(" ").trim();
    if (!prompt) prompt = (await readStdinIfPiped()).trim();
    if (!prompt) throw new Error("Prompt is required for nest spawn");
    const d = await api(flags, "POST", "/api/sessions/spawn", {
      id: opts.id ? String(opts.id) : undefined,
      prompt,
      harness: opts.harness ? String(opts.harness) : "codex",
      host: opts.host ? String(opts.host) : undefined,
      environment: opts.env ? String(opts.env) : undefined,
      group_id: opts.group ? String(opts.group) : undefined,
      cwd: opts.cwd ? String(opts.cwd) : (opts.host && String(opts.host) !== "local" ? undefined : process.cwd()),
      model: opts.model ? String(opts.model) : undefined,
      description: opts.desc ? String(opts.desc) : undefined,
      rex_session: opts["rex-session"] ? String(opts["rex-session"]) : undefined,
    });
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const s = d.session as Record<string, unknown>;
    for (const warning of (d.warnings as string[] | undefined) ?? []) console.error(`warning: ${warning}`);
    console.log(
      `spawned ${s.id} (host=${s.host}, env=${s.environment}, group=${s.group_id}, ${s.harness}/${s.transport}, state=${s.state}, rex=${s.rex_session_id || "-"}/${s.rex_block_id || "-"})` +
        (d.blocked_reason ? `\n  blocked:${s.blocked_kind ?? "other"}: ${d.blocked_reason}` : ""),
    );
    return;
  }

  if (cmd === "resume") {
    const { pos } = parseOpts(args);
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
    const id = args[0];
    if (!id) throw new Error("Session id required");
    const d = await api(flags, "PATCH", `/api/sessions/${encodeURIComponent(id)}`, { state: "retired" });
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    console.log(`retired ${id}`);
    return;
  }

  if (cmd === "sync") {
    const { opts } = parseOpts(args);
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
    const { pos, opts } = parseOpts(args);
    if (opts.all || opts.group === true) throw new Error("Post to one group with --group <id>");
    let body = pos.join(" ").trim();
    if (!body) body = (await readStdinIfPiped()).trim();
    if (!body) throw new Error("Post body is required");
    const d = await api(flags, "POST", "/api/posts", {
      author: flags.as,
      group_id: opts.group,
      body,
      topic_id: opts.topic ? Number(opts.topic) : undefined,
      title: opts.title ? String(opts.title) : undefined,
      reply_to: opts["reply-to"] ? Number(opts["reply-to"]) : undefined,
    });
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const post = d.post as Record<string, unknown>;
    const delivered = (d.delivered_to as string[]) || [];
    const held = (d.held_for as string[]) || [];
    const warnings = (d.warnings as string[]) || [];
    console.log(
      `posted #${post.id} in topic #${post.topic_id}` +
        (delivered.length ? ` -> wake: ${delivered.join(", ")}` : "") +
        (held.length ? ` -> held: ${held.join(", ")}` : ""),
    );
    for (const w of warnings) console.error(`warning: ${w}`);
    return;
  }

  if (cmd === "topics") {
    const { opts } = parseOpts(args);
    const d = await api(flags, "GET", `/api/topics?${boardQuery(opts, flags.as)}`);
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const topics = (d.topics as Record<string, unknown>[]) || [];
    if (topics.length === 0) return console.log("No topics yet.");
    for (const t of topics) {
      console.log(`#${t.id} [group=${t.group_id}] (${t.post_count} posts) ${t.title} — by ${t.author}`);
    }
    return;
  }

  if (cmd === "read") {
    const { opts } = parseOpts(args);
    const qs = boardQuery(opts, flags.as);
    if (opts.topic) qs.set("topic_id", String(opts.topic));
    if (opts.since) qs.set("since_id", String(opts.since));
    if (opts.unread && flags.as) qs.set("unread_for", flags.as);
    if (opts["max-bytes"]) qs.set("max_bytes", String(opts["max-bytes"]));
    const d = await api(flags, "GET", `/api/posts?${qs.toString()}`);
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const posts = (d.posts as Record<string, unknown>[]) || [];
    if (posts.length === 0) return console.log("(no matching posts)");
    for (const p of posts) {
      console.log(`[#${p.id} group=${p.group_id} topic=#${p.topic_id} by=${p.author} at=${p.created_at}]`);
      console.log(String(p.body));
      console.log("---");
    }
    if (d.has_more) {
      console.log(`(more posts available; resume with --since ${d.cursor})`);
    }
    return;
  }

  if (cmd === "search") {
    const { pos, opts } = parseOpts(args);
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
      console.log(`#${p.id} [group=${p.group_id} topic=#${p.topic_id} ${p.topic_title}] by ${p.author}: ${String(p.body).replace(/\s+/g, " ").slice(0, 140)}`);
    }
    return;
  }

  if (cmd === "subscribe" || cmd === "unsubscribe") {
    const { opts } = parseOpts(args);
    const sid = String(opts.session || flags.as || "");
    if (!sid) throw new Error("Session id required (--as or $NEST_SESSION_ID)");
    const eventType = opts.topic ? "topic.updated" : String(opts.event || "");
    const filterKey = opts.topic ? String(opts.topic) : String(opts.filter || "");
    if (!eventType || !filterKey) throw new Error("Specify --topic <id> or --event <type> --filter <key>");
    const d = await api(flags, cmd === "subscribe" ? "POST" : "DELETE", "/api/subscriptions", {
      session_id: sid,
      event_type: eventType,
      filter_key: filterKey,
    });
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    console.log(`${cmd}d ${sid} -> ${eventType}:${filterKey}`);
    return;
  }

  if (cmd === "emit") {
    const { opts } = parseOpts(args);
    const type = String(opts.event || "");
    if (!type) throw new Error("--event <type> required");
    const payload = opts.payload ? JSON.parse(String(opts.payload)) : {};
    const d = await api(flags, "POST", "/api/events/emit", {
      type,
      target_session: opts.target ? String(opts.target) : undefined,
      filter_key: opts.filter ? String(opts.filter) : undefined,
      payload,
    });
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    console.log(JSON.stringify(d));
    return;
  }

  if (cmd === "events") {
    const { opts } = parseOpts(args);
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
    const { opts } = parseOpts(args);
    const qs = new URLSearchParams();
    if (opts.status) qs.set("status", String(opts.status));
    if (opts.target) qs.set("target", String(opts.target));
    const d = await api(flags, "GET", `/api/deliveries?${qs.toString()}`);
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    for (const del of (d.deliveries as Record<string, unknown>[]) || []) {
      console.log(`#${del.id} [${del.status}] -> ${del.target_session} (evt #${del.event_seq}) ${del.last_error || ""}`);
    }
    return;
  }

  if (cmd === "delivery") {
    const action = args[0];
    const id = args[1];
    if ((action !== "approve" && action !== "reject") || !id) {
      throw new Error("Usage: nest delivery approve|reject <id>");
    }
    const d = await api(flags, "POST", `/api/deliveries/${id}/${action}`, {});
    console.log(JSON.stringify(d, null, 2));
    return;
  }

  if (cmd === "lock") {
    const sub = args[0] || "ls";
    const { pos, opts } = parseOpts(args.slice(1));
    if (sub === "ls" || sub === "list") {
      const d = await api(flags, "GET", "/api/locks");
      if (flags.json) return console.log(JSON.stringify(d, null, 2));
      const locks = (d.locks as Record<string, unknown>[]) || [];
      if (locks.length === 0) return console.log("No active locks.");
      for (const l of locks) {
        console.log(`${l.name}  owner=${l.owner}  expires=${l.expires_at}  ${l.note || ""}`);
      }
      return;
    }
    if (sub === "acquire") {
      const name = pos[0];
      if (!name) throw new Error("Lock name required");
      const d = await api(flags, "POST", "/api/locks/acquire", {
        name,
        owner: flags.as,
        ttl_seconds: opts.ttl ? Number(opts.ttl) : undefined,
        note: opts.note ? String(opts.note) : undefined,
      });
      if (flags.json) return console.log(JSON.stringify(d, null, 2));
      const l = d.lock as Record<string, unknown>;
      console.log(`acquired lock "${l.name}" (owner=${l.owner}, v${l.version}, expires=${l.expires_at})`);
      return;
    }
    if (sub === "release") {
      const name = pos[0];
      if (!name) throw new Error("Lock name required");
      const d = await api(flags, "POST", "/api/locks/release", {
        name,
        owner: flags.as,
        force: Boolean(opts.force),
      });
      if (flags.json) return console.log(JSON.stringify(d, null, 2));
      console.log(d.released ? `released lock "${name}"` : `lock "${name}" not found`);
      return;
    }
    throw new Error(`Unknown lock subcommand: ${sub}`);
  }

  if (cmd === "group") {
    const sub = args[0] || "ls";
    const { pos, opts } = parseOpts(args.slice(1));
    if (sub === "ls" || sub === "list") {
      const d = await api(flags, "GET", "/api/groups");
      if (flags.json) return console.log(JSON.stringify(d, null, 2));
      for (const g of (d.groups as Record<string, unknown>[]) || []) {
        console.log(
          `${String(g.id).padEnd(16)} stopped=${g.stopped} mon=${g.monitor_enabled ? "on" : "off"}`,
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
      const patch: Record<string, unknown> = {};
      for (const key of Object.keys(opts)) {
        if (!["monitor-on", "monitor-off"].includes(key)) {
          throw new Error(`Unknown group setting --${key}`);
        }
      }
      if (opts["monitor-on"]) patch.monitor_enabled = true;
      if (opts["monitor-off"]) patch.monitor_enabled = false;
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
  const e = err as Error & { status?: number; data?: unknown };
  console.error(`error: ${e.message}`);
  if (e.data && typeof e.data === "object" && "lock" in (e.data as Record<string, unknown>)) {
    console.error(JSON.stringify((e.data as Record<string, unknown>).lock));
  }
  process.exit(1);
});

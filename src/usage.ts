import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import type { HarnessRegistry } from "./harnesses.ts";
import type { HostRegistry } from "./hosts.ts";
import type { HostConfig, ProviderUsageReport, UsagePool, UsageResponse, UsageWindow } from "./types.ts";

export function hashAccountId(rawId: unknown): string | null {
  if (typeof rawId !== "string" || !rawId.trim()) return null;
  return createHash("sha256").update(rawId.trim().toLowerCase()).digest("hex").slice(0, 8);
}

export function extractAgyLoginAccount(statusText: string): string | null {
  const m = statusText.match(/Signed in as\s+([^\s()]+)/i);
  return m?.[1]?.trim() || null;
}

export interface RemoteHostProbeFn {
  (hostName: string, script: string, timeoutMs: number): Promise<{
    ok: boolean;
    output: string;
    error?: string;
  }>;
}

export interface UsageProbeRunner {
  queryOpenAI(timeoutMs: number, host?: HostConfig): Promise<Record<string, unknown>>;
  queryGoogle(
    timeoutMs: number,
    host?: HostConfig,
  ): Promise<{ usage: Record<string, unknown>; accountEmail?: string | null } | Record<string, unknown>>;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function formatPct(n: number): number {
  if (n <= 0) return 0;
  if (n >= 100) return 100;
  // Preserve sub-0.1% positive remainders (e.g. 0.04%) instead of rounding down to 0
  if (n < 0.1) return Math.round(n * 1000) / 1000;
  if (n > 99.9) return Math.round(n * 1000) / 1000;
  return round1(n);
}

function formatWindowMinutes(mins: number | null): string {
  if (!mins || !Number.isFinite(mins)) return "unknown";
  if (mins % 10080 === 0) {
    const w = mins / 10080;
    return w === 1 ? "weekly" : `${w}w`;
  }
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

function parseWindowMinutes(win?: string | null): number | null {
  if (!win) return null;
  const w = win.trim().toLowerCase();
  if (w === "weekly" || w === "1w" || w === "7d") return 10080;
  const h = w.match(/^(\d+)h$/);
  if (h) return Number(h[1]) * 60;
  const d = w.match(/^(\d+)d$/);
  if (d) return Number(d[1]) * 1440;
  const m = w.match(/^(\d+)m$/);
  if (m) return Number(m[1]);
  return null;
}

function unixSecToIso(sec: unknown): string | null {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) return null;
  return new Date(sec * 1000).toISOString();
}

function parseModelsFromDescription(desc?: string): string[] | undefined {
  if (!desc) return undefined;
  const m = desc.match(/Models within this group:\s*(.+)$/i);
  if (!m) return undefined;
  const list = m[1]
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function queryLocalOpenAI(timeoutMs: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      "codex",
      ["-c", "mcp_servers={}", "-c", "plugins={}", "app-server", "--listen", "stdio://"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let buf = "";
    let stderr = "";
    let settled = false;

    const finish = (err?: Error, data?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        proc.kill("SIGTERM");
      } catch {}
      if (err) reject(err);
      else resolve(data!);
    };

    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
      finish(new Error(`codex app-server account/rateLimits/read timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    proc.on("error", (err) => finish(err));
    proc.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString("utf8");
    });
    proc.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (msg.id === 1) {
            if (msg.error) {
              finish(new Error(`codex initialize error: ${JSON.stringify(msg.error)}`));
              return;
            }
            proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }) + "\n");
            proc.stdin.write(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: {} }) + "\n",
            );
          } else if (msg.id === 2) {
            if (msg.error) {
              finish(new Error(`account/rateLimits/read error: ${JSON.stringify(msg.error)}`));
              return;
            }
            finish(undefined, (msg.result ?? {}) as Record<string, unknown>);
            return;
          }
        } catch {}
      }
    });
    proc.on("exit", (code) => {
      if (!settled) {
        finish(new Error(`codex app-server exited (${code}): ${stderr.trim().slice(0, 200)}`));
      }
    });

    proc.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "nest", version: "0.2.0" }, capabilities: {} },
      }) + "\n",
    );
  });
}

function execSimple(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (err?: Error, out?: { code: number; stdout: string; stderr: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(out!);
    };
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
      finish(new Error(`${cmd} ${args.join(" ")} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    proc.on("error", (err) => finish(err));
    proc.stdout.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    proc.stderr.on("data", (c: Buffer) => {
      if (stderr.length < 2000) stderr += c.toString("utf8");
    });
    proc.on("exit", (code) => finish(undefined, { code: code ?? 1, stdout, stderr }));
  });
}

async function queryLocalGoogle(
  timeoutMs: number,
): Promise<{ usage: Record<string, unknown>; accountEmail: string | null }> {
  const [usageRes, loginRes] = await Promise.all([
    execSimple("agy", ["usage", "--json"], timeoutMs),
    execSimple("agy", ["login", "--status"], Math.min(timeoutMs, 5000)).catch(() => ({
      code: 1,
      stdout: "",
      stderr: "",
    })),
  ]);
  if (usageRes.code !== 0) {
    throw new Error(`agy usage --json failed (exit ${usageRes.code}): ${usageRes.stderr.trim().slice(0, 200)}`);
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(usageRes.stdout.trim()) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`Failed to parse agy usage --json output: ${String(err)}`);
  }
  const accountEmail =
    loginRes.code === 0 ? extractAgyLoginAccount(`${loginRes.stdout}\n${loginRes.stderr}`) : null;
  return { usage: parsed, accountEmail };
}

function buildRemoteOpenAIScript(timeoutMs: number): string {
  const innerTimeout = Math.max(2000, timeoutMs - 2000);
  return `node -e '
const { spawn } = require("child_process");
const p = spawn("codex", ["-c","mcp_servers={}","-c","plugins={}","app-server","--listen","stdio://"], { stdio: ["pipe","pipe","pipe"] });
let b = "";
let err = "";
const done = (tag, obj) => { console.log(tag + JSON.stringify(obj) + "__END__"); try { p.kill("SIGTERM"); } catch {} process.exit(0); };
p.on("error", (e) => done("__NEST_ERR__", { error: String(e.message || e) }));
p.stderr.on("data", (d) => { if (err.length < 500) err += d.toString(); });
p.stdout.on("data", (d) => {
  b += d.toString();
  const ls = b.split("\\n"); b = ls.pop() || "";
  for (const l of ls) {
    if (!l.trim()) continue;
    try {
      const m = JSON.parse(l);
      if (m.id === 1) {
        if (m.error) return done("__NEST_ERR__", { error: JSON.stringify(m.error) });
        p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }) + "\\n");
        p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: {} }) + "\\n");
      } else if (m.id === 2) {
        if (m.error) return done("__NEST_ERR__", { error: JSON.stringify(m.error) });
        return done("__NEST_OAI__", m.result || {});
      }
    } catch {}
  }
});
p.on("exit", (c) => done("__NEST_ERR__", { error: "codex exited " + c + ": " + err.trim() }));
p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "nest", version: "0.2.0" }, capabilities: {} } }) + "\\n");
setTimeout(() => done("__NEST_ERR__", { error: "codex app-server timed out" }), ${innerTimeout});
'`;
}

function buildRemoteGoogleScript(): string {
  return `printf "__NEST_AGY_LOGIN__\\n"; agy login --status 2>&1 || true; printf "\\n__NEST_AGY_USAGE__\\n"; agy usage --json 2>&1 || true; printf "\\n__NEST_AGY_END__\\n"`;
}

export function createDefaultUsageRunner(remoteProbe?: RemoteHostProbeFn): UsageProbeRunner {
  return {
    async queryOpenAI(timeoutMs: number, host?: HostConfig): Promise<Record<string, unknown>> {
      if (!host || host.endpoint === null) {
        return queryLocalOpenAI(timeoutMs);
      }
      if (!remoteProbe) {
        throw new Error(`Remote usage probe unavailable for host "${host.name}"`);
      }
      const res = await remoteProbe(host.name, buildRemoteOpenAIScript(timeoutMs), timeoutMs);
      if (!res.ok) {
        throw new Error(res.error || `Remote OpenAI usage probe failed on host "${host.name}"`);
      }
      const errM = res.output.match(/__NEST_ERR__(\{[^\n]+\})__END__/);
      if (errM) {
        const e = JSON.parse(errM[1]) as { error?: string };
        throw new Error(e.error || "Remote codex app-server error");
      }
      const okM = res.output.match(/__NEST_OAI__(\{[^\n]+\})__END__/);
      if (!okM) {
        throw new Error(`No codex usage JSON returned from host "${host.name}"`);
      }
      return JSON.parse(okM[1]) as Record<string, unknown>;
    },

    async queryGoogle(
      timeoutMs: number,
      host?: HostConfig,
    ): Promise<{ usage: Record<string, unknown>; accountEmail: string | null }> {
      if (!host || host.endpoint === null) {
        return queryLocalGoogle(timeoutMs);
      }
      if (!remoteProbe) {
        throw new Error(`Remote usage probe unavailable for host "${host.name}"`);
      }
      const res = await remoteProbe(host.name, buildRemoteGoogleScript(), timeoutMs);
      if (!res.ok) {
        throw new Error(res.error || `Remote Google usage probe failed on host "${host.name}"`);
      }
      const loginSection = res.output.match(/__NEST_AGY_LOGIN__\s*([\s\S]*?)__NEST_AGY_USAGE__/)?.[1] ?? "";
      const usageSection = res.output.match(/__NEST_AGY_USAGE__\s*([\s\S]*?)__NEST_AGY_END__/)?.[1]?.trim() ?? "";
      const jsonLine = usageSection.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
      if (!jsonLine) {
        throw new Error(`agy usage --json unavailable on host "${host.name}": ${usageSection.slice(0, 140)}`);
      }
      return {
        usage: JSON.parse(jsonLine) as Record<string, unknown>,
        accountEmail: extractAgyLoginAccount(loginSection),
      };
    },
  };
}

export function parseOpenAIUsage(raw: Record<string, unknown>): {
  account_key: string | null;
  pools: UsagePool[];
} {
  const ordinaryAllowed =
    typeof raw.ordinaryUsageAllowed === "boolean" ? raw.ordinaryUsageAllowed : null;
  const byId = raw.rateLimitsByLimitId as Record<string, Record<string, unknown>> | undefined;
  const single = raw.rateLimits as Record<string, unknown> | undefined;

  const entries: Record<string, unknown>[] = [];
  if (byId && typeof byId === "object" && Object.keys(byId).length > 0) {
    for (const v of Object.values(byId)) {
      if (v && typeof v === "object") entries.push(v);
    }
  } else if (single && typeof single === "object") {
    entries.push(single);
  }

  const pools: UsagePool[] = entries.map((entry) => {
    const limitId = String(entry.limitId ?? "codex");
    const limitName = entry.limitName ? String(entry.limitName) : limitId;
    const windows: UsageWindow[] = [];

    let anyRawWindowEmpty = false;
    for (const slot of ["primary", "secondary"] as const) {
      const w = entry[slot] as Record<string, unknown> | null | undefined;
      if (!w || typeof w !== "object") continue;
      const rawUsed =
        typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent)
          ? w.usedPercent
          : null;
      const rawRemaining = rawUsed !== null ? 100 - rawUsed : null;
      if (rawRemaining !== null && rawRemaining <= 0) anyRawWindowEmpty = true;
      const used = rawUsed !== null ? formatPct(rawUsed) : null;
      const remaining = rawRemaining !== null ? formatPct(rawRemaining) : null;
      const mins =
        typeof w.windowDurationMins === "number" && Number.isFinite(w.windowDurationMins)
          ? w.windowDurationMins
          : null;
      windows.push({
        id: `${limitId}-${slot}`,
        label: slot === "primary" ? "Primary Limit" : "Secondary Limit",
        window: formatWindowMinutes(mins),
        window_minutes: mins,
        used_percent: used,
        remaining_percent: remaining,
        resets_at: unixSecToIso(w.resetsAt),
      });
    }

    const creditsRaw = entry.credits as Record<string, unknown> | null | undefined;
    const credits =
      creditsRaw && typeof creditsRaw === "object"
        ? {
            has_credits: Boolean(creditsRaw.hasCredits),
            unlimited: Boolean(creditsRaw.unlimited),
            balance: creditsRaw.balance != null ? String(creditsRaw.balance) : null,
          }
        : null;

    const reachedType = entry.rateLimitReachedType ? String(entry.rateLimitReachedType) : null;
    const spendReached = Boolean(entry.spendControlReached);
    const modelSlug = entry.normalModelSlug ? String(entry.normalModelSlug) : null;

    return {
      id: limitId,
      name: limitName,
      ...(modelSlug ? { models: [modelSlug] } : {}),
      plan_type: entry.planType ? String(entry.planType) : null,
      ordinary_usage_allowed: ordinaryAllowed,
      limit_reached: Boolean(reachedType) || spendReached || ordinaryAllowed === false || anyRawWindowEmpty,
      limit_reached_type: reachedType ?? (spendReached ? "spend_control" : null),
      windows,
      credits,
    };
  });

  return {
    account_key: hashAccountId(raw.accountId),
    pools,
  };
}

export function parseGoogleUsage(
  raw: Record<string, unknown>,
  accountEmail?: string | null,
): {
  account_key: string | null;
  description?: string;
  pools: UsagePool[];
} {
  const cmd = (raw.command ?? {}) as Record<string, unknown>;
  const data = (cmd.data ?? raw.data ?? {}) as Record<string, unknown>;
  const description = typeof data.description === "string" ? data.description : undefined;
  const groups = Array.isArray(data.groups) ? (data.groups as Record<string, unknown>[]) : [];

  const pools: UsagePool[] = groups.map((g, idx) => {
    const name = String(g.name ?? `group-${idx + 1}`);
    const gDesc = typeof g.description === "string" ? g.description : undefined;
    const buckets = Array.isArray(g.buckets) ? (g.buckets as Record<string, unknown>[]) : [];

    let limitReached = false;
    const windows: UsageWindow[] = buckets.map((b, bIdx) => {
      const remFrac =
        typeof b.remaining_fraction === "number" && Number.isFinite(b.remaining_fraction)
          ? b.remaining_fraction
          : null;
      // Evaluate exhaustion strictly on raw unrounded fraction (e.g. 0.0004 = 0.04% is NOT exhausted)
      if (remFrac !== null && remFrac <= 0) limitReached = true;
      const rawRemPct = remFrac !== null ? remFrac * 100 : null;
      const remaining = rawRemPct !== null ? formatPct(rawRemPct) : null;
      const used = rawRemPct !== null ? formatPct(100 - rawRemPct) : null;
      const winStr = String(b.window ?? "unknown");
      return {
        id: String(b.id ?? `bucket-${bIdx + 1}`),
        label: String(b.name ?? winStr),
        window: winStr,
        window_minutes: parseWindowMinutes(winStr),
        used_percent: used,
        remaining_percent: remaining,
        resets_at: typeof b.reset_time === "string" && b.reset_time ? b.reset_time : null,
      };
    });

    return {
      id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `group-${idx + 1}`,
      name,
      ...(gDesc ? { description: gDesc } : {}),
      ...(parseModelsFromDescription(gDesc) ? { models: parseModelsFromDescription(gDesc) } : {}),
      limit_reached: limitReached,
      windows,
    };
  });

  return { account_key: hashAccountId(accountEmail), description, pools };
}

/**
 * Deduplicate provider usage reports ONLY when two "ok" reports have confirmed matching
 * `(provider, account_key)`. Reports with unknown/null account_key or non-ok status are
 * NEVER merged across hosts.
 */
export function deduplicateUsageReports(reports: ProviderUsageReport[]): ProviderUsageReport[] {
  const byKey = new Map<string, ProviderUsageReport>();
  const out: ProviderUsageReport[] = [];

  for (const r of reports) {
    if (r.status !== "ok" || !r.account_key) {
      out.push(r);
      continue;
    }
    const key = `${r.provider}::${r.account_key}`;
    const existing = byKey.get(key);
    if (!existing) {
      const copy: ProviderUsageReport = {
        ...r,
        hosts: r.hosts ? [...new Set(r.hosts)] : [],
        ...(r.environments ? { environments: [...new Set(r.environments)] } : {}),
      };
      byKey.set(key, copy);
      out.push(copy);
    } else {
      existing.hosts = [...new Set([...(existing.hosts ?? []), ...(r.hosts ?? [])])];
      if (r.environments?.length) {
        existing.environments = [...new Set([...(existing.environments ?? []), ...r.environments])];
      }
      existing.harnesses = [...new Set([...existing.harnesses, ...r.harnesses])];
    }
  }
  return out;
}

/**
 * Pull-only Multi-Host Provider Usage Service.
 * Probes each host independently and merges reports ONLY when matching account_key is verified.
 * Offline/unprobed hosts report status="unknown" rather than inheriting local host quota.
 */
export class UsageService {
  private runner: UsageProbeRunner;

  constructor(
    private harnesses: HarnessRegistry,
    runner?: UsageProbeRunner,
    private timeoutMs = 12000,
    private hosts?: HostRegistry,
    private opts?: {
      remoteProbe?: RemoteHostProbeFn;
      isHostOnline?: (hostName: string) => boolean;
    },
  ) {
    this.runner = runner ?? createDefaultUsageRunner(opts?.remoteProbe);
  }

  private harnessesForProvider(provider: string, host?: HostConfig): string[] {
    const p = provider.trim().toLowerCase();
    const all = this.harnesses
      .list()
      .filter((h) => (h.provider ?? "").toLowerCase() === p)
      .map((h) => h.name);
    if (!host || !host.harnesses || host.harnesses.length === 0) return all;
    const allowed = new Set(host.harnesses.map((x) => x.trim().toLowerCase()));
    return all.filter((hn) => allowed.has(hn.toLowerCase()));
  }

  private targetHostsForProvider(provider: string): HostConfig[] {
    const allHosts = this.hosts ? this.hosts.list() : [{ name: "local", endpoint: null }];
    return allHosts.filter((h) => {
      if (h.endpoint === null) return true;
      if (!h.harnesses || h.harnesses.length === 0) return true;
      return this.harnessesForProvider(provider, h).length > 0;
    });
  }

  listProviders(): string[] {
    const set = new Set<string>(["openai", "google"]);
    for (const h of this.harnesses.list()) {
      if (h.provider && h.provider.trim()) {
        set.add(h.provider.trim().toLowerCase());
      }
    }
    return [...set];
  }

  async query(providerFilter?: string): Promise<UsageResponse> {
    const fetchedAt = new Date().toISOString();
    const targets = providerFilter
      ? [providerFilter.trim().toLowerCase()]
      : ["openai", "google"];

    const perProvider = await Promise.all(targets.map((p) => this.queryProviderAcrossHosts(p)));
    const flat = perProvider.flat();
    return { fetched_at: fetchedAt, providers: deduplicateUsageReports(flat) };
  }

  private async queryProviderAcrossHosts(provider: string): Promise<ProviderUsageReport[]> {
    const p = provider.trim().toLowerCase();
    if (p !== "openai" && p !== "google") {
      return [
        {
          provider: p,
          account_key: null,
          harnesses: this.harnessesForProvider(p),
          hosts: [],
          status: "unavailable",
          fetched_at: new Date().toISOString(),
          pools: [],
          error: `No usage probe configured for provider "${p}"`,
        },
      ];
    }

    const hosts = this.targetHostsForProvider(p);
    return Promise.all(hosts.map((host) => this.queryOneHost(p, host)));
  }

  async queryOneHost(provider: string, host: HostConfig): Promise<ProviderUsageReport> {
    const p = provider.trim().toLowerCase();
    const harnesses = this.harnessesForProvider(p, host);
    const fetchedAt = new Date().toISOString();
    const isRemote = host.endpoint !== null;

    if (isRemote && this.opts?.isHostOnline && !this.opts.isHostOnline(host.name)) {
      return {
        provider: p,
        account_key: null,
        harnesses,
        hosts: [host.name],
        status: "unknown",
        fetched_at: fetchedAt,
        pools: [],
        error: `Host "${host.name}" is offline; account usage unknown`,
      };
    }

    if (p === "openai") {
      try {
        const raw = await this.runner.queryOpenAI(this.timeoutMs, host);
        const parsed = parseOpenAIUsage(raw);
        return {
          provider: "openai",
          account_key: parsed.account_key,
          harnesses,
          hosts: [host.name],
          status: "ok",
          fetched_at: fetchedAt,
          source: isRemote
            ? `rex(${host.name}): codex app-server account/rateLimits/read`
            : "codex app-server account/rateLimits/read",
          pools: parsed.pools,
        };
      } catch (err) {
        return {
          provider: "openai",
          account_key: null,
          harnesses,
          hosts: [host.name],
          status: isRemote ? "unknown" : "error",
          fetched_at: fetchedAt,
          source: isRemote
            ? `rex(${host.name}): codex app-server account/rateLimits/read`
            : "codex app-server account/rateLimits/read",
          pools: [],
          error: String(err instanceof Error ? err.message : err),
        };
      }
    }

    if (p === "google") {
      try {
        const res = await this.runner.queryGoogle(this.timeoutMs, host);
        const isWrapped =
          res && typeof res === "object" && "usage" in res && typeof (res as Record<string, unknown>).usage === "object";
        const usagePayload = isWrapped
          ? ((res as { usage: Record<string, unknown> }).usage)
          : (res as Record<string, unknown>);
        const accountEmail = isWrapped
          ? ((res as { accountEmail?: string | null }).accountEmail ?? null)
          : null;
        const parsed = parseGoogleUsage(usagePayload, accountEmail);
        return {
          provider: "google",
          account_key: parsed.account_key,
          harnesses,
          hosts: [host.name],
          status: "ok",
          fetched_at: fetchedAt,
          source: isRemote ? `rex(${host.name}): agy usage --json` : "agy usage --json",
          ...(parsed.description ? { description: parsed.description } : {}),
          pools: parsed.pools,
        };
      } catch (err) {
        return {
          provider: "google",
          account_key: null,
          harnesses,
          hosts: [host.name],
          status: isRemote ? "unknown" : "error",
          fetched_at: fetchedAt,
          source: isRemote ? `rex(${host.name}): agy usage --json` : "agy usage --json",
          pools: [],
          error: String(err instanceof Error ? err.message : err),
        };
      }
    }

    return {
      provider: p,
      account_key: null,
      harnesses,
      hosts: [host.name],
      status: "unavailable",
      fetched_at: fetchedAt,
      pools: [],
      error: `No usage probe configured for provider "${p}"`,
    };
  }
}

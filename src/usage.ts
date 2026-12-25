import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import type { HarnessRegistry } from "./harnesses.ts";
import type { HostRegistry } from "./hosts.ts";
import type { ProviderUsageReport, UsagePool, UsageResponse, UsageWindow } from "./types.ts";

function hashAccountId(rawId: unknown): string | null {
  if (typeof rawId !== "string" || !rawId.trim()) return null;
  return createHash("sha256").update(rawId.trim()).digest("hex").slice(0, 8);
}

export interface UsageProbeRunner {
  queryOpenAI(timeoutMs: number): Promise<Record<string, unknown>>;
  queryGoogle(timeoutMs: number): Promise<Record<string, unknown>>;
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

/**
 * Default read-only CLI/RPC probes for OpenAI (Codex app-server) and Google (agy usage).
 * Strictly Pull-only and read-only: never purchases credits, never modifies overage/plan settings,
 * never runs background timers.
 */
const defaultUsageRunner: UsageProbeRunner = {
  queryOpenAI(timeoutMs: number): Promise<Record<string, unknown>> {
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
        try { proc.kill("SIGTERM"); } catch {}
        if (err) reject(err);
        else resolve(data!);
      };

      const timer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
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
  },

  queryGoogle(timeoutMs: number): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const proc = spawn("agy", ["usage", "--json"], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let settled = false;

      const finish = (err?: Error, data?: Record<string, unknown>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(data!);
      };

      const timer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
        finish(new Error(`agy usage --json timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      proc.on("error", (err) => finish(err));
      proc.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 2000) stderr += chunk.toString("utf8");
      });
      proc.on("exit", (code) => {
        if (settled) return;
        if (code !== 0) {
          finish(new Error(`agy usage --json failed (exit ${code}): ${stderr.trim().slice(0, 200)}`));
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
          finish(undefined, parsed);
        } catch (err) {
          finish(new Error(`Failed to parse agy usage --json output: ${String(err)}`));
        }
      });
    });
  },
};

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

export function parseGoogleUsage(raw: Record<string, unknown>): {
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

  return { description, pools };
}

/**
 * Deduplicate provider usage reports that share the same underlying account across multiple hosts,
 * merging their `hosts` and `environments` lists so shared quotas are never double-counted.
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
        environments: r.environments ? [...new Set(r.environments)] : [],
      };
      byKey.set(key, copy);
      out.push(copy);
    } else {
      existing.hosts = [...new Set([...(existing.hosts ?? []), ...(r.hosts ?? [])])];
      existing.environments = [...new Set([...(existing.environments ?? []), ...(r.environments ?? [])])];
      existing.harnesses = [...new Set([...existing.harnesses, ...r.harnesses])];
    }
  }
  return out;
}

/**
 * Pull-only Provider Usage Service.
 * Queries account-wide provider capacity on demand. Never polls, never caches stale quotas,
 * never injects usage into wake events, never modifies billing/overage settings.
 */
export class UsageService {
  constructor(
    private harnesses: HarnessRegistry,
    private runner: UsageProbeRunner = defaultUsageRunner,
    private timeoutMs = 10000,
    private hosts?: HostRegistry,
  ) {}

  private harnessesForProvider(provider: string): string[] {
    const p = provider.trim().toLowerCase();
    return this.harnesses
      .list()
      .filter((h) => (h.provider ?? "").toLowerCase() === p)
      .map((h) => h.name);
  }

  private environmentsForProvider(provider: string): string[] {
    const p = provider.trim().toLowerCase();
    const envs = new Set<string>(["local"]);
    for (const h of this.harnesses.list()) {
      if ((h.provider ?? "").toLowerCase() !== p) continue;
      if (h.env_modes) {
        for (const kind of Object.keys(h.env_modes)) envs.add(kind);
      }
    }
    return [...envs];
  }

  private hostsForProvider(provider: string): string[] {
    if (!this.hosts) return ["local"];
    const provHarnesses = new Set(this.harnessesForProvider(provider));
    const list: string[] = [];
    for (const h of this.hosts.list()) {
      if (!h.harnesses || h.harnesses.length === 0 || h.harnesses.some((hn) => provHarnesses.has(hn))) {
        list.push(h.name);
      }
    }
    return list.length > 0 ? list : ["local"];
  }

  /** Known default providers plus any providers referenced in configured harnesses. */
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

    const reports = await Promise.all(targets.map((p) => this.queryOne(p)));
    return { fetched_at: fetchedAt, providers: deduplicateUsageReports(reports) };
  }

  async queryOne(provider: string): Promise<ProviderUsageReport> {
    const p = provider.trim().toLowerCase();
    const harnesses = this.harnessesForProvider(p);
    const hosts = this.hostsForProvider(p);
    const environments = this.environmentsForProvider(p);
    const fetchedAt = new Date().toISOString();

    if (p === "openai") {
      try {
        const raw = await this.runner.queryOpenAI(this.timeoutMs);
        const parsed = parseOpenAIUsage(raw);
        return {
          provider: "openai",
          account_key: parsed.account_key,
          harnesses,
          hosts,
          environments,
          status: "ok",
          fetched_at: fetchedAt,
          source: "codex app-server account/rateLimits/read",
          pools: parsed.pools,
        };
      } catch (err) {
        return {
          provider: "openai",
          account_key: null,
          harnesses,
          hosts,
          environments,
          status: "error",
          fetched_at: fetchedAt,
          source: "codex app-server account/rateLimits/read",
          pools: [],
          error: String(err instanceof Error ? err.message : err),
        };
      }
    }

    if (p === "google") {
      try {
        const raw = await this.runner.queryGoogle(this.timeoutMs);
        const parsed = parseGoogleUsage(raw);
        return {
          provider: "google",
          account_key: null,
          harnesses,
          hosts,
          environments,
          status: "ok",
          fetched_at: fetchedAt,
          source: "agy usage --json",
          ...(parsed.description ? { description: parsed.description } : {}),
          pools: parsed.pools,
        };
      } catch (err) {
        return {
          provider: "google",
          account_key: null,
          harnesses,
          hosts,
          environments,
          status: "error",
          fetched_at: fetchedAt,
          source: "agy usage --json",
          pools: [],
          error: String(err instanceof Error ? err.message : err),
        };
      }
    }

    return {
      provider: p,
      account_key: null,
      harnesses,
      hosts,
      environments,
      status: "unavailable",
      fetched_at: fetchedAt,
      pools: [],
      error: `No usage probe configured for provider "${p}"`,
    };
  }
}

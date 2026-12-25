import { existsSync, readFileSync } from "node:fs";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import { spawnSync } from "node:child_process";
import type { HostConfig, HostResources } from "./types.ts";

/**
 * Declarative Host registry combining:
 * 1) Built-in "local" host (local Rex server)
 * 2) Auto-discovered Rex hosts (`rex hosts list --json`)
 * 3) User overrides/additions from `$NEST_HOME/hosts.json` (or `$NEST_HOSTS`)
 */
export class HostRegistry {
  private configs = new Map<string, HostConfig>();
  private cachedTailscaleIp: string | null | undefined = undefined;

  constructor(private configPath?: string, extra?: Record<string, Partial<HostConfig>>) {
    this.reload(extra);
  }

  reload(extra?: Record<string, Partial<HostConfig>>): void {
    this.configs.clear();
    this.configs.set("local", { name: "local", endpoint: null });

    if (this.configPath && existsSync(this.configPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.configPath, "utf8")) as Record<
          string,
          Partial<HostConfig>
        >;
        this.merge(raw);
      } catch (err) {
        console.error(`Warning: failed to load ${this.configPath}:`, err);
      }
    }
    if (extra) this.merge(extra);
  }

  /** Merge hosts discovered from `rex hosts list --json` without overwriting explicit hosts.json entries. */
  mergeRexHosts(entries: { label: string; endpoint?: string | null }[]): void {
    for (const e of entries) {
      const name = e.label.trim().toLowerCase();
      if (!name || name === "local" || this.configs.has(name)) continue;
      this.configs.set(name, {
        name,
        endpoint: e.endpoint?.trim() || e.label.trim(),
      });
    }
  }

  private merge(entries: Record<string, Partial<HostConfig>>): void {
    for (const [rawKey, patch] of Object.entries(entries)) {
      const name = rawKey.trim().toLowerCase();
      if (!name || !patch || typeof patch !== "object") continue;
      const base = this.configs.get(name);
      if (base) {
        this.configs.set(name, {
          ...base,
          ...patch,
          name,
          endpoint: patch.endpoint !== undefined ? patch.endpoint : base.endpoint,
        });
      } else {
        this.configs.set(name, {
          name,
          endpoint: patch.endpoint !== undefined ? patch.endpoint : name,
          ...patch,
        });
      }
    }
  }

  get(name?: string | null): HostConfig | null {
    const key = (name || "local").trim().toLowerCase();
    return this.configs.get(key) ?? null;
  }

  list(): HostConfig[] {
    return [...this.configs.values()];
  }

  /** Resolve the Nest API URL that agents running on `host` should call back to. */
  resolveNestUrl(host: HostConfig, localUrl: string, publicUrl?: string | null): string {
    if (host.nest_url) return host.nest_url.replace(/\/+$/, "");
    if (host.endpoint === null) return localUrl.replace(/\/+$/, "");
    if (publicUrl) return publicUrl.replace(/\/+$/, "");
    try {
      const u = new URL(localUrl);
      if (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "0.0.0.0") {
        const tsIp = this.detectTailscaleIp();
        if (tsIp) {
          return `${u.protocol}//${tsIp}${u.port ? `:${u.port}` : ""}`;
        }
      }
    } catch {}
    return localUrl.replace(/\/+$/, "");
  }

  private detectTailscaleIp(): string | null {
    if (this.cachedTailscaleIp !== undefined) return this.cachedTailscaleIp;
    try {
      const r = spawnSync("tailscale", ["ip", "-4"], { encoding: "utf8", timeout: 2000 });
      if (r.status === 0) {
        const ip = r.stdout.trim().split(/\r?\n/)[0]?.trim();
        if (ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
          this.cachedTailscaleIp = ip;
          return ip;
        }
      }
    } catch {}
    this.cachedTailscaleIp = null;
    return null;
  }
}

/** Pull-only local host resource snapshot (zero background daemon). */
export function collectLocalResources(): HostResources {
  const cpuCores = cpus().length || 1;
  const load1m = Math.round((loadavg()[0] ?? 0) * 100) / 100;
  const totalGb = Math.round((totalmem() / 1024 ** 3) * 10) / 10;

  let freeBytes = freemem();
  if (process.platform === "darwin") {
    try {
      const vm = spawnSync("vm_stat", [], { encoding: "utf8", timeout: 2000 });
      if (vm.status === 0) {
        const pageMatch = vm.stdout.match(/page size of (\d+) bytes/i);
        const pageSize = pageMatch ? Number(pageMatch[1]) : 16384;
        const readPages = (label: string) => {
          const m = vm.stdout.match(new RegExp(`${label}:\\s+(\\d+)`, "i"));
          return m ? Number(m[1]) : 0;
        };
        const availablePages =
          readPages("Pages free") + readPages("Pages inactive") + readPages("Pages speculative");
        if (availablePages > 0) freeBytes = availablePages * pageSize;
      }
    } catch {}
  }
  const freeGb = Math.round((freeBytes / 1024 ** 3) * 10) / 10;

  let power: string | null = null;
  if (process.platform === "darwin") {
    try {
      const pm = spawnSync("pmset", ["-g", "batt"], { encoding: "utf8", timeout: 2000 });
      if (pm.status === 0) {
        const firstLine = pm.stdout.split("\n")[0] || "";
        const pct = pm.stdout.match(/(\d+)%/);
        if (firstLine.includes("AC Power")) {
          power = pct ? `AC (${pct[1]}%)` : "AC";
        } else if (firstLine.includes("Battery Power")) {
          power = pct ? `Battery ${pct[1]}%` : "Battery";
        }
      }
    } catch {}
  }

  return {
    cpu_load_1m: load1m,
    cpu_cores: cpuCores,
    mem_total_gb: totalGb,
    mem_free_gb: freeGb,
    power,
  };
}

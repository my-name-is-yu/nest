import { existsSync, readFileSync } from "node:fs";
import type { EnvironmentConfig, EnvironmentKind } from "./types.ts";

export const BUILTIN_ENVIRONMENTS: Record<string, EnvironmentConfig> = {
  local: {
    name: "local",
    kind: "local",
    description: "Local host filesystem and processes",
  },
  cloud: {
    name: "cloud",
    kind: "cloud",
    harnesses: ["codex"],
    nest_bin: "/tmp/nest",
    interrupt_wait_ms: 2500,
    description: "Codex Cloud default container (use cloud:<env_id> for a specific saved environment)",
  },
  remote: {
    name: "remote",
    kind: "remote",
    harnesses: ["agy"],
    interrupt_wait_ms: 2500,
    description: "Antigravity Remote Agent default project (use remote:<project> for a specific project)",
  },
};

/**
 * Declarative Execution Environment registry.
 * Keeps Host (where Rex runs), Harness (coding agent software), and Environment
 * (where code/experiments actually execute: local, cloud, cloud:<env_id>, remote:<project>) orthogonal.
 */
export class EnvironmentRegistry {
  private configs = new Map<string, EnvironmentConfig>();

  constructor(private configPath?: string, extra?: Record<string, Partial<EnvironmentConfig>>) {
    this.reload(extra);
  }

  reload(extra?: Record<string, Partial<EnvironmentConfig>>): void {
    this.configs.clear();
    for (const [k, v] of Object.entries(BUILTIN_ENVIRONMENTS)) {
      this.configs.set(k, { ...v });
    }
    if (this.configPath && existsSync(this.configPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.configPath, "utf8")) as Record<
          string,
          Partial<EnvironmentConfig>
        >;
        this.merge(raw);
      } catch (err) {
        console.error(`Warning: failed to load ${this.configPath}:`, err);
      }
    }
    if (extra) this.merge(extra);
  }

  private merge(entries: Record<string, Partial<EnvironmentConfig>>): void {
    for (const [rawKey, patch] of Object.entries(entries)) {
      const name = rawKey.trim();
      if (!name || !patch || typeof patch !== "object") continue;
      const key = name.toLowerCase();
      const base = this.configs.get(key);
      const inferredKind: EnvironmentKind =
        patch.kind ??
        base?.kind ??
        (key.startsWith("cloud") ? "cloud" : key.startsWith("remote") ? "remote" : "local");
      const baseKindDefault = BUILTIN_ENVIRONMENTS[inferredKind];
      this.configs.set(key, {
        ...(baseKindDefault ?? {}),
        ...(base ?? {}),
        ...patch,
        name,
        kind: inferredKind,
      });
    }
  }

  list(): EnvironmentConfig[] {
    return [...this.configs.values()];
  }

  /**
   * Resolve either a configured environment name (e.g. "local", "cloud", "cloud:research")
   * or an ad-hoc parameterized environment (`cloud:<env_id>`, `remote:<project>`).
   */
  resolve(rawName?: string | null): EnvironmentConfig | null {
    const clean = (rawName || "local").trim();
    if (!clean) return this.configs.get("local")!;
    const key = clean.toLowerCase();
    const direct = this.configs.get(key);
    if (direct) return direct;

    const colon = clean.indexOf(":");
    if (colon > 0) {
      const prefix = clean.slice(0, colon).toLowerCase();
      const param = clean.slice(colon + 1).trim();
      if (param && (prefix === "cloud" || prefix === "remote")) {
        const base = this.configs.get(prefix) ?? BUILTIN_ENVIRONMENTS[prefix];
        return {
          ...base,
          name: clean,
          kind: prefix as EnvironmentKind,
          env_id: param,
          description: `${base.name} environment (${param})`,
        };
      }
    }
    return null;
  }
}

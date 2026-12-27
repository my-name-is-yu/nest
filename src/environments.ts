import { existsSync, readFileSync } from "node:fs";
import type { EnvironmentConfig, EnvironmentKind, PublicEnvironmentView } from "./types.ts";

export function toPublicEnvironment(cfg: EnvironmentConfig): PublicEnvironmentView {
  return {
    name: cfg.name,
    kind: cfg.kind,
    ...(cfg.env_id !== undefined ? { env_id: cfg.env_id } : {}),
    ...(Array.isArray(cfg.harnesses) ? { harnesses: [...cfg.harnesses] } : {}),
    ...(cfg.nest_url ? { nest_url: cfg.nest_url } : {}),
    ...(cfg.nest_bin ? { nest_bin: cfg.nest_bin } : {}),
    ...(typeof cfg.interrupt_wait_ms === "number" ? { interrupt_wait_ms: cfg.interrupt_wait_ms } : {}),
    ...(cfg.description ? { description: cfg.description } : {}),
    has_env_secret: Boolean(cfg.env_secret && cfg.env_secret.trim().length > 0),
  };
}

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
    interrupt_wait_ms: 15000,
    description: "Codex Cloud default container (use cloud:<env_id> for a specific saved environment)",
  },
  remote: {
    name: "remote",
    kind: "remote",
    harnesses: ["agy"],
    interrupt_wait_ms: 15000,
    description: "Antigravity Remote Agent default project (use remote:<project> for a specific project)",
  },
};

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
        const msg = err instanceof Error ? err.message : "invalid JSON";
        console.error(`Warning: failed to load ${this.configPath}: ${msg}`);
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

  listPublic(): PublicEnvironmentView[] {
    return [...this.configs.values()].map(toPublicEnvironment);
  }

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

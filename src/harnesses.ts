import { existsSync, readFileSync } from "node:fs";
import type { HarnessConfig, SessionRecord } from "./types.ts";

/**
 * Built-in declarative harness specs.
 * Users can override any field or register entirely new Coding Agents by editing
 * `~/.local/share/nest/harnesses.json` (or `$NEST_HARNESSES`) without modifying Nest code.
 */
export const BUILTIN_HARNESSES: Record<string, HarnessConfig> = {
  codex: {
    name: "codex",
    start_cmd: ["codex", "-a", "never"],
    resume_cmd: ["codex", "resume", "{{native_id}}", "-a", "never"],
    resume_last_cmd: ["codex", "resume", "--last", "-a", "never"],
    model_args: ["-m", "{{model}}"],
    untrusted_args: ["-s", "workspace-write"],
    osc7501: true,
    startup_timeout_ms: 15000,
    working_delivery: "defer",
    submit_key: "enter",
    interrupt_keys: ["escape", "ctrl+c"],
    app_names: ["codex"],
    empty_prompt_pattern: "^›(\\s*$|\\s+(Ask Codex|Explain this|Write tests|Summarize|Find and fix|Improve documentation|Implement ))",
    blocked_patterns: [
      "This conversation is open in another app",
      "Do you trust the contents of",
      "Sign in required",
      "Approve command\\?",
    ],
  },
  agy: {
    name: "agy",
    start_cmd: ["agy", "--no-server", "--mode", "auto"],
    resume_cmd: ["agy", "--no-server", "--mode", "auto", "-r", "{{native_id}}"],
    resume_last_cmd: ["agy", "--no-server", "--mode", "auto", "--continue"],
    model_args: ["--model", "{{model}}"],
    untrusted_args: ["--sandbox"],
    osc7501: true,
    startup_timeout_ms: 15000,
    working_delivery: "defer",
    submit_key: "enter",
    interrupt_keys: ["escape", "ctrl+c"],
    app_names: ["antigravity", "agy"],
    empty_prompt_pattern: "^>(\\s*$|\\s+(Ask|Type|Message|Auto mode:))",
    blocked_patterns: [
      "Trust this folder\\?",
      "Do you trust the contents of this project\\?",
      "Sign in required",
    ],
  },
  claude: {
    name: "claude",
    start_cmd: ["claude"],
    resume_cmd: ["claude", "--resume", "{{native_id}}"],
    resume_last_cmd: ["claude", "--continue"],
    model_args: ["--model", "{{model}}"],
    osc7501: false,
    startup_delay_ms: 2500,
    send_cooldown_ms: 3000,
    working_delivery: "defer",
    submit_key: "enter",
    interrupt_keys: ["escape", "ctrl+c"],
    app_names: ["claude"],
    blocked_patterns: [
      "Trust this folder",
      "Do you trust the files in this folder",
      "Allow .*\\?",
    ],
  },
};

export class HarnessRegistry {
  private configs = new Map<string, HarnessConfig>();

  constructor(private configPath?: string, extra?: Record<string, Partial<HarnessConfig>>) {
    this.reload(extra);
  }

  reload(extra?: Record<string, Partial<HarnessConfig>>): void {
    this.configs.clear();
    for (const [k, v] of Object.entries(BUILTIN_HARNESSES)) {
      this.configs.set(k, { ...v });
    }
    // Optional env override for agy skip-permissions (never applied to untrusted sessions)
    if (process.env.NEST_AGY_SKIP_PERMS === "1") {
      const agy = this.configs.get("agy")!;
      if (!agy.start_cmd.includes("--dangerously-skip-permissions")) {
        agy.start_cmd = [...agy.start_cmd, "--dangerously-skip-permissions"];
      }
      if (agy.resume_cmd && !agy.resume_cmd.includes("--dangerously-skip-permissions")) {
        agy.resume_cmd = [...agy.resume_cmd, "--dangerously-skip-permissions"];
      }
      if (agy.resume_last_cmd && !agy.resume_last_cmd.includes("--dangerously-skip-permissions")) {
        agy.resume_last_cmd = [...agy.resume_last_cmd, "--dangerously-skip-permissions"];
      }
    }

    if (this.configPath && existsSync(this.configPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.configPath, "utf8")) as Record<
          string,
          Partial<HarnessConfig>
        >;
        this.merge(raw);
      } catch (err) {
        console.error(`Warning: failed to load ${this.configPath}:`, err);
      }
    }
    if (extra) this.merge(extra);
  }

  private merge(entries: Record<string, Partial<HarnessConfig>>): void {
    for (const [rawKey, patch] of Object.entries(entries)) {
      const name = rawKey.trim().toLowerCase();
      if (!name || !patch || typeof patch !== "object") continue;
      const base = this.configs.get(name);
      if (base) {
        this.configs.set(name, { ...base, ...patch, name });
      } else if (Array.isArray(patch.start_cmd) && patch.start_cmd.length > 0) {
        this.configs.set(name, {
          name,
          start_cmd: patch.start_cmd,
          osc7501: patch.osc7501 ?? false,
          startup_timeout_ms: patch.startup_timeout_ms ?? 15000,
          startup_delay_ms: patch.startup_delay_ms ?? 1500,
          send_cooldown_ms: patch.send_cooldown_ms ?? 2500,
          working_delivery: patch.working_delivery ?? "defer",
          submit_key: patch.submit_key ?? "enter",
          interrupt_keys: patch.interrupt_keys ?? ["escape", "ctrl+c"],
          ...patch,
        });
      }
    }
  }

  get(name: string): HarnessConfig | null {
    return this.configs.get(name.trim().toLowerCase()) ?? null;
  }

  list(): HarnessConfig[] {
    return [...this.configs.values()];
  }

  matchByAppName(app?: string | null, procName?: string | null): HarnessConfig | null {
    const candidates = [app, procName]
      .filter((x): x is string => Boolean(x))
      .map((x) => x.trim().toLowerCase());
    if (candidates.length === 0) return null;
    for (const cfg of this.configs.values()) {
      const names = [cfg.name, ...(cfg.app_names ?? [])].map((n) => n.toLowerCase());
      if (candidates.some((c) => names.includes(c))) return cfg;
    }
    return null;
  }

  buildCommand(
    cfg: HarnessConfig,
    session: SessionRecord,
    mode: "start" | "resume",
  ): string[] {
    let template: string[];
    if (mode === "resume") {
      if (session.native_id && cfg.resume_cmd && cfg.resume_cmd.length > 0) {
        template = [...cfg.resume_cmd];
      } else if (cfg.resume_last_cmd && cfg.resume_last_cmd.length > 0) {
        template = [...cfg.resume_last_cmd];
      } else {
        template = [...cfg.start_cmd];
      }
    } else {
      template = [...cfg.start_cmd];
    }

    if (session.model && cfg.model_args && cfg.model_args.length > 0) {
      template.push(...cfg.model_args);
    }

    if (session.trust_tier === "untrusted") {
      // Never pass skip-permissions flags for untrusted sessions
      template = template.filter(
        (a) => a !== "--dangerously-skip-permissions" && a !== "--dangerously-bypass-approvals-and-sandbox",
      );
      if (cfg.untrusted_args && cfg.untrusted_args.length > 0) {
        template.push(...cfg.untrusted_args);
      }
    }

    const vars: Record<string, string> = {
      native_id: session.native_id || "",
      model: session.model || "",
      session_id: session.id,
      group_id: session.group_id,
      cwd: session.cwd || process.cwd(),
    };

    return template.map((arg) =>
      arg.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? ""),
    );
  }
}

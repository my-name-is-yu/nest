import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import type { EnvironmentConfig, HarnessConfig, HarnessEnvMode, PublicHarnessView, SessionRecord } from "./types.ts";

/**
 * Strict public allowlist projection for HarnessConfig.
 * Never exposes raw `env` secret values or unrecognized future credential fields;
 * reports only `env_keys` (variable names) alongside non-secret harness specs.
 */
export function toPublicHarness(cfg: HarnessConfig): PublicHarnessView {
  const envKeys = cfg.env ? Object.keys(cfg.env).sort() : undefined;
  let publicEnvModes: Record<string, HarnessEnvMode> | undefined;
  if (cfg.env_modes) {
    publicEnvModes = {};
    for (const [k, m] of Object.entries(cfg.env_modes)) {
      if (!m || !Array.isArray(m.start_cmd)) continue;
      publicEnvModes[k] = {
        start_cmd: [...m.start_cmd],
        ...(m.resume_cmd ? { resume_cmd: [...m.resume_cmd] } : {}),
        ...(m.resume_last_cmd ? { resume_last_cmd: [...m.resume_last_cmd] } : {}),
        ...(m.env_id_args ? { env_id_args: [...m.env_id_args] } : {}),
        ...(m.model_args ? { model_args: [...m.model_args] } : {}),
        ...(m.startup_timeout_ms !== undefined ? { startup_timeout_ms: m.startup_timeout_ms } : {}),
      };
    }
  }
  return {
    name: cfg.name,
    ...(cfg.provider ? { provider: cfg.provider } : {}),
    start_cmd: [...cfg.start_cmd],
    ...(cfg.resume_cmd ? { resume_cmd: [...cfg.resume_cmd] } : {}),
    ...(cfg.resume_last_cmd ? { resume_last_cmd: [...cfg.resume_last_cmd] } : {}),
    ...(cfg.model_args ? { model_args: [...cfg.model_args] } : {}),
    ...(cfg.osc7501 !== undefined ? { osc7501: cfg.osc7501 } : {}),
    ...(cfg.startup_timeout_ms !== undefined ? { startup_timeout_ms: cfg.startup_timeout_ms } : {}),
    ...(cfg.startup_delay_ms !== undefined ? { startup_delay_ms: cfg.startup_delay_ms } : {}),
    ...(cfg.send_cooldown_ms !== undefined ? { send_cooldown_ms: cfg.send_cooldown_ms } : {}),
    ...(cfg.working_delivery ? { working_delivery: cfg.working_delivery } : {}),
    ...(cfg.submit_key ? { submit_key: cfg.submit_key } : {}),
    ...(cfg.interrupt_keys ? { interrupt_keys: [...cfg.interrupt_keys] } : {}),
    ...(cfg.app_names ? { app_names: [...cfg.app_names] } : {}),
    ...(envKeys && envKeys.length > 0 ? { env_keys: envKeys } : {}),
    ...(publicEnvModes ? { env_modes: publicEnvModes } : {}),
  };
}

export class ResumeUnavailableError extends Error {
  readonly code = "resume_unavailable";
  constructor(message: string) {
    super(message);
    this.name = "ResumeUnavailableError";
  }
}

/**
 * Built-in declarative harness specs.
 * Users can override any field or register entirely new Coding Agents by editing
 * `~/.local/share/nest/harnesses.json` (or `$NEST_HARNESSES`) without modifying Nest code.
 */
export const BUILTIN_HARNESSES: Record<string, HarnessConfig> = {
  codex: {
    name: "codex",
    provider: "openai",
    start_cmd: ["codex"],
    resume_cmd: ["codex", "resume", "{{native_id}}"],
    resume_last_cmd: ["codex", "resume", "--last"],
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
    quota_patterns: [
      "you['’]ve hit your usage limit",
      "usage limit (?:has been )?reached",
      "rate limit (?:exceeded|reached)",
      "spend (?:control|limit) reached",
      "insufficient_quota",
      "429\\s+too many requests",
    ],
    env_modes: {
      cloud: {
        start_cmd: ["codex", "--cloud"],
        resume_cmd: ["codex", "resume", "--cloud", "{{native_id}}"],
        env_id_args: ["--env", "{{env_id}}"],
        model_args: ["-m", "{{model}}"],
        startup_timeout_ms: 30000,
      },
    },
  },
  agy: {
    name: "agy",
    provider: "google",
    start_cmd: ["agy", "--no-server"],
    resume_cmd: ["agy", "--no-server", "-r", "{{native_id}}"],
    resume_last_cmd: ["agy", "--no-server", "--continue"],
    model_args: ["--model", "{{model}}"],
    permission_args: ["--mode", "auto"],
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
    quota_patterns: [
      "quota (?:exhausted|exceeded|limit reached)",
      "out of quota",
      "model quota (?:exhausted|reached)",
      "usage limit (?:has been )?reached",
      "rate limit (?:exceeded|reached)",
      "429\\s+too many requests",
      "RESOURCE_EXHAUSTED",
    ],
    env_modes: {
      remote: {
        start_cmd: ["agy", "--no-server", "--mode", "auto", "--remote-agent"],
        resume_cmd: ["agy", "--no-server", "--mode", "auto", "--remote-agent", "-r", "{{native_id}}"],
        env_id_args: ["--project", "{{env_id}}"],
        model_args: ["--model", "{{model}}"],
        startup_timeout_ms: 30000,
      },
    },
  },
  claude: {
    name: "claude",
    provider: "anthropic",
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
    quota_patterns: [
      "you['’]ve reached your .*limit",
      "usage limit (?:has been )?reached",
      "rate limit (?:exceeded|reached)",
      "429\\s+too many requests",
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
    if (this.configPath && existsSync(this.configPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.configPath, "utf8")) as Record<
          string,
          Partial<HarnessConfig>
        >;
        this.merge(raw);
      } catch {
        throw new Error(`Invalid harness configuration: ${this.configPath}. Check JSON and argument arrays.`);
      }
    }
    if (extra) this.merge(extra);
  }

  private merge(entries: Record<string, Partial<HarnessConfig>>): void {
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error("Expected harness map");
    for (const [rawKey, patch] of Object.entries(entries)) {
      const name = rawKey.trim().toLowerCase();
      if (!name || !patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Invalid harness");
      for (const args of [patch.permission_args, patch.untrusted_args]) {
        if (args !== undefined && (!Array.isArray(args) || args.some(a => typeof a !== "string"))) {
          throw new Error("Expected permission argument array");
        }
      }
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

  /** Internal full config list (server-internal ONLY; never serialize directly to external APIs). */
  list(): HarnessConfig[] {
    return [...this.configs.values()];
  }

  /** Safe allowlisted public projection suitable for HTTP APIs, CLI, and UI. */
  listPublic(): PublicHarnessView[] {
    return [...this.configs.values()].map(toPublicHarness);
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

  /** Describe only the inline agy rule we can verify. Never expose settings or assume host-wide grants. */
  hasAgyPostRule(session: SessionRecord): boolean {
    if (session.harness !== "agy" || session.trust_tier === "untrusted") return false;
    const args = this.get("agy")?.permission_args ?? [];
    const index = args.indexOf("--settings");
    if (index < 0 || index !== args.lastIndexOf("--settings")) return false;
    try {
      const permissions = JSON.parse(args[index + 1]).permissions;
      return !permissions?.deny?.length && !permissions?.ask?.length &&
        Array.isArray(permissions?.allow) && permissions.allow.includes("command({{nest_bin}} post)");
    } catch {
      return false;
    }
  }

  supportsEnvironment(cfg: HarnessConfig, envConfig?: EnvironmentConfig | null): boolean {
    if (!envConfig || envConfig.kind === "local") return true;
    return Boolean(cfg.env_modes?.[envConfig.kind]);
  }

  buildCommand(
    cfg: HarnessConfig,
    session: SessionRecord,
    mode: "start" | "resume",
    opts?: { peerCountInSameCwd?: number; envConfig?: EnvironmentConfig | null; nestBin?: string },
  ): string[] {
    const envCfg = opts?.envConfig ?? null;
    const isNonLocalEnv = Boolean(envCfg && envCfg.kind !== "local");
    const envMode = isNonLocalEnv ? cfg.env_modes?.[envCfg!.kind] : undefined;
    if (isNonLocalEnv && !envMode) {
      throw new Error(
        `Harness "${cfg.name}" does not support environment "${envCfg!.name}" (kind=${envCfg!.kind})`,
      );
    }

    const activeStart = envMode?.start_cmd ?? cfg.start_cmd;
    const activeResume = envMode?.resume_cmd ?? cfg.resume_cmd;
    const activeResumeLast = envMode?.resume_last_cmd ?? cfg.resume_last_cmd;
    const activeModelArgs = envMode?.model_args ?? cfg.model_args;

    let template: string[];
    let usedOsc7577Command = false;
    let nativeId = session.native_id;

    if (mode === "resume") {
      if (session.resume_command && session.resume_command.length > 0 && this.isSafeResumeCommand(cfg, session.resume_command)) {
        const recorded = session.resume_command;
        // Reuse identity, not stale privilege flags, when rebuilding a managed command.
        if (!isNonLocalEnv && (cfg.name === "codex" || cfg.name === "agy")) {
          const markers = cfg.name === "codex" ? ["resume"] : ["-r", "--resume", "--conversation"];
          const index = recorded.findIndex((arg, i) => i > 0 && markers.includes(arg));
          const id = index > 0 ? recorded[index + 1] : undefined;
          if (id && !id.startsWith("-")) nativeId = id;
          if (!nativeId || nativeId.startsWith("-") || !activeResume?.includes("{{native_id}}")) {
            throw new ResumeUnavailableError("resume_unavailable: missing exact local resume identity");
          }
          template = [...activeResume];
        } else {
          template = [...recorded];
          usedOsc7577Command = true;
        }
      } else if (session.native_id && activeResume && activeResume.length > 0) {
        template = [...activeResume];
      } else if (isNonLocalEnv) {
        // Cloud/remote sessions MUST NEVER guess via --last or open a brand-new unrelated thread on resume
        // unless exact identity (OSC 7577 resume_command or persistent native_id) is recorded.
        throw new ResumeUnavailableError(
          `resume_unavailable: Cannot safely resume ${cfg.name} session "${session.id}" in environment "${envCfg!.name}" without a recorded persistent native_id or OSC 7577 resume_command`,
        );
      } else if (activeResumeLast && activeResumeLast.length > 0) {
        const peers = opts?.peerCountInSameCwd ?? 0;
        if (peers > 0 && !cfg.allow_shared_cwd_resume_last) {
          throw new ResumeUnavailableError(
            `Refusing unsafe resume_last_cmd for "${session.id}": ${peers} other ${session.harness} session(s) share cwd "${session.cwd}" and no OSC 7577 resume_command or native_id is recorded`,
          );
        }
        template = [...activeResumeLast];
      } else {
        template = [...activeStart];
      }
    } else {
      template = [...activeStart];
    }

    if (!usedOsc7577Command && mode === "start" && envCfg?.env_id && envMode?.env_id_args?.length) {
      template.push(...envMode.env_id_args);
    }

    if (!usedOsc7577Command && session.model && activeModelArgs && activeModelArgs.length > 0) {
      template.push(...activeModelArgs);
    }

    if (!isNonLocalEnv) {
      const args = session.trust_tier === "untrusted" ? cfg.untrusted_args : cfg.permission_args;
      if (args?.some(arg => arg.includes("{{nest_bin}}"))) {
        // Permission rules must target a fixed executable, never a PATH lookup or wildcard.
        if (!opts?.nestBin || !/^\/[A-Za-z0-9_./+-]+$/.test(opts.nestBin)) {
          throw new Error("{{nest_bin}} requires an absolute Nest CLI path without spaces or special characters");
        }
      }
      if (args?.length) template.push(...args);
    }

    if (session.trust_tier === "untrusted") {
      // Never pass skip-permissions flags for untrusted sessions
      template = template.filter(
        (a) => a !== "--dangerously-skip-permissions" && a !== "--dangerously-bypass-approvals-and-sandbox",
      );
    }

    if (usedOsc7577Command) {
      return template;
    }

    const vars: Record<string, string> = {
      nest_bin: opts?.nestBin || "",
      native_id: nativeId || "",
      model: session.model || "",
      session_id: session.id,
      group_id: session.group_id,
      cwd: session.cwd || process.cwd(),
      environment: envCfg?.name || session.environment || "local",
      env_id: envCfg?.env_id || "",
    };

    return template.map((arg) =>
      arg.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? ""),
    );
  }

  /** Ensure an OSC 7577 resume_command invokes the expected harness executable before running it. */
  isSafeResumeCommand(cfg: HarnessConfig, argv: string[]): boolean {
    if (!Array.isArray(argv) || argv.length === 0 || !argv[0]) return false;
    const bin = basename(argv[0]).toLowerCase();
    const allowed = new Set(
      [cfg.name, basename(cfg.start_cmd[0] || ""), ...(cfg.app_names ?? [])]
        .filter(Boolean)
        .map((n) => n.toLowerCase()),
    );
    return allowed.has(bin);
  }
}

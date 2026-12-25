import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { dirname } from "node:path";
import type { HarnessRegistry } from "./harnesses.ts";
import type { NestStore } from "./store.ts";
import type {
  BlockedKind,
  DeliverResult,
  HarnessConfig,
  SessionRecord,
  SessionState,
} from "./types.ts";

export interface RexExecResult {
  status: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  error?: string;
}

export interface RexRunner {
  execSync(args: string[], opts?: { timeout?: number; input?: string }): RexExecResult;
  spawnEvents(args: string[]): ChildProcess;
}

export interface RexCallbacks {
  onStateChange(
    sessionId: string,
    state: SessionState,
    source: string,
    meta?: { blockedKind?: BlockedKind | null; stateReason?: string | null },
  ): void;
  onNativeId(sessionId: string, nativeId: string): void;
  onResumeCommand(sessionId: string, command: string[]): void;
  onSessionBlocked(sessionId: string, reason: string, kind: BlockedKind): void;
  onExternalEvent(eventType: string, filterKey: string, payload: Record<string, unknown>): void;
  onActivityReady(): void;
}

export interface RexSpawnOutcome {
  rex_session_id: string;
  rex_block_id: string;
  state: SessionState;
  blocked_kind?: BlockedKind | null;
  blocked_reason?: string;
}

export interface RexStopOutcome {
  ok: boolean;
  alreadyGone?: boolean;
  error?: string;
}

export interface RexBlockProcessInfo {
  status: "alive" | "exited" | "not_found" | "error";
  exists: boolean;
  alive: boolean;
  fgName: string | null;
  cwd: string;
  error?: string;
}

const defaultRunner: RexRunner = {
  execSync(args, opts) {
    const res = spawnSync("rex", args, {
      encoding: "utf8",
      timeout: opts?.timeout ?? 10000,
      input: opts?.input,
    });
    const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
    const timedOut =
      errCode === "ETIMEDOUT" || (res.status === null && res.signal === "SIGTERM");
    return {
      status: res.status ?? 1,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      timedOut,
      error: res.error?.message,
    };
  },
  spawnEvents(args) {
    return spawn("rex", args, { stdio: ["ignore", "pipe", "pipe"] });
  },
};

/**
 * Unified Rex session runtime.
 * Manages spawning, state monitoring (OSC 7501 + OSC 7577 + child_exited),
 * non-destructive delivery, approval/input-conflict guards, resume, and stop
 * uniformly across ANY Coding Agent configured in HarnessRegistry.
 */
export class RexRuntime {
  private available = false;
  private globalEventsProc: ChildProcess | null = null;
  private sessionWatchers = new Map<string, ChildProcess>();
  private lastSentAt = new Map<string, number>();
  private blockStatusEpoch = new Map<string, number>();
  private stopped = false;

  constructor(
    private store: NestStore,
    private harnesses: HarnessRegistry,
    private cb: RexCallbacks,
    private nestUrl: string,
    private nestBin: string,
    private nestHome: string,
    private enabled = true,
    private runner: RexRunner = defaultRunner,
    private submitDelayMs = 120,
    private verifySubmitDelayMs = 500,
  ) {}

  isAvailable(): boolean {
    return this.available;
  }

  start(): boolean {
    if (!this.enabled) {
      this.available = false;
      return false;
    }
    const r = this.runner.execSync(["whoami", "--json"], { timeout: 5000 });
    if (r.status !== 0) {
      this.available = false;
      return false;
    }
    this.available = true;
    this.stopped = false;
    this.startGlobalEventStream();
    for (const s of this.store.listSessions()) {
      if (s.rex_session_id) this.watchSession(s.rex_session_id);
    }
    return true;
  }

  stop(): void {
    this.stopped = true;
    if (this.globalEventsProc) {
      try { this.globalEventsProc.kill("SIGTERM"); } catch {}
      this.globalEventsProc = null;
    }
    for (const [, proc] of this.sessionWatchers) {
      try { proc.kill("SIGTERM"); } catch {}
    }
    this.sessionWatchers.clear();
  }

  private startGlobalEventStream(): void {
    if (this.stopped || !this.available) return;
    const proc = this.runner.spawnEvents(["events", "--json"]);
    this.globalEventsProc = proc;
    let lineBuf = "";
    proc.stdout?.on("data", (chunk: Buffer) => {
      lineBuf += chunk.toString("utf8");
      let nl: number;
      while ((nl = lineBuf.indexOf("\n")) !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line) as Record<string, unknown>;
          if (ev.type === "session_removed") {
            const p = (ev.payload ?? {}) as Record<string, unknown>;
            const sid = String(p.session_id ?? "");
            if (sid) this.unwatchSession(sid);
          }
        } catch {}
      }
    });
    proc.on("exit", () => {
      this.globalEventsProc = null;
      if (!this.stopped && this.available) {
        setTimeout(() => this.startGlobalEventStream(), 3000);
      }
    });
  }

  watchSession(rexSessionId: string): void {
    if (this.stopped || !this.available || !rexSessionId) return;
    if (this.sessionWatchers.has(rexSessionId)) return;
    const proc = this.runner.spawnEvents(["events", "-s", rexSessionId, "--json"]);
    this.sessionWatchers.set(rexSessionId, proc);
    let lineBuf = "";
    proc.stdout?.on("data", (chunk: Buffer) => {
      lineBuf += chunk.toString("utf8");
      let nl: number;
      while ((nl = lineBuf.indexOf("\n")) !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (line) this.handleRexEventLine(line);
      }
    });
    proc.on("exit", () => {
      if (this.sessionWatchers.get(rexSessionId) === proc) {
        this.sessionWatchers.delete(rexSessionId);
      }
    });
  }

  private unwatchSession(rexSessionId: string): void {
    const proc = this.sessionWatchers.get(rexSessionId);
    if (proc) {
      this.sessionWatchers.delete(rexSessionId);
      try { proc.kill("SIGTERM"); } catch {}
    }
  }

  /** Public for unit testing Rex JSON event ingestion directly. */
  handleRexEventLine(line: string): void {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    const sessPayload = (raw.payload ?? {}) as Record<string, unknown>;
    const innerEvent = (sessPayload.event ?? raw) as Record<string, unknown>;
    const innerType = String(innerEvent.type ?? "");
    const blockPayload = (innerEvent.payload ?? {}) as Record<string, unknown>;
    const blockId = typeof blockPayload.block_id === "string" ? blockPayload.block_id : null;
    if (!blockId) return;

    const eventKind = String(blockPayload.name ?? blockPayload.event_type ?? blockPayload.type ?? innerType);
    const eventData = (blockPayload.payload ?? blockPayload.event ?? blockPayload.data ?? {}) as Record<string, unknown>;

    if (eventKind === "program_resume_changed" || eventKind === "terminal.program_resume_changed") {
      // Per Rex OSC 7577 spec, program_resume_changed omits command lines for security;
      // fetch the actual command via com.superlogical.terminal.program_resume_records.
      const reason = String(eventData.reason ?? "");
      if (reason === "owner_exited") {
        // Keep the last captured valid resume command when the process exits cleanly
        return;
      }
      const session = this.store.getSessionByRexBlock(blockId);
      const rsid = String(sessPayload.session_id ?? session?.rex_session_id ?? "");
      if (session && rsid) {
        const cmd = this.getBlockResumeCommand(rsid, blockId);
        if (cmd) {
          this.cb.onResumeCommand(session.id, cmd);
        }
      }
      return;
    }

    if (
      eventKind === "program_status_changed" ||
      eventKind === "terminal.program_status_changed" ||
      "record" in eventData ||
      Array.isArray(eventData.records)
    ) {
      this.blockStatusEpoch.set(blockId, (this.blockStatusEpoch.get(blockId) ?? 0) + 1);
      const rec =
        (eventData.record as Record<string, unknown> | undefined) ??
        (Array.isArray(eventData.records)
          ? (eventData.records[0] as Record<string, unknown> | undefined)
          : undefined);
      const session = this.store.getSessionByRexBlock(blockId);
      if (session && session.state !== "retired" && rec) {
        const rawSt = String(rec.state ?? "");
        const recMsg = rec.msg ? String(rec.msg) : null;
        const recKind = rec.kind ? String(rec.kind) : null;
        const cfg = this.harnesses.get(session.harness);
        const rsid = String(sessPayload.session_id ?? session.rex_session_id ?? "");
        const prev = session.state;

        const mapped = this.mapOscState(rawSt);
        if (mapped) {
          if (mapped === "blocked") {
            const kind = this.classifyBlockedKind(recKind, recMsg, cfg);
            const reason = recMsg || recKind || "blocked";
            this.cb.onStateChange(session.id, "blocked", "rex_osc7501", {
              blockedKind: kind,
              stateReason: reason,
            });
            if (prev !== "blocked" || session.blocked_kind !== kind) {
              this.cb.onSessionBlocked(session.id, reason, kind);
            }
            if (kind !== "permission" && kind !== "question" && kind !== "auth") {
              this.cb.onActivityReady();
            }
          } else if (mapped === "idle") {
            // Check if an error or completed turn ended due to a provider quota/rate-limit halt.
            // Use the last 8 lines on normal done/idle (12 on error) with tightened halt-only patterns.
            let quotaReason = this.matchQuotaPattern(recMsg || "", cfg);
            if (!quotaReason && rsid && (prev === "working" || rawSt === "error" || rawSt === "failed")) {
              const tail = this.captureTail(rsid, blockId, rawSt === "error" || rawSt === "failed" ? 12 : 8);
              quotaReason = this.matchQuotaPattern(tail, cfg);
            }
            if (quotaReason) {
              this.cb.onStateChange(session.id, "blocked", "rex_osc7501", {
                blockedKind: "quota",
                stateReason: quotaReason,
              });
              this.cb.onSessionBlocked(session.id, quotaReason, "quota");
              this.cb.onActivityReady();
            } else {
              const errReason =
                rawSt === "error" || rawSt === "failed" ? recMsg || rawSt : null;
              this.cb.onStateChange(session.id, "idle", "rex_osc7501", {
                blockedKind: null,
                stateReason: errReason,
              });
              this.cb.onActivityReady();
            }
          } else {
            this.cb.onStateChange(session.id, mapped, "rex_osc7501", {
              blockedKind: null,
              stateReason: null,
            });
          }
        }
      }
      return;
    }

    if (eventKind.includes("child_exited") || eventKind.includes("exited") || "exit_code" in eventData) {
      const session = this.store.getSessionByRexBlock(blockId);
      const exitCode = eventData.exit_code ?? null;
      if (session && session.state !== "retired") {
        const reason = exitCode !== null ? `exited (code ${exitCode})` : "exited";
        this.cb.onStateChange(session.id, "stopped", "rex_exit", {
          blockedKind: null,
          stateReason: reason,
        });
        this.cb.onActivityReady();
      }
      this.cb.onExternalEvent("rex_block_exit", blockId, {
        rex_block_id: blockId,
        exit_code: exitCode,
      });
    }
  }

  private mapOscState(st: string): SessionState | null {
    if (st === "working") return "working";
    if (st === "blocked") return "blocked";
    if (st === "idle" || st === "done" || st === "error" || st === "failed") return "idle";
    return null;
  }

  private classifyBlockedKind(
    oscKind: string | null,
    msg: string | null,
    cfg: HarnessConfig | null,
  ): BlockedKind {
    if (msg && this.matchQuotaPattern(msg, cfg)) return "quota";
    if (oscKind === "permission" || oscKind === "question" || oscKind === "auth") {
      return oscKind;
    }
    if (msg && /sign\s*in|log\s*in|auth/i.test(msg)) return "auth";
    if (msg && /trust|approve|allow|permission/i.test(msg)) return "permission";
    if (msg && /error|fail/i.test(msg)) return "error";
    return "other";
  }

  private matchQuotaPattern(text: string, cfg: HarnessConfig | null): string | null {
    if (!text || !cfg?.quota_patterns?.length) return null;
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      for (const pat of cfg.quota_patterns) {
        try {
          if (new RegExp(pat, "i").test(line)) return line.slice(0, 220);
        } catch {}
      }
    }
    return null;
  }

  private isNotFoundError(r: RexExecResult): boolean {
    if (r.timedOut) return false;
    const msg = `${r.stderr}\n${r.stdout}`.toLowerCase();
    return (
      msg.includes("not found") ||
      msg.includes("no such block") ||
      msg.includes("no such session") ||
      msg.includes("does not exist")
    );
  }

  getBlockResumeCommand(rexSessionId: string, rexBlockId: string): string[] | null {
    const r = this.runner.execSync(
      ["block", "call", "-s", rexSessionId, "-b", rexBlockId, "program_resume_records", "{}"],
      { timeout: 5000 },
    );
    if (r.status !== 0 || !r.stdout.trim()) return null;
    try {
      const d = JSON.parse(r.stdout) as { records?: Record<string, unknown>[] };
      const all = Array.isArray(d.records) ? d.records : [];
      // Only trust program-reported OSC 7577 records; ignore Rex's synthetic "detected" start-cmd records
      const reported = all.filter((rec) => rec.source !== "detected");
      if (reported.length === 0) return null;
      const chosen = reported.find((rec) => rec.chosen === true) ?? reported[reported.length - 1];
      const primary =
        chosen.trusted === true && Array.isArray(chosen.command) && chosen.command.length > 0
          ? chosen.command
          : Array.isArray(chosen.reported_command) && chosen.reported_command.length > 0
            ? chosen.reported_command
            : Array.isArray(chosen.command) && chosen.command.length > 0
              ? chosen.command
              : null;
      if (!primary || !primary.every((x) => typeof x === "string" && x.length > 0)) return null;
      return [...(primary as string[])];
    } catch {
      return null;
    }
  }

  getBlockProgramStatus(
    rexSessionId: string,
    rexBlockId: string,
  ): {
    exists: boolean;
    state: SessionState | null;
    rawState: string | null;
    app: string | null;
    kind: string | null;
    msg: string | null;
    updatedAt: string | null;
  } {
    const r = this.runner.execSync(
      ["block", "call", "-s", rexSessionId, "-b", rexBlockId, "program_status", "{}"],
      { timeout: 5000 },
    );
    if (r.status !== 0 || !r.stdout.trim()) {
      return { exists: false, state: null, rawState: null, app: null, kind: null, msg: null, updatedAt: null };
    }
    try {
      const d = JSON.parse(r.stdout) as { records?: Record<string, unknown>[] };
      const rec = d.records?.[0];
      if (!rec) {
        return { exists: true, state: null, rawState: null, app: null, kind: null, msg: null, updatedAt: null };
      }
      const rawState = String(rec.state ?? "");
      return {
        exists: true,
        state: this.mapOscState(rawState),
        rawState,
        app: rec.app ? String(rec.app) : null,
        kind: rec.kind ? String(rec.kind) : null,
        msg: rec.msg ? String(rec.msg) : null,
        updatedAt: rec.updated_at ? String(rec.updated_at) : null,
      };
    } catch {
      return { exists: true, state: null, rawState: null, app: null, kind: null, msg: null, updatedAt: null };
    }
  }

  getBlockProcess(rexSessionId: string, rexBlockId: string): RexBlockProcessInfo {
    const r = this.runner.execSync(
      ["block", "call", "-s", rexSessionId, "-b", rexBlockId, "process", "{}"],
      { timeout: 5000 },
    );
    if (r.status !== 0) {
      if (this.isNotFoundError(r)) {
        return { status: "not_found", exists: false, alive: false, fgName: null, cwd: "" };
      }
      const reason = r.timedOut
        ? "timed out"
        : r.stderr.trim() || r.error || r.stdout.trim() || `exit code ${r.status}`;
      return {
        status: "error",
        exists: false,
        alive: false,
        fgName: null,
        cwd: "",
        error: reason,
      };
    }
    if (!r.stdout.trim()) {
      return {
        status: "error",
        exists: false,
        alive: false,
        fgName: null,
        cwd: "",
        error: "empty process response from Rex",
      };
    }
    try {
      const d = JSON.parse(r.stdout) as {
        last_exit?: unknown;
        foreground?: { name?: string; cwd?: string };
      };
      const alive = d.last_exit === null || d.last_exit === undefined;
      return {
        status: alive ? "alive" : "exited",
        exists: true,
        alive,
        fgName: d.foreground?.name ? String(d.foreground.name) : null,
        cwd: d.foreground?.cwd ? String(d.foreground.cwd) : "",
      };
    } catch (err) {
      return {
        status: "error",
        exists: false,
        alive: false,
        fgName: null,
        cwd: "",
        error: `invalid JSON from Rex process call: ${String(err)}`,
      };
    }
  }

  captureTail(rexSessionId: string, rexBlockId: string, maxLines = 25): string {
    const r = this.runner.execSync(["capture", "-s", rexSessionId, "-b", rexBlockId], {
      timeout: 5000,
    });
    if (r.status !== 0 || !r.stdout) return "";
    const lines = r.stdout.split(/\r?\n/);
    return lines.slice(-maxLines).join("\n");
  }

  private matchBlockedPattern(tail: string, cfg: HarnessConfig | null): string | null {
    if (!tail || !cfg?.blocked_patterns?.length) return null;
    for (const pat of cfg.blocked_patterns) {
      try {
        if (new RegExp(pat, "i").test(tail)) return pat;
      } catch {}
    }
    return null;
  }

  private isPromptInputNonEmpty(tail: string, cfg: HarnessConfig | null): boolean {
    if (!tail || !cfg?.empty_prompt_pattern) return false;
    const recent = tail.split(/\r?\n/).slice(-12).join("\n");
    try {
      return !new RegExp(cfg.empty_prompt_pattern, "m").test(recent);
    } catch {
      return false;
    }
  }

  private async sendLine(
    rexSessionId: string,
    rexBlockId: string,
    text: string,
    opts?: {
      submitKey?: string;
      verifyOscSubmit?: boolean;
      preStatusEpoch?: number;
      preStatusUpdatedAt?: string | null;
      onBeforeSubmit?: () => void;
      onSubmitFailed?: () => void;
    },
  ): Promise<{ exec: RexExecResult; statusMoved: boolean; postStatus: ReturnType<RexRuntime["getBlockProgramStatus"]> | null }> {
    const submitKey = opts?.submitKey || "enter";
    const singleLine = text.replace(/[\r\n]+/g, " ").trim();
    const preEpoch = opts?.preStatusEpoch ?? (this.blockStatusEpoch.get(rexBlockId) ?? 0);
    const preUpdatedAt = opts?.preStatusUpdatedAt ?? null;

    // Pipe via stdin so prompts with leading dashes or long text never collide with CLI flags
    const sRes = this.runner.execSync(["send", "-s", rexSessionId, "-b", rexBlockId], {
      timeout: 5000,
      input: singleLine,
    });
    if (sRes.status !== 0) return { exec: sRes, statusMoved: false, postStatus: null };
    if (this.submitDelayMs > 0) {
      // Long pastes can keep TUI paste-burst detectors (e.g. Ratatui in Codex) active for ~300ms;
      // wait long enough that submitKey is treated as Submit rather than an embedded newline.
      const waitMs = singleLine.length > 80 ? Math.max(this.submitDelayMs, 450) : this.submitDelayMs;
      await Bun.sleep(waitMs);
    }

    // Mark working RIGHT BEFORE submitKey so any fast (<500ms) working -> done event
    // transitions cleanly to idle without getting overwritten afterward.
    opts?.onBeforeSubmit?.();

    const keyRes = this.runner.execSync(
      ["send-key", "-s", rexSessionId, "-b", rexBlockId, submitKey],
      { timeout: 5000 },
    );
    if (keyRes.status !== 0) {
      if ((this.blockStatusEpoch.get(rexBlockId) ?? 0) === preEpoch) {
        opts?.onSubmitFailed?.();
      }
      return { exec: keyRes, statusMoved: false, postStatus: null };
    }

    if (!opts?.verifyOscSubmit || this.verifySubmitDelayMs <= 0) {
      return { exec: keyRes, statusMoved: false, postStatus: null };
    }

    // Wait briefly to detect paste-burst swallowing Enter as a newline.
    // NEVER resend Enter if ANY OSC 7501 event arrived or updated_at moved (even if the turn
    // already finished and returned to done/idle within 500ms!).
    await Bun.sleep(this.verifySubmitDelayMs);
    const curEpoch = this.blockStatusEpoch.get(rexBlockId) ?? 0;
    const postSt = this.getBlockProgramStatus(rexSessionId, rexBlockId);
    const statusMoved =
      curEpoch > preEpoch ||
      (postSt.updatedAt !== null && postSt.updatedAt !== preUpdatedAt) ||
      postSt.rawState === "working" ||
      postSt.rawState === "blocked";

    if (!statusMoved && (postSt.rawState === "idle" || postSt.rawState === "done")) {
      const retryRes = this.runner.execSync(
        ["send-key", "-s", rexSessionId, "-b", rexBlockId, submitKey],
        { timeout: 5000 },
      );
      if (retryRes.status !== 0) {
        if ((this.blockStatusEpoch.get(rexBlockId) ?? 0) === preEpoch) {
          opts?.onSubmitFailed?.();
        }
        return { exec: retryRes, statusMoved: false, postStatus: postSt };
      }
      return { exec: retryRes, statusMoved: false, postStatus: postSt };
    }
    return { exec: keyRes, statusMoved, postStatus: postSt };
  }

  private openBlockInSession(
    label: string,
    cwd: string,
    cmd: string[],
    windowName: string,
    preferredSessionId?: string | null,
  ): { sessionId: string; blockId: string } {
    const ls = this.runner.execSync(["ls", "--json"], { timeout: 5000 });
    let existingSid: string | null = null;
    if (ls.status === 0 && ls.stdout.trim()) {
      try {
        const parsed = JSON.parse(ls.stdout);
        const list = (Array.isArray(parsed) ? parsed : (parsed.sessions ?? parsed.items ?? [])) as Record<
          string,
          unknown
        >[];
        const byId = preferredSessionId
          ? list.find((s) => String(s.session_id ?? s.id) === preferredSessionId)
          : undefined;
        const match = byId ?? list.find((s) => s.label === label);
        if (match) existingSid = String(match.session_id ?? match.id);
      } catch {}
    }

    if (!existingSid) {
      const cr = this.runner.execSync(["new", label, "--cwd", cwd, "--json", "--", ...cmd], {
        timeout: 10000,
      });
      if (cr.status !== 0) {
        throw new Error(`rex new failed: ${cr.stderr.trim() || cr.stdout.trim()}`);
      }
      const created = JSON.parse(cr.stdout) as Record<string, unknown>;
      const sid = String(created.session_id ?? created.id);
      const bl = JSON.parse(
        this.runner.execSync(["block", "ls", "-s", sid, "--json"], { timeout: 5000 }).stdout,
      );
      const blocks = Array.isArray(bl) ? bl : (bl.blocks ?? bl.items ?? []);
      return { sessionId: sid, blockId: String((blocks[0] as Record<string, unknown>).block_id) };
    }

    const beforeIds = new Set<string>();
    const bBefore = this.runner.execSync(["block", "ls", "-s", existingSid, "--json"], {
      timeout: 5000,
    });
    if (bBefore.status === 0 && bBefore.stdout.trim()) {
      const bl = JSON.parse(bBefore.stdout);
      const blocks = Array.isArray(bl) ? bl : (bl.blocks ?? bl.items ?? []);
      for (const b of blocks as Record<string, unknown>[]) beforeIds.add(String(b.block_id));
    }

    const wn = this.runner.execSync(
      ["window", "new", windowName, "-s", existingSid, "--cwd", cwd, "--json", "--", ...cmd],
      { timeout: 10000 },
    );
    if (wn.status !== 0) {
      throw new Error(`rex window new failed: ${wn.stderr.trim() || wn.stdout.trim()}`);
    }
    const bAfter = JSON.parse(
      this.runner.execSync(["block", "ls", "-s", existingSid, "--json"], { timeout: 5000 }).stdout,
    );
    const afterBlocks = Array.isArray(bAfter) ? bAfter : (bAfter.blocks ?? bAfter.items ?? []);
    const added = (afterBlocks as Record<string, unknown>[]).find(
      (b) => !beforeIds.has(String(b.block_id)),
    );
    if (!added) throw new Error("Failed to locate newly opened Rex block");
    return { sessionId: existingSid, blockId: String(added.block_id) };
  }

  private buildLaunchEnv(session: SessionRecord, cfg: HarnessConfig): string[] {
    const binDir = dirname(this.nestBin);
    const envPairs: string[] = [
      `PATH=${binDir}:${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
      `NEST_HOME=${this.nestHome}`,
      `NEST_SESSION_ID=${session.id}`,
      `NEST_URL=${this.nestUrl}`,
      `NEST_BIN=${this.nestBin}`,
    ];
    if (cfg.env) {
      for (const [k, v] of Object.entries(cfg.env)) {
        envPairs.push(`${k}=${v}`);
      }
    }
    return ["env", ...envPairs];
  }

  async spawn(
    session: SessionRecord,
    cfg: HarnessConfig,
    initialPrompt: string,
    opts?: {
      rexSessionLabel?: string;
      existingRexSessionId?: string | null;
      mode?: "start" | "resume";
      peerCountInSameCwd?: number;
    },
  ): Promise<RexSpawnOutcome> {
    if (!this.available) throw new Error("Rex server is not available");
    const cwd = session.cwd || process.cwd();
    const label = opts?.rexSessionLabel || `nest-${session.group_id}`;
    const mode = opts?.mode ?? "start";
    const argv = this.harnesses.buildCommand(cfg, session, mode, {
      peerCountInSameCwd: opts?.peerCountInSameCwd,
    });
    const cmd = [...this.buildLaunchEnv(session, cfg), ...argv];

    const { sessionId, blockId } = this.openBlockInSession(
      label,
      cwd,
      cmd,
      session.id,
      opts?.existingRexSessionId,
    );
    // Persist Rex block mapping immediately so live OSC 7501/7577 events during startup/Turn 1 are bound to this session
    try {
      this.store.updateSession(
        session.id,
        { rex_session_id: sessionId, rex_block_id: blockId },
        "rex_spawn",
      );
    } catch {}
    this.watchSession(sessionId);
    this.runner.execSync(["block", "rename", blockId, session.id, "-s", sessionId], {
      timeout: 3000,
    });

    const usesOsc = cfg.osc7501 !== false;
    if (usesOsc) {
      const deadline = Date.now() + (cfg.startup_timeout_ms ?? 15000);
      let oscReady = false;
      let lastBlockedMsg: string | null = null;
      let lastBlockedKind: string | null = null;
      let sawOsc = false;
      let readyUpdatedAt: string | null = null;

      while (Date.now() < deadline) {
        const proc = this.getBlockProcess(sessionId, blockId);
        if (proc.status === "exited" || proc.status === "not_found") {
          throw new Error(`Process exited during startup in Rex block ${blockId}`);
        }
        const st = this.getBlockProgramStatus(sessionId, blockId);
        if (st.rawState) {
          sawOsc = true;
          if (st.rawState === "idle" || st.rawState === "done") {
            oscReady = true;
            readyUpdatedAt = st.updatedAt;
            break;
          }
          if (st.rawState === "blocked") {
            lastBlockedMsg = st.msg || "waiting for human approval/trust";
            lastBlockedKind = st.kind;
          }
        }
        await Bun.sleep(250);
      }

      const tail = this.captureTail(sessionId, blockId, 25);
      const blockedPat = this.matchBlockedPattern(tail, cfg);
      const quotaLine = this.matchQuotaPattern(tail, cfg);

      if (!oscReady && (lastBlockedMsg || blockedPat || quotaLine)) {
        // NEVER type into an auth/trust/permission modal or quota-halted screen!
        // Keep the Rex block alive so the human/agent can inspect; caller queues initialPrompt.
        const reason = lastBlockedMsg || quotaLine || `Screen matched blocked prompt (${blockedPat})`;
        const kind: BlockedKind = quotaLine
          ? "quota"
          : this.classifyBlockedKind(lastBlockedKind, reason, cfg);
        return {
          rex_session_id: sessionId,
          rex_block_id: blockId,
          state: "blocked",
          blocked_kind: kind,
          blocked_reason: reason,
        };
      }

      if (!oscReady && !sawOsc) {
        // Harness emitted no OSC 7501 record within timeout, yet process is alive and unblocked -> proceed as unknown
        if (this.submitDelayMs > 0) await Bun.sleep(this.submitDelayMs);
        const sRes = await this.sendLine(sessionId, blockId, initialPrompt, {
          submitKey: cfg.submit_key || "enter",
          verifyOscSubmit: false,
        });
        if (sRes.exec.status !== 0) {
          throw new Error(`rex send failed: ${sRes.exec.stderr.trim()}`);
        }
        this.lastSentAt.set(session.id, Date.now());
        return { rex_session_id: sessionId, rex_block_id: blockId, state: "unknown" };
      }

      // Ready (OSC 7501 idle/done) -> send initial prompt cleanly
      if (this.submitDelayMs > 0) await Bun.sleep(this.submitDelayMs);
      const preEpoch = this.blockStatusEpoch.get(blockId) ?? 0;
      const sRes = await this.sendLine(sessionId, blockId, initialPrompt, {
        submitKey: cfg.submit_key || "enter",
        verifyOscSubmit: true,
        preStatusEpoch: preEpoch,
        preStatusUpdatedAt: readyUpdatedAt,
        onBeforeSubmit: () => this.cb.onStateChange(session.id, "working", "rex_spawn"),
        onSubmitFailed: () =>
          this.cb.onStateChange(session.id, "idle", "rex_spawn_failed", {
            blockedKind: null,
            stateReason: "submit key failed",
          }),
      });
      if (sRes.exec.status !== 0) {
        throw new Error(`rex send failed: ${sRes.exec.stderr.trim() || sRes.exec.stdout.trim()}`);
      }
      this.lastSentAt.set(session.id, Date.now());

      // Respect fast (<500ms) OSC 7501 completion instead of overwriting back to working
      const liveAfter = this.store.getSession(session.id);
      if (liveAfter && (this.blockStatusEpoch.get(blockId) ?? 0) > preEpoch) {
        return { rex_session_id: sessionId, rex_block_id: blockId, state: liveAfter.state };
      }
      if (sRes.statusMoved && sRes.postStatus?.state && sRes.postStatus.state !== "working") {
        if (sRes.postStatus.state === "idle") {
          this.cb.onStateChange(session.id, "idle", "rex_osc7501", {
            blockedKind: null,
            stateReason: null,
          });
        }
        return { rex_session_id: sessionId, rex_block_id: blockId, state: sRes.postStatus.state };
      }
      return { rex_session_id: sessionId, rex_block_id: blockId, state: "working" };
    }

    // Non-OSC-7501 harness: wait fixed startup_delay_ms, check liveness & blocked_patterns, then send
    await Bun.sleep(cfg.startup_delay_ms ?? 1500);
    const proc = this.getBlockProcess(sessionId, blockId);
    if (proc.status === "exited" || proc.status === "not_found") {
      throw new Error(`Non-OSC harness exited during startup in Rex block ${blockId}`);
    }
    const tail = this.captureTail(sessionId, blockId, 25);
    const blockedPat = this.matchBlockedPattern(tail, cfg);
    if (blockedPat) {
      const reason = `Screen matched blocked prompt (${blockedPat})`;
      return {
        rex_session_id: sessionId,
        rex_block_id: blockId,
        state: "blocked",
        blocked_kind: this.classifyBlockedKind(null, reason, cfg),
        blocked_reason: reason,
      };
    }
    const sRes = await this.sendLine(sessionId, blockId, initialPrompt, {
      submitKey: cfg.submit_key || "enter",
      verifyOscSubmit: false,
    });
    if (sRes.exec.status !== 0) {
      throw new Error(`rex send failed: ${sRes.exec.stderr.trim()}`);
    }
    this.lastSentAt.set(session.id, Date.now());
    return { rex_session_id: sessionId, rex_block_id: blockId, state: "unknown" };
  }

  async deliver(session: SessionRecord, line: string): Promise<DeliverResult> {
    if (!this.available) {
      return { status: "deferred", reason: "Rex server unavailable" };
    }
    const cfg = this.harnesses.get(session.harness);

    // Check whether the Rex block is still alive — distinguish query error/timeout from actual exit!
    const hasIds = Boolean(session.rex_session_id && session.rex_block_id);
    const proc: RexBlockProcessInfo = hasIds
      ? this.getBlockProcess(session.rex_session_id!, session.rex_block_id!)
      : { status: "not_found", exists: false, alive: false, fgName: null, cwd: "" };

    if (hasIds && proc.status === "error") {
      // NEVER reopen/duplicate a running session on a transient Rex RPC timeout or query error!
      return {
        status: "deferred",
        reason: `Rex process query failed (${proc.error ?? "unknown error"}); deferring without reopen`,
      };
    }

    if (proc.status === "exited" || proc.status === "not_found") {
      if (session.mode === "managed" && cfg) {
        const peerCount = this.store.listPeersInSameCwd(
          session.id,
          session.harness,
          session.cwd,
        ).length;
        try {
          const reopened = await this.spawn(session, cfg, line, {
            mode: "resume",
            existingRexSessionId: session.rex_session_id,
            peerCountInSameCwd: peerCount,
          });
          this.store.updateSession(
            session.id,
            {
              rex_session_id: reopened.rex_session_id,
              rex_block_id: reopened.rex_block_id,
              state: reopened.state,
              blocked_kind: reopened.blocked_kind ?? null,
              state_reason: reopened.blocked_reason ?? null,
            },
            "rex_reopen",
          );
          if (reopened.state === "blocked") {
            const kind = reopened.blocked_kind ?? "permission";
            this.cb.onSessionBlocked(session.id, reopened.blocked_reason || "blocked on reopen", kind);
            return {
              status: "deferred",
              reason: `Reopened block is blocked (${reopened.blocked_reason})`,
            };
          }
          return { status: "delivered" };
        } catch (err) {
          const msg = String(err);
          const permanent = msg.includes("Refusing unsafe resume_last_cmd");
          return { status: "failed", reason: `Rex reopen failed: ${msg}`, permanent };
        }
      }
      return {
        status: "failed",
        reason: "Attached Rex block no longer exists or exited",
        permanent: true,
      };
    }

    const rsid = session.rex_session_id!;
    const rbid = session.rex_block_id!;
    this.watchSession(rsid);

    const st = this.getBlockProgramStatus(rsid, rbid);

    // 1. Guard: NEVER type into an OSC 7501 blocked modal (auth/trust/permission)!
    if (st.rawState === "blocked") {
      const kind = this.classifyBlockedKind(st.kind, st.msg, cfg);
      const reason = st.msg || st.kind || "waiting for approval";
      if (session.state !== "blocked" || session.blocked_kind !== kind) {
        this.cb.onStateChange(session.id, "blocked", "rex_osc7501", {
          blockedKind: kind,
          stateReason: reason,
        });
      }
      return {
        status: "deferred",
        reason: `Rex block is blocked (${reason})`,
      };
    }

    // 2. Guard: Non-destructive working deferral (default safe policy across all harnesses)
    const workingPolicy = cfg?.working_delivery ?? "defer";
    if (st.rawState === "working" && workingPolicy !== "send") {
      if (session.state !== "working") {
        this.cb.onStateChange(session.id, "working", "rex_osc7501");
      }
      return {
        status: "deferred",
        reason: "Session is actively working (deferred until idle/done)",
      };
    }

    // 3. Guard: Screen-based blocked modal detection (covers non-OSC-7501 & unflagged modals)
    //    and avoid spamming prompts into a session already known to be blocked by provider quota/error.
    const tail = this.captureTail(rsid, rbid, 25);
    const blockedPat = this.matchBlockedPattern(tail, cfg);
    if (blockedPat) {
      const reason = `Screen matched blocked prompt (${blockedPat})`;
      const kind = this.classifyBlockedKind(null, reason, cfg);
      if (session.state !== "blocked") {
        this.cb.onStateChange(session.id, "blocked", "rex_capture", {
          blockedKind: kind,
          stateReason: reason,
        });
        this.cb.onSessionBlocked(session.id, reason, kind);
      }
      return { status: "deferred", reason };
    }
    if (session.state === "blocked" && (session.blocked_kind === "quota" || session.blocked_kind === "error")) {
      return {
        status: "deferred",
        reason: `Session is blocked:${session.blocked_kind} (${session.state_reason || "stalled"})`,
      };
    }

    // 4. Guard: Avoid clobbering human's half-typed input on attached Rex panes
    if (session.mode === "attached" && this.isPromptInputNonEmpty(tail, cfg)) {
      return {
        status: "deferred",
        reason: "Attached Rex pane prompt appears non-empty (avoiding human input conflict)",
      };
    }

    // 5. Guard: Cooldown for non-OSC-7501 harnesses where state is unknown
    if (!st.rawState) {
      const cooldown = cfg?.send_cooldown_ms ?? 2500;
      const elapsed = Date.now() - (this.lastSentAt.get(session.id) ?? 0);
      if (elapsed < cooldown) {
        return { status: "deferred", reason: `Non-OSC harness cooldown (${cooldown - elapsed}ms left)` };
      }
    }

    const submitKey = cfg?.submit_key || "enter";
    const usesOsc = Boolean(st.rawState);
    const preEpoch = this.blockStatusEpoch.get(rbid) ?? 0;
    const prevState = session.state;
    const prevBlockedKind = session.blocked_kind;
    const prevStateReason = session.state_reason;
    const sRes = await this.sendLine(rsid, rbid, line, {
      submitKey,
      verifyOscSubmit: usesOsc,
      preStatusEpoch: preEpoch,
      preStatusUpdatedAt: st.updatedAt,
      onBeforeSubmit: usesOsc
        ? () => this.cb.onStateChange(session.id, "working", "rex_deliver")
        : undefined,
      onSubmitFailed: usesOsc
        ? () =>
            this.cb.onStateChange(session.id, prevState, "rex_deliver_failed", {
              blockedKind: prevBlockedKind,
              stateReason: prevStateReason,
            })
        : undefined,
    });
    if (sRes.exec.status !== 0) {
      return {
        status: "failed",
        reason: `rex send failed: ${sRes.exec.stderr.trim() || sRes.exec.stdout.trim() || sRes.exec.error || `exit ${sRes.exec.status}`}`,
      };
    }
    this.lastSentAt.set(session.id, Date.now());

    if (usesOsc) {
      // Do NOT blindly set "working" here — onBeforeSubmit set it prior to Enter, and a fast
      // turn may have already finished and transitioned back to idle during verifySubmitDelayMs.
      // If block call observed completion before the event stream flushed, reflect idle cleanly.
      const eventSawChange = (this.blockStatusEpoch.get(rbid) ?? 0) > preEpoch;
      if (
        !eventSawChange &&
        sRes.statusMoved &&
        sRes.postStatus?.state === "idle" &&
        this.store.getSession(session.id)?.state === "working"
      ) {
        this.cb.onStateChange(session.id, "idle", "rex_osc7501", {
          blockedKind: null,
          stateReason: null,
        });
      }
    } else {
      if (session.state !== "unknown") {
        this.cb.onStateChange(session.id, "unknown", "rex_deliver", {
          blockedKind: null,
          stateReason: null,
        });
      }
    }
    return { status: "delivered" };
  }

  async stopSession(session: SessionRecord): Promise<RexStopOutcome> {
    // NEVER close or interrupt a human's own attached/passive Rex pane!
    if (session.mode !== "managed") return { ok: true };
    if (!session.rex_session_id || !session.rex_block_id) {
      return { ok: true, alreadyGone: true };
    }
    if (!this.available) {
      return { ok: false, error: "Rex server is not available" };
    }

    // Snapshot any OSC 7577 resume command before tearing down the process
    const resumeCmd = this.getBlockResumeCommand(session.rex_session_id, session.rex_block_id);
    if (resumeCmd) {
      this.cb.onResumeCommand(session.id, resumeCmd);
    }

    const cfg = this.harnesses.get(session.harness);
    const keys = cfg?.interrupt_keys ?? ["escape", "ctrl+c"];
    for (const k of keys) {
      this.runner.execSync(
        ["send-key", "-s", session.rex_session_id, "-b", session.rex_block_id, k],
        { timeout: 3000 },
      );
    }
    await Bun.sleep(150);
    const closeRes = this.runner.execSync(
      ["block", "close", session.rex_block_id, "-s", session.rex_session_id],
      { timeout: 5000 },
    );
    if (closeRes.status === 0) {
      return { ok: true };
    }
    if (this.isNotFoundError(closeRes)) {
      return { ok: true, alreadyGone: true };
    }
    // Verify whether the block actually disappeared despite a non-zero exit code
    const proc = this.getBlockProcess(session.rex_session_id, session.rex_block_id);
    if (proc.status === "not_found" || proc.status === "exited") {
      return { ok: true, alreadyGone: true };
    }
    return {
      ok: false,
      error:
        closeRes.stderr.trim() ||
        closeRes.stdout.trim() ||
        closeRes.error ||
        `rex block close failed (exit ${closeRes.status})`,
    };
  }

  syncLiveBlocks(opts?: { importNew?: boolean; groupId?: string }): {
    synced: number;
    imported: string[];
  } {
    if (!this.available) return { synced: 0, imported: [] };
    const lsRes = this.runner.execSync(["ls", "--json"], { timeout: 5000 });
    if (lsRes.status !== 0 || !lsRes.stdout.trim()) return { synced: 0, imported: [] };
    let synced = 0;
    const imported: string[] = [];

    try {
      const parsed = JSON.parse(lsRes.stdout);
      const sessions = Array.isArray(parsed) ? parsed : (parsed.sessions ?? parsed.items ?? []);
      for (const s of sessions as Record<string, unknown>[]) {
        const rsid = String(s.session_id ?? s.id ?? "");
        if (!rsid) continue;
        const blRes = this.runner.execSync(["block", "ls", "-s", rsid, "--json"], { timeout: 5000 });
        if (blRes.status !== 0 || !blRes.stdout.trim()) continue;
        const blParsed = JSON.parse(blRes.stdout);
        const blocks = Array.isArray(blParsed) ? blParsed : (blParsed.blocks ?? blParsed.items ?? []);
        for (const b of blocks as Record<string, unknown>[]) {
          const bid = String(b.block_id ?? "");
          if (!bid) continue;
          const st = this.getBlockProgramStatus(rsid, bid);
          const proc = this.getBlockProcess(rsid, bid);
          if (proc.status === "error") continue;
          const resumeCmd = proc.alive ? this.getBlockResumeCommand(rsid, bid) : null;
          const existing = this.store.getSessionByRexBlock(bid);
          if (existing) {
            this.watchSession(rsid);
            const nextState: SessionState | null = !proc.alive
              ? "stopped"
              : st.state ?? (existing.state === "working" ? "unknown" : null);
            if (resumeCmd) {
              this.store.updateSession(existing.id, { resume_command: resumeCmd }, "rex_sync");
            }
            if (nextState && existing.state !== "retired") {
              // Preserve diagnosed quota/error block & reason until there is positive evidence of recovery
              // (e.g. session actively working again, different block modal, or process exit).
              const preserveStall =
                proc.alive &&
                existing.state === "blocked" &&
                (existing.blocked_kind === "quota" || existing.blocked_kind === "error") &&
                nextState === "idle";
              if (!preserveStall) {
                const cfg = this.harnesses.get(existing.harness);
                if (nextState === "blocked") {
                  const kind = this.classifyBlockedKind(st.kind, st.msg, cfg);
                  const reason = st.msg || st.kind || existing.state_reason || "blocked";
                  if (
                    existing.state !== "blocked" ||
                    existing.blocked_kind !== kind ||
                    existing.state_reason !== reason
                  ) {
                    this.store.updateSession(
                      existing.id,
                      { state: "blocked", blocked_kind: kind, state_reason: reason },
                      "rex_sync",
                    );
                  }
                } else if (existing.state !== nextState) {
                  this.store.updateSession(
                    existing.id,
                    {
                      state: nextState,
                      ...(!proc.alive ? { state_reason: existing.state_reason || "exited" } : {}),
                    },
                    "rex_sync",
                  );
                }
              }
            }
            synced++;
            continue;
          }
          if (!opts?.importNew || !proc.alive) continue;
          const matched = this.harnesses.matchByAppName(st.app, proc.fgName);
          if (!matched) continue;

          const shortBid = bid.replace(/^block:/, "").slice(-6);
          const handle = `${matched.name}-rex-${shortBid}`;
          const initialBlockedKind =
            st.state === "blocked" ? this.classifyBlockedKind(st.kind, st.msg, matched) : null;
          this.store.registerSession({
            id: handle,
            group_id: opts.groupId || "default",
            harness: matched.name,
            provider: matched.provider ?? null,
            mode: "attached",
            transport: "rex",
            resume_command: resumeCmd,
            rex_session_id: rsid,
            rex_block_id: bid,
            cwd: proc.cwd,
            description: st.msg || `${matched.name} in Rex`,
            state: st.state || (matched.osc7501 === false ? "unknown" : "idle"),
            blocked_kind: initialBlockedKind,
            state_reason: st.state === "blocked" ? st.msg || st.kind || "blocked" : null,
            trust_tier: "standard",
            created_by: "rex",
          });
          this.watchSession(rsid);
          imported.push(handle);
          synced++;
        }
      }
    } catch {}
    return { synced, imported };
  }
}

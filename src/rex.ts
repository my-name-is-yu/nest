import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { dirname } from "node:path";
import type { HarnessRegistry } from "./harnesses.ts";
import type { NestStore } from "./store.ts";
import type { DeliverResult, HarnessConfig, SessionRecord, SessionState } from "./types.ts";

export interface RexExecResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface RexRunner {
  execSync(args: string[], opts?: { timeout?: number; input?: string }): RexExecResult;
  spawnEvents(args: string[]): ChildProcess;
}

export interface RexCallbacks {
  onStateChange(sessionId: string, state: SessionState, source: string): void;
  onTurnComplete(sessionId: string): void;
  onNativeId(sessionId: string, nativeId: string): void;
  onSessionBlocked(sessionId: string, reason: string): void;
  onExternalEvent(eventType: string, filterKey: string, payload: Record<string, unknown>): void;
  onActivityReady(): void;
}

export interface RexSpawnOutcome {
  rex_session_id: string;
  rex_block_id: string;
  state: SessionState;
  blocked_reason?: string;
}

const defaultRunner: RexRunner = {
  execSync(args, opts) {
    const res = spawnSync("rex", args, {
      encoding: "utf8",
      timeout: opts?.timeout ?? 10000,
      input: opts?.input,
    });
    return {
      status: res.status ?? 1,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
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

    if (eventKind === "program_resume_changed") {
      // Future-proof OSC 7577 capture: automatically persist native resume ID when emitted
      const rec =
        (eventData.record as Record<string, unknown> | undefined) ??
        (Array.isArray(eventData.records)
          ? (eventData.records[0] as Record<string, unknown> | undefined)
          : undefined);
      const session = this.store.getSessionByRexBlock(blockId);
      const resumeId = rec?.id ?? rec?.session_id ?? rec?.conversation_id;
      if (session && typeof resumeId === "string" && resumeId.trim()) {
        this.cb.onNativeId(session.id, resumeId.trim());
      }
      return;
    }

    if (eventKind === "program_status_changed" || "record" in eventData || Array.isArray(eventData.records)) {
      const rec =
        (eventData.record as Record<string, unknown> | undefined) ??
        (Array.isArray(eventData.records)
          ? (eventData.records[0] as Record<string, unknown> | undefined)
          : undefined);
      const session = this.store.getSessionByRexBlock(blockId);
      if (session && session.state !== "retired" && rec) {
        const rawSt = String(rec.state ?? "");
        const mapped = this.mapOscState(rawSt);
        if (mapped) {
          const prev = session.state;
          if (prev === "working" && mapped === "idle") {
            this.cb.onTurnComplete(session.id);
          }
          this.cb.onStateChange(session.id, mapped, "rex_osc7501");
          if (mapped === "blocked" && prev !== "blocked") {
            this.cb.onSessionBlocked(session.id, String(rec.msg ?? rec.kind ?? "blocked"));
          }
          if (mapped === "idle") {
            this.cb.onActivityReady();
          }
        }
      }
      return;
    }

    if (eventKind.includes("child_exited") || eventKind.includes("exited") || "exit_code" in eventData) {
      const session = this.store.getSessionByRexBlock(blockId);
      if (session && session.state !== "retired") {
        this.cb.onStateChange(session.id, "stopped", "rex_exit");
        this.cb.onActivityReady();
      }
      this.cb.onExternalEvent("rex_block_exit", blockId, {
        rex_block_id: blockId,
        exit_code: eventData.exit_code ?? null,
      });
    }
  }

  private mapOscState(st: string): SessionState | null {
    if (st === "working") return "working";
    if (st === "blocked") return "blocked";
    if (st === "idle" || st === "done" || st === "failed") return "idle";
    return null;
  }

  getBlockProgramStatus(
    rexSessionId: string,
    rexBlockId: string,
  ): { exists: boolean; state: SessionState | null; rawState: string | null; app: string | null; msg: string | null } {
    const r = this.runner.execSync(
      ["block", "call", "-s", rexSessionId, "-b", rexBlockId, "program_status", "{}"],
      { timeout: 5000 },
    );
    if (r.status !== 0 || !r.stdout.trim()) {
      return { exists: false, state: null, rawState: null, app: null, msg: null };
    }
    try {
      const d = JSON.parse(r.stdout) as { records?: Record<string, unknown>[] };
      const rec = d.records?.[0];
      if (!rec) return { exists: true, state: null, rawState: null, app: null, msg: null };
      const rawState = String(rec.state ?? "");
      return {
        exists: true,
        state: this.mapOscState(rawState),
        rawState,
        app: rec.app ? String(rec.app) : null,
        msg: rec.msg ? String(rec.msg) : null,
      };
    } catch {
      return { exists: true, state: null, rawState: null, app: null, msg: null };
    }
  }

  getBlockProcess(
    rexSessionId: string,
    rexBlockId: string,
  ): { exists: boolean; alive: boolean; fgName: string | null; cwd: string } {
    const r = this.runner.execSync(
      ["block", "call", "-s", rexSessionId, "-b", rexBlockId, "process", "{}"],
      { timeout: 5000 },
    );
    if (r.status !== 0 || !r.stdout.trim()) {
      return { exists: false, alive: false, fgName: null, cwd: "" };
    }
    try {
      const d = JSON.parse(r.stdout) as {
        last_exit?: unknown;
        foreground?: { name?: string; cwd?: string };
      };
      return {
        exists: true,
        alive: d.last_exit === null || d.last_exit === undefined,
        fgName: d.foreground?.name ? String(d.foreground.name) : null,
        cwd: d.foreground?.cwd ? String(d.foreground.cwd) : "",
      };
    } catch {
      return { exists: true, alive: true, fgName: null, cwd: "" };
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
    submitKey = "enter",
    verifyOscSubmit = false,
  ): Promise<RexExecResult> {
    const singleLine = text.replace(/[\r\n]+/g, " ").trim();
    // Pipe via stdin so prompts with leading dashes or long text never collide with CLI flags
    const sRes = this.runner.execSync(["send", "-s", rexSessionId, "-b", rexBlockId], {
      timeout: 5000,
      input: singleLine,
    });
    if (sRes.status !== 0) return sRes;
    if (this.submitDelayMs > 0) {
      // Long pastes can keep TUI paste-burst detectors (e.g. Ratatui in Codex) active for ~300ms;
      // wait long enough that submitKey is treated as Submit rather than an embedded newline.
      const waitMs = singleLine.length > 80 ? Math.max(this.submitDelayMs, 450) : this.submitDelayMs;
      await Bun.sleep(waitMs);
    }
    const keyRes = this.runner.execSync(
      ["send-key", "-s", rexSessionId, "-b", rexBlockId, submitKey],
      { timeout: 5000 },
    );
    if (keyRes.status !== 0) return keyRes;

    // For OSC 7501 harnesses, verify submission started; if paste-burst swallowed Enter as a newline,
    // send one clean retry Enter while still idle/done.
    if (verifyOscSubmit && this.submitDelayMs > 0) {
      await Bun.sleep(500);
      const st = this.getBlockProgramStatus(rexSessionId, rexBlockId);
      if (st.rawState === "idle" || st.rawState === "done") {
        this.runner.execSync(
          ["send-key", "-s", rexSessionId, "-b", rexBlockId, submitKey],
          { timeout: 5000 },
        );
      }
    }
    return keyRes;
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
    opts?: { rexSessionLabel?: string; existingRexSessionId?: string | null; mode?: "start" | "resume" },
  ): Promise<RexSpawnOutcome> {
    if (!this.available) throw new Error("Rex server is not available");
    const cwd = session.cwd || process.cwd();
    const label = opts?.rexSessionLabel || `nest-${session.group_id}`;
    const argv = this.harnesses.buildCommand(cfg, session, opts?.mode ?? "start");
    const cmd = [...this.buildLaunchEnv(session, cfg), ...argv];

    const { sessionId, blockId } = this.openBlockInSession(
      label,
      cwd,
      cmd,
      session.id,
      opts?.existingRexSessionId,
    );
    this.watchSession(sessionId);
    this.runner.execSync(["block", "rename", blockId, session.id, "-s", sessionId], {
      timeout: 3000,
    });

    const usesOsc = cfg.osc7501 !== false;
    if (usesOsc) {
      const deadline = Date.now() + (cfg.startup_timeout_ms ?? 15000);
      let oscReady = false;
      let lastBlockedMsg: string | null = null;
      let sawOsc = false;

      while (Date.now() < deadline) {
        const proc = this.getBlockProcess(sessionId, blockId);
        if (!proc.exists || !proc.alive) {
          throw new Error(`Process exited during startup in Rex block ${blockId}`);
        }
        const st = this.getBlockProgramStatus(sessionId, blockId);
        if (st.rawState) {
          sawOsc = true;
          if (st.rawState === "idle" || st.rawState === "done") {
            oscReady = true;
            break;
          }
          if (st.rawState === "blocked") {
            lastBlockedMsg = st.msg || "waiting for human approval/trust";
          }
        }
        await Bun.sleep(250);
      }

      const tail = this.captureTail(sessionId, blockId, 25);
      const blockedPat = this.matchBlockedPattern(tail, cfg);

      if (!oscReady && (lastBlockedMsg || blockedPat)) {
        // NEVER type into an auth/trust/permission modal!
        // Keep the Rex block alive so the human can approve in Rex; caller queues initialPrompt.
        return {
          rex_session_id: sessionId,
          rex_block_id: blockId,
          state: "blocked",
          blocked_reason: lastBlockedMsg || `Screen matched blocked prompt (${blockedPat})`,
        };
      }

      if (!oscReady && !sawOsc) {
        // Harness emitted no OSC 7501 record within timeout, yet process is alive and unblocked -> proceed as unknown
        if (this.submitDelayMs > 0) await Bun.sleep(this.submitDelayMs);
        const sRes = await this.sendLine(sessionId, blockId, initialPrompt, cfg.submit_key || "enter");
        if (sRes.status !== 0) {
          throw new Error(`rex send failed: ${sRes.stderr.trim()}`);
        }
        this.lastSentAt.set(session.id, Date.now());
        return { rex_session_id: sessionId, rex_block_id: blockId, state: "unknown" };
      }

      // Ready (OSC 7501 idle/done) -> send initial prompt cleanly
      if (this.submitDelayMs > 0) await Bun.sleep(this.submitDelayMs);
      const sRes = await this.sendLine(sessionId, blockId, initialPrompt, cfg.submit_key || "enter", true);
      if (sRes.status !== 0) {
        throw new Error(`rex send failed: ${sRes.stderr.trim()}`);
      }
      this.lastSentAt.set(session.id, Date.now());
      return { rex_session_id: sessionId, rex_block_id: blockId, state: "working" };
    }

    // Non-OSC-7501 harness: wait fixed startup_delay_ms, check liveness & blocked_patterns, then send
    await Bun.sleep(cfg.startup_delay_ms ?? 1500);
    const proc = this.getBlockProcess(sessionId, blockId);
    if (!proc.exists || !proc.alive) {
      throw new Error(`Non-OSC harness exited during startup in Rex block ${blockId}`);
    }
    const tail = this.captureTail(sessionId, blockId, 25);
    const blockedPat = this.matchBlockedPattern(tail, cfg);
    if (blockedPat) {
      return {
        rex_session_id: sessionId,
        rex_block_id: blockId,
        state: "blocked",
        blocked_reason: `Screen matched blocked prompt (${blockedPat})`,
      };
    }
    const sRes = await this.sendLine(sessionId, blockId, initialPrompt, cfg.submit_key || "enter");
    if (sRes.status !== 0) {
      throw new Error(`rex send failed: ${sRes.stderr.trim()}`);
    }
    this.lastSentAt.set(session.id, Date.now());
    return { rex_session_id: sessionId, rex_block_id: blockId, state: "unknown" };
  }

  async deliver(session: SessionRecord, line: string): Promise<DeliverResult> {
    if (!this.available) {
      return { status: "deferred", reason: "Rex server unavailable" };
    }
    const cfg = this.harnesses.get(session.harness);

    // Check whether the Rex block is still alive
    const hasIds = Boolean(session.rex_session_id && session.rex_block_id);
    const proc = hasIds
      ? this.getBlockProcess(session.rex_session_id!, session.rex_block_id!)
      : { exists: false, alive: false, fgName: null, cwd: "" };

    if (!proc.exists || !proc.alive) {
      if (session.mode === "managed" && cfg) {
        try {
          const reopened = await this.spawn(session, cfg, line, {
            mode: "resume",
            existingRexSessionId: session.rex_session_id,
          });
          this.store.updateSession(
            session.id,
            {
              rex_session_id: reopened.rex_session_id,
              rex_block_id: reopened.rex_block_id,
              state: reopened.state,
            },
            "rex_reopen",
          );
          if (reopened.state === "blocked") {
            this.cb.onSessionBlocked(session.id, reopened.blocked_reason || "blocked on reopen");
            return {
              status: "deferred",
              reason: `Reopened block is blocked (${reopened.blocked_reason})`,
            };
          }
          if (cfg.osc7501 === false) this.cb.onTurnComplete(session.id);
          return { status: "delivered" };
        } catch (err) {
          return { status: "failed", reason: `Rex reopen failed: ${String(err)}` };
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
      if (session.state !== "blocked") {
        this.cb.onStateChange(session.id, "blocked", "rex_osc7501");
      }
      return {
        status: "deferred",
        reason: `Rex block is blocked (${st.msg ?? "waiting for approval"})`,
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
    const tail = this.captureTail(rsid, rbid, 25);
    const blockedPat = this.matchBlockedPattern(tail, cfg);
    if (blockedPat) {
      if (session.state !== "blocked") {
        this.cb.onStateChange(session.id, "blocked", "rex_capture");
        this.cb.onSessionBlocked(session.id, `Screen matched blocked prompt (${blockedPat})`);
      }
      return { status: "deferred", reason: `Screen matched blocked prompt (${blockedPat})` };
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
    const sRes = await this.sendLine(rsid, rbid, line, submitKey, Boolean(st.rawState));
    if (sRes.status !== 0) {
      return { status: "failed", reason: `rex send failed: ${sRes.stderr.trim() || sRes.stdout.trim()}` };
    }
    this.lastSentAt.set(session.id, Date.now());
    if (st.rawState) {
      this.cb.onStateChange(session.id, "working", "rex_deliver");
    } else {
      this.cb.onTurnComplete(session.id);
      if (session.state !== "unknown") {
        this.cb.onStateChange(session.id, "unknown", "rex_deliver");
      }
    }
    return { status: "delivered" };
  }

  async stopSession(session: SessionRecord): Promise<void> {
    if (!this.available || !session.rex_session_id || !session.rex_block_id) return;
    // NEVER close or interrupt a human's own attached Rex pane!
    if (session.mode !== "managed") return;

    const cfg = this.harnesses.get(session.harness);
    const keys = cfg?.interrupt_keys ?? ["escape", "ctrl+c"];
    for (const k of keys) {
      this.runner.execSync(
        ["send-key", "-s", session.rex_session_id, "-b", session.rex_block_id, k],
        { timeout: 3000 },
      );
    }
    await Bun.sleep(150);
    this.runner.execSync(
      ["block", "close", session.rex_block_id, "-s", session.rex_session_id],
      { timeout: 5000 },
    );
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
          const existing = this.store.getSessionByRexBlock(bid);
          if (existing) {
            this.watchSession(rsid);
            const nextState: SessionState | null = !proc.alive
              ? "stopped"
              : st.state ?? (existing.state === "working" ? "unknown" : null);
            if (nextState && existing.state !== "retired" && existing.state !== nextState) {
              this.store.updateSession(existing.id, { state: nextState }, "rex_sync");
            }
            synced++;
            continue;
          }
          if (!opts?.importNew || !proc.alive) continue;
          const matched = this.harnesses.matchByAppName(st.app, proc.fgName);
          if (!matched) continue;

          const shortBid = bid.replace(/^block:/, "").slice(-6);
          const handle = `${matched.name}-rex-${shortBid}`;
          this.store.registerSession({
            id: handle,
            group_id: opts.groupId || "default",
            harness: matched.name,
            mode: "attached",
            transport: "rex",
            rex_session_id: rsid,
            rex_block_id: bid,
            cwd: proc.cwd,
            description: st.msg || `${matched.name} in Rex`,
            state: st.state || (matched.osc7501 === false ? "unknown" : "idle"),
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

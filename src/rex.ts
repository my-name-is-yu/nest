import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { EnvironmentRegistry } from "./environments.ts";
import { CODEX_THREAD_ID, ResumeUnavailableError, type HarnessRegistry } from "./harnesses.ts";
import type { HostRegistry } from "./hosts.ts";
import type { NestStore } from "./store.ts";
import type {
  BlockedKind,
  DeliverResult,
  EnvironmentConfig,
  HarnessConfig,
  HostConfig,
  HostReport,
  SessionRecord,
  SessionState,
  StopOutcomeKind,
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
  execAsync?(args: string[], opts?: { timeout?: number; input?: string }): Promise<RexExecResult>;
  spawnEvents(args: string[]): ChildProcess;
}

export interface RexCallbacks {
  onStateChange(
    sessionId: string,
    state: SessionState,
    source: string,
    meta?: {
      blockedKind?: BlockedKind | null;
      stateReason?: string | null;
      stopOutcome?: StopOutcomeKind | null;
    },
  ): void;
  onNativeId(sessionId: string, nativeId: string): void;
  onResumeCommand(sessionId: string, command: string[]): void;
  onSessionBlocked(sessionId: string, reason: string, kind: BlockedKind): void;
  onBlockExit(payload: Record<string, unknown>): void;
  onActivityReady(): void;
}

export class UncertainSubmitError extends Error {}

export interface RexSpawnOutcome {
  /** Submission is independent of the state reported by the first turn. */
  submitted: boolean;
  native_id?: string;
  rex_session_id: string;
  rex_block_id: string;
  state: SessionState;
  blocked_kind?: BlockedKind | null;
  blocked_reason?: string;
}

export interface RexStopOutcome {
  ok: boolean;
  outcome: StopOutcomeKind;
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
  execAsync(args, opts) {
    return new Promise<RexExecResult>((resolve) => {
      const timeoutMs = opts?.timeout ?? 10000;
      let settled = false;
      let timedOut = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];

      const child = spawn("rex", args, { stdio: ["pipe", "pipe", "pipe"] });
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGTERM");
        } catch {}
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {}
        }, 500);
      }, timeoutMs);

      const finish = (status: number, error?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        resolve({
          status,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
          ...(timedOut ? { timedOut: true } : {}),
          ...(error ? { error } : {}),
        });
      };

      child.stdout?.on("data", (c: Buffer) => outChunks.push(Buffer.from(c)));
      child.stderr?.on("data", (c: Buffer) => errChunks.push(Buffer.from(c)));
      child.on("error", (err) => finish(1, err.message));
      child.on("close", (code) => finish(timedOut ? 1 : (code ?? 1)));

      if (child.stdin) {
        child.stdin.on("error", () => {});
        if (opts?.input !== undefined) {
          child.stdin.end(opts.input, "utf8");
        } else {
          child.stdin.end();
        }
      }
    });
  },
  spawnEvents(args) {
    return spawn("rex", args, { stdio: ["ignore", "pipe", "pipe"] });
  },
};

/**
 * Unified multi-host Rex session runtime.
 * Manages spawning, state monitoring (OSC 7501 + OSC 7577 + child_exited),
 * non-destructive delivery, approval/input-conflict guards, host disconnect/reconcile,
 * resume, and stop uniformly across local and remote (`rex -S <host>`) Rex servers.
 */

/**
 * Extract the exact persistent Codex thread UUID written to `$CODEX_HOME/history.jsonl`
 * for a given Nest session prompt. Scans bottom-up and verifies timestamp + exact session identity.
 */
export function parseCodexHistoryForNativeId(
  jsonlText: string,
  sessionId: string,
  expectedPrompt: string,
  sinceEpochSec: number,
): string | null {
  const lines = jsonlText.split(/\r?\n/);
  const normPrompt = expectedPrompt.trim();
  const idPrefix = `[nest session] id=${sessionId} `;
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]?.trim();
    if (!raw || !raw.startsWith("{")) continue;
    try {
      const entry = JSON.parse(raw) as Record<string, unknown>;
      const sid = typeof entry.session_id === "string" ? entry.session_id.trim() : "";
      if (!CODEX_THREAD_ID.test(sid)) continue;
      const ts = typeof entry.ts === "number" ? entry.ts : null;
      if (ts !== null && ts < sinceEpochSec - 5) continue;
      const text = typeof entry.text === "string" ? entry.text.trim() : "";
      if (!text) continue;
      if (text === normPrompt || text.startsWith(idPrefix)) {
        return sid;
      }
    } catch {}
  }
  return null;
}

function readTailUtf8(filePath: string, maxBytes = 131072): string | null {
  if (!existsSync(filePath)) return null;
  try {
    const st = statSync(filePath);
    const size = st.size;
    if (size <= 0) return "";
    const toRead = Math.min(size, maxBytes);
    const buf = Buffer.alloc(toRead);
    const fd = openSync(filePath, "r");
    try {
      readSync(fd, buf, 0, toRead, size - toRead);
    } finally {
      closeSync(fd);
    }
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

export class RexRuntime {
  public cloudIdleDebounceMs = 8000;
  public cloudPostIdleSettleMs = 3000;
  private available = false;
  private globalEventsProcs = new Map<string, ChildProcess>();
  private sessionWatchers = new Map<string, ChildProcess>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastSentAt = new Map<string, number>();
  private lastDeliverSubmitAt = new Map<string, number>();
  private lastNonLocalIdleAt = new Map<string, number>();
  private postIdleSettleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private idleDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingCloudConfirm = new Map<
    string,
    {
      sessionId: string;
      groupId: string;
      ids: number[];
      preEpoch: number;
      preUpdatedAt: string | null;
    }
  >();
  private unconfirmedWakeBlocks = new Set<string>();
  private blockStatusEpoch = new Map<string, number>();
  private pendingCloudHistory = new Map<
    string,
    { hostName: string; prompt: string; sinceSec: number }
  >();
  private cloudCaptureTimers = new Set<ReturnType<typeof setTimeout>>();
  private stopped = false;

  constructor(
    private store: NestStore,
    private harnesses: HarnessRegistry,
    private hosts: HostRegistry,
    private environments: EnvironmentRegistry,
    private cb: RexCallbacks,
    private nestUrl: string,
    private nestBin: string,
    private nestHome: string,
    private enabled = true,
    private runner: RexRunner = defaultRunner,
    private submitDelayMs = 120,
    private verifySubmitDelayMs = 500,
    private publicNestUrl?: string | null,
    private readSessionToken?: (sessionId: string) => string | null,
    private codexHistoryPath?: string,
  ) {}

  isAvailable(): boolean {
    return this.available;
  }

  /**
   * Strict host resolution: ONLY explicit "local" resolves to the local Rex server.
   * Any unregistered remote host name returns null and NEVER falls back to local.
   */
  resolveHostStrict(hostName?: string | null): HostConfig | null {
    const key = (hostName || "local").trim().toLowerCase() || "local";
    if (key === "local") {
      return this.hosts.get("local") ?? { name: "local", endpoint: null };
    }
    const cfg = this.hosts.get(key);
    if (!cfg || !cfg.endpoint) return null;
    return cfg;
  }

  hostArgs(hostName: string, args: string[]): string[] | null {
    const cfg = this.resolveHostStrict(hostName);
    if (!cfg) return null;
    if (cfg.endpoint) {
      return ["-S", cfg.endpoint, ...args];
    }
    return args;
  }

  private execHost(
    hostName: string,
    args: string[],
    opts?: { timeout?: number; input?: string },
  ): RexExecResult {
    const resolved = this.hostArgs(hostName, args);
    if (!resolved) {
      return {
        status: 1,
        stdout: "",
        stderr: `Host "${hostName}" is not registered (refusing fallback to local)`,
        error: "unregistered_host",
      };
    }
    return this.runner.execSync(resolved, opts);
  }

  private async execHostAsync(
    hostName: string,
    args: string[],
    opts?: { timeout?: number; input?: string },
  ): Promise<RexExecResult> {
    const resolved = this.hostArgs(hostName, args);
    if (!resolved) {
      return {
        status: 1,
        stdout: "",
        stderr: `Host "${hostName}" is not registered (refusing fallback to local)`,
        error: "unregistered_host",
      };
    }
    if (this.runner.execAsync) {
      return await this.runner.execAsync(resolved, opts);
    }
    return this.runner.execSync(resolved, opts);
  }

  private watcherKey(hostName: string, rexSessionId: string): string {
    return `${hostName.trim().toLowerCase() || "local"}::${rexSessionId}`;
  }

  private isTransportError(r: RexExecResult): boolean {
    if (r.timedOut) return true;
    const msg = `${r.stderr}\n${r.error ?? ""}\n${r.stdout}`.toLowerCase();
    return (
      msg.includes("connection refused") ||
      msg.includes("connection reset") ||
      msg.includes("context deadline exceeded") ||
      msg.includes("timed out") ||
      msg.includes("etimedout") ||
      msg.includes("unreachable") ||
      msg.includes("broken pipe") ||
      msg.includes("no route to host") ||
      msg.includes("dial ") ||
      msg.includes("eof")
    );
  }

  start(): boolean {
    if (!this.enabled) {
      this.available = false;
      return false;
    }
    const localWho = this.probeHost("local");
    this.available = localWho.online;

    if (this.available) {
      this.discoverRexHosts();
    }
    this.stopped = false;

    for (const h of this.hosts.list()) {
      const probe = h.name === "local" ? localWho : this.probeHost(h.name);
      if (probe.online) {
        this.available = true;
        this.startGlobalEventStream(h.name);
      } else if (h.endpoint !== null) {
        this.scheduleHostReconnect(h.name, 5000);
      }
    }

    for (const s of this.store.listSessions()) {
      if (!s.rex_session_id || s.state === "stopped") continue;
      this.watchSession(s.rex_session_id, s.host || "local");
      if (s.host === "local" && localWho.online) this.refreshLocalBlock(s);
    }
    return this.available;
  }

  private refreshLocalBlock(s: SessionRecord): void {
    if (!s.rex_session_id || !s.rex_block_id || s.state === "stopped") return;
    const proc = this.getBlockProcess(s.rex_session_id, s.rex_block_id);
    if (proc.status === "not_found" || proc.status === "exited") return this.recordExit(s);
    if (!proc.alive || !this.harnesses.isCodex(s.harness)) return;
    const st = this.getBlockProgramStatus(s.rex_session_id, s.rex_block_id);
    if (!st.state) return;
    if (s.state === "blocked" && st.state === "idle" &&
        (s.blocked_kind === "quota" || s.blocked_kind === "error")) return;
    if (st.state === "idle") {
      const quota = this.terminalQuota(s, st.rawState, st.msg, st.kind);
      if (quota) {
        this.cb.onStateChange(s.id, "blocked", "rex_sync", { blockedKind: "quota", stateReason: quota });
        this.cb.onSessionBlocked(s.id, quota, "quota");
        return;
      }
    }
    this.cb.onStateChange(s.id, st.state, "rex_sync", st.state === "blocked" ? {
      blockedKind: this.classifyBlockedKind(st.kind, st.msg, this.harnesses.get(s.harness)),
      stateReason: st.msg,
    } : undefined);
  }

  private clearIdleDebounce(blockId: string): void {
    const existing = this.idleDebounceTimers.get(blockId);
    if (existing) {
      clearTimeout(existing);
      this.idleDebounceTimers.delete(blockId);
    }
  }

  private clearPostIdleSettle(blockId: string): void {
    const existing = this.postIdleSettleTimers.get(blockId);
    if (existing) {
      clearTimeout(existing);
      this.postIdleSettleTimers.delete(blockId);
    }
  }

  private schedulePostIdleSettle(blockId: string, delayMs: number): void {
    if (this.stopped || this.postIdleSettleTimers.has(blockId)) return;
    const timer = setTimeout(() => {
      this.postIdleSettleTimers.delete(blockId);
      if (!this.stopped) this.cb.onActivityReady();
    }, Math.max(10, delayMs));
    this.postIdleSettleTimers.set(blockId, timer);
  }

  private confirmPendingCloudDelivery(blockId: string): void {
    const pending = this.pendingCloudConfirm.get(blockId);
    if (!pending) return;
    this.pendingCloudConfirm.delete(blockId);
    this.store.completeDeliveries(pending.ids, pending.groupId);
  }

  private releasePendingCloudDeliveryOnStop(blockId: string | null | undefined, reason: string): void {
    if (!blockId) return;
    const pending = this.pendingCloudConfirm.get(blockId);
    if (!pending) return;
    this.pendingCloudConfirm.delete(blockId);
    const grp = this.store.getGroup(pending.groupId);
    if (grp?.stopped) {
      this.store.cancelDeliveries(pending.ids, reason);
    } else {
      this.store.requeueOrFailDeliveries(pending.ids, reason, false);
    }
  }

  private isNonLocalSession(session: SessionRecord): boolean {
    const envCfg = this.environments.resolve(session.environment);
    return Boolean(envCfg && envCfg.kind !== "local");
  }

  private scheduleCloudIdleRecheck(
    sessionId: string,
    rexSessionId: string,
    blockId: string,
    hostName: string,
    delayMs: number,
  ): void {
    this.clearIdleDebounce(blockId);
    const timer = setTimeout(() => {
      this.idleDebounceTimers.delete(blockId);
      if (this.stopped) return;
      void (async () => {
        const cur = this.store.getSession(sessionId);
        if (!cur || cur.rex_block_id !== blockId || cur.state !== "working") return;
        const proc = await this.getBlockProcessAsync(rexSessionId, blockId, hostName);
        if (this.stopped) return;
        if (proc.status === "exited" || proc.status === "not_found") {
          this.recordExit(cur);
          return;
        }
        const st = await this.getBlockProgramStatusAsync(rexSessionId, blockId, hostName);
        if (this.stopped) return;
        if (st.state === "working") {
          this.confirmPendingCloudDelivery(blockId);
          return;
        }
        if (st.state === "idle") {
          const pending = this.pendingCloudConfirm.get(blockId);
          if (pending) {
            const curEpoch = this.blockStatusEpoch.get(blockId) ?? 0;
            const turnAccepted =
              st.rawState === "error" ||
              st.rawState === "failed" ||
              (pending.preUpdatedAt !== null
                ? st.updatedAt !== null && st.updatedAt !== pending.preUpdatedAt
                : curEpoch > pending.preEpoch);
            if (!turnAccepted) {
              this.pendingCloudConfirm.delete(blockId);
              await this.execHostAsync(
                hostName,
                ["send-key", "-s", rexSessionId, "-b", blockId, "ctrl+u"],
                { timeout: 3000 },
              );
              this.store.requeueOrFailDeliveries(
                pending.ids,
                "Cloud TUI did not accept submit within debounce window; cleared prompt and requeued",
                false,
              );
              this.lastNonLocalIdleAt.delete(blockId);
              this.cb.onStateChange(cur.id, "idle", "rex_osc7501", {
                blockedKind: null,
                stateReason: null,
              });
              this.cb.onActivityReady();
              return;
            }
            this.confirmPendingCloudDelivery(blockId);
          }

          const quotaReason = this.terminalQuota(cur, st.rawState, st.msg, st.kind);
          if (quotaReason) {
            this.cb.onStateChange(cur.id, "blocked", "rex_osc7501", {
              blockedKind: "quota",
              stateReason: quotaReason,
            });
            this.cb.onSessionBlocked(cur.id, quotaReason, "quota");
          } else {
            const errReason =
              st.rawState === "error" || st.rawState === "failed" ? st.msg || st.rawState : null;
            if (this.isNonLocalSession(cur)) {
              this.lastNonLocalIdleAt.set(blockId, Date.now());
            }
            this.cb.onStateChange(cur.id, "idle", "rex_osc7501", {
              blockedKind: null,
              stateReason: errReason,
            });
          }
          if (this.pendingCloudHistory.has(cur.id)) {
            void this.tryCaptureCodexCloudNativeId(cur.id);
          }
          this.cb.onActivityReady();
        } else if (st.state === "blocked") {
          this.confirmPendingCloudDelivery(blockId);
          const cfg = this.harnesses.get(cur.harness);
          const kind = this.classifyBlockedKind(st.kind, st.msg, cfg);
          const reason = st.msg || st.kind || "blocked";
          this.cb.onStateChange(cur.id, "blocked", "rex_osc7501", {
            blockedKind: kind,
            stateReason: reason,
          });
          this.cb.onSessionBlocked(cur.id, reason, kind);
          if (kind !== "permission" && kind !== "question" && kind !== "auth") {
            this.cb.onActivityReady();
          }
        }
      })();
    }, Math.max(10, delayMs));
    this.idleDebounceTimers.set(blockId, timer);
  }

  stop(): void {
    this.stopped = true;
    for (const [, t] of this.idleDebounceTimers) clearTimeout(t);
    this.idleDebounceTimers.clear();
    for (const [, t] of this.postIdleSettleTimers) clearTimeout(t);
    this.postIdleSettleTimers.clear();
    this.lastDeliverSubmitAt.clear();
    this.lastNonLocalIdleAt.clear();
    this.pendingCloudConfirm.clear();
    for (const t of this.cloudCaptureTimers) clearTimeout(t);
    this.cloudCaptureTimers.clear();
    this.pendingCloudHistory.clear();
    for (const [, timer] of this.reconnectTimers) clearTimeout(timer);
    this.reconnectTimers.clear();
    for (const [, proc] of this.globalEventsProcs) {
      try { proc.kill("SIGTERM"); } catch {}
    }
    this.globalEventsProcs.clear();
    for (const [, proc] of this.sessionWatchers) {
      try { proc.kill("SIGTERM"); } catch {}
    }
    this.sessionWatchers.clear();
  }

  private discoverRexHosts(): void {
    const r = this.runner.execSync(["hosts", "list", "--json"], { timeout: 4000 });
    if (r.status !== 0 || !r.stdout.trim()) return;
    try {
      const parsed = JSON.parse(r.stdout);
      const list = (Array.isArray(parsed) ? parsed : (parsed.hosts ?? parsed.items ?? [])) as Record<
        string,
        unknown
      >[];
      const entries: { label: string; endpoint?: string | null }[] = [];
      for (const item of list) {
        const label = String(item.label ?? item.name ?? "").trim();
        if (!label) continue;
        const endpoints = Array.isArray(item.endpoints) ? (item.endpoints as string[]) : [];
        entries.push({
          label,
          endpoint: typeof item.endpoint === "string" ? item.endpoint : (endpoints[0] ?? label),
        });
      }
      this.hosts.mergeRexHosts(entries);
    } catch {}
  }

  probeHost(hostName: string): { online: boolean; rexVersion: string | null; error?: string } {
    const key = hostName.trim().toLowerCase() || "local";
    if (!this.resolveHostStrict(key)) {
      const err = `Host "${key}" is not registered (refusing fallback to local)`;
      this.store.setHostState(key, false, err);
      return { online: false, rexVersion: null, error: err };
    }
    const r = this.execHost(key, ["whoami", "--json"], { timeout: 4000 });
    if (r.status === 0 && r.stdout.trim()) {
      let ver: string | null = null;
      try {
        const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
        if (parsed.rex_version) ver = String(parsed.rex_version);
      } catch {}
      const st = this.store.setHostState(key, true);
      if (st.changed && !this.stopped) {
        this.reconcileHost(key);
      }
      return { online: true, rexVersion: ver };
    }
    const err = r.timedOut
      ? "timed out"
      : r.stderr.trim() || r.error || r.stdout.trim() || `exit ${r.status}`;
    this.store.setHostState(key, false, err);
    return { online: false, rexVersion: null, error: err };
  }

  /** Reconcile Rex sessions & watchers when a host reconnects (e.g. after MacBook sleep). */
  reconcileHost(hostName: string): void {
    const key = hostName.trim().toLowerCase() || "local";
    this.syncLiveBlocks({ host: key, importNew: false });
    this.startGlobalEventStream(key);
    for (const s of this.store.listSessions({ host: key })) {
      if (s.rex_session_id && s.state !== "retired") {
        this.watchSession(s.rex_session_id, key);
      }
    }
    this.cb.onActivityReady();
  }

  private scheduleHostReconnect(hostName: string, delayMs = 5000): void {
    const key = hostName.trim().toLowerCase() || "local";
    if (this.stopped || this.reconnectTimers.has(key)) return;
    const t = setTimeout(() => {
      this.reconnectTimers.delete(key);
      if (this.stopped) return;
      const p = this.probeHost(key);
      if (!p.online) {
        this.scheduleHostReconnect(key, Math.min(delayMs * 2, 30000));
      } else {
        this.startGlobalEventStream(key);
      }
    }, delayMs);
    this.reconnectTimers.set(key, t);
  }

  private startGlobalEventStream(hostName = "local"): void {
    const key = hostName.trim().toLowerCase() || "local";
    if (this.stopped || !this.available) return;
    if (this.globalEventsProcs.has(key)) return;
    const evArgs = this.hostArgs(key, ["events", "--json"]);
    if (!evArgs) return;
    const proc = this.runner.spawnEvents(evArgs);
    this.globalEventsProcs.set(key, proc);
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
            if (sid) {
              this.unwatchSession(sid, key);
              for (const s of this.store.listSessions({ host: key })) {
                if (s.rex_session_id === sid) this.recordExit(s);
              }
            }
          }
        } catch {}
      }
    });
    proc.on("exit", () => {
      if (this.globalEventsProcs.get(key) === proc) {
        this.globalEventsProcs.delete(key);
      }
      if (!this.stopped && this.available) {
        if (key !== "local") {
          const p = this.probeHost(key);
          if (!p.online) {
            this.scheduleHostReconnect(key, 5000);
            return;
          }
        }
        this.scheduleHostReconnect(key, 3000);
      }
    });
  }

  watchSession(rexSessionId: string, hostName = "local"): void {
    const key = hostName.trim().toLowerCase() || "local";
    if (this.stopped || !this.available || !rexSessionId) return;
    const wk = this.watcherKey(key, rexSessionId);
    if (this.sessionWatchers.has(wk)) return;
    const evArgs = this.hostArgs(key, ["events", "-s", rexSessionId, "--json"]);
    if (!evArgs) return;
    const proc = this.runner.spawnEvents(evArgs);
    this.sessionWatchers.set(wk, proc);
    let lineBuf = "";
    proc.stdout?.on("data", (chunk: Buffer) => {
      lineBuf += chunk.toString("utf8");
      let nl: number;
      while ((nl = lineBuf.indexOf("\n")) !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (line) this.handleRexEventLine(line, key);
      }
    });
    proc.on("exit", () => {
      if (this.stopped || this.sessionWatchers.get(wk) !== proc) return;
      this.sessionWatchers.delete(wk);
      if (key === "local") {
        const timer = setTimeout(() => {
          this.reconnectTimers.delete(wk);
          if (this.stopped || this.sessionWatchers.has(wk)) return;
          for (const s of this.store.listSessions({ host: key })) {
            if (s.rex_session_id !== rexSessionId || s.state === "stopped") continue;
            this.refreshLocalBlock(s);
            if (this.store.getSession(s.id)?.state !== "stopped" && !s.stop_outcome) {
              this.watchSession(rexSessionId, key);
            }
          }
        }, 3000);
        this.reconnectTimers.set(wk, timer);
      } else {
        // Check whether the remote host went offline (e.g. MacBook sleep)
        const p = this.probeHost(key);
        if (!p.online) this.scheduleHostReconnect(key, 5000);
      }
    });
  }

  private unwatchSession(rexSessionId: string, hostName = "local"): void {
    const wk = this.watcherKey(hostName, rexSessionId);
    const proc = this.sessionWatchers.get(wk);
    if (proc) {
      this.sessionWatchers.delete(wk);
      try { proc.kill("SIGTERM"); } catch {}
    }
  }

  /** Public for unit testing Rex JSON event ingestion directly. */
  private resolveLocalCodexHistoryPath(): string {
    if (this.codexHistoryPath) return this.codexHistoryPath;
    if (process.env.CODEX_HOME) return join(process.env.CODEX_HOME, "history.jsonl");
    return join(homedir(), ".codex", "history.jsonl");
  }

  /**
   * Attempt to capture the persistent Codex Cloud thread UUID from `$CODEX_HOME/history.jsonl`
   * (locally or via zero-window Rex probe on a remote host).
   */
  async tryCaptureCodexCloudNativeId(sessionId: string): Promise<string | null> {
    const pending = this.pendingCloudHistory.get(sessionId);
    if (!pending) return null;
    const cur = this.store.getSession(sessionId);
    if (!cur || cur.native_id) {
      this.pendingCloudHistory.delete(sessionId);
      return cur?.native_id ?? null;
    }

    let tailText: string | null = null;
    const hostCfg = this.resolveHostStrict(pending.hostName);
    if (!hostCfg) return null;

    if (hostCfg.endpoint === null) {
      tailText = readTailUtf8(this.resolveLocalCodexHistoryPath());
    } else {
      const probe = await this.runEphemeralProbe(
        pending.hostName,
        `H="\${CODEX_HOME:-\$HOME/.codex}/history.jsonl"; [ -f "$H" ] && tail -n 80 "$H" || true`,
        6000,
      );
      if (probe.ok) tailText = probe.output;
    }

    if (!tailText) return null;
    const found = parseCodexHistoryForNativeId(tailText, sessionId, pending.prompt, pending.sinceSec);
    if (found) {
      this.pendingCloudHistory.delete(sessionId);
      this.cb.onNativeId(sessionId, found);
      return found;
    }
    return null;
  }

  private scheduleCodexCloudIdCapture(
    sessionId: string,
    hostName: string,
    prompt: string,
    sinceSec: number,
  ): void {
    this.pendingCloudHistory.set(sessionId, { hostName, prompt, sinceSec });
    for (const delayMs of [1200, 3500, 8000, 16000]) {
      const t = setTimeout(() => {
        this.cloudCaptureTimers.delete(t);
        if (this.stopped || !this.pendingCloudHistory.has(sessionId)) return;
        void this.tryCaptureCodexCloudNativeId(sessionId);
      }, delayMs);
      this.cloudCaptureTimers.add(t);
    }
  }

  handleRexEventLine(line: string, hostName = "local"): void {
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

    const session = this.store.getSessionByRexBlock(blockId, hostName);
    if (!session || (sessPayload.session_id && sessPayload.session_id !== session.rex_session_id)) return;
    const eventKind = String(blockPayload.name ?? blockPayload.event_type ?? blockPayload.type ?? innerType);
    const eventData = (blockPayload.payload ?? blockPayload.event ?? blockPayload.data ?? {}) as Record<string, unknown>;

    if (eventKind === "program_resume_changed" || eventKind === "terminal.program_resume_changed") {
      // Per Rex OSC 7577 spec, program_resume_changed omits command lines for security;
      // fetch the actual command via com.superlogical.terminal.program_resume_records.
      const reason = String(eventData.reason ?? "");
      if (reason === "owner_exited") {
        return;
      }
      const rsid = String(sessPayload.session_id ?? session?.rex_session_id ?? "");
      if (session && rsid) {
        const cmd = this.getBlockResumeCommand(rsid, blockId, session.host || hostName);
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
      // A reopened worker gets a new block mapping before accepting status events.
      if (session?.state === "stopped" && (session.stop_outcome === "stopped" || session.stop_outcome === "hibernated")) return;
      if (session && session.state !== "retired" && rec) {
        const rawSt = String(rec.state ?? "");
        const recMsg = rec.msg ? String(rec.msg) : null;
        const recKind = rec.kind ? String(rec.kind) : null;
        const cfg = this.harnesses.get(session.harness);
        const rsid = String(sessPayload.session_id ?? session.rex_session_id ?? "");
        const sessHost = session.host || hostName;
        const prev = session.state;

        const mapped = this.mapOscState(rawSt);
        if (mapped) {
          if (this.unconfirmedWakeBlocks.has(blockId)) {
            if ((rawSt === "idle" || rawSt === "done") && rsid && this.store.inWakeTurn(session.id) &&
                this.getBlockProgramStatus(rsid, blockId, sessHost).state === "working") return;
            this.unconfirmedWakeBlocks.delete(blockId);
          }
          if (mapped === "blocked") {
            this.clearIdleDebounce(blockId);
            this.confirmPendingCloudDelivery(blockId);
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
            const quotaReason = this.terminalQuota(session, rawSt, recMsg, recKind);
            if (quotaReason) {
              this.clearIdleDebounce(blockId);
              this.confirmPendingCloudDelivery(blockId);
              this.cb.onStateChange(session.id, "blocked", "rex_osc7501", {
                blockedKind: "quota",
                stateReason: quotaReason,
              });
              this.cb.onSessionBlocked(session.id, quotaReason, "quota");
              this.cb.onActivityReady();
            } else {
              const isNonLocal = this.isNonLocalSession(session);
              const submitAt = this.lastDeliverSubmitAt.get(blockId) ?? 0;
              const elapsedSinceSubmit = Date.now() - submitAt;
              if (
                prev === "working" &&
                rawSt !== "error" &&
                rawSt !== "failed" &&
                rsid &&
                this.cloudIdleDebounceMs > 0 &&
                elapsedSinceSubmit >= 0 &&
                elapsedSinceSubmit < this.cloudIdleDebounceMs &&
                isNonLocal
              ) {
                this.scheduleCloudIdleRecheck(
                  session.id,
                  rsid,
                  blockId,
                  sessHost,
                  this.cloudIdleDebounceMs - elapsedSinceSubmit,
                );
                return;
              }
              this.clearIdleDebounce(blockId);
              this.confirmPendingCloudDelivery(blockId);
              if (isNonLocal && prev === "working") {
                this.lastNonLocalIdleAt.set(blockId, Date.now());
              }
              const errReason =
                rawSt === "error" || rawSt === "failed" ? recMsg || rawSt : null;
              this.cb.onStateChange(session.id, "idle", "rex_osc7501", {
                blockedKind: null,
                stateReason: errReason,
              });
              if (this.pendingCloudHistory.has(session.id)) {
                void this.tryCaptureCodexCloudNativeId(session.id);
              }
              this.cb.onActivityReady();
            }
          } else {
            this.clearIdleDebounce(blockId);
            this.confirmPendingCloudDelivery(blockId);
            this.cb.onStateChange(session.id, mapped, "rex_osc7501", {
              blockedKind: null,
              stateReason: null,
            });
          }
        }
      }
      return;
    }

    if (innerType === "block_closed" || eventKind.includes("child_exited") || eventKind.includes("exited") || "exit_code" in eventData) {
      this.clearIdleDebounce(blockId);
      this.clearPostIdleSettle(blockId);
      this.lastDeliverSubmitAt.delete(blockId);
      this.lastNonLocalIdleAt.delete(blockId);
      this.recordExit(session, eventData.exit_code);
    }
  }

  private recordExit(session: SessionRecord, exitCode: unknown = null): void {
    if (session.rex_block_id) {
      this.clearPostIdleSettle(session.rex_block_id);
      this.releasePendingCloudDeliveryOnStop(
        session.rex_block_id,
        "Rex block exited before Cloud turn confirmation",
      );
    }
    if (session.state === "retired" || session.state === "stopped") return;
    const envCfg = this.environments.resolve(session.environment);
    const isNonLocalEnv = Boolean(envCfg && envCfg.kind !== "local");
    const reason = exitCode !== null ? `exited (code ${exitCode})` : "exited";
    if (isNonLocalEnv) {
      // Local CLI exit alone does NOT prove a Cloud/remote execution stopped!
      // Never overwrite an affirmative stop or falsely promote an active/unknown Cloud turn to "stopped".
      const preservedOutcome: StopOutcomeKind =
        session.stop_outcome === "status_unavailable" ||
        session.stop_outcome === "stop_unconfirmed" ||
        session.stop_outcome === "detached"
          ? session.stop_outcome
          : session.state === "idle"
            ? "detached"
            : "stop_unconfirmed";
      const remoteReason =
        preservedOutcome === "detached"
          ? `detached: local CLI ${reason} while idle; remote status not re-verified`
          : `${preservedOutcome}: local CLI ${reason} before remote ${envCfg!.name} confirmed stop`;
      this.cb.onStateChange(session.id, "unknown", "rex_exit", {
        blockedKind: null,
        stateReason: remoteReason,
        stopOutcome: preservedOutcome,
      });
    } else {
      this.cb.onStateChange(session.id, "stopped", "rex_exit", {
        blockedKind: null,
        stateReason: reason,
        stopOutcome: "stopped",
      });
    }
    this.cb.onActivityReady();
    this.cb.onBlockExit({
      rex_block_id: session.rex_block_id,
      host: session.host,
      exit_code: exitCode,
    });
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
    if (oscKind === "quota" || oscKind === "error") return oscKind;
    if (oscKind === "permission" || oscKind === "question" || oscKind === "auth") {
      return oscKind;
    }
    if (msg && /sign\s*in|log\s*in|auth/i.test(msg)) return "auth";
    if (msg && /trust|approve|allow|permission/i.test(msg)) return "permission";
    if (msg && /error|fail/i.test(msg)) return "error";
    return "other";
  }

  private terminalQuota(s: SessionRecord, raw: string | null, msg: string | null, kind: string | null): string | null {
    if (kind === "quota") return msg || "quota";
    const cfg = this.harnesses.get(s.harness);
    const reason = this.matchQuotaPattern(msg || "", cfg);
    const failed = raw === "error" || raw === "failed";
    if (reason || !s.rex_session_id || !s.rex_block_id || (!failed && s.state !== "working")) return reason;
    return this.matchQuotaPattern(this.captureTail(s.rex_session_id, s.rex_block_id, failed ? 12 : 8, s.host), cfg);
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
    if (this.isTransportError(r)) return false;
    const msg = `${r.stderr}\n${r.stdout}`.toLowerCase();
    return /^(?:error: )?(?:block|session)(?: target)? "[^"\n]+" not found(?:$|: session scope: session "[^"\n]+" not found$)/.test(msg.trim());
  }

  getBlockResumeCommand(rexSessionId: string, rexBlockId: string, hostName = "local"): string[] | null {
    const r = this.execHost(
      hostName,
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

  private parseBlockProgramStatusResult(
    r: RexExecResult,
    hostName: string,
  ): {
    status: "ok" | "not_found" | "error";
    exists: boolean;
    state: SessionState | null;
    rawState: string | null;
    app: string | null;
    kind: string | null;
    msg: string | null;
    updatedAt: string | null;
    error?: string;
  } {
    if (r.status !== 0) {
      if (this.isNotFoundError(r)) {
        return {
          status: "not_found",
          exists: false,
          state: null,
          rawState: null,
          app: null,
          kind: null,
          msg: null,
          updatedAt: null,
        };
      }
      const errMsg = r.timedOut
        ? "program_status timed out"
        : r.stderr.trim() || r.error || r.stdout.trim() || `program_status exit ${r.status}`;
      if (hostName !== "local" && this.isTransportError(r)) {
        this.store.setHostState(hostName, false, errMsg);
        this.scheduleHostReconnect(hostName, 5000);
      }
      return {
        status: "error",
        exists: false,
        state: null,
        rawState: null,
        app: null,
        kind: null,
        msg: null,
        updatedAt: null,
        error: errMsg,
      };
    }
    if (!r.stdout.trim()) {
      return {
        status: "error",
        exists: false,
        state: null,
        rawState: null,
        app: null,
        kind: null,
        msg: null,
        updatedAt: null,
        error: "empty program_status response from Rex",
      };
    }
    try {
      const d = JSON.parse(r.stdout) as { records?: Record<string, unknown>[] };
      const rec = d.records?.[0];
      if (!rec) {
        return {
          status: "ok",
          exists: true,
          state: null,
          rawState: null,
          app: null,
          kind: null,
          msg: null,
          updatedAt: null,
        };
      }
      const rawState = String(rec.state ?? "");
      return {
        status: "ok",
        exists: true,
        state: this.mapOscState(rawState),
        rawState,
        app: rec.app ? String(rec.app) : null,
        kind: rec.kind ? String(rec.kind) : null,
        msg: rec.msg ? String(rec.msg) : null,
        updatedAt: rec.updated_at ? String(rec.updated_at) : null,
      };
    } catch {
      return {
        status: "error",
        exists: false,
        state: null,
        rawState: null,
        app: null,
        kind: null,
        msg: null,
        updatedAt: null,
        error: "invalid program_status JSON from Rex",
      };
    }
  }

  getBlockProgramStatus(
    rexSessionId: string,
    rexBlockId: string,
    hostName = "local",
  ) {
    const r = this.execHost(
      hostName,
      ["block", "call", "-s", rexSessionId, "-b", rexBlockId, "program_status", "{}"],
      { timeout: 5000 },
    );
    return this.parseBlockProgramStatusResult(r, hostName);
  }

  private async getBlockProgramStatusAsync(
    rexSessionId: string,
    rexBlockId: string,
    hostName = "local",
  ) {
    const r = await this.execHostAsync(
      hostName,
      ["block", "call", "-s", rexSessionId, "-b", rexBlockId, "program_status", "{}"],
      { timeout: 5000 },
    );
    return this.parseBlockProgramStatusResult(r, hostName);
  }

  private parseBlockProcessResult(r: RexExecResult, hostName: string): RexBlockProcessInfo {
    if (r.status !== 0) {
      if (this.isNotFoundError(r)) {
        return { status: "not_found", exists: false, alive: false, fgName: null, cwd: "" };
      }
      const reason = r.timedOut
        ? "timed out"
        : r.stderr.trim() || r.error || r.stdout.trim() || `exit code ${r.status}`;
      if (hostName !== "local" && this.isTransportError(r)) {
        this.store.setHostState(hostName, false, reason);
        this.scheduleHostReconnect(hostName, 5000);
      }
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

  getBlockProcess(rexSessionId: string, rexBlockId: string, hostName = "local"): RexBlockProcessInfo {
    const r = this.execHost(
      hostName,
      ["block", "call", "-s", rexSessionId, "-b", rexBlockId, "process", "{}"],
      { timeout: 5000 },
    );
    return this.parseBlockProcessResult(r, hostName);
  }

  private async getBlockProcessAsync(
    rexSessionId: string,
    rexBlockId: string,
    hostName = "local",
  ): Promise<RexBlockProcessInfo> {
    const r = await this.execHostAsync(
      hostName,
      ["block", "call", "-s", rexSessionId, "-b", rexBlockId, "process", "{}"],
      { timeout: 5000 },
    );
    return this.parseBlockProcessResult(r, hostName);
  }

  captureTail(rexSessionId: string, rexBlockId: string, maxLines = 25, hostName = "local"): string {
    const r = this.execHost(hostName, ["capture", "-s", rexSessionId, "-b", rexBlockId], {
      timeout: 5000,
    });
    if (r.status !== 0 || !r.stdout) return "";
    const lines = r.stdout.split(/\r?\n/);
    return lines.slice(-maxLines).join("\n");
  }

  private async captureTailAsync(
    rexSessionId: string,
    rexBlockId: string,
    maxLines = 25,
    hostName = "local",
  ): Promise<string> {
    const r = await this.execHostAsync(hostName, ["capture", "-s", rexSessionId, "-b", rexBlockId], {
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

  private bracketedPasteMode(host: string, sid: string, bid: string): boolean | null {
    const modes = this.execHost(host, ["block", "call", "-s", sid, "-b", bid, "modes", "{}"], { timeout: 5000 });
    if (modes.status !== 0) return null;
    try {
      const mode = JSON.parse(modes.stdout).modes.find((m: { number: number }) => m.number === 2004);
      if (typeof mode?.set !== "boolean") return null;
      return mode.set;
    } catch { return null; }
  }

  private async sendLine(
    rexSessionId: string,
    rexBlockId: string,
    text: string,
    opts?: {
      hostName?: string;
      submitKey?: string;
      verifyOscSubmit?: boolean;
      initialCodex?: boolean;
      preStatusEpoch?: number;
      preStatusUpdatedAt?: string | null;
      signal?: AbortSignal;
      onBeforeSubmit?: () => void;
      onSubmitFailed?: (uncertain: boolean) => void;
    },
  ): Promise<{
    exec: RexExecResult;
    statusMoved: boolean;
    uncertain?: boolean;
    postStatus: ReturnType<RexRuntime["getBlockProgramStatus"]> | null;
  }> {
    const hostName = opts?.hostName || "local";
    const submitKey = opts?.submitKey || "enter";
    const singleLine = text.replace(/[\r\n]+/g, " ").trim();
    const preEpoch = opts?.preStatusEpoch ?? (this.blockStatusEpoch.get(rexBlockId) ?? 0);
    const preUpdatedAt = opts?.preStatusUpdatedAt ?? null;

    opts?.signal?.throwIfAborted();
    // Bound long first pastes explicitly so Codex need not infer the end of a burst.
    const framed = opts?.initialCodex && Buffer.byteLength(singleLine) >= 1024;
    if (framed && (/[\x00-\x08\x0b-\x1f\x7f]/.test(singleLine) ||
      !this.bracketedPasteMode(hostName, rexSessionId, rexBlockId))) {
      throw new Error("Cannot safely paste long Codex prompt");
    }
    // Pipe via stdin so prompts with leading dashes or long text never collide with CLI flags
    const sRes = await this.execHostAsync(hostName, ["send", "-s", rexSessionId, "-b", rexBlockId], {
      timeout: 5000,
      input: framed ? "\x1b[200~" + singleLine + "\x1b[201~" : singleLine,
    });
    if (sRes.status !== 0) return { exec: sRes, statusMoved: false, postStatus: null };
    if (this.submitDelayMs > 0) {
      // Even a short Rex paste can keep the Codex TUI paste detector active for ~300ms;
      // wait long enough that submitKey is treated as Submit rather than an embedded newline.
      const waitMs = opts?.verifyOscSubmit || Buffer.byteLength(singleLine) > 80
        ? Math.max(this.submitDelayMs, 450) : this.submitDelayMs;
      await Bun.sleep(waitMs);
      opts?.signal?.throwIfAborted();
    }

    // Mark working RIGHT BEFORE submitKey so any fast (<500ms) working -> done event
    // transitions cleanly to idle without getting overwritten afterward.
    opts?.onBeforeSubmit?.();

    const keyRes = await this.execHostAsync(
      hostName,
      ["send-key", "-s", rexSessionId, "-b", rexBlockId, submitKey],
      { timeout: 5000 },
    );
    if (keyRes.status !== 0) {
      const uncertain = this.isTransportError(keyRes);
      if ((this.blockStatusEpoch.get(rexBlockId) ?? 0) === preEpoch) {
        opts?.onSubmitFailed?.(uncertain);
      }
      return { exec: keyRes, statusMoved: false, uncertain, postStatus: null };
    }

    if (!opts?.verifyOscSubmit || this.verifySubmitDelayMs <= 0) {
      return { exec: keyRes, statusMoved: false, postStatus: null };
    }

    // Wait briefly to detect paste-burst swallowing Enter as a newline.
    // NEVER resend Enter if ANY OSC 7501 event arrived or updated_at moved (even if the turn
    // already finished and returned to done/idle within 500ms!).
    await Bun.sleep(this.verifySubmitDelayMs);
    opts?.signal?.throwIfAborted();
    const curEpoch = this.blockStatusEpoch.get(rexBlockId) ?? 0;
    const postSt = await this.getBlockProgramStatusAsync(rexSessionId, rexBlockId, hostName);
    const statusMoved =
      postSt.rawState === "error" || postSt.rawState === "failed" ||
      curEpoch > preEpoch ||
      (postSt.updatedAt !== null && postSt.updatedAt !== preUpdatedAt) ||
      postSt.rawState === "working" ||
      postSt.rawState === "blocked";

    if (!framed && !statusMoved && (postSt.rawState === "idle" || postSt.rawState === "done")) {
      const retryRes = await this.execHostAsync(
        hostName,
        ["send-key", "-s", rexSessionId, "-b", rexBlockId, submitKey],
        { timeout: 5000 },
      );
      if (retryRes.status !== 0) {
        const uncertain = this.isTransportError(retryRes);
        if ((this.blockStatusEpoch.get(rexBlockId) ?? 0) === preEpoch) {
          opts?.onSubmitFailed?.(uncertain);
        }
        return { exec: retryRes, statusMoved: false, uncertain, postStatus: postSt };
      }
      return { exec: retryRes, statusMoved: false, postStatus: postSt };
    }
    return { exec: keyRes, statusMoved, postStatus: postSt };
  }

  private openBlockInSession(
    hostName: string,
    label: string,
    cwd: string,
    cmd: string[],
    windowName: string,
    preferredSessionId?: string | null,
    interactive = false,
  ): { sessionId: string; blockId: string } {
    const ls = this.execHost(hostName, ["ls", "--json"], { timeout: 5000 });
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

    const cwdArgs = cwd ? ["--cwd", cwd] : [];
    const interactiveArgs = interactive ? ["--interactive"] : [];

    if (!existingSid) {
      const cr = this.execHost(
        hostName,
        ["new", label, ...cwdArgs, ...interactiveArgs, "--json", "--", ...cmd],
        { timeout: 10000 },
      );
      if (cr.status !== 0) {
        if (hostName !== "local" && this.isTransportError(cr)) {
          this.store.setHostState(hostName, false, cr.stderr.trim() || cr.error || "unreachable");
          this.scheduleHostReconnect(hostName, 5000);
        }
        throw new Error(`rex new failed on host "${hostName}": ${cr.stderr.trim() || cr.stdout.trim()}`);
      }
      const created = JSON.parse(cr.stdout) as Record<string, unknown>;
      const sid = String(created.session_id ?? created.id);
      const bl = JSON.parse(
        this.execHost(hostName, ["block", "ls", "-s", sid, "--json"], { timeout: 5000 }).stdout,
      );
      const blocks = Array.isArray(bl) ? bl : (bl.blocks ?? bl.items ?? []);
      return { sessionId: sid, blockId: String((blocks[0] as Record<string, unknown>).block_id) };
    }

    const beforeIds = new Set<string>();
    const bBefore = this.execHost(hostName, ["block", "ls", "-s", existingSid, "--json"], {
      timeout: 5000,
    });
    if (bBefore.status === 0 && bBefore.stdout.trim()) {
      const bl = JSON.parse(bBefore.stdout);
      const blocks = Array.isArray(bl) ? bl : (bl.blocks ?? bl.items ?? []);
      for (const b of blocks as Record<string, unknown>[]) beforeIds.add(String(b.block_id));
    }

    const wn = this.execHost(
      hostName,
      [
        "window",
        "new",
        windowName,
        "-s",
        existingSid,
        ...cwdArgs,
        ...interactiveArgs,
        ...(hostName !== "local" ? ["--focus=false"] : []),
        "--json",
        "--",
        ...cmd,
      ],
      { timeout: 10000 },
    );
    if (wn.status !== 0) {
      if (hostName !== "local" && this.isTransportError(wn)) {
        this.store.setHostState(hostName, false, wn.stderr.trim() || wn.error || "unreachable");
        this.scheduleHostReconnect(hostName, 5000);
      }
      throw new Error(`rex window new failed on host "${hostName}": ${wn.stderr.trim() || wn.stdout.trim()}`);
    }
    const bAfter = JSON.parse(
      this.execHost(hostName, ["block", "ls", "-s", existingSid, "--json"], { timeout: 5000 }).stdout,
    );
    const afterBlocks = Array.isArray(bAfter) ? bAfter : (bAfter.blocks ?? bAfter.items ?? []);
    const added = (afterBlocks as Record<string, unknown>[]).find(
      (b) => !beforeIds.has(String(b.block_id)),
    );
    if (!added) throw new Error("Failed to locate newly opened Rex block");
    return { sessionId: existingSid, blockId: String(added.block_id) };
  }

  private buildLaunchCommand(
    session: SessionRecord,
    cfg: HarnessConfig,
    hostCfg: HostConfig,
    argv: string[],
    token?: string | null,
    envConfig?: EnvironmentConfig | null,
  ): string[] {
    const isRemote = hostCfg.endpoint !== null;
    const urlInfo = this.hosts.resolveEffectiveNestUrl(hostCfg, envConfig, this.nestUrl, this.publicNestUrl);
    const effectiveUrl = urlInfo.url;

    if (!isRemote) {
      const binDir = dirname(this.nestBin);
      const envPairs: string[] = [
        `PATH=${binDir}:${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
        `NEST_HOME=${this.nestHome}`,
        `NEST_SESSION_ID=${session.id}`,
        ...(effectiveUrl ? [`NEST_URL=${effectiveUrl}`] : []),
        `NEST_BIN=${this.nestBin}`,
      ];
      if (token) envPairs.push(`NEST_TOKEN=${token}`);
      if (cfg.env) {
        for (const [k, v] of Object.entries(cfg.env)) envPairs.push(`${k}=${v}`);
      }
      return ["env", ...envPairs, ...argv];
    }

    // Remote host: never leak Mac mini's local PATH or NEST_HOME; inject reachable Tailnet URL & session token directly.
    const remoteBin = hostCfg.nest_bin || "nest";
    const envPairs: string[] = [
      ...(effectiveUrl ? [`NEST_URL=${effectiveUrl}`] : []),
      `NEST_SESSION_ID=${session.id}`,
      `NEST_BIN=${remoteBin}`,
    ];
    if (token) envPairs.push(`NEST_TOKEN=${token}`);
    if (cfg.env) {
      for (const [k, v] of Object.entries(cfg.env)) envPairs.push(`${k}=${v}`);
    }

    const pathPrefixes: string[] = [];
    if (hostCfg.nest_bin && hostCfg.nest_bin.includes("/")) {
      pathPrefixes.push(dirname(hostCfg.nest_bin));
    }
    if (hostCfg.path) {
      pathPrefixes.push(hostCfg.path);
    }

    if (pathPrefixes.length > 0) {
      const prefix = pathPrefixes.join(":");
      return [
        "env",
        ...envPairs,
        "sh",
        "-c",
        `export PATH="${prefix.replace(/"/g, '\\"')}:$PATH"; exec "$@"`,
        "_",
        ...argv,
      ];
    }
    return ["env", ...envPairs, ...argv];
  }

  async spawn(
    session: SessionRecord,
    cfg: HarnessConfig,
    initialPrompt: string,
    opts?: {
      signal?: AbortSignal;
      onWarning?: (message: string) => void;
      rexSessionLabel?: string;
      existingRexSessionId?: string | null;
      mode?: "start" | "resume";
      peerCountInSameCwd?: number;
      token?: string | null;
    },
  ): Promise<RexSpawnOutcome> {
    if (!this.available) throw new Error("Rex server is not available");
    const hostName = session.host || "local";
    const hostCfg = this.resolveHostStrict(hostName);
    if (!hostCfg) {
      throw new Error(`Host "${hostName}" is not registered (refusing fallback to local)`);
    }
    const isRemote = hostCfg.endpoint !== null;
    if (isRemote && !this.store.getHostState(hostName).online) {
      const probe = this.probeHost(hostName);
      if (!probe.online) {
        throw new Error(`Host "${hostName}" is offline (${probe.error || "unreachable"})`);
      }
    }

    const cwd = session.cwd || (isRemote ? (hostCfg.default_cwd || "") : process.cwd());
    const label = opts?.rexSessionLabel || `nest-${session.group_id}`;
    const mode = opts?.mode ?? "start";
    const envConfig = this.environments.resolve(session.environment);
    const argv = this.harnesses.buildCommand(cfg, session, mode, {
      onWarning: opts?.onWarning,
      nestBin: isRemote ? hostCfg.nest_bin : this.nestBin,
      peerCountInSameCwd: opts?.peerCountInSameCwd,
      envConfig,
    });
    const tok = opts?.token ?? this.readSessionToken?.(session.id) ?? null;
    const cmd = this.buildLaunchCommand(session, cfg, hostCfg, argv, tok, envConfig);

    const { sessionId, blockId } = this.openBlockInSession(
      hostName,
      label,
      cwd,
      cmd,
      session.id,
      opts?.existingRexSessionId,
      isRemote,
    );
    // Persist Rex block mapping immediately so live OSC 7501/7577 events during startup/Turn 1 are bound to this session
    try {
      this.store.updateSession(
        session.id,
        { rex_session_id: sessionId, rex_block_id: blockId, state: "unknown", stop_outcome: null },
        "rex_spawn",
      );
    } catch {}
    this.watchSession(sessionId, hostName);
    this.execHost(hostName, ["block", "rename", blockId, session.id, "-s", sessionId], {
      timeout: 3000,
    });

    const usesOsc = cfg.osc7501 !== false;
    const envStartupTimeout =
      envConfig && envConfig.kind !== "local"
        ? (cfg.env_modes?.[envConfig.kind]?.startup_timeout_ms ?? Math.max(cfg.startup_timeout_ms ?? 15000, 30000))
        : (cfg.startup_timeout_ms ?? 15000);
    if (usesOsc) {
      const deadline = Date.now() + envStartupTimeout;
      let oscReady = false;
      let lastBlockedMsg: string | null = null;
      let lastBlockedKind: string | null = null;
      let sawOsc = false;
      let readyUpdatedAt: string | null = null;

      while (Date.now() < deadline) {
        opts?.signal?.throwIfAborted();
        const proc = this.getBlockProcess(sessionId, blockId, hostName);
        if (proc.status === "exited" || proc.status === "not_found") {
          const current = this.store.getSession(session.id);
          if (current?.rex_block_id === blockId) this.recordExit(current);
          throw new Error(`Process exited during startup in Rex block ${blockId} on host "${hostName}"`);
        }
        const st = this.getBlockProgramStatus(sessionId, blockId, hostName);
        if (st.rawState) {
          sawOsc = true;
          const quota = this.matchQuotaPattern(st.msg ?? "", cfg);
          if (quota || st.kind === "quota") {
            return { submitted: false, rex_session_id: sessionId, rex_block_id: blockId,
              state: "blocked", blocked_kind: "quota", blocked_reason: quota || st.msg || "quota" };
          }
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

      const tail = this.captureTail(sessionId, blockId, 25, hostName);
      const blockedPat = this.matchBlockedPattern(tail, cfg);
      const quotaLine = this.matchQuotaPattern(tail, cfg);

      if (!oscReady && (lastBlockedMsg || blockedPat || quotaLine)) {
        const reason = quotaLine || lastBlockedMsg || `Screen matched blocked prompt (${blockedPat})`;
        const kind: BlockedKind = quotaLine
          ? "quota"
          : this.classifyBlockedKind(lastBlockedKind, reason, cfg);
        return {
          rex_session_id: sessionId,
          rex_block_id: blockId,
          submitted: false,
          state: "blocked",
          blocked_kind: kind,
          blocked_reason: reason,
        };
      }

      if (!oscReady && !sawOsc) {
        if (this.submitDelayMs > 0) await Bun.sleep(this.submitDelayMs);
        const sRes = await this.sendLine(sessionId, blockId, initialPrompt, {
          signal: opts?.signal,
          hostName,
          submitKey: cfg.submit_key || "enter",
          verifyOscSubmit: false,
        });
        if (sRes.exec.status !== 0) {
          if (sRes.uncertain) throw new UncertainSubmitError("Rex submit uncertain, not auto-resending");
          throw new Error(`rex send failed: ${sRes.exec.stderr.trim()}`);
        }
        this.lastSentAt.set(session.id, Date.now());
        return { submitted: true, rex_session_id: sessionId, rex_block_id: blockId, state: "unknown" };
      }

      if (this.submitDelayMs > 0) await Bun.sleep(this.submitDelayMs);
      const preEpoch = this.blockStatusEpoch.get(blockId) ?? 0;
      const submitStartedSec = Math.floor(Date.now() / 1000);
      const isNonLocal = Boolean(envConfig && envConfig.kind !== "local");
      const sRes = await this.sendLine(sessionId, blockId, initialPrompt, {
        signal: opts?.signal,
        hostName,
        submitKey: cfg.submit_key || "enter",
        verifyOscSubmit: true,
        preStatusEpoch: preEpoch,
        preStatusUpdatedAt: readyUpdatedAt,
        initialCodex: mode === "start" && hostName === "local" && this.harnesses.isCodex(cfg),
        onBeforeSubmit: () => {
          if (isNonLocal) {
            this.lastDeliverSubmitAt.set(blockId, Date.now());
            this.clearIdleDebounce(blockId);
          }
          this.cb.onStateChange(session.id, "working", "rex_spawn");
        },
        onSubmitFailed: () => {
          this.lastDeliverSubmitAt.delete(blockId);
          this.clearIdleDebounce(blockId);
          this.cb.onStateChange(session.id, "idle", "rex_spawn_failed", {
            blockedKind: null,
            stateReason: "submit key failed",
          });
        },
      });
      if (sRes.exec.status !== 0) {
        if (sRes.uncertain) throw new UncertainSubmitError("Rex submit uncertain, not auto-resending");
        throw new Error(`rex send failed: ${sRes.exec.stderr.trim() || sRes.exec.stdout.trim()}`);
      }
      this.lastSentAt.set(session.id, Date.now());

      let capturedNativeId: string | undefined;
      if (mode === "start" && this.harnesses.isCodex(cfg) && envConfig?.kind === "cloud") {
        this.scheduleCodexCloudIdCapture(session.id, hostName, initialPrompt, submitStartedSec);
        const immediate = await this.tryCaptureCodexCloudNativeId(session.id);
        if (immediate) capturedNativeId = immediate;
      }

      const submitted = {
        submitted: true,
        ...(capturedNativeId ? { native_id: capturedNativeId } : {}),
        rex_session_id: sessionId,
        rex_block_id: blockId,
      };
      const live = this.store.getSession(session.id);
      if (live && (this.blockStatusEpoch.get(blockId) ?? 0) > preEpoch) {
        return {
          ...submitted,
          state: live.state,
          blocked_kind: live.blocked_kind,
          blocked_reason: live.state_reason ?? undefined,
        };
      }
      const st = sRes.postStatus;
      if (sRes.statusMoved && st?.state && st.state !== "working") {
        const quota = this.matchQuotaPattern(st.msg ?? "", cfg);
        if (quota || st.state === "blocked") {
          return {
            ...submitted,
            state: "blocked",
            blocked_kind: quota ? "quota" : this.classifyBlockedKind(st.kind, st.msg, cfg),
            blocked_reason: quota || st.msg || st.kind || "blocked",
          };
        }
        if (
          isNonLocal &&
          st.state === "idle" &&
          st.rawState !== "error" &&
          st.rawState !== "failed" &&
          this.cloudIdleDebounceMs > 0
        ) {
          const elapsed = Date.now() - (this.lastDeliverSubmitAt.get(blockId) ?? Date.now());
          this.scheduleCloudIdleRecheck(
            session.id,
            sessionId,
            blockId,
            hostName,
            this.cloudIdleDebounceMs - elapsed,
          );
          return { ...submitted, state: "working" };
        }
        return { ...submitted, state: st.state };
      }
      return { ...submitted, state: "working" };
    }

    // Non-OSC-7501 harness
    await Bun.sleep(cfg.startup_delay_ms ?? 1500);
    opts?.signal?.throwIfAborted();
    const proc = this.getBlockProcess(sessionId, blockId, hostName);
    if (proc.status === "exited" || proc.status === "not_found") {
      throw new Error(`Non-OSC harness exited during startup in Rex block ${blockId}`);
    }
    const tail = this.captureTail(sessionId, blockId, 25, hostName);
    const blockedPat = this.matchBlockedPattern(tail, cfg);
    if (blockedPat) {
      const reason = `Screen matched blocked prompt (${blockedPat})`;
      return {
        rex_session_id: sessionId,
        rex_block_id: blockId,
        submitted: false,
        state: "blocked",
        blocked_kind: this.classifyBlockedKind(null, reason, cfg),
        blocked_reason: reason,
      };
    }
    const sRes = await this.sendLine(sessionId, blockId, initialPrompt, {
      signal: opts?.signal,
      hostName,
      submitKey: cfg.submit_key || "enter",
      verifyOscSubmit: false,
    });
    if (sRes.exec.status !== 0) {
      if (sRes.uncertain) throw new UncertainSubmitError("Rex submit uncertain, not auto-resending");
      throw new Error(`rex send failed: ${sRes.exec.stderr.trim()}`);
    }
    this.lastSentAt.set(session.id, Date.now());
    return { submitted: true, rex_session_id: sessionId, rex_block_id: blockId, state: "unknown" };
  }

  canWake(s: SessionRecord): boolean {
    return this.inspectWakeTarget(s) !== null;
  }

  private inspectWakeTarget(s: SessionRecord) {
    if (!this.available || !s.rex_session_id || !s.rex_block_id || !this.resolveHostStrict(s.host)) return null;
    if (!this.getBlockProcess(s.rex_session_id, s.rex_block_id, s.host).alive) return null;
    const st = this.getBlockProgramStatus(s.rex_session_id, s.rex_block_id, s.host);
    const cfg = this.harnesses.get(s.harness);
    if (st.status !== "ok" || (this.harnesses.isCodex(s.harness) && !st.state)) return null;
    // A late OSC event must not let us wake a different worker during work or human approval.
    if (st.state === "working" || st.state === "blocked") {
      this.cb.onStateChange(s.id, st.state, "rex_osc7501", st.state === "blocked" ? {
        blockedKind: this.classifyBlockedKind(st.kind, st.msg, cfg), stateReason: st.msg,
      } : undefined);
      return null;
    }
    if (st.rawState && !["done", "idle"].includes(st.rawState)) return null;
    if (!st.rawState && Date.now() - (this.lastSentAt.get(s.id) ?? 0) < (cfg?.send_cooldown_ms ?? 2500)) return null;
    const tail = this.captureTail(s.rex_session_id, s.rex_block_id, 25, s.host);
    const blocked = this.matchBlockedPattern(tail, cfg);
    if (blocked) {
      const kind = this.classifyBlockedKind(null, blocked, cfg);
      if (kind === "permission" || kind === "auth" || kind === "question") {
        this.cb.onStateChange(s.id, "blocked", "rex_capture", { blockedKind: kind, stateReason: blocked });
      }
      return null;
    }
    if (s.mode === "attached" && (!tail || this.isPromptInputNonEmpty(tail, cfg))) return null;
    return st;
  }

  tryWake(
    s: SessionRecord,
    prompt: string,
    epoch: number,
    isStillValid?: (s: SessionRecord) => boolean,
  ): DeliverResult | { status: "unsent" } {
    const status = this.inspectWakeTarget(s);
    if (!status) return { status: "unsent" };
    const sid = s.rex_session_id!, bid = s.rex_block_id!;
    const key = this.harnesses.get(s.harness)?.submit_key ?? "enter";
    const submit = key === "enter" || key === "ctrl+m" ? "\r" : key === "ctrl+j" ? "\n" : null;
    if (!submit) return { status: "unsent" };
    const bracketed = this.bracketedPasteMode(s.host, sid, bid);
    if (bracketed === null) return { status: "unsent" };
    this.watchSession(sid, s.host);
    const valid = isStillValid ? isStillValid(s) : this.store.wakeIsCurrent(s, epoch);
    if (!valid) return { status: "unsent" };
    // Paste and submit in a single terminal write. Never clear or edit the user's input.
    const input = (bracketed ? "\x1b[200~" + prompt + "\x1b[201~" : prompt) + submit;
    const sent = this.execHost(s.host, ["send", "-s", sid, "-b", bid], { input, timeout: 5000 });
    if (sent.status !== 0) {
      this.cb.onStateChange(s.id, "unknown", "rex_wake");
      return { status: "failed", uncertain: true, reason: "Wake write unconfirmed" };
    }
    this.lastSentAt.set(s.id, Date.now());
    if (status.rawState) this.unconfirmedWakeBlocks.add(bid);
    this.cb.onStateChange(s.id, status.rawState ? "working" : "unknown", "rex_wake");
    return { status: "delivered" };
  }

  async deliver(
    session: SessionRecord,
    line: string,
    retryQuota = false,
    signal?: AbortSignal,
    explicitResume = false,
    workingDeliveryOverride?: "send" | "defer",
    deliveryIds?: number[],
  ): Promise<DeliverResult> {
    if (session.state === "blocked" && session.blocked_kind === "quota" && !retryQuota) {
      return { status: "deferred", reason: "Waiting for quota recovery" };
    }
    if (!this.available) {
      return { status: "deferred", reason: "Rex server unavailable" };
    }
    const hostName = session.host || "local";
    if (!this.resolveHostStrict(hostName)) {
      const msg = `Host "${hostName}" is not registered (refusing fallback to local)`;
      this.store.setHostState(hostName, false, msg);
      return { status: "deferred", reason: msg };
    }
    const cfg = this.harnesses.get(session.harness);

    // If session's host is currently offline (e.g. MacBook asleep), probe once; if still offline, defer without reopening!
    if (!this.store.getHostState(hostName).online) {
      const probe = this.probeHost(hostName);
      if (!probe.online) {
        return {
          status: "deferred",
          reason: `Host "${hostName}" is offline (${probe.error || "unreachable"})`,
        };
      }
    }

    const hasIds = Boolean(session.rex_session_id && session.rex_block_id);
    const proc: RexBlockProcessInfo = hasIds
      ? await this.getBlockProcessAsync(session.rex_session_id!, session.rex_block_id!, hostName)
      : { status: "not_found", exists: false, alive: false, fgName: null, cwd: "" };

    if (hasIds && proc.status === "error") {
      return {
        status: "deferred",
        reason: `Rex process query failed (${proc.error ?? "unknown error"}); deferring without reopen`,
      };
    }

    if (proc.status === "exited" || proc.status === "not_found") {
      if (!explicitResume && (this.harnesses.isCodex(session.harness) || session.stop_outcome)) {
        if (hasIds) this.recordExit(session);
        return { status: "failed", permanent: true, reason: "Block unavailable; explicit resume required" };
      }
      if (session.mode === "managed" && cfg) {
        const peerCount = this.store.listPeersInSameCwd(
          session.id,
          session.harness,
          session.cwd,
          hostName,
        ).length;
        try {
          const reopened = await this.spawn(session, cfg, line, {
            mode: "resume",
            signal,
            existingRexSessionId: session.rex_session_id,
            peerCountInSameCwd: peerCount,
          });
          signal?.throwIfAborted();
          if (this.store.getSession(session.id)?.state === "stopped") {
            return { status: "failed", permanent: true, reason: "Session closed during resume" };
          }
          this.store.updateSession(
            session.id,
            {
              rex_session_id: reopened.rex_session_id,
              rex_block_id: reopened.rex_block_id,
              state: reopened.state,
              stop_outcome: null,
              blocked_kind: reopened.blocked_kind ?? null,
              state_reason: reopened.blocked_reason ?? null,
            },
            "rex_reopen",
          );
          if (!reopened.submitted && reopened.state === "blocked") {
            const kind = reopened.blocked_kind ?? "other";
            this.cb.onSessionBlocked(session.id, reopened.blocked_reason || "blocked on reopen", kind);
            return {
              status: "deferred",
              pendingInit: true,
              reason: `Reopened block is blocked (${reopened.blocked_reason})`,
            };
          }
          return { status: "delivered" };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const permanent =
            err instanceof UncertainSubmitError ||
            err instanceof ResumeUnavailableError ||
            msg.includes("resume_unavailable") ||
            msg.includes("Refusing unsafe resume_last_cmd");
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
    this.watchSession(rsid, hostName);

    if (this.pendingCloudConfirm.has(rbid)) {
      return {
        status: "deferred",
        reason: "Awaiting Cloud turn confirmation for prior delivery",
      };
    }

    const isNonLocal = this.isNonLocalSession(session);
    if (isNonLocal && !explicitResume && this.cloudPostIdleSettleMs > 0) {
      const idleAt = this.lastNonLocalIdleAt.get(rbid) ?? 0;
      if (idleAt > 0) {
        const sinceIdle = Date.now() - idleAt;
        if (sinceIdle >= 0 && sinceIdle < this.cloudPostIdleSettleMs) {
          const waitMs = this.cloudPostIdleSettleMs - sinceIdle;
          this.schedulePostIdleSettle(rbid, waitMs);
          return {
            status: "deferred",
            reason: `Waiting ${waitMs}ms for Cloud post-idle TUI settle`,
          };
        }
      }
    }

    const st = await this.getBlockProgramStatusAsync(rsid, rbid, hostName);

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

    if (this.harnesses.isCodex(session.harness) && !st.state) {
      return { status: "deferred", reason: "Waiting for Codex activity status" };
    }
    const workingPolicy = workingDeliveryOverride ?? cfg?.working_delivery ?? "defer";
    if (st.rawState === "working" && workingPolicy !== "send") {
      if (session.state !== "working") {
        this.cb.onStateChange(session.id, "working", "rex_osc7501");
      }
      return {
        status: "deferred",
        reason: "Session is actively working (deferred until idle/done)",
      };
    }

    const tail = await this.captureTailAsync(rsid, rbid, 25, hostName);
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
    if (session.state === "blocked" && session.blocked_kind === "error") {
      return {
        status: "deferred",
        reason: `Session is blocked:${session.blocked_kind} (${session.state_reason || "stalled"})`,
      };
    }

    if (session.mode === "attached" && this.isPromptInputNonEmpty(tail, cfg)) {
      return {
        status: "deferred",
        reason: "Attached Rex pane prompt appears non-empty (avoiding human input conflict)",
      };
    }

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
      signal,
      hostName,
      submitKey,
      verifyOscSubmit: usesOsc,
      preStatusEpoch: preEpoch,
      preStatusUpdatedAt: st.updatedAt,
      onBeforeSubmit: usesOsc
        ? () => {
            if (isNonLocal) {
              this.lastDeliverSubmitAt.set(rbid, Date.now());
              this.clearIdleDebounce(rbid);
            }
            this.cb.onStateChange(session.id, "working", "rex_deliver");
          }
        : undefined,
      onSubmitFailed: usesOsc
        ? () => {
            this.lastDeliverSubmitAt.delete(rbid);
            this.clearIdleDebounce(rbid);
            this.cb.onStateChange(session.id, prevState, "rex_deliver_failed", {
              blockedKind: prevBlockedKind,
              stateReason: prevStateReason,
            });
          }
        : undefined,
    });
    if (sRes.exec.status !== 0) {
      if (sRes.uncertain) {
        const errText = sRes.exec.stderr.trim() || sRes.exec.error || "host disconnected during submit";
        if (hostName !== "local") {
          this.store.setHostState(hostName, false, errText);
          this.scheduleHostReconnect(hostName, 5000);
        }
        return {
          status: "failed",
          permanent: true,
          uncertain: true,
          reason: `Delivery uncertain (host "${hostName}" disconnected/timed out during submit: ${errText}); not auto-resending`,
        };
      }
      return {
        status: "failed",
        reason: `rex send failed: ${sRes.exec.stderr.trim() || sRes.exec.stdout.trim() || sRes.exec.error || `exit ${sRes.exec.status}`}`,
      };
    }
    this.lastSentAt.set(session.id, Date.now());

    if (usesOsc) {
      const eventSawChange = (this.blockStatusEpoch.get(rbid) ?? 0) > preEpoch;
      if (
        isNonLocal &&
        this.verifySubmitDelayMs > 0 &&
        this.cloudIdleDebounceMs > 0 &&
        !eventSawChange &&
        !sRes.statusMoved
      ) {
        const elapsed = Date.now() - (this.lastDeliverSubmitAt.get(rbid) ?? Date.now());
        if (deliveryIds && deliveryIds.length > 0) {
          this.pendingCloudConfirm.set(rbid, {
            sessionId: session.id,
            groupId: session.group_id,
            ids: [...deliveryIds],
            preEpoch,
            preUpdatedAt: st.updatedAt,
          });
        }
        this.scheduleCloudIdleRecheck(
          session.id,
          rsid,
          rbid,
          hostName,
          this.cloudIdleDebounceMs - elapsed,
        );
        if (deliveryIds && deliveryIds.length > 0) {
          return { status: "delivered", pendingConfirm: true };
        }
        return { status: "delivered" };
      }
      if (
        !eventSawChange &&
        sRes.statusMoved &&
        sRes.postStatus?.state === "idle" &&
        this.store.getSession(session.id)?.state === "working"
      ) {
        if (
          isNonLocal &&
          sRes.postStatus.rawState !== "error" &&
          sRes.postStatus.rawState !== "failed" &&
          this.cloudIdleDebounceMs > 0
        ) {
          const elapsed = Date.now() - (this.lastDeliverSubmitAt.get(rbid) ?? Date.now());
          this.scheduleCloudIdleRecheck(
            session.id,
            rsid,
            rbid,
            hostName,
            this.cloudIdleDebounceMs - elapsed,
          );
        } else {
          if (isNonLocal) this.lastNonLocalIdleAt.set(rbid, Date.now());
          this.cb.onStateChange(session.id, "idle", "rex_osc7501", {
            blockedKind: null,
            stateReason: null,
          });
        }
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

  private isAffirmativelyIdleOsc(st: { status: "ok" | "not_found" | "error"; state: SessionState | null; rawState: string | null }): boolean {
    return (
      st.status === "ok" &&
      (st.state === "idle" ||
        st.rawState === "idle" ||
        st.rawState === "done" ||
        st.rawState === "error" ||
        st.rawState === "failed")
    );
  }

  private preservedOutcomeWithoutBlock(
    session: SessionRecord,
    isNonLocalEnv: boolean,
  ): RexStopOutcome {
    const prior =
      session.stop_outcome ??
      (session.state_reason?.startsWith("detached:")
        ? "detached"
        : session.state_reason?.startsWith("status_unavailable:")
          ? "status_unavailable"
          : session.state_reason?.startsWith("stop_unconfirmed:")
            ? "stop_unconfirmed"
            : null);

    if (prior === "detached" || prior === "status_unavailable" || prior === "stop_unconfirmed") {
      return {
        ok: true,
        outcome: prior,
        alreadyGone: true,
        ...(session.state_reason ? { error: session.state_reason } : {}),
      };
    }
    if (isNonLocalEnv) {
      if (session.state === "stopped" && (session.stop_outcome === "stopped" || session.stop_outcome === "hibernated")) {
        return { ok: true, outcome: "stopped", alreadyGone: true };
      }
      return {
        ok: true,
        outcome: "stop_unconfirmed",
        alreadyGone: true,
        error: `No local Rex block attached for ${session.environment}; remote stop cannot be confirmed`,
      };
    }
    return { ok: true, outcome: "stopped", alreadyGone: true };
  }

  async stopSession(
    session: SessionRecord,
    opts?: { detachOnly?: boolean },
  ): Promise<RexStopOutcome> {
    if (session.mode !== "managed") return { ok: true, outcome: "stopped" };
    const envConfig = this.environments.resolve(session.environment);
    const isNonLocalEnv = Boolean(envConfig && envConfig.kind !== "local");

    if (!session.rex_session_id || !session.rex_block_id) {
      return this.preservedOutcomeWithoutBlock(session, isNonLocalEnv);
    }
    this.clearPostIdleSettle(session.rex_block_id);
    this.clearIdleDebounce(session.rex_block_id);
    this.releasePendingCloudDeliveryOnStop(
      session.rex_block_id,
      "Session stopped before Cloud turn confirmation",
    );
    if (!this.available) {
      return { ok: false, outcome: "stop_failed", error: "Rex server is not available" };
    }
    const hostName = session.host || "local";
    if (!this.resolveHostStrict(hostName)) {
      return {
        ok: false,
        outcome: "stop_failed",
        error: `Host "${hostName}" is not registered (refusing fallback to local)`,
      };
    }

    const resumeCmd = this.getBlockResumeCommand(session.rex_session_id, session.rex_block_id, hostName);
    if (resumeCmd) {
      this.cb.onResumeCommand(session.id, resumeCmd);
    }
    if (this.pendingCloudHistory.has(session.id)) {
      await this.tryCaptureCodexCloudNativeId(session.id);
    }

    const cfg = this.harnesses.get(session.harness);

    // Explicit detach: close only the local Rex terminal block without cancelling remote execution.
    if (opts?.detachOnly) {
      const closeRes = this.execHost(
        hostName,
        ["block", "close", session.rex_block_id, "-s", session.rex_session_id],
        { timeout: 5000 },
      );
      if (closeRes.status === 0 || this.isNotFoundError(closeRes)) {
        return { ok: true, outcome: "detached" };
      }
      return {
        ok: false,
        outcome: "stop_failed",
        error: closeRes.stderr.trim() || closeRes.error || `rex block close failed (exit ${closeRes.status})`,
      };
    }

    // For cloud/remote environments, ONLY an affirmative OSC observation of idle/done/error proves
    // remote execution stopped. Timeouts, disconnects, local CLI exit, or missing Rex blocks NEVER prove stop.
    let remoteStopConfirmed = !isNonLocalEnv;
    let sawStatusError = false;
    let lastStatusError = "";
    let localExitedBeforeConfirm = false;
    let allInterruptKeysFailed = false;
    let interruptError = "";

    const preSt = isNonLocalEnv
      ? this.getBlockProgramStatus(session.rex_session_id, session.rex_block_id, hostName)
      : null;

    // A stale pre-submit "idle" OSC record while Nest knows a turn is in flight (`session.state === "working"`)
    // MUST NOT count as affirmative stop confirmation!
    // An absent timestamp cannot establish freshness. A working -> idle transition can.
    let needsFreshIdle = session.state === "working";
    if (isNonLocalEnv && preSt) {
      if (this.isAffirmativelyIdleOsc(preSt)) {
        if (session.state !== "working") {
          remoteStopConfirmed = true;
        }
      } else if (preSt.state === "working") {
        needsFreshIdle = false;
      } else if (preSt.status === "not_found") {
        // Local Rex block already disappeared before we could inspect Cloud state
        return {
          ok: true,
          outcome: "stop_unconfirmed",
          alreadyGone: true,
          error: `Local Rex block disappeared before remote ${envConfig!.name} stop could be confirmed`,
        };
      } else if (preSt.status === "error") {
        sawStatusError = true;
        lastStatusError = preSt.error || "program_status query failed";
      }
    }

    const keys = isNonLocalEnv
      ? ["escape", "escape", ...(cfg?.interrupt_keys ?? ["ctrl+c"]).filter((k) => k !== "escape")]
      : (cfg?.interrupt_keys ?? ["escape", "ctrl+c"]);

    if (!isNonLocalEnv || !remoteStopConfirmed) {
      let keySuccessCount = 0;
      for (const k of keys) {
        const kr = this.execHost(
          hostName,
          ["send-key", "-s", session.rex_session_id, "-b", session.rex_block_id, k],
          { timeout: 3000 },
        );
        if (kr.status === 0) {
          keySuccessCount++;
        } else if (!this.isNotFoundError(kr)) {
          interruptError = kr.stderr.trim() || kr.error || `send-key ${k} failed (exit ${kr.status})`;
        }
      }
      allInterruptKeysFailed = keys.length > 0 && keySuccessCount === 0 && Boolean(interruptError);
    }

    const waitLimit = envConfig?.interrupt_wait_ms ?? 15000;
    if (isNonLocalEnv) {
      if (!remoteStopConfirmed && !allInterruptKeysFailed) {
        const deadline = Date.now() + waitLimit;
        while (Date.now() < deadline) {
          await Bun.sleep(250);
          const st = this.getBlockProgramStatus(session.rex_session_id, session.rex_block_id, hostName);
          if (st.state === "working") needsFreshIdle = false;
          const newerRecord = preSt?.updatedAt && st.updatedAt &&
            Date.parse(st.updatedAt) > Date.parse(preSt.updatedAt);
          if (this.isAffirmativelyIdleOsc(st) && (!needsFreshIdle || newerRecord)) {
            remoteStopConfirmed = true;
            break;
          }
          if (st.status === "error") {
            sawStatusError = true;
            lastStatusError = st.error || "program_status query failed";
            continue;
          }
          if (st.status === "not_found") {
            // Local block disappeared without confirming Cloud stop
            localExitedBeforeConfirm = true;
            break;
          }
          const proc = this.getBlockProcess(session.rex_session_id, session.rex_block_id, hostName);
          if (proc.status === "exited" || proc.status === "not_found") {
            // Local CLI exited before Cloud confirmed stop -> NEVER treat as confirmed stop!
            localExitedBeforeConfirm = true;
            break;
          }
          if (proc.status === "error") {
            sawStatusError = true;
            lastStatusError = lastStatusError || proc.error || "process query failed";
          }
        }
      }
    } else {
      await Bun.sleep(150);
    }

    const closeRes = this.execHost(
      hostName,
      ["block", "close", session.rex_block_id, "-s", session.rex_session_id],
      { timeout: 5000 },
    );
    const closedOk =
      closeRes.status === 0 ||
      this.isNotFoundError(closeRes) ||
      (() => {
        const proc = this.getBlockProcess(session.rex_session_id!, session.rex_block_id!, hostName);
        return proc.status === "not_found" || proc.status === "exited";
      })();

    if (!closedOk) {
      return {
        ok: false,
        outcome: "stop_failed",
        error:
          closeRes.stderr.trim() ||
          closeRes.stdout.trim() ||
          closeRes.error ||
          `rex block close failed (exit ${closeRes.status})`,
      };
    }

    if (isNonLocalEnv) {
      if (allInterruptKeysFailed && !remoteStopConfirmed) {
        return {
          ok: false,
          outcome: "stop_failed",
          error: `Interrupt delivery failed (${interruptError}); local Rex block closed without stopping remote ${envConfig!.name}`,
        };
      }
      if (!remoteStopConfirmed) {
        if (sawStatusError) {
          return {
            ok: true,
            outcome: "status_unavailable",
            error: `Local Rex block closed, but remote ${envConfig!.name} stop status could not be observed (${lastStatusError || "timeout/disconnect"})`,
          };
        }
        return {
          ok: true,
          outcome: "stop_unconfirmed",
          error: localExitedBeforeConfirm
            ? `Local CLI/Rex block exited before remote ${envConfig!.name} confirmed stop`
            : `Local Rex block closed, but remote ${envConfig!.name} turn did not confirm stop within ${waitLimit}ms`,
        };
      }
    }

    return { ok: true, outcome: "stopped", ...(this.isNotFoundError(closeRes) ? { alreadyGone: true } : {}) };
  }

  /**
   * Run a short-lived, zero-window detached command on a Rex host via `session.create` + `session.new_block`
   * and destroy the temporary session afterward (zero visible tabs, zero SSH required).
   */
  async runEphemeralProbe(
    hostName: string,
    script: string,
    timeoutMs = 15000,
  ): Promise<{ ok: boolean; output: string; error?: string }> {
    const key = hostName.trim().toLowerCase() || "local";
    const hostCfg = this.resolveHostStrict(key);
    if (!hostCfg) {
      return {
        ok: false,
        output: "",
        error: `Host "${key}" is not registered (refusing fallback to local)`,
      };
    }
    if (!this.available) {
      return { ok: false, output: "", error: "Rex server is not available" };
    }

    const label = `nest-probe-${Math.random().toString(36).slice(2, 8)}`;
    const created = this.execHost(key, ["api", "call", "session.create", "-"], {
      timeout: Math.min(timeoutMs, 8000),
      input: JSON.stringify({ label }),
    });
    if (created.status !== 0 || !created.stdout.trim()) {
      return {
        ok: false,
        output: "",
        error: created.stderr.trim() || created.error || `rex session.create failed (${created.status})`,
      };
    }

    let sid = "";
    try {
      sid = String((JSON.parse(created.stdout) as Record<string, unknown>).session_id ?? "");
    } catch {}
    if (!sid) {
      return { ok: false, output: "", error: "rex session.create returned no session_id" };
    }

    try {
      const blk = this.execHost(key, ["api", "call", "-s", sid, "session.new_block", "-"], {
        timeout: Math.min(timeoutMs, 8000),
        input: JSON.stringify({
          session_id: sid,
          flavor: "com.superlogical.terminal.shell",
          label: "probe",
          options: {
            interactive: hostCfg.endpoint !== null,
            command: ["sh", "-c", script],
            exit: { on_completion: false },
            size: { columns: 240, rows: 80 },
          },
        }),
      });
      if (blk.status !== 0 || !blk.stdout.trim()) {
        return {
          ok: false,
          output: "",
          error: blk.stderr.trim() || blk.error || `rex session.new_block failed (${blk.status})`,
        };
      }
      const bid = String((JSON.parse(blk.stdout) as Record<string, unknown>).block_id ?? "");
      if (!bid) {
        return { ok: false, output: "", error: "rex session.new_block returned no block_id" };
      }

      const deadline = Date.now() + timeoutMs;
      let exited = false;
      while (Date.now() < deadline) {
        const proc = this.execHost(key, ["block", "call", "-s", sid, "-b", bid, "process"], {
          timeout: 4000,
        });
        if (proc.status === 0 && proc.stdout.trim()) {
          try {
            const p = JSON.parse(proc.stdout) as Record<string, unknown>;
            if (p.last_exit != null) {
              exited = true;
              break;
            }
          } catch {}
        }
        await Bun.sleep(250);
      }

      const cap = this.execHost(key, ["capture", "-s", sid, "-b", bid, "--unwrap", "--trim"], {
        timeout: 5000,
      });
      if (!exited) {
        return { ok: false, output: cap.stdout || "", error: `probe timed out after ${timeoutMs}ms` };
      }
      return {
        ok: cap.status === 0,
        output: cap.stdout || "",
        ...(cap.status !== 0 ? { error: cap.stderr.trim() } : {}),
      };
    } finally {
      this.execHost(key, ["api", "call", "-s", sid, "session.destroy", "-"], {
        timeout: 5000,
        input: JSON.stringify({ session_id: sid }),
      });
    }
  }

  checkHosts(): HostReport[] {
    if (this.available) this.discoverRexHosts();
    const allHarnesses = this.harnesses.listPublic().map((h) => h.name);
    const reports: HostReport[] = [];

    for (const h of this.hosts.list()) {
      const probe = this.enabled ? this.probeHost(h.name) : { online: false, rexVersion: null, error: "Rex disabled" };
      const hs = this.store.getHostState(h.name);
      const sessList = this.store.listSessions({ host: h.name });
      const counts = { working: 0, idle: 0, blocked: 0, unknown: 0, stopped: 0 };
      for (const s of sessList) {
        if (s.state in counts) counts[s.state as keyof typeof counts]++;
      }
      reports.push({
        name: h.name,
        endpoint: h.endpoint,
        status: probe.online ? "online" : "offline",
        rex_version: probe.rexVersion,
        harnesses: h.harnesses && h.harnesses.length > 0 ? h.harnesses : allHarnesses,
        session_counts: counts,
        last_seen_at: hs.last_seen_at,
        ...(probe.error && !probe.online ? { error: probe.error } : {}),
      });
    }
    return reports;
  }

  syncLiveBlocks(opts?: { host?: string; importNew?: boolean; groupId?: string }): {
    synced: number;
    imported: string[];
    offline_hosts: string[];
  } {
    if (!this.available) return { synced: 0, imported: [], offline_hosts: [] };
    if (!opts?.host) this.discoverRexHosts();
    let targetHosts: HostConfig[];
    if (opts?.host) {
      const h = this.resolveHostStrict(opts.host);
      if (!h) {
        this.store.setHostState(opts.host.trim().toLowerCase(), false, "Host is not registered");
        return { synced: 0, imported: [], offline_hosts: [opts.host.trim().toLowerCase()] };
      }
      targetHosts = [h];
    } else {
      targetHosts = this.hosts.list();
    }

    let synced = 0;
    const imported: string[] = [];
    const offlineHosts: string[] = [];

    for (const hostCfg of targetHosts) {
      const hostName = hostCfg.name;
      const lsRes = this.execHost(hostName, ["ls", "--json"], { timeout: 5000 });
      if (lsRes.status !== 0 || !lsRes.stdout.trim()) {
        if (hostName !== "local" && this.isTransportError(lsRes)) {
          this.store.setHostState(hostName, false, lsRes.stderr.trim() || lsRes.error || "unreachable");
          this.scheduleHostReconnect(hostName, 5000);
          offlineHosts.push(hostName);
        }
        continue;
      }

      try {
        const parsed = JSON.parse(lsRes.stdout);
        const sessions = Array.isArray(parsed) ? parsed : (parsed.sessions ?? parsed.items ?? []);
        for (const s of sessions as Record<string, unknown>[]) {
          const rsid = String(s.session_id ?? s.id ?? "");
          if (!rsid) continue;
          const blRes = this.execHost(hostName, ["block", "ls", "-s", rsid, "--json"], { timeout: 5000 });
          if (blRes.status !== 0 || !blRes.stdout.trim()) continue;
          const blParsed = JSON.parse(blRes.stdout);
          const blocks = Array.isArray(blParsed) ? blParsed : (blParsed.blocks ?? blParsed.items ?? []);
          for (const b of blocks as Record<string, unknown>[]) {
            const bid = String(b.block_id ?? "");
            if (!bid) continue;
            const st = this.getBlockProgramStatus(rsid, bid, hostName);
            const proc = this.getBlockProcess(rsid, bid, hostName);
            if (proc.status === "error") continue;
            const resumeCmd = proc.alive ? this.getBlockResumeCommand(rsid, bid, hostName) : null;
            const existing = this.store.getSessionByRexBlock(bid, hostName);
            if (existing) {
              this.watchSession(rsid, hostName);
              const envCfg = this.environments.resolve(existing.environment);
              const isNonLocalEnv = Boolean(envCfg && envCfg.kind !== "local");
              const nextState: SessionState | null = !proc.alive
                ? isNonLocalEnv
                  ? existing.state === "stopped" && existing.stop_outcome === "stopped"
                    ? "stopped"
                    : "unknown"
                  : "stopped"
                : st.state ?? (existing.state === "working" ? "unknown" : null);
              if (resumeCmd) {
                this.store.updateSession(existing.id, { resume_command: resumeCmd }, "rex_sync");
              }
              if (nextState && existing.state !== "retired") {
                const preserveStall =
                  proc.alive &&
                  existing.state === "blocked" &&
                  (existing.blocked_kind === "quota" || existing.blocked_kind === "error") &&
                  nextState === "idle";
                if (!preserveStall) {
                  const cfg = this.harnesses.get(existing.harness);
                  const quota = nextState === "idle" ? this.terminalQuota(existing, st.rawState, st.msg, st.kind) : null;
                  if (quota) {
                    this.store.updateSession(existing.id, { state: "blocked", blocked_kind: "quota", state_reason: quota }, "rex_sync");
                  } else if (nextState === "blocked") {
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
                  } else if (existing.state !== nextState || (!proc.alive && isNonLocalEnv && !existing.stop_outcome)) {
                    if (!proc.alive && isNonLocalEnv && nextState === "unknown") {
                      const outKind: StopOutcomeKind =
                        existing.stop_outcome ?? (existing.state === "idle" ? "detached" : "stop_unconfirmed");
                      this.store.updateSession(
                        existing.id,
                        {
                          state: "unknown",
                          stop_outcome: outKind,
                          state_reason:
                            existing.state_reason ||
                            `${outKind}: local CLI exited; remote ${existing.environment} stop not confirmed`,
                        },
                        "rex_sync",
                      );
                    } else {
                      this.store.updateSession(
                        existing.id,
                        {
                          state: nextState,
                          ...(!proc.alive ? { state_reason: existing.state_reason || "exited", stop_outcome: "stopped" } : {}),
                        },
                        "rex_sync",
                      );
                    }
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
            const hostTag = hostName === "local" ? "rex" : hostName;
            const handle = `${matched.name}-${hostTag}-${shortBid}`;
            const initialBlockedKind =
              st.state === "blocked" ? this.classifyBlockedKind(st.kind, st.msg, matched) : null;
            this.store.registerSession({
              id: handle,
              group_id: opts.groupId || "default",
              host: hostName,
              harness: matched.name,
              provider: matched.provider ?? null,
              mode: "attached",
              transport: "rex",
              resume_command: resumeCmd,
              rex_session_id: rsid,
              rex_block_id: bid,
              cwd: proc.cwd,
              description: st.msg || `${matched.name} in Rex (${hostName})`,
              state: st.state || (matched.osc7501 === false ? "unknown" : "idle"),
              blocked_kind: initialBlockedKind,
              state_reason: st.state === "blocked" ? st.msg || st.kind || "blocked" : null,
              trust_tier: "standard",
              created_by: "rex",
            });
            this.watchSession(rsid, hostName);
            imported.push(handle);
            synced++;
          }
        }
      } catch {}
    }
    return { synced, imported, offline_hosts: offlineHosts };
  }
}

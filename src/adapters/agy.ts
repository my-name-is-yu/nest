import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { dirname } from "node:path";
import type { SessionRecord } from "../types.ts";
import type { AdapterCallbacks, DeliverResult, SpawnResult } from "./types.ts";

type StartupOutcome =
  | { status: "accepted"; cid: string | null }
  | { status: "delivered"; cid: string | null }
  | { status: "failed"; reason: string; permanent?: boolean };

/**
 * Rex-free ephemeral Antigravity adapter.
 * Uses `agy --no-server -p ... --output-format stream-json` per wake.
 * - Zero processes held while idle (prompt cache persists server-side across restarts)
 * - Strict per-session mutex + `agy conversations list` active check to prevent silent trajectory clobbering
 * - Waits for `init` handshake before accepting delivery and settles deliveries only on clean exit + `result`
 */
export class AgyEphemeralAdapter {
  private inflight = new Map<string, ChildProcess>();
  private stoppedSessions = new Set<string>();
  private agyBin: string;
  private startupTimeoutMs: number;

  constructor(
    private cb: AdapterCallbacks,
    private nestUrl: string,
    private nestBin: string,
    opts?: { agyBin?: string; startupTimeoutMs?: number },
  ) {
    this.agyBin = opts?.agyBin || process.env.NEST_AGY_BIN || "agy";
    this.startupTimeoutMs =
      opts?.startupTimeoutMs ?? Number(process.env.NEST_AGY_STARTUP_TIMEOUT_MS || "15000");
  }

  isRunning(sessionId: string): boolean {
    return this.inflight.has(sessionId);
  }

  private isConversationActiveExternally(conversationId: string): boolean {
    const r = spawnSync(this.agyBin, ["conversations", "list", "--limit", "0", "--sort", "age"], {
      encoding: "utf8",
      timeout: 8000,
    });
    if (r.status !== 0) return false;
    for (const line of r.stdout.split("\n")) {
      if (line.includes(conversationId)) {
        // Columns: ID  SIZE  MODIFIED  STATUS  TITLE
        return /\sactive\s/.test(line);
      }
    }
    return false;
  }

  private classifyPermanentError(errText: string): boolean {
    return /auth|sign in|login|quota|rate.?limit|exhausted|permission|not found|unknown flag|invalid|enoent/i.test(
      errText,
    );
  }

  private launchTurn(
    session: SessionRecord,
    prompt: string,
    opts?: {
      deliveryIds?: number[];
      onStartup?: (outcome: StartupOutcome) => void;
    },
  ): void {
    const args = [
      "--no-server",
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
    ];
    if (session.native_id) {
      args.push("--conversation", session.native_id);
    }
    if (session.model) {
      args.push("--model", session.model);
    }
    const agyMode = process.env.NEST_AGY_MODE || "auto";
    if (agyMode) {
      args.push("--mode", agyMode);
    }
    if (session.trust_tier === "untrusted") {
      args.push("--sandbox");
    }
    if (process.env.NEST_AGY_SKIP_PERMS === "1" && session.trust_tier !== "untrusted") {
      args.push("--dangerously-skip-permissions");
    }

    const binDir = dirname(this.nestBin);
    const child = spawn(this.agyBin, args, {
      cwd: session.cwd || process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH || ""}`,
        NEST_SESSION_ID: session.id,
        NEST_URL: this.nestUrl,
        NEST_BIN: this.nestBin,
      },
    });

    this.stoppedSessions.delete(session.id);
    this.inflight.set(session.id, child);
    this.cb.onStateChange(session.id, "working", "agy_ephemeral");

    const deliveryIds = opts?.deliveryIds ?? [];
    let lineBuf = "";
    let stderrBuf = "";
    let prevIn = 0;
    let prevOut = 0;
    let prevCached = 0;
    let resolvedCid: string | null = session.native_id;
    let cidNotified = Boolean(session.native_id);
    let sawInit = false;
    let sawResult = false;
    let resultError: string | null = null;
    let startupSettled = false;
    let startupOutcome: StartupOutcome | null = null;
    let exited = false;

    const settleStartup = (outcome: StartupOutcome) => {
      if (startupSettled) return;
      startupSettled = true;
      startupOutcome = outcome;
      clearTimeout(startupTimer);
      opts?.onStartup?.(outcome);
    };

    const startupTimer = setTimeout(() => {
      if (startupSettled || exited) return;
      const reason = `agy startup timeout (${this.startupTimeoutMs}ms waiting for init)`;
      settleStartup({ status: "failed", reason, permanent: false });
      try { child.kill("SIGTERM"); } catch {}
    }, this.startupTimeoutMs);

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBuf.length < 4096) {
        stderrBuf += chunk.toString("utf8").slice(0, 4096 - stderrBuf.length);
      }
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      lineBuf += chunk.toString("utf8");
      let nl: number;
      while ((nl = lineBuf.indexOf("\n")) !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line) as Record<string, unknown>;
          if (ev.event === "init") {
            sawInit = true;
            if (typeof ev.conversation_id === "string" && ev.conversation_id) {
              resolvedCid = ev.conversation_id;
              if (!cidNotified) {
                cidNotified = true;
                this.cb.onNativeId(session.id, ev.conversation_id);
              }
            }
            settleStartup({ status: "accepted", cid: resolvedCid });
          } else if (ev.event === "error") {
            const msg = String(ev.error ?? ev.message ?? JSON.stringify(ev));
            resultError = msg;
          } else if (ev.event === "result") {
            const res = (ev.result ?? {}) as Record<string, unknown>;
            if (typeof res.conversation_id === "string" && res.conversation_id) {
              resolvedCid = res.conversation_id;
              if (!cidNotified) {
                cidNotified = true;
                this.cb.onNativeId(session.id, res.conversation_id);
              }
            }
            if (ev.is_error || res.is_error || res.error) {
              resultError = String(res.error ?? ev.error ?? res.message ?? "agy turn returned error");
            } else {
              sawResult = true;
            }
            const usage = res.usage as Record<string, unknown> | undefined;
            if (usage) {
              const curIn = Number(usage.input_tokens ?? 0);
              const curOut = Number(usage.output_tokens ?? 0);
              const curCached = Number(usage.cache_read_tokens ?? 0);
              this.cb.onUsage(session.id, {
                turns: 1,
                tokens_in: Math.max(0, curIn - prevIn),
                tokens_out: Math.max(0, curOut - prevOut),
                tokens_cached: Math.max(0, curCached - prevCached),
              });
              prevIn = curIn;
              prevOut = curOut;
              prevCached = curCached;
            }
          }
        } catch {}
      }
    });

    const finalize = (code: number | null, signal: NodeJS.Signals | null, spawnErr?: Error) => {
      if (exited) return;
      exited = true;
      clearTimeout(startupTimer);
      if (this.inflight.get(session.id) === child) {
        this.inflight.delete(session.id);
      }

      const wasStopped = this.stoppedSessions.delete(session.id);
      if (wasStopped) {
        if (!startupSettled) {
          settleStartup({ status: "failed", reason: "session stopped", permanent: true });
        } else if (startupOutcome?.status === "accepted" && deliveryIds.length > 0) {
          this.cb.onDeliverySettled(session.id, deliveryIds, {
            status: "cancelled",
            reason: "session stopped",
          });
        }
        this.cb.onStateChange(session.id, "stopped", "agy_ephemeral");
        this.cb.onActivityReady();
        return;
      }

      const ok = !spawnErr && code === 0 && !signal && !resultError && sawResult;
      if (ok) {
        if (!startupSettled) {
          settleStartup({ status: "delivered", cid: resolvedCid });
        } else if (startupOutcome?.status === "accepted" && deliveryIds.length > 0) {
          this.cb.onDeliverySettled(session.id, deliveryIds, { status: "delivered" });
        }
        this.cb.onStateChange(session.id, "idle", "agy_ephemeral");
        this.cb.onActivityReady();
        return;
      }

      const reason =
        spawnErr?.message ||
        resultError ||
        stderrBuf.trim() ||
        (!sawResult && code === 0
          ? "agy exited without emitting result event"
          : `agy exited abnormally (code=${code ?? "null"}, signal=${signal ?? "null"})`);
      const permanent = Boolean(spawnErr) || this.classifyPermanentError(reason);

      if (!startupSettled) {
        settleStartup({ status: "failed", reason, permanent });
      } else if (startupOutcome?.status === "accepted" && deliveryIds.length > 0) {
        this.cb.onDeliverySettled(session.id, deliveryIds, {
          status: "failed",
          reason,
          permanent,
        });
      }

      this.cb.onSessionError(session.id, "agy_ephemeral", reason, {
        exit_code: code,
        signal,
        saw_init: sawInit,
        saw_result: sawResult,
      });
      this.cb.onStateChange(session.id, "blocked", "agy_ephemeral");
      this.cb.onActivityReady();
    };

    child.on("exit", (code, signal) => finalize(code, signal));
    child.on("error", (err) => finalize(null, null, err));
  }

  async spawn(session: SessionRecord, initialPrompt: string): Promise<SpawnResult> {
    const outcome = await new Promise<StartupOutcome>((resolve) => {
      this.launchTurn(session, initialPrompt, { onStartup: resolve });
    });
    if (outcome.status === "failed") {
      throw new Error(outcome.reason);
    }
    return {
      native_id: outcome.cid,
      state: outcome.status === "delivered" ? "idle" : "working",
    };
  }

  async deliver(
    session: SessionRecord,
    message: string,
    deliveryIds: number[] = [],
  ): Promise<DeliverResult> {
    if (this.inflight.has(session.id)) {
      return { status: "deferred", reason: "agy ephemeral turn already in progress" };
    }
    if (session.native_id && this.isConversationActiveExternally(session.native_id)) {
      return {
        status: "deferred",
        reason: "agy conversation is currently active in another process (e.g. human TUI)",
      };
    }

    const outcome = await new Promise<StartupOutcome>((resolve) => {
      this.launchTurn(session, message, { deliveryIds, onStartup: resolve });
    });
    if (outcome.status === "failed") {
      return { status: "failed", reason: outcome.reason, permanent: outcome.permanent };
    }
    if (outcome.status === "delivered") {
      return { status: "delivered" };
    }
    return { status: "accepted" };
  }

  stopSession(sessionId: string): void {
    this.stoppedSessions.add(sessionId);
    const child = this.inflight.get(sessionId);
    if (!child) return;
    try { child.kill("SIGTERM"); } catch {}
    setTimeout(() => {
      if (this.inflight.get(sessionId) === child) {
        try { child.kill("SIGKILL"); } catch {}
      }
    }, 1500);
  }
}

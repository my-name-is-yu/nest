import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { dirname } from "node:path";
import type { SessionRecord } from "../types.ts";
import type { AdapterCallbacks, DeliverResult, SpawnResult } from "./types.ts";

/**
 * Rex-free ephemeral Antigravity adapter.
 * Uses `agy --no-server -p ... --output-format stream-json` per wake.
 * - Zero processes held while idle (prompt cache persists server-side across restarts!)
 * - Strict per-session mutex + `agy conversations list` active check to prevent silent trajectory clobbering
 */
export class AgyEphemeralAdapter {
  private inflight = new Map<string, ChildProcess>();

  constructor(
    private cb: AdapterCallbacks,
    private nestUrl: string,
    private nestBin: string,
  ) {}

  isRunning(sessionId: string): boolean {
    return this.inflight.has(sessionId);
  }

  private isConversationActiveExternally(conversationId: string): boolean {
    const r = spawnSync("agy", ["conversations", "list", "--limit", "0", "--sort", "age"], {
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

  private launchTurn(session: SessionRecord, prompt: string, onInitCid?: (cid: string) => void): void {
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
    const child = spawn("agy", args, {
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

    this.inflight.set(session.id, child);
    this.cb.onStateChange(session.id, "working", "agy_ephemeral");

    let lineBuf = "";
    let prevIn = 0;
    let prevOut = 0;
    let prevCached = 0;
    let cidResolved = Boolean(session.native_id);

    child.stdout?.on("data", (chunk: Buffer) => {
      lineBuf += chunk.toString("utf8");
      let nl: number;
      while ((nl = lineBuf.indexOf("\n")) !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line) as Record<string, unknown>;
          if (ev.event === "init" && typeof ev.conversation_id === "string") {
            if (!cidResolved) {
              cidResolved = true;
              this.cb.onNativeId(session.id, ev.conversation_id);
              onInitCid?.(ev.conversation_id);
            }
          } else if (ev.event === "result") {
            const res = (ev.result ?? {}) as Record<string, unknown>;
            if (!cidResolved && typeof res.conversation_id === "string") {
              cidResolved = true;
              this.cb.onNativeId(session.id, res.conversation_id);
              onInitCid?.(res.conversation_id);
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

    child.on("exit", () => {
      this.inflight.delete(session.id);
      this.cb.onStateChange(session.id, "idle", "agy_ephemeral");
      this.cb.onActivityReady();
    });

    child.on("error", () => {
      this.inflight.delete(session.id);
      this.cb.onStateChange(session.id, "idle", "agy_ephemeral");
      this.cb.onActivityReady();
    });
  }

  async spawn(session: SessionRecord, initialPrompt: string): Promise<SpawnResult> {
    let resolvedCid: string | null = null;
    await new Promise<void>((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          resolve();
        }
      }, 6000);
      this.launchTurn(session, initialPrompt, (cid) => {
        resolvedCid = cid;
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve();
        }
      });
    });
    return { native_id: resolvedCid, state: "working" };
  }

  async deliver(session: SessionRecord, message: string): Promise<DeliverResult> {
    if (this.inflight.has(session.id)) {
      return { status: "deferred", reason: "agy ephemeral turn already in progress" };
    }
    if (session.native_id && this.isConversationActiveExternally(session.native_id)) {
      return {
        status: "deferred",
        reason: "agy conversation is currently active in another process (e.g. human TUI)",
      };
    }
    this.launchTurn(session, message);
    return { status: "delivered" };
  }

  stopSession(sessionId: string): void {
    const child = this.inflight.get(sessionId);
    if (!child) return;
    try { child.kill("SIGTERM"); } catch {}
    setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
    }, 1500);
    this.inflight.delete(sessionId);
  }
}

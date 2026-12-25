import { connect, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionRecord } from "../types.ts";
import type { AdapterCallbacks, DeliverResult, SpawnResult } from "./types.ts";
import type { NestStore } from "../store.ts";

interface PendingCall {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class CodexAdapter {
  private sock: Socket | null = null;
  private buf = Buffer.alloc(0);
  private upgraded = false;
  private connected = false;
  private rpcId = 0;
  private pending = new Map<number, PendingCall>();
  private activeTurns = new Map<string, string>(); // threadId -> turnId
  private interruptedThreads = new Set<string>();
  private loadedThreads = new Set<string>();
  private lastTotals = new Map<string, { inTok: number; outTok: number; cachedTok: number }>();
  private fragOpcode = 0;
  private fragChunks: Buffer[] = [];
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closedByUser = false;

  public readonly socketPath: string;

  constructor(
    private store: NestStore,
    private cb: AdapterCallbacks,
    socketPath?: string,
  ) {
    this.socketPath =
      socketPath ||
      process.env.CODEX_APP_SERVER_SOCK ||
      join(homedir(), ".codex", "app-server-control", "app-server-control.sock");
  }

  isAvailable(): boolean {
    return this.connected;
  }

  async start(): Promise<boolean> {
    this.closedByUser = false;
    if (!existsSync(this.socketPath)) {
      return false;
    }
    try {
      await this.connectOnce();
      return true;
    } catch {
      this.scheduleReconnect();
      return false;
    }
  }

  stop(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.cleanupSocket();
  }

  private cleanupSocket(): void {
    this.connected = false;
    this.upgraded = false;
    this.buf = Buffer.alloc(0);
    this.fragOpcode = 0;
    this.fragChunks = [];
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("codex socket closed"));
    }
    this.pending.clear();
    if (this.sock) {
      try { this.sock.destroy(); } catch {}
      this.sock = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.closedByUser || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.closedByUser || this.connected) return;
      if (existsSync(this.socketPath)) {
        try { await this.connectOnce(); } catch { this.scheduleReconnect(); }
      } else {
        this.scheduleReconnect();
      }
    }, 5000);
  }

  private async connectOnce(): Promise<void> {
    this.cleanupSocket();
    await new Promise<void>((resolve, reject) => {
      const sock = connect(this.socketPath);
      this.sock = sock;
      const key = randomBytes(16).toString("base64");
      let settled = false;

      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      sock.on("connect", () => {
        sock.write(
          "GET / HTTP/1.1\r\n" +
            "Host: localhost\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            `Sec-WebSocket-Key: ${key}\r\n` +
            "Sec-WebSocket-Version: 13\r\n\r\n",
        );
      });

      sock.on("error", (err) => {
        fail(err);
        this.cleanupSocket();
        this.scheduleReconnect();
      });

      sock.on("close", () => {
        fail(new Error("codex socket closed during handshake"));
        this.cleanupSocket();
        this.scheduleReconnect();
      });

      sock.on("data", (chunk: Buffer) => {
        this.buf = Buffer.concat([this.buf, chunk]);
        if (!this.upgraded) {
          const idx = this.buf.indexOf("\r\n\r\n");
          if (idx === -1) return;
          const hdr = this.buf.subarray(0, idx).toString("utf8");
          this.buf = this.buf.subarray(idx + 4);
          if (!hdr.startsWith("HTTP/1.1 101")) {
            fail(new Error(`Codex WS upgrade failed: ${hdr.split("\r\n")[0]}`));
            sock.destroy();
            return;
          }
          this.upgraded = true;
          if (!settled) {
            settled = true;
            resolve();
          }
        }
        this.drainFrames();
      });
    });

    await this.call("initialize", {
      clientInfo: { name: "nestd", version: "2.0.0" },
      capabilities: { experimentalApi: true },
    });
    this.sendFrame(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }));
    this.connected = true;

    // Initial loaded-thread snapshot
    await this.refreshLoaded().catch(() => {});
  }

  private sendFrame(text: string, opcode = 0x1): void {
    if (!this.sock || this.sock.destroyed) throw new Error("codex socket not connected");
    const payload = Buffer.from(text, "utf8");
    const mask = randomBytes(4);
    let header: Buffer;
    if (payload.length < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | payload.length;
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
    this.sock.write(Buffer.concat([header, mask, masked]));
  }

  private drainFrames(): void {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        off = 10;
      }
      if (masked) {
        if (this.buf.length < off + 4 + len) return;
        const mask = this.buf.subarray(off, off + 4);
        const payload = Buffer.from(this.buf.subarray(off + 4, off + 4 + len));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        this.buf = this.buf.subarray(off + 4 + len);
        this.handleFrame(fin, opcode, payload);
      } else {
        if (this.buf.length < off + len) return;
        const payload = this.buf.subarray(off, off + len);
        this.buf = this.buf.subarray(off + len);
        this.handleFrame(fin, opcode, payload);
      }
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x9) {
      this.sendFrame(payload.toString("utf8"), 0xA);
      return;
    }
    if (opcode === 0x8) {
      this.cleanupSocket();
      this.scheduleReconnect();
      return;
    }
    if (opcode === 0xA) return;

    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        if (opcode === 0x1) this.handleMessage(payload.toString("utf8"));
      } else {
        this.fragOpcode = opcode;
        this.fragChunks = [payload];
      }
    } else if (opcode === 0x0 && this.fragOpcode) {
      this.fragChunks.push(payload);
      if (fin) {
        const full = Buffer.concat(this.fragChunks);
        const op = this.fragOpcode;
        this.fragOpcode = 0;
        this.fragChunks = [];
        if (op === 0x1) this.handleMessage(full.toString("utf8"));
      }
    }
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if ("id" in msg && ("result" in msg || "error" in msg)) {
      const p = this.pending.get(Number(msg.id));
      if (p) {
        this.pending.delete(Number(msg.id));
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
      return;
    }
    if ("method" in msg && !("id" in msg)) {
      this.handleNotification(String(msg.method), (msg.params ?? {}) as Record<string, unknown>);
      return;
    }
    // Server-to-client approval requests on managed sessions:
    // never silently bypass approvals unless explicitly configured; return method-not-handled error
    if ("method" in msg && "id" in msg) {
      try {
        this.sendFrame(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: "nestd does not auto-answer interactive server requests" },
          }),
        );
      } catch {}
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    const threadId = typeof params.threadId === "string" ? params.threadId : null;
    if (!threadId) return;
    const session = this.store.getSessionByNativeId("codex", threadId);

    if (method === "turn/started") {
      const turn = params.turn as Record<string, unknown> | undefined;
      if (turn?.id) this.activeTurns.set(threadId, String(turn.id));
      this.interruptedThreads.delete(threadId);
      this.loadedThreads.add(threadId);
      if (session) this.cb.onStateChange(session.id, "working", "codex_ws");
    } else if (method === "turn/completed") {
      this.activeTurns.delete(threadId);
      if (session) {
        this.cb.onUsage(session.id, { turns: 1 });
        const grp = this.store.getGroup(session.group_id);
        const wasInterrupted = this.interruptedThreads.delete(threadId) || Boolean(grp?.stopped);
        this.cb.onStateChange(session.id, wasInterrupted ? "stopped" : "idle", "codex_ws");
        this.cb.onActivityReady();
      }
    } else if (method === "thread/closed") {
      this.activeTurns.delete(threadId);
      this.interruptedThreads.delete(threadId);
      this.loadedThreads.delete(threadId);
      if (session && session.state !== "retired") {
        this.cb.onStateChange(session.id, "stopped", "codex_ws");
        this.cb.onActivityReady();
      }
    } else if (method === "thread/status/changed") {
      const status = params.status as Record<string, unknown> | string | undefined;
      const stType = typeof status === "object" && status ? String(status.type ?? "") : String(status ?? "");
      if (session && session.state !== "retired") {
        if (stType === "active" || stType === "working" || stType === "inProgress") {
          this.cb.onStateChange(session.id, "working", "codex_ws");
        } else if (stType === "idle") {
          this.activeTurns.delete(threadId);
          const grp = this.store.getGroup(session.group_id);
          const keepStopped = this.interruptedThreads.has(threadId) || Boolean(grp?.stopped);
          this.cb.onStateChange(session.id, keepStopped ? "stopped" : "idle", "codex_ws");
          this.cb.onActivityReady();
        } else if (stType === "notLoaded") {
          this.activeTurns.delete(threadId);
          this.interruptedThreads.delete(threadId);
          this.loadedThreads.delete(threadId);
          this.cb.onStateChange(session.id, "stopped", "codex_ws");
        }
      }
    } else if (method === "thread/tokenUsage/updated" && session) {
      const usage = params.tokenUsage as Record<string, unknown> | undefined;
      const total = usage?.total as Record<string, unknown> | undefined;
      if (total) {
        const curIn = Number(total.inputTokens ?? 0);
        const curOut = Number(total.outputTokens ?? 0);
        const curCached = Number(total.cachedInputTokens ?? 0);
        const prev = this.lastTotals.get(threadId) ?? { inTok: 0, outTok: 0, cachedTok: 0 };
        const dIn = Math.max(0, curIn - prev.inTok);
        const dOut = Math.max(0, curOut - prev.outTok);
        const dCached = Math.max(0, curCached - prev.cachedTok);
        this.lastTotals.set(threadId, { inTok: curIn, outTok: curOut, cachedTok: curCached });
        if (dIn > 0 || dOut > 0 || dCached > 0) {
          this.cb.onUsage(session.id, {
            tokens_in: dIn,
            tokens_out: dOut,
            tokens_cached: dCached,
          });
        }
      }
    }
  }

  async call(method: string, params: Record<string, unknown>, timeoutMs = 20000): Promise<Record<string, unknown>> {
    if (!this.sock || this.sock.destroyed) {
      throw new Error("Codex app-server daemon is not connected");
    }
    const id = ++this.rpcId;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC timeout on ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => resolve((v ?? {}) as Record<string, unknown>),
        reject,
        timer,
      });
      this.sendFrame(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  async refreshLoaded(): Promise<string[]> {
    const res = await this.call("thread/loaded/list", { limit: 100 });
    const ids = Array.isArray(res.data) ? (res.data as string[]) : [];
    this.loadedThreads = new Set(ids);
    return ids;
  }

  async listDaemonThreads(limit = 50): Promise<Record<string, unknown>[]> {
    if (!this.connected) return [];
    const res = await this.call("thread/list", { limit });
    return Array.isArray(res.data) ? (res.data as Record<string, unknown>[]) : [];
  }

  async syncThreads(opts?: { importRecent?: number; groupId?: string }): Promise<{
    synced: number;
    imported: string[];
  }> {
    if (!this.connected) return { synced: 0, imported: [] };
    const loaded = new Set(await this.refreshLoaded());
    const threads = await this.listDaemonThreads(Math.max(opts?.importRecent ?? 0, 50));
    let synced = 0;
    const imported: string[] = [];

    for (let i = 0; i < threads.length; i++) {
      const t = threads[i];
      const tid = String(t.id ?? "");
      if (!tid) continue;
      const existing = this.store.getSessionByNativeId("codex", tid);
      const stObj = t.status as Record<string, unknown> | undefined;
      const stType = stObj?.type ? String(stObj.type) : loaded.has(tid) ? "idle" : "notLoaded";
      const mappedState =
        stType === "active" || stType === "inProgress"
          ? "working"
          : loaded.has(tid) || stType === "idle"
            ? "idle"
            : "stopped";

      if (existing) {
        if (existing.state !== "retired" && existing.state !== mappedState) {
          this.store.updateSession(existing.id, { state: mappedState }, "codex_sync");
        }
        synced++;
      } else if (loaded.has(tid) || (opts?.importRecent && i < opts.importRecent)) {
        const rawName = String(t.name || "").trim();
        const slugBase = rawName
          ? rawName.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32)
          : `codex-${tid.slice(0, 8)}`;
        let handle = slugBase && /^[a-z0-9]/.test(slugBase) ? slugBase : `codex-${tid.slice(0, 8)}`;
        if (this.store.getSession(handle)) handle = `codex-${tid.slice(0, 8)}`;
        const desc = String(t.name || t.preview || "").replace(/\s+/g, " ").slice(0, 140);
        this.store.registerSession({
          id: handle,
          group_id: opts?.groupId || "default",
          harness: "codex",
          mode: "attached",
          transport: "codex_ws",
          native_id: tid,
          cwd: String(t.cwd || ""),
          model: t.model ? String(t.model) : null,
          description: desc,
          state: mappedState,
          trust_tier: "standard",
          created_by: String(t.originator || "codex"),
        });
        imported.push(handle);
        synced++;
      }
    }
    return { synced, imported };
  }

  async spawn(session: SessionRecord, initialPrompt: string): Promise<SpawnResult> {
    if (!this.connected) {
      throw new Error("Codex app-server daemon not connected");
    }
    const approvalPolicy = process.env.NEST_CODEX_APPROVAL || "never";
    const explicitSandbox = process.env.NEST_CODEX_SANDBOX;

    const params: Record<string, unknown> = {
      cwd: session.cwd || process.cwd(),
      approvalPolicy,
      ephemeral: false,
      serviceName: `nest:${session.id}`,
    };
    if (explicitSandbox) {
      params.sandbox = explicitSandbox;
    } else if (session.trust_tier === "untrusted") {
      params.sandbox = "workspace-write";
      params.config = { sandbox_workspace_write: { network_access: true } };
    }
    if (session.model) params.model = session.model;

    const started = await this.call("thread/start", params);
    const th = (started.thread ?? started) as Record<string, unknown>;
    const tid = String(th.id);
    this.loadedThreads.add(tid);
    this.cb.onNativeId(session.id, tid);

    // Name thread so it's immediately recognizable in `codex resume` / `codex agents` / Codex Desktop
    await this.call("thread/name/set", { threadId: tid, name: `nest:${session.id}` }).catch(() => {});

    // Fire initial turn immediately (materializes rollout so other clients/UIs can resume right away)
    const turn = await this.call("turn/start", {
      threadId: tid,
      input: [{ type: "text", text: initialPrompt }],
    });
    const turnObj = turn.turn as Record<string, unknown> | undefined;
    if (turnObj?.id) this.activeTurns.set(tid, String(turnObj.id));

    return { native_id: tid, state: "working" };
  }

  async deliver(session: SessionRecord, message: string): Promise<DeliverResult> {
    if (!this.connected) {
      return { status: "deferred", reason: "Codex app-server daemon disconnected" };
    }
    if (!session.native_id) {
      return { status: "failed", reason: "Codex session missing native_id (threadId)" };
    }
    const tid = session.native_id;

    try {
      // Ensure thread is loaded in daemon
      if (!this.loadedThreads.has(tid)) {
        await this.refreshLoaded();
      }
      if (!this.loadedThreads.has(tid)) {
        await this.call("thread/resume", { threadId: tid });
        this.loadedThreads.add(tid);
      }

      // If currently working, queue non-destructively (auto-drains after current turn completes!)
      if (this.activeTurns.has(tid) || session.state === "working") {
        await this.call("thread/queue/add", {
          threadId: tid,
          clientUserMessageId: crypto.randomUUID(),
          input: [{ type: "text", text: message }],
        });
        return { status: "delivered" };
      }

      // Idle -> start new turn cleanly
      const turn = await this.call("turn/start", {
        threadId: tid,
        input: [{ type: "text", text: message }],
      });
      const turnObj = turn.turn as Record<string, unknown> | undefined;
      if (turnObj?.id) this.activeTurns.set(tid, String(turnObj.id));
      this.cb.onStateChange(session.id, "working", "codex_ws");
      return { status: "delivered" };
    } catch (err) {
      const msg = String(err);
      // If turn became active between check and turn/start, fall back to queue/add
      if (msg.includes("inProgress") || msg.includes("active turn") || msg.includes("busy")) {
        try {
          await this.call("thread/queue/add", {
            threadId: tid,
            clientUserMessageId: crypto.randomUUID(),
            input: [{ type: "text", text: message }],
          });
          return { status: "delivered" };
        } catch (err2) {
          return { status: "deferred", reason: String(err2) };
        }
      }
      return { status: "failed", reason: msg };
    }
  }

  async interrupt(session: SessionRecord): Promise<void> {
    if (!this.connected || !session.native_id) return;
    const tid = session.native_id;
    this.interruptedThreads.add(tid);
    const turnId = this.activeTurns.get(tid);
    if (!turnId) return;
    await this.call("turn/interrupt", { threadId: tid, turnId }).catch(() => {});
    this.activeTurns.delete(tid);
  }
}

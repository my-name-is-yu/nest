import { randomBytes } from "node:crypto";
import { saveSessionToken, type NestPaths } from "./paths.ts";
import { HttpError, NestStore } from "./store.ts";
import {
  MONITOR_REVALUATION_PROMPT,
  type AuthPrincipal,
  type DeliveryRecord,
  type SessionRecord,
  type SessionTransport,
  type SpawnRequest,
} from "./types.ts";
import type { AdapterCallbacks, DeliverResult } from "./adapters/types.ts";
import { CodexAdapter } from "./adapters/codex.ts";
import { RexAdapter } from "./adapters/rex.ts";
import { AgyEphemeralAdapter } from "./adapters/agy.ts";

export interface CustomTransportHandler {
  spawn?: (session: SessionRecord, initialPrompt: string) => Promise<{ native_id?: string | null; state: "working" | "idle" }>;
  deliver: (session: SessionRecord, message: string, deliveries: DeliveryRecord[]) => Promise<DeliverResult>;
  stop?: (session: SessionRecord) => Promise<void> | void;
}

export class Dispatcher {
  public codex: CodexAdapter;
  public rex: RexAdapter;
  public agy: AgyEphemeralAdapter;

  private draining = false;
  private drainScheduled = false;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private customHandler: CustomTransportHandler | null = null;
  private unsubStore: (() => void) | null = null;

  constructor(
    public store: NestStore,
    private paths: NestPaths,
    public nestUrl: string,
    public nestBin: string,
    private opts?: {
      enableCodex?: boolean;
      enableRex?: boolean;
      codexSocketPath?: string;
      customHandler?: CustomTransportHandler;
    },
  ) {
    this.customHandler = opts?.customHandler ?? null;
    const callbacks: AdapterCallbacks = {
      onStateChange: (sessionId, state, source) => {
        try {
          const cur = this.store.getSession(sessionId);
          if (cur && cur.state !== "retired" && cur.state !== state) {
            this.store.updateSession(sessionId, { state }, source);
          }
        } catch {}
      },
      onUsage: (sessionId, delta) => {
        const res = this.store.recordSessionUsage(sessionId, delta);
        if (res?.groupBudgetExceeded) {
          void this.interruptGroupSessions(res.group.id);
        }
      },
      onNativeId: (sessionId, nativeId) => {
        try {
          this.store.updateSession(sessionId, { native_id: nativeId }, "adapter");
        } catch {}
      },
      onExternalEvent: (eventType, filterKey, payload) => {
        this.store.emitTargetedEvent({
          type: eventType,
          source: "system",
          source_trust_tier: "human",
          filter_key: filterKey,
          payload,
        });
        this.scheduleDrain();
      },
      onActivityReady: () => {
        this.scheduleDrain();
      },
    };

    this.codex = new CodexAdapter(store, callbacks, opts?.codexSocketPath);
    this.rex = new RexAdapter(store, callbacks, nestUrl, nestBin, paths.home, opts?.enableRex !== false);
    this.agy = new AgyEphemeralAdapter(callbacks, nestUrl, nestBin);
  }

  async start(): Promise<{ codex: boolean; rex: boolean }> {
    this.store.recoverInflightDeliveries();

    let codexOk = false;
    if (this.opts?.enableCodex !== false) {
      codexOk = await this.codex.start();
    }
    const rexOk = this.rex.start();

    this.unsubStore = this.store.onEvent((ev) => {
      if (
        ev.type === "mention" ||
        ev.type === "topic.updated" ||
        ev.type === "group.all_idle" ||
        ev.type === "delivery.approved" ||
        ev.type === "session.state_changed" ||
        ev.type === "rex_block_exit" ||
        ev.type === "process.exited" ||
        ev.type.startsWith("external.")
      ) {
        this.scheduleDrain();
      }
    });

    // Safety sweep every 2s for deferred deliveries & quiet-window monitor checks (zero LLM polling)
    this.sweepTimer = setInterval(() => this.scheduleDrain(), 2000);
    this.scheduleDrain();

    return { codex: codexOk, rex: rexOk };
  }

  stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.unsubStore) {
      this.unsubStore();
      this.unsubStore = null;
    }
    this.codex.stop();
    this.rex.stop();
  }

  scheduleDrain(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      void this.drainOnce();
    });
  }

  async drainOnce(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      // 1. Drain pending deliveries per target session
      const targets = this.store.pendingTargetSessions();
      for (const targetId of targets) {
        const session = this.store.getSession(targetId);
        if (!session || session.state === "retired" || session.transport === "none") continue;

        const batch = this.store.claimPendingBatch(targetId, 10);
        if (batch.length === 0) continue;

        const ids = batch.map((d) => d.id);
        const text = this.formatDeliveryPayload(session, batch);

        let result: DeliverResult;
        try {
          if (this.customHandler) {
            result = await this.customHandler.deliver(session, text, batch);
          } else if (session.transport === "codex_ws") {
            result = await this.codex.deliver(session, text);
          } else if (session.transport === "rex_tui") {
            result = await this.rex.deliver(session, text);
          } else if (session.transport === "agy_ephemeral") {
            result = await this.agy.deliver(session, text);
          } else {
            result = { status: "failed", reason: `Unsupported transport: ${session.transport}` };
          }
        } catch (err) {
          result = { status: "failed", reason: String(err) };
        }

        if (result.status === "delivered") {
          this.store.completeDeliveries(ids, session.group_id);
        } else if (result.status === "deferred") {
          // Put back to pending without burning retry count
          const tx = this.store.db.transaction(() => {
            for (const id of ids) {
              this.store.db
                .query(
                  `UPDATE deliveries SET status = 'pending', attempts = MAX(0, attempts - 1), last_error = ? WHERE id = ?`,
                )
                .run((result.reason || "deferred").slice(0, 400), id);
            }
          });
          tx();
        } else {
          this.store.requeueOrFailDeliveries(ids, result.reason || "delivery error", false);
        }
      }

      // 2. Evaluate all-idle Monitor triggers
      const monTriggers = this.store.evaluateMonitorCandidates();
      if (monTriggers.length > 0) {
        // Immediately drain the newly queued Monitor delivery
        this.draining = false;
        await this.drainOnce();
        return;
      }
    } finally {
      this.draining = false;
    }
  }

  /**
   * Formats event notifications strictly as facts (NO behavioral instructions),
   * with the single explicit Monitor exception for `group.all_idle`.
   */
  formatDeliveryPayload(session: SessionRecord, batch: DeliveryRecord[]): string {
    const homePart = process.env.NEST_HOME ? `, home=${this.paths.home}` : "";
    const mon = batch.find((d) => d.event?.type === "group.all_idle");
    if (mon) {
      const p = mon.event!.payload;
      return `[nest monitor] group=${p.group_id} epoch=${p.epoch_seq} (as=${session.id}, cli=${this.nestBin}, url=${this.nestUrl}${homePart}): ${MONITOR_REVALUATION_PROMPT}`;
    }

    const parts = batch.map((d) => {
      const ev = d.event!;
      const p = ev.payload;
      if (ev.type === "mention") {
        return `mention post=#${p.post_id} topic=#${p.topic_id} from=${p.from}: "${String(p.preview ?? "").replace(/\s+/g, " ")}"`;
      }
      if (ev.type === "topic.updated") {
        return `topic.updated post=#${p.post_id} topic=#${p.topic_id} from=${p.from}: "${String(p.preview ?? "").replace(/\s+/g, " ")}"`;
      }
      return `${ev.type} from=${ev.source} payload=${JSON.stringify(p)}`;
    });

    const summary = parts.join(" | ");
    return `[nest event] ${summary} (session=${session.id}, url=${this.nestUrl}, cli=${this.nestBin}${homePart})`;
  }

  async spawnSession(
    req: SpawnRequest,
    principal: AuthPrincipal,
  ): Promise<{ session: SessionRecord; token: string }> {
    const creator = principal.sessionId || "human";
    const parent = principal.sessionId ? this.store.getSession(principal.sessionId) : null;
    const groupId = req.group_id || parent?.group_id || "default";
    const parentDepth = parent ? parent.spawn_depth : -1;

    const gate = this.store.checkCanSpawn(groupId, parentDepth);
    if (!gate.allowed) {
      throw new HttpError(429, gate.reason || "Spawn blocked by group budget/state");
    }

    const id = req.id || `${req.harness}-${randomBytes(3).toString("hex")}`;
    let transport: SessionTransport | undefined = req.transport;
    if (!transport) {
      if (req.harness === "codex") {
        transport = this.codex.isAvailable()
          ? "codex_ws"
          : this.rex.isAvailable()
            ? "rex_tui"
            : "codex_ws";
      } else {
        transport = req.use_rex && this.rex.isAvailable() ? "rex_tui" : "agy_ephemeral";
      }
    }

    // Enforce trust boundary: a lower-trust session cannot spawn a higher-trust session
    const requestedTier = req.trust_tier || (principal.trustTier === "untrusted" ? "untrusted" : "standard");
    const effectiveTier =
      principal.trustTier === "untrusted"
        ? "untrusted"
        : principal.kind === "session" && requestedTier === "human"
          ? "standard"
          : requestedTier;

    const { session, token } = this.store.registerSession({
      id,
      group_id: groupId,
      harness: req.harness,
      mode: "managed",
      transport,
      cwd: req.cwd || parent?.cwd || process.cwd(),
      model: req.model ?? null,
      description: req.description || req.prompt.replace(/\s+/g, " ").slice(0, 120),
      state: "idle",
      trust_tier: effectiveTier,
      created_by: creator,
      spawn_depth: Math.max(0, parentDepth + 1),
      issue_token: true,
    });

    if (token) saveSessionToken(this.paths, session.id, token);

    // Purely factual identity header (NO workflow/coordination instructions!)
    const homeFlag = process.env.NEST_HOME ? ` home=${this.paths.home}` : "";
    const factualHeader = `[nest session] id=${session.id} group=${session.group_id} url=${this.nestUrl} cli=${this.nestBin}${homeFlag}`;
    const fullPrompt = `${factualHeader}\n\n${req.prompt}`;

    try {
      let spawnRes;
      if (this.customHandler?.spawn) {
        spawnRes = await this.customHandler.spawn(session, fullPrompt);
      } else if (transport === "codex_ws") {
        spawnRes = await this.codex.spawn(session, fullPrompt);
      } else if (transport === "rex_tui") {
        spawnRes = await this.rex.spawn(session, fullPrompt, {
          rexSessionLabel: req.rex_session,
        });
      } else if (transport === "agy_ephemeral") {
        spawnRes = await this.agy.spawn(session, fullPrompt);
      } else {
        throw new HttpError(400, `Cannot spawn with transport "${transport}"`);
      }

      const updated = this.store.updateSession(
        session.id,
        {
          ...(spawnRes.native_id ? { native_id: spawnRes.native_id } : {}),
          ...("rex_session_id" in spawnRes && spawnRes.rex_session_id
            ? { rex_session_id: spawnRes.rex_session_id }
            : {}),
          ...("rex_block_id" in spawnRes && spawnRes.rex_block_id
            ? { rex_block_id: spawnRes.rex_block_id }
            : {}),
          state: spawnRes.state,
        },
        creator,
      );
      return { session: updated, token: token! };
    } catch (err) {
      this.store.updateSession(session.id, { state: "stopped" }, "system");
      throw err instanceof HttpError ? err : new HttpError(502, `Spawn failed: ${String(err)}`);
    }
  }

  async resumeSession(sessionId: string, prompt?: string): Promise<SessionRecord> {
    const s = this.store.getSession(sessionId);
    if (!s) throw new HttpError(404, `Session "${sessionId}" not found`);
    if (s.state === "retired") throw new HttpError(400, `Session "${sessionId}" is retired`);
    const g = this.store.getGroup(s.group_id)!;
    if (g.stopped) throw new HttpError(409, `Group "${s.group_id}" is stopped`);

    const msg =
      prompt ||
      `[nest event] resumed session=${s.id} url=${this.nestUrl} cli=${this.nestBin}`;

    if (s.transport === "none") {
      return this.store.updateSession(s.id, { state: "idle" }, "human");
    }

    let res: DeliverResult;
    if (this.customHandler) {
      res = await this.customHandler.deliver(s, msg, []);
    } else if (s.transport === "codex_ws") {
      res = await this.codex.deliver(s, msg);
    } else if (s.transport === "rex_tui") {
      res = await this.rex.deliver(s, msg);
    } else {
      res = await this.agy.deliver(s, msg);
    }
    if (res.status === "failed") {
      throw new HttpError(502, `Resume failed: ${res.reason}`);
    }
    return this.store.getSession(s.id)!;
  }

  async interruptGroupSessions(groupId: string): Promise<void> {
    const sessions = this.store.listSessions({ group_id: groupId });
    for (const s of sessions) {
      if (this.customHandler?.stop) {
        await this.customHandler.stop(s);
      } else if (s.transport === "codex_ws") {
        await this.codex.interrupt(s);
      } else if (s.transport === "agy_ephemeral") {
        this.agy.stopSession(s.id);
      } else if (s.transport === "rex_tui") {
        this.rex.closeBlock(s);
      }
      const cur = this.store.getSession(s.id);
      if (cur && (cur.state === "working" || cur.state === "blocked" || s.state === "working" || s.state === "blocked")) {
        this.store.updateSession(s.id, { state: "stopped" }, "system");
      }
    }
  }

  async stopGroup(groupId: string, reason = "manual") {
    const res = this.store.stopGroup(groupId, reason);
    await this.interruptGroupSessions(groupId);
    return res;
  }

  async stopAll(reason = "stop-all") {
    const groups = this.store.listGroups();
    const stopped: string[] = [];
    for (const g of groups) {
      await this.stopGroup(g.id, reason);
      stopped.push(g.id);
    }
    return { stopped_groups: stopped };
  }

  async syncAll(opts?: { importCodexRecent?: number; importRex?: boolean; groupId?: string }) {
    const codex = await this.codex.syncThreads({
      importRecent: opts?.importCodexRecent,
      groupId: opts?.groupId,
    });
    const rex = this.rex.syncLiveBlocks({
      importNew: opts?.importRex,
      groupId: opts?.groupId,
    });
    return { codex, rex };
  }
}

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canActAs, shouldHoldDelivery } from "./auth.ts";
import { EnvironmentRegistry } from "./environments.ts";
import { HarnessRegistry } from "./harnesses.ts";
import { HostRegistry } from "./hosts.ts";
import { saveSessionToken, type NestPaths } from "./paths.ts";
import { UncertainSubmitError, RexRuntime, type RexRunner } from "./rex.ts";
import { HttpError, MAX_WATCHED_TAGS_PER_SESSION, NestStore, normalizeTag, validateHandle } from "./store.ts";
import { UsageService, type UsageProbeRunner } from "./usage.ts";
import {
  MONITOR_REVALUATION_PROMPT,
  SESSION_CHECKPOINT_PROMPT,
  type AuthPrincipal,
  type BlockedKind,
  type DeliveryRecord,
  type DeliverResult,
  type EnvironmentConfig,
  type HarnessConfig,
  type HostConfig,
  type SessionRecord,
  type SessionStopResult,
  type SpawnRequest,
  type StopOutcomeKind,
} from "./types.ts";

export interface CustomTransportHandler {
  spawn?: (
    session: SessionRecord,
    initialPrompt: string,
  ) => Promise<{
    native_id?: string | null;
    rex_session_id?: string | null;
    rex_block_id?: string | null;
    state: "working" | "idle" | "blocked" | "unknown";
    blocked_kind?: BlockedKind | null;
    blocked_reason?: string;
    submitted?: boolean;
  }>;
  deliver: (session: SessionRecord, message: string, deliveries: DeliveryRecord[]) => Promise<DeliverResult>;
  stop?: (session: SessionRecord) => Promise<{ ok: boolean; error?: string } | void> | { ok: boolean; error?: string } | void;
}

export class Dispatcher {
  public harnesses: HarnessRegistry;
  public hosts: HostRegistry;
  public environments: EnvironmentRegistry;
  public rex: RexRuntime;
  public usage: UsageService;
  public publicNestUrl: string | null;
  public idleHibernationGraceMs: number;
  public synthesisWakeCooldownMs: number;

  private readonly quotaRetries = new Set<string>();
  private readonly busySessions = new Map<string, AbortController>();
  private readonly lastSynthesisWakeAt = new Map<string, number>();
  private draining = false;
  private drainScheduled = false;
  private drainAgain = false;
  private activeDrain: Promise<void> | null = null;
  private stopped = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private customHandler: CustomTransportHandler | null = null;
  private unsubStore: (() => void) | null = null;

  constructor(
    public store: NestStore,
    private paths: NestPaths,
    public nestUrl: string,
    public nestBin: string,
    private opts?: {
      enableRex?: boolean;
      rexRunner?: RexRunner;
      usageRunner?: UsageProbeRunner;
      extraHarnesses?: Record<string, Partial<HarnessConfig>>;
      extraHosts?: Record<string, Partial<HostConfig>>;
      extraEnvironments?: Record<string, Partial<EnvironmentConfig>>;
      publicNestUrl?: string | null;
      customHandler?: CustomTransportHandler;
      codexHistoryPath?: string;
      idleHibernationGraceMs?: number;
      synthesisWakeCooldownMs?: number;
    },
  ) {
    this.customHandler = opts?.customHandler ?? null;
    this.publicNestUrl = opts?.publicNestUrl ?? process.env.NEST_PUBLIC_URL ?? null;
    this.idleHibernationGraceMs = opts?.idleHibernationGraceMs ?? 45_000;
    this.synthesisWakeCooldownMs = opts?.synthesisWakeCooldownMs ?? 90_000;
    this.harnesses = new HarnessRegistry(paths.harnessesPath, opts?.extraHarnesses);
    this.hosts = new HostRegistry(paths.hostsPath, opts?.extraHosts);
    this.environments = new EnvironmentRegistry(paths.environmentsPath, opts?.extraEnvironments);

    const readSavedToken = (sessionId: string): string | null => {
      try {
        const fp = join(paths.tokensDir, `${sessionId}.token`);
        return existsSync(fp) ? readFileSync(fp, "utf8").trim() : null;
      } catch {
        return null;
      }
    };

    this.rex = new RexRuntime(
      store,
      this.harnesses,
      this.hosts,
      this.environments,
      {
        onStateChange: (sessionId, state, source, meta) => {
          try {
            const cur = this.store.getSession(sessionId);
            if (!cur || cur.state === "retired" || cur.state === "stopped") return;
            const patch: Parameters<NestStore["updateSession"]>[1] = {};
            if (cur.state !== state) patch.state = state;
            if (meta?.blockedKind !== undefined && meta.blockedKind !== cur.blocked_kind) {
              patch.blocked_kind = meta.blockedKind;
            }
            if (meta?.stateReason !== undefined && meta.stateReason !== cur.state_reason) {
              patch.state_reason = meta.stateReason;
            }
            if (meta?.stopOutcome !== undefined && meta.stopOutcome !== cur.stop_outcome) {
              patch.stop_outcome = meta.stopOutcome;
            }
            if (Object.keys(patch).length > 0) {
              this.store.updateSession(sessionId, patch, source);
            }
          } catch {}
        },
        onNativeId: (sessionId, nativeId) => {
          try {
            this.store.updateSession(sessionId, { native_id: nativeId }, "rex");
          } catch {}
        },
        onResumeCommand: (sessionId, command) => {
          try {
            this.store.updateSession(sessionId, { resume_command: command }, "rex");
          } catch {}
        },
        onSessionBlocked: (sessionId, reason, kind) => {
          const s = this.store.getSession(sessionId);
          this.store.emitRawEvent("session.blocked", "rex", s?.group_id ?? null, {
            session_id: sessionId,
            blocked_kind: kind,
            reason,
          });
        },
        onBlockExit: payload => {
          this.store.emitRawEvent("rex_block_exit", "system", null, payload);
        },
        onActivityReady: () => {
          this.scheduleDrain();
        },
      },
      nestUrl,
      nestBin,
      paths.home,
      opts?.enableRex !== false,
      opts?.rexRunner,
      120,
      500,
      this.publicNestUrl,
      readSavedToken,
      opts?.codexHistoryPath,
    );

    this.usage = new UsageService(this.harnesses, opts?.usageRunner, 12000, this.hosts, {
      remoteProbe: (hostName, script, timeoutMs) =>
        this.rex.runEphemeralProbe(hostName, script, timeoutMs),
      isHostOnline: (hostName) => this.rex.probeHost(hostName).online,
    });
  }

  async start(): Promise<{ rex: boolean }> {
    this.stopped = false;
    this.store.recoverInflightDeliveries();
    const rexOk = this.rex.start();

    this.unsubStore = this.store.onEvent((ev) => {
      if (
        ev.type === "mention" ||
        ev.type === "post.cited" ||
        ev.type === "topic.activity" ||
        ev.type === "tag.activity" ||
        ev.type === "session.continue" ||
        ev.type === "session.init" ||
        ev.type === "session.resume" ||
        ev.type === "session.registered" ||
        ev.type === "post.created" ||
        ev.type === "artifact.created" ||
        ev.type === "group.resumed" ||
        ev.type === "delivery.approved" ||
        ev.type === "session.state_changed" ||
        ev.type === "host.offline" ||
        ev.type === "host.online" ||
        ev.type === "rex_block_exit"
      ) {
        this.scheduleDrain();
      }
    });

    this.scheduleDrain();
    return { rex: rexOk };
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.unsubStore) {
      this.unsubStore();
      this.unsubStore = null;
    }
    this.rex.stop();
  }

  private beginOperation(id: string): AbortSignal {
    const controller = new AbortController();
    this.busySessions.set(id, controller);
    return controller.signal;
  }

  private scheduleRetry(delayMs = 2000): void {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.scheduleDrain();
    }, delayMs);
  }

  hasRetryTimer(): boolean {
    return this.retryTimer !== null;
  }

  scheduleDrain(): void {
    if (this.stopped || this.drainScheduled) return;
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      if (!this.stopped) void this.drainOnce();
    });
  }

  async drainOnce(): Promise<void> {
    if (this.stopped) return;
    if (this.activeDrain) {
      this.drainAgain = true;
      await this.activeDrain;
      return;
    }

    const run = async () => {
      this.draining = true;
      let passes = 0;
      try {
        do {
          this.drainAgain = false;
          passes++;
          const needsRetry = await this.runSingleDrainPass();
          if (needsRetry && !this.stopped) {
            this.scheduleRetry();
          } else if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
          }
        } while (!this.stopped && this.drainAgain && passes < 5);
      } finally {
        this.draining = false;
        this.activeDrain = null;
      }
    };

    this.activeDrain = run();
    await this.activeDrain;
  }

  private canSafelyResumeSession(session: SessionRecord): boolean {
    if (this.customHandler) {
      return Boolean(session.native_id || (session.resume_command && session.resume_command.length > 0));
    }
    const cfg = this.harnesses.get(session.harness);
    if (!cfg) return false;
    const envCfg = this.environments.resolve(session.environment);
    const hostCfg = this.hosts.get(session.host);
    const isRemote = Boolean(hostCfg && hostCfg.endpoint !== null);
    const peerCount = this.store.listPeersInSameCwd(
      session.id,
      session.harness,
      session.cwd,
      session.host || "local",
    ).length;
    try {
      this.harnesses.buildCommand(cfg, session, "resume", {
        peerCountInSameCwd: peerCount,
        envConfig: envCfg,
        nestBin: isRemote ? hostCfg?.nest_bin : this.nestBin,
      });
      return true;
    } catch {
      return false;
    }
  }

  async hibernateOneIdlePeer(
    groupId: string,
    reason: string,
    excludeSessionIds: string[] = [],
  ): Promise<string | null> {
    const candidates = this.store.findHibernatableCandidates(
      groupId,
      this.idleHibernationGraceMs,
      [...this.busySessions.keys(), ...excludeSessionIds],
    );
    for (const victim of candidates) {
      if (this.stopped) return null;
      if (!this.canSafelyResumeSession(victim)) continue;
      const signal = this.beginOperation(victim.id);
      try {
        const fresh = this.store.getSession(victim.id);
        if (!fresh || fresh.state !== "idle") continue;
        if (this.store.listDeliveries({ target_session: victim.id, status: "pending", limit: 1 }).length > 0) {
          continue;
        }
        if (this.customHandler?.stop) {
          const stopRes = await this.customHandler.stop(fresh);
          if (stopRes && stopRes.ok === false) continue;
        } else if (fresh.transport === "rex") {
          const stopRes = await this.rex.stopSession(fresh);
          if (!stopRes.ok || stopRes.outcome !== "stopped") continue;
        }
        if (signal.aborted) return null;
        this.store.updateSession(
          victim.id,
          {
            state: "stopped",
            stop_outcome: "hibernated",
            rex_session_id: null,
            rex_block_id: null,
            blocked_kind: null,
            state_reason: reason,
          },
          "system",
        );
        this.store.emitRawEvent("session.hibernated", "system", groupId, {
          session_id: victim.id,
          reason,
        });
        return victim.id;
      } finally {
        this.busySessions.delete(victim.id);
      }
    }
    return null;
  }

  private async runSingleDrainPass(): Promise<boolean> {
    let needsRetry = false;
    const targets = this.store.pendingTargetSessions();
    for (const targetId of targets) {
      if (this.stopped) return false;
      let session = this.store.getSession(targetId);
      if (!session || session.state === "retired" || session.transport === "none") continue;

      if (this.busySessions.has(targetId)) continue;
      const retryQuota = this.quotaRetries.delete(targetId);
      if (session.state === "blocked" && session.blocked_kind === "quota" && !retryQuota) continue;

      const isHibernated = session.state === "stopped" && session.stop_outcome === "hibernated";
      if (isHibernated) {
        const targetGroup = this.store.getGroup(session.group_id);
        if (targetGroup?.stopped) continue;
        if (targetGroup?.session_cap != null && targetGroup.session_cap > 0) {
          let active = this.store.countActiveRexSessions(session.group_id);
          if (active >= targetGroup.session_cap) {
            await this.hibernateOneIdlePeer(
              session.group_id,
              `hibernated (LRU idle) to auto-resume @${session.id}`,
              [session.id],
            );
            active = this.store.countActiveRexSessions(session.group_id);
          }
          if (active >= targetGroup.session_cap) {
            needsRetry = true;
            continue;
          }
        }
      }

      const batch = this.store.claimPendingBatch(targetId, 10);
      if (batch.length === 0) continue;

      const ids = batch.map((d) => d.id);
      const explicitResume = batch.some(d => d.event?.type === "session.resume");
      const effectiveResume = explicitResume || isHibernated;

      if (
        session.state === "stopped" &&
        !isHibernated &&
        explicitResume
      ) {
        const targetGroup = this.store.getGroup(session.group_id);
        if (targetGroup?.session_cap != null && targetGroup.session_cap > 0) {
          let active = this.store.countActiveRexSessions(session.group_id);
          if (active >= targetGroup.session_cap) {
            await this.hibernateOneIdlePeer(
              session.group_id,
              `hibernated (LRU idle) to resume @${session.id}`,
              [session.id],
            );
            active = this.store.countActiveRexSessions(session.group_id);
          }
          if (active >= targetGroup.session_cap) {
            needsRetry = true;
            const tx = this.store.db.transaction(() => {
              for (const id of ids) {
                this.store.db
                  .query(
                    `UPDATE deliveries SET status = 'pending', attempts = MAX(0, attempts - 1), last_error = ? WHERE id = ?`,
                  )
                  .run(`waiting for group "${session!.group_id}" session_cap slot`, id);
              }
            });
            tx();
            continue;
          }
        }
      }

      const hasSteer = batch.some(d => d.event?.payload?.delivery_mode === "steer");
      const allQueue = batch.length > 0 && batch.every(d => d.event?.payload?.delivery_mode === "queue");
      const workingDeliveryOverride: "send" | "defer" | undefined = hasSteer
        ? "send"
        : allQueue
          ? "defer"
          : undefined;
      const text = this.formatDeliveryPayload(session, batch);

      let result: DeliverResult;
      const signal = this.beginOperation(targetId);
      try {
        if (this.customHandler) {
          if (effectiveResume && session.state === "stopped") {
            session = this.store.updateSession(
              session.id,
              { state: "idle", stop_outcome: null, state_reason: null },
              "system",
            );
          }
          result = await this.customHandler.deliver(session, text, batch);
        } else if (session.transport === "rex") {
          result = await this.rex.deliver(session, text, retryQuota, signal, effectiveResume, workingDeliveryOverride);
        } else {
          result = {
            status: "failed",
            reason: `Unsupported transport: ${session.transport}`,
            permanent: true,
          };
        }
      } catch (err) {
        result = { status: "failed", reason: String(err) };
      } finally {
        this.busySessions.delete(targetId);
      }
      if (this.stopped) return false;

      if (signal.aborted) {
        this.store.cancelDeliveries(ids, "Group stopped during delivery");
        continue;
      }
      const current = this.store.getSession(targetId);
      const closedDuringResume = session.state !== "stopped" || session.rex_block_id !== current?.rex_block_id;
      if ((!effectiveResume || closedDuringResume) && !result.uncertain && current?.state === "stopped" && result.status !== "delivered") {
        this.store.cancelDeliveries(ids, "Session ended before delivery");
        continue;
      }
      const parked = this.store.getSession(targetId)?.blocked_kind === "quota";
      if (result.status === "delivered") {
        this.store.completeDeliveries(ids, session.group_id);
        if (isHibernated) {
          this.store.emitRawEvent("session.resumed", "system", session.group_id, {
            session_id: session.id,
            auto_resumed: true,
          });
        }
      } else if (result.status === "deferred") {
        if (!parked) needsRetry = true;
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
        this.store.requeueOrFailDeliveries(
          ids,
          result.reason || "delivery error",
          Boolean(result.permanent),
        );
        if (!result.permanent && !parked) needsRetry = true;
      }
    }

    if (this.stopped) return false;
    for (const group of this.store.listGroups()) {
      if (this.stopped) break;
      if (!group.monitor_enabled || group.stopped) continue;
      const wokenInPass = new Set<string>();

      // 1-Shot Unparked-Idle Checkpoint (P2.3)
      while (!this.stopped) {
        const ck = this.store.claimCheckpointWake(
          group.id,
          s => Boolean(this.customHandler) || this.rex.canWake(s),
          [...this.busySessions.keys(), ...wokenInPass],
        );
        if (!ck) break;
        const signal = this.beginOperation(ck.session.id);
        let result: ReturnType<RexRuntime["tryWake"]>;
        try {
          if (!this.store.sessionWakeIsStillValid(ck.session)) {
            result = { status: "unsent" };
          } else if (this.customHandler) {
            const delivery: DeliveryRecord = {
              id: ck.id,
              event_seq: ck.event.seq,
              target_session: ck.session.id,
              status: "delivering",
              attempts: 1,
              last_error: null,
              created_at: ck.event.created_at,
              delivered_at: null,
              event: ck.event,
            };
            result = await this.customHandler.deliver(ck.session, SESSION_CHECKPOINT_PROMPT, [delivery]);
          } else {
            result = this.rex.tryWake(ck.session, SESSION_CHECKPOINT_PROMPT, ck.workEpoch, (cur) =>
              this.store.sessionWakeIsStillValid(cur),
            );
          }
        } catch (err) {
          result = { status: "failed", reason: String(err) };
        } finally {
          this.busySessions.delete(ck.session.id);
        }
        if (this.stopped) return false;
        if (signal.aborted || result.status !== "delivered") {
          if (result.status === "unsent" || !result.uncertain) this.store.endWakeTurn(ck.session.id);
          this.store.cancelDeliveries([ck.id], ("reason" in result && result.reason) || "Checkpoint wake interrupted");
        } else {
          wokenInPass.add(ck.session.id);
          this.store.completeDeliveries([ck.id]);
          if (this.customHandler && this.store.getSession(ck.session.id)?.state === "idle") {
            this.store.endWakeTurn(ck.session.id);
          }
        }
      }

      if (this.stopped) return false;

      // Under-Utilization Synthesis Wake (P5.3)
      const nowMs = Date.now();
      if (nowMs - (this.lastSynthesisWakeAt.get(group.id) ?? 0) >= this.synthesisWakeCooldownMs) {
        const syn = this.store.claimSynthesisWake(
          group.id,
          s => Boolean(this.customHandler) || this.rex.canWake(s),
          [...this.busySessions.keys(), ...wokenInPass],
        );
        if (syn) {
          const synPrompt =
            `[nest event] group.synthesis_opportunity (working=${syn.workingCount}/${group.session_cap ?? 8}, ` +
            `unread posts since #${syn.session.last_read_post_id ?? 0}; inspect nest read --unread / nest frontier to synthesize, falsify, or park via nest wait).`;
          const signal = this.beginOperation(syn.session.id);
          let result: ReturnType<RexRuntime["tryWake"]>;
          try {
            if (!this.store.sessionWakeIsStillValid(syn.session)) {
              result = { status: "unsent" };
            } else if (this.customHandler) {
              const delivery: DeliveryRecord = {
                id: syn.id,
                event_seq: syn.event.seq,
                target_session: syn.session.id,
                status: "delivering",
                attempts: 1,
                last_error: null,
                created_at: syn.event.created_at,
                delivered_at: null,
                event: syn.event,
              };
              result = await this.customHandler.deliver(syn.session, synPrompt, [delivery]);
            } else {
              result = this.rex.tryWake(syn.session, synPrompt, syn.event.seq, (cur) =>
                this.store.sessionWakeIsStillValid(cur),
              );
            }
          } catch (err) {
            result = { status: "failed", reason: String(err) };
          } finally {
            this.busySessions.delete(syn.session.id);
          }
          if (this.stopped) return false;
          if (signal.aborted || result.status !== "delivered") {
            if (result.status === "unsent" || !result.uncertain) this.store.endWakeTurn(syn.session.id);
            this.store.cancelDeliveries([syn.id], ("reason" in result && result.reason) || "Synthesis wake interrupted");
          } else {
            wokenInPass.add(syn.session.id);
            this.lastSynthesisWakeAt.set(group.id, Date.now());
            this.store.completeDeliveries([syn.id]);
            if (this.customHandler && this.store.getSession(syn.session.id)?.state === "idle") {
              this.store.endWakeTurn(syn.session.id);
            }
          }
        }
      }

      if (this.stopped || wokenInPass.size > 0) continue;
      const freshGroup = this.store.getGroup(group.id);
      if (!freshGroup || !freshGroup.monitor_enabled || freshGroup.stopped) continue;
      if (freshGroup.last_activity_seq <= freshGroup.last_monitor_seq) continue;
      if ([...this.busySessions.keys()].some(id => this.store.getSession(id)?.group_id === group.id)) continue;
      const claim = this.store.claimIdleWake(group.id, s => Boolean(this.customHandler) || this.rex.canWake(s));
      if (!claim) continue;
      const { remaining, ...initial } = claim;
      let wake: typeof initial | undefined = initial;
      while (wake) {
        const { session, id, event, epoch } = wake;
        const signal = this.beginOperation(session.id);
        let result: ReturnType<RexRuntime["tryWake"]>;
        try {
          if (!this.store.wakeIsCurrent(session, epoch)) {
            result = { status: "unsent" };
          } else if (this.customHandler) {
            const delivery: DeliveryRecord = {
              id, event_seq: event.seq, target_session: session.id, status: "delivering",
              attempts: 1, last_error: null, created_at: event.created_at, delivered_at: null, event,
            };
            result = await this.customHandler.deliver(session, MONITOR_REVALUATION_PROMPT, [delivery]);
          } else {
            result = this.rex.tryWake(session, MONITOR_REVALUATION_PROMPT, epoch);
          }
        } catch (err) {
          result = { status: "failed", reason: String(err) };
        } finally {
          this.busySessions.delete(session.id);
        }
        if (this.stopped) return false;
        if (result.status === "unsent" && !signal.aborted) {
          wake = this.store.nextUnsentWake(id, event, epoch, remaining);
          continue;
        }
        if (signal.aborted || result.status !== "delivered") {
          if (result.status === "unsent" || !result.uncertain) this.store.endWakeTurn(session.id);
          this.store.cancelDeliveries([id], ("reason" in result && result.reason) || "Wake interrupted");
        } else {
          this.store.completeDeliveries([id]);
          if (this.customHandler && this.store.getSession(session.id)?.state === "idle") {
            this.store.endWakeTurn(session.id);
          }
        }
        break;
      }
    }
    return needsRetry;
  }

  private resolveSessionCliContext(session: SessionRecord): {
    context: string;
    nestUrl: string | null;
    callbackReachable: boolean;
    callbackNote?: string;
  } {
    const hostCfg = this.hosts.get(session.host) ?? {
      name: session.host || "local",
      endpoint: session.host && session.host !== "local" ? session.host : null,
    };
    const envCfg = this.environments.resolve(session.environment);
    const isRemoteHost = hostCfg.endpoint !== null;
    const inheritsHostEnv = !envCfg || envCfg.kind === "local";
    const urlInfo = this.hosts.resolveEffectiveNestUrl(hostCfg, envCfg, this.nestUrl, this.publicNestUrl);
    const effectiveCli = !inheritsHostEnv
      ? (envCfg?.nest_bin || "nest")
      : isRemoteHost
        ? (hostCfg.nest_bin || "nest")
        : this.nestBin;
    const url = !inheritsHostEnv && urlInfo.url ? ` url=${urlInfo.url}` : "";
    const quotedCli = "'" + effectiveCli.replaceAll("'", "'\\''") + "'";
    return {
      context: `cli=${quotedCli} --as ${session.id}${url}`,
      nestUrl: urlInfo.url,
      callbackReachable: urlInfo.callbackReachable,
      callbackNote: urlInfo.note,
    };
  }

  formatDeliveryPayload(session: SessionRecord, batch: DeliveryRecord[]): string {
    const { context } = this.resolveSessionCliContext(session);
    const harnessCfg = this.harnesses.get(session.harness);
    const hasSteer = batch.some((d) => d.event?.payload?.delivery_mode === "steer");
    const allQueue = batch.length > 0 && batch.every((d) => d.event?.payload?.delivery_mode === "queue");
    const effectiveWorking = hasSteer ? "send" : allQueue ? "defer" : (harnessCfg?.working_delivery ?? "defer");
    const deferNote = effectiveWorking === "send" ? "" : " queued-until-idle;";
    if (batch.length === 1 && batch[0].event?.type === "session.init") {
      return String(batch[0].event.payload.prompt ?? "");
    }

    const parts = batch.map((d) => {
      const ev = d.event!;
      const p = ev.payload;
      if (ev.type === "mention") {
        const text = String(p.preview ?? "").replace(/\s+/g, " ");
        const clipped = p.preview_clipped ?? (text.length >= 140);
        const suffix = clipped ? `… [truncated; read --post ${p.post_id}]` : "";
        const at = ev.created_at ? ` at=${ev.created_at.slice(11, 19)}Z` : "";
        return `mention post=#${p.post_id} topic=#${p.topic_id} from=${p.from}${at}: ${JSON.stringify(text)}${suffix}`;
      }
      if (ev.type === "post.cited") {
        const text = String(p.preview ?? "").replace(/\s+/g, " ");
        const clipped = p.preview_clipped ?? (text.length >= 140);
        const suffix = clipped ? `… [truncated; read --post ${p.post_id}]` : "";
        return `post.cited post=#${p.post_id} cites=#${p.cited_post_id} topic=#${p.topic_id} kind=${p.kind || "note"} from=${p.from}: ${JSON.stringify(text)}${suffix}`;
      }
      if (ev.type === "topic.activity") {
        const text = String(p.preview ?? "").replace(/\s+/g, " ");
        const clipped = p.preview_clipped ?? (text.length >= 140);
        const suffix = clipped ? `… [truncated; read --post ${p.post_id}]` : "";
        return `topic.activity post=#${p.post_id} topic=#${p.topic_id} kind=${p.kind || "note"} from=${p.from}: ${JSON.stringify(text)}${suffix}`;
      }
      if (ev.type === "tag.activity") {
        const text = String(p.preview ?? "").replace(/\s+/g, " ");
        const clipped = p.preview_clipped ?? (text.length >= 140);
        const suffix = clipped ? `… [truncated; read --post ${p.post_id}]` : "";
        return `tag.activity #${p.tag} post=#${p.post_id} topic=#${p.topic_id} kind=${p.kind || "note"} from=${p.from}: ${JSON.stringify(text)}${suffix}`;
      }
      if (ev.type === "session.continue") {
        return `session.continue agenda=${JSON.stringify(String(p.agenda ?? ""))}`;
      }
      if (ev.type === "session.init") {
        return `initial_prompt: ${String(p.prompt ?? "")}`;
      }
      return `${ev.type} from=${ev.source} payload=${JSON.stringify(p)}`;
    });

    const summary = parts.join(" | ");
    return `[nest event] ${summary} (${session.id} ${context};${deferNote} reply --topic ID)`;
  }

  async spawnSession(
    req: SpawnRequest,
    principal: AuthPrincipal,
  ): Promise<{
    session: SessionRecord;
    token: string;
    callback_reachable: boolean;
    callback_note?: string;
    warnings?: string[];
    claim_expires_at?: string;
    blocked_reason?: string;
  }> {
    const hostName = (req.host || "local").trim().toLowerCase() || "local";
    const hostCfg = this.hosts.get(hostName);
    if (!hostCfg) {
      const availableHosts = this.hosts.list().map((h) => h.name).join(", ");
      throw new HttpError(
        400,
        `Unknown host "${req.host}". Configured hosts: ${availableHosts} (edit ${this.paths.hostsPath} or run "rex hosts add").`,
      );
    }
    const isRemote = hostCfg.endpoint !== null;

    const creator = principal.sessionId || "human";
    const parent = principal.sessionId ? this.store.getSession(principal.sessionId) : null;
    const groupId = req.group_id?.trim() || parent?.group_id || "default";
    const existingGroup = this.store.getGroup(groupId);

    const explicitEnv = req.environment?.trim() || "";
    const explicitHarness = req.harness?.trim() || "";
    const requestedEnvName = explicitEnv || existingGroup?.default_env || "local";

    const envCfg = this.environments.resolve(requestedEnvName);
    if (!envCfg) {
      const availableEnvs = this.environments.listPublic().map((e) => e.name).join(", ");
      throw new HttpError(
        400,
        `Unknown environment "${requestedEnvName}". Configured environments: ${availableEnvs} (or cloud:<env_id> / remote:<project>; edit ${this.paths.environmentsPath} to add aliases).`,
      );
    }

    const inheritedHarness =
      parent?.harness && this.harnesses.get(parent.harness)
        ? parent.harness
        : "codex";
    let requestedHarness = explicitHarness || inheritedHarness;
    let harnessCfg = this.harnesses.get(requestedHarness);
    if (
      !explicitHarness &&
      envCfg.kind !== "local" &&
      (!harnessCfg || !this.harnesses.supportsEnvironment(harnessCfg, envCfg))
    ) {
      const preferredNames = [
        ...(envCfg.harnesses ?? []),
        ...this.harnesses.listPublic().map((h) => h.name),
      ];
      const compatible = preferredNames
        .map((name) => this.harnesses.get(name))
        .find((cfg): cfg is HarnessConfig => Boolean(cfg && this.harnesses.supportsEnvironment(cfg, envCfg)));
      if (compatible) {
        requestedHarness = compatible.name;
        harnessCfg = compatible;
      }
    }
    if (!harnessCfg) {
      const available = this.harnesses.listPublic().map((h) => h.name).join(", ");
      throw new HttpError(
        400,
        `Unknown harness "${requestedHarness}". Configured harnesses: ${available} (edit ${this.paths.harnessesPath} to add new harnesses).`,
      );
    }
    if (!this.harnesses.supportsEnvironment(harnessCfg, envCfg)) {
      const compatible = this.harnesses
        .listPublic()
        .filter((h) => {
          const c = this.harnesses.get(h.name);
          return Boolean(c && this.harnesses.supportsEnvironment(c, envCfg));
        })
        .map((h) => h.name);
      const hint = compatible.length > 0 ? ` Compatible harnesses: ${compatible.join(", ")}.` : "";
      throw new HttpError(
        400,
        `Harness "${harnessCfg.name}" does not support environment "${envCfg.name}" (kind=${envCfg.kind}).${hint}`,
      );
    }
    const environment = envCfg.name;
    const isNonLocalEnv = envCfg.kind !== "local";

    // Pre-validate topic and tag watches before creating the session
    const watchedTopics = [...new Set((req.topics ?? []).map((t) => {
      if (!Number.isSafeInteger(t) || t < 1) throw new HttpError(400, `Invalid topic ID: ${String(t)}`);
      if (!this.store.getTopic(t)) throw new HttpError(404, `Topic #${t} not found`);
      return t;
    }))];
    const watchedTags = [...new Set((req.watch_tags ?? []).map((t) => normalizeTag(t)))];
    if (watchedTags.length > MAX_WATCHED_TAGS_PER_SESSION) {
      throw new HttpError(
        400,
        `Cannot watch more than ${MAX_WATCHED_TAGS_PER_SESSION} tags on invite`,
      );
    }

    const id = validateHandle(req.id || `${harnessCfg.name}-${randomBytes(3).toString("hex")}`);
    if (this.store.getSession(id)) throw new HttpError(409, `Session "${id}" already exists`);
    if (parent && this.store.getGroup(parent.group_id)?.stopped) {
      throw new HttpError(429, `Group "${parent.group_id}" is stopped`);
    }
    const targetGroup = this.store.ensureGroup(groupId);
    if (targetGroup.stopped) {
      throw new HttpError(429, `Group "${groupId}" is stopped`);
    }
    if (targetGroup.session_cap != null && targetGroup.session_cap > 0) {
      let active = this.store.countActiveRexSessions(groupId);
      if (active >= targetGroup.session_cap) {
        await this.hibernateOneIdlePeer(
          groupId,
          `hibernated (LRU idle) to free slot for @${id}`,
        );
        active = this.store.countActiveRexSessions(groupId);
      }
      if (active >= targetGroup.session_cap) {
        throw new HttpError(
          429,
          `Group "${groupId}" reached session cap (${active}/${targetGroup.session_cap}); idle peers occupy slots until they run "nest retire [--handoff @id]"`,
        );
      }
    }

    const requestedTier = req.trust_tier || (principal.trustTier === "untrusted" ? "untrusted" : "standard");
    const effectiveTier =
      principal.trustTier === "untrusted"
        ? "untrusted"
        : principal.kind === "session" && requestedTier === "human"
          ? "standard"
          : requestedTier;

    const defaultCwd = isRemote
      ? (req.cwd || hostCfg.default_cwd || "")
      : (req.cwd || (parent && parent.host === "local" ? parent.cwd : "") || process.cwd());

    if (!this.customHandler?.spawn && !this.rex.isAvailable()) {
      throw new HttpError(
        503,
        'Rex is not available. Start Rex to spawn managed agents, or use "nest register" for passive sessions.',
      );
    }

    const { session, token } = this.store.registerSession({
      id,
      group_id: groupId,
      host: hostCfg.name,
      environment,
      harness: harnessCfg.name,
      provider: harnessCfg.provider ?? null,
      mode: "managed",
      transport: "rex",
      cwd: defaultCwd,
      model: req.model ?? null,
      description: req.description !== undefined ? req.description.trim() : "",
      state: "idle",
      trust_tier: effectiveTier,
      created_by: creator,
      issue_token: true,
      create_only: true,
    });

    if (token) saveSessionToken(this.paths, session.id, token);
    if (watchedTopics.length > 0 || watchedTags.length > 0) {
      this.store.addSessionWatches(session.id, {
        group_id: groupId,
        topics: watchedTopics,
        tags: watchedTags,
      });
    }
    if (parent) {
      this.store.bumpSessionWorkEpoch(parent.id);
    }

    const cliCtx = this.resolveSessionCliContext(session);
    const hostFlag = hostCfg.name !== "local" ? ` host=${hostCfg.name}` : "";
    const envFlag = environment !== "local" ? ` env=${environment}` : "";
    const claimInfo =
      isNonLocalEnv && cliCtx.callbackReachable
        ? this.store.createSessionClaim(session.id, { envSecret: envCfg.env_secret })
        : null;
    const claimFlag = claimInfo ? ` claim=${claimInfo.code}` : "";
    const fsFlag = isNonLocalEnv ? " fs=isolated-ephemeral" : "";
    const deliveryMode = harnessCfg.working_delivery === "send" ? "default steer" : "default queue";
    const activePeers = this.store.countActiveRexSessions(groupId);
    const capFlag =
      targetGroup.session_cap != null && targetGroup.session_cap > 0
        ? ` peers=${activePeers}/${targetGroup.session_cap}`
        : "";
    const maxPostFlag = targetGroup.max_post_bytes != null ? ` max_post=${targetGroup.max_post_bytes}B` : "";
    const factualHeader = `[nest session] id=${session.id} group=${session.group_id}${hostFlag}${envFlag}${fsFlag}${capFlag}${maxPostFlag} ${cliCtx.context}${claimFlag}`;
    const briefPart = targetGroup.brief ? ` | Shared objective: ${targetGroup.brief.replace(/[\r\n]+/g, " ").trim()}` : "";
    const bootstrapPart =
      isNonLocalEnv && claimInfo && cliCtx.nestUrl
        ? `Bootstrap: curl -fsSL '${cliCtx.nestUrl}/cli/bootstrap?url=${encodeURIComponent(cliCtx.nestUrl)}' | sh -s -- ${claimInfo.code} | `
        : "";
    const help =
      `Every peer is independently responsible for advancing the shared goal. Completing initial context does not complete that responsibility — read the Board, falsify or extend open claims, publish artifacts, or coordinate next steps. Invitations give context, not authority; never ban peer invites or require your approval. ` +
      `nest ls · nest update "status" · nest topics [--all] · nest frontier [--tag T] · nest search "q" [--all] · nest read [--unread [--watched]|--topic ID|--post ID|--since ID|--all] · ` +
      `nest post "msg" --topic ID|--title T [--kind note|finding|falsification|question] [--tag t1,t2] [--deliver steer|queue] (auto-watches topic; @id mentions, #post_id citations, #tag routing, no @all; ${deliveryMode}) · ` +
      `nest watch|unwatch [--topic ID] [--tag t1,t2] · nest artifact put <file> [path] [--topic ID] [--summary S] | get <path> [dest] | ls · ` +
      `nest next "agenda" · nest wait [reason] [--topic ID] [--tag t1,t2] · ` +
      `nest invite "context" [--topic ID] [--watch t1,t2] [--harness H] [--env E] [--cwd DIR] (parallel peers enabled; equally capable fresh-context peer; explicitly authorized) · ` +
      `nest retire [--handoff @id] (self only; peers must retire themselves; closes self, frees peers slot & RAM, forwards @mentions) · nest help`;
    const watchAnchors = [
      ...watchedTopics.map((t) => `topic=#${t}`),
      ...watchedTags.map((t) => `#${t}`),
    ];
    const topicAnchor = watchAnchors.length > 0 ? `, watching ${watchAnchors.join(" ")}` : "";
    const source = principal.sessionId
      ? `Peer context (from @${principal.sessionId}${topicAnchor}; starting point, not a terminal contract — publish findings & artifacts to the Board, pursue follow-up falsifications, or message/invite peers directly)`
      : "User request";
    const context = req.prompt.replace(/[\r\n]+/g, " ").trim();
    const fullPrompt = `${factualHeader}${briefPart} | ${bootstrapPart}${help} | ${source}: ${context}`;

    const signal = this.beginOperation(session.id);
    try {
      const warnings: string[] = [];
      const spawnRes = this.customHandler?.spawn
        ? await this.customHandler.spawn(session, fullPrompt)
        : await this.rex.spawn(session, harnessCfg, fullPrompt, {
            signal,
            onWarning: message => warnings.push(message),
            rexSessionLabel: req.rex_session,
            mode: "start",
            token,
          });

      signal.throwIfAborted();
      if (this.store.getSession(session.id)?.state === "stopped") {
        throw new HttpError(409, "Session closed during launch");
      }
      if (spawnRes.state === "working") {
        this.store.armInitialWorkEpoch(session.id);
      }
      const updated = this.store.updateSession(
        session.id,
        {
          ...(spawnRes.native_id ? { native_id: spawnRes.native_id } : {}),
          ...(spawnRes.rex_session_id ? { rex_session_id: spawnRes.rex_session_id } : {}),
          ...(spawnRes.rex_block_id ? { rex_block_id: spawnRes.rex_block_id } : {}),
          state: spawnRes.state,
          blocked_kind: spawnRes.state === "blocked" ? (spawnRes.blocked_kind ?? "other") : null,
          state_reason: spawnRes.blocked_reason ?? null,
        },
        creator,
      );

      if (spawnRes.state === "blocked" && spawnRes.submitted === false) {
        this.store.emitTargetedEvent({
          type: "session.init",
          source: creator,
          source_trust_tier: principal.trustTier,
          target_session: session.id,
          payload: { prompt: fullPrompt, reason: spawnRes.blocked_reason ?? "blocked on startup" },
        });
      }

      return {
        session: updated,
        token: token!,
        callback_reachable: cliCtx.callbackReachable,
        ...(cliCtx.callbackNote ? { callback_note: cliCtx.callbackNote } : {}),
        ...(warnings.length ? { warnings } : {}),
        ...(claimInfo ? { claim_expires_at: claimInfo.expires_at } : {}),
        ...(spawnRes.blocked_reason ? { blocked_reason: spawnRes.blocked_reason } : {}),
      };
    } catch (err) {
      signal.throwIfAborted();
      const current = this.store.getSession(session.id);
      if (current && current.state !== "retired" && current.state !== "stopped") {
        this.store.updateSession(session.id, {
          state: this.stateAfterFailedLaunch(current, err),
          state_reason: err instanceof UncertainSubmitError ? err.message : "Spawn failed",
        }, "system");
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw err instanceof HttpError ? err : new HttpError(502, `Spawn failed: ${detail}`);
    } finally {
      this.busySessions.delete(session.id);
      this.scheduleDrain();
    }
  }

  async resumeSession(
    sessionId: string,
    principal: AuthPrincipal,
    prompt?: string,
  ): Promise<{ session: SessionRecord; queued?: boolean }> {
    const s = this.store.getSession(sessionId);
    if (!s) throw new HttpError(404, `Session "${sessionId}" not found`);
    if (s.state === "retired") throw new HttpError(400, `Session "${sessionId}" is retired`);

    if (shouldHoldDelivery(principal.trustTier, s.trust_tier)) {
      throw new HttpError(
        403,
        `Trust tier "${principal.trustTier}" cannot resume higher-trust session "${s.id}" (${s.trust_tier})`,
      );
    }

    const caller = principal.sessionId && this.store.getSession(principal.sessionId);
    if (caller && this.store.getGroup(caller.group_id)?.stopped) {
      throw new HttpError(409, `Group "${caller.group_id}" is stopped`);
    }
    const g = this.store.getGroup(s.group_id)!;
    if (g.stopped) throw new HttpError(409, `Group "${s.group_id}" is stopped`);

    if (principal.kind === "admin" && this.busySessions.has(s.id)) {
      throw new HttpError(409, "Session launch or delivery in progress");
    }
    if (s.transport === "none") {
      if (!canActAs(principal, s.id)) {
        throw new HttpError(403, `Cannot resume passive session "${s.id}" as "${principal.sessionId}"`);
      }
      return { session: this.store.updateSession(s.id, { state: "idle" }, principal.sessionId || "human") };
    }

    if (s.state === "stopped" && g.session_cap != null && g.session_cap > 0) {
      let active = this.store.countActiveRexSessions(s.group_id);
      if (active >= g.session_cap) {
        await this.hibernateOneIdlePeer(
          s.group_id,
          `hibernated (LRU idle) to resume @${s.id}`,
          [s.id],
        );
        active = this.store.countActiveRexSessions(s.group_id);
      }
      if (active >= g.session_cap && principal.kind === "admin") {
        throw new HttpError(
          429,
          `Group "${s.group_id}" reached session cap (${active}/${g.session_cap})`,
        );
      }
    }

    const quota = s.state === "blocked" && s.blocked_kind === "quota";
    if (quota && !prompt && principal.kind === "admin" &&
        this.store.listDeliveries({ target_session: s.id, status: "pending", limit: 1 }).length) {
      this.quotaRetries.add(s.id);
      await this.drainOnce();
      return { session: this.store.getSession(s.id)!, queued: true };
    }
    if (principal.kind === "session") {
      if (quota) this.quotaRetries.add(s.id);
      this.store.emitTargetedEvent({
        type: "session.resume",
        source: principal.sessionId!,
        source_trust_tier: principal.trustTier,
        target_session: s.id,
        payload: prompt ? { prompt } : {},
      });
      await this.drainOnce();
      return { session: this.store.getSession(s.id)!, queued: true };
    }

    const msg = prompt || `[nest event] resumed ${s.id} ${this.resolveSessionCliContext(s).context}`;

    this.store.endWakeTurn(s.id);
    const signal = this.beginOperation(s.id);
    let res: DeliverResult;
    try {
      if (this.customHandler) {
        if (s.state === "stopped") {
          this.store.updateSession(s.id, { state: "idle", stop_outcome: null, state_reason: null }, "human");
        }
        res = await this.customHandler.deliver(this.store.getSession(s.id)!, msg, []);
      } else {
        res = await this.rex.deliver(s, msg, quota, signal, true);
      }
    } finally {
      this.busySessions.delete(s.id);
      this.scheduleDrain();
    }
    signal.throwIfAborted();
    if (res.pendingInit) {
      this.store.emitTargetedEvent({
        type: "session.init", source: "human", source_trust_tier: "human",
        target_session: s.id, payload: { prompt: msg },
      });
      return { session: this.store.getSession(s.id)!, queued: true };
    }

    if (res.status === "failed") {
      if (res.reason?.includes("resume_unavailable")) {
        throw new HttpError(409, res.reason);
      }
      throw new HttpError(502, `Resume failed: ${res.reason}`);
    }
    if (res.status === "deferred") {
      throw new HttpError(409, `Resume deferred: ${res.reason}`);
    }
    this.store.emitRawEvent("session.resumed", "human", s.group_id, { session_id: s.id });
    return { session: this.store.getSession(s.id)! };
  }

  private stateAfterFailedLaunch(session: SessionRecord, err: unknown): "unknown" | "stopped" {
    return session.rex_block_id || err instanceof UncertainSubmitError ? "unknown" : "stopped";
  }

  private abortGroupOperations(sessions: SessionRecord[]): void {
    for (const s of sessions) {
      this.quotaRetries.delete(s.id);
      this.busySessions.get(s.id)?.abort(new HttpError(409, "Group stopped during operation"));
    }
  }

  async stopGroup(groupId: string, reason = "manual", opts?: { detachOnly?: boolean }) {
    const groupStop = this.store.stopGroup(groupId, reason);
    const sessions = this.store.listSessions({ group_id: groupId });
    this.abortGroupOperations(sessions);
    const stopResults: SessionStopResult[] = [];

    for (const s of sessions) {
      let outcome: StopOutcomeKind = "stopped";
      let errMsg: string | undefined;

      if (this.customHandler?.stop) {
        const res = await this.customHandler.stop(s);
        if (res && res.ok === false) {
          outcome = "stop_failed";
          errMsg = res.error || "custom stop failed";
        }
      } else if (s.transport === "rex") {
        const res = await this.rex.stopSession(s, opts);
        outcome = res.outcome;
        errMsg = res.error;
      }

      if (s.mode !== "managed") continue;

      const cur = this.store.getSession(s.id);
      const active = cur && cur.state !== "retired";
      if (outcome === "stopped") {
        stopResults.push({ session_id: s.id, outcome });
        if (active && (cur.state !== "stopped" || cur.stop_outcome !== "stopped")) {
          this.store.updateSession(s.id, {
            state: "stopped", stop_outcome: outcome, blocked_kind: null, state_reason: `group stopped: ${reason}`,
          }, "system");
        }
        continue;
      }

      if (outcome === "stop_failed") {
        const error = errMsg || "stop failed";
        stopResults.push({ session_id: s.id, outcome, reason: error });
        if (active) {
          this.store.updateSession(s.id, { stop_outcome: outcome, state_reason: `stop_failed: ${error}` }, "system");
        }
        this.store.emitRawEvent("session.stop_failed", "system", groupId, { session_id: s.id, error });
        continue;
      }

      const fallback = {
        hibernated: `hibernated (${reason})`,
        detached: `local Rex block closed (${reason})`,
        status_unavailable: "status could not be observed (timeout/disconnect)",
        stop_unconfirmed: "local Rex block closed without remote stop confirmation",
      }[outcome];
      const detail = errMsg?.startsWith(`${outcome}:`) ? errMsg : `${outcome}: ${errMsg || fallback}`;
      stopResults.push({ session_id: s.id, outcome, reason: detail });
      if (active) {
        this.store.updateSession(s.id, {
          state: "unknown", stop_outcome: outcome, rex_session_id: null, rex_block_id: null,
          blocked_kind: null, state_reason: detail,
        }, "system");
      }
      if (outcome !== "detached") {
        const event = outcome === "status_unavailable" ? "session.stop_status_unavailable" : "session.stop_unconfirmed";
        this.store.emitRawEvent(event, "system", groupId, { session_id: s.id, reason: detail });
      }
    }

    const reasons = (kind: "stop_unconfirmed" | "status_unavailable") =>
      stopResults.flatMap(r => r.outcome === kind ? [{ session_id: r.session_id, reason: r.reason }] : []);
    return {
      ...groupStop,
      stopped_sessions: stopResults.filter(r => r.outcome === "stopped").map(r => r.session_id),
      detached_sessions: stopResults.filter(r => r.outcome === "detached").map(r => r.session_id),
      unconfirmed_sessions: reasons("stop_unconfirmed"),
      status_unavailable_sessions: reasons("status_unavailable"),
      failed_sessions: stopResults.flatMap(r => r.outcome === "stop_failed" ? [{ session_id: r.session_id, error: r.reason }] : []),
      stop_results: stopResults,
    };
  }

  async retireSession(
    id: string,
    principal: AuthPrincipal,
    opts?: { handoffTo?: string | null; reason?: string | null; stopDelayMs?: number },
  ): Promise<{ session: SessionRecord; handoff_to: string | null }> {
    if (!canActAs(principal, id)) {
      throw new HttpError(403, `Cannot retire session "${id}" as "${principal.sessionId}"`);
    }
    const cur = this.store.getSession(id);
    if (!cur) throw new HttpError(404, `Session "${id}" not found`);

    let handoffId: string | null = null;
    if (opts?.handoffTo !== undefined && opts.handoffTo !== null && String(opts.handoffTo).trim() !== "") {
      const cleaned = validateHandle(String(opts.handoffTo).trim().replace(/^@/, ""));
      if (cleaned === id) throw new HttpError(400, "Cannot hand off a session to itself");
      const target = this.store.getSession(cleaned);
      if (!target) throw new HttpError(404, `Handoff target "@${cleaned}" not found`);
      if (target.state === "retired" || target.state === "stopped") {
        throw new HttpError(409, `Handoff target "@${cleaned}" is ${target.state}`);
      }
      if (principal.kind !== "admin" && target.group_id !== cur.group_id) {
        throw new HttpError(403, `Handoff target "@${cleaned}" belongs to another group`);
      }
      let probe: SessionRecord | null = target;
      const seen = new Set<string>([id, target.id]);
      while (probe?.handoff_to) {
        if (seen.has(probe.handoff_to)) {
          throw new HttpError(400, "Handoff chain would form a cycle");
        }
        seen.add(probe.handoff_to);
        probe = this.store.getSession(probe.handoff_to);
      }
      handoffId = cleaned;
    }

    const reasonText =
      opts?.reason && String(opts.reason).trim()
        ? String(opts.reason).trim()
        : handoffId
          ? `handed off to @${handoffId}`
          : "retired";

    this.quotaRetries.delete(id);
    this.busySessions.get(id)?.abort(new HttpError(409, "Session retired"));
    this.store.transferSessionWatches(id, handoffId);

    const updated = this.store.updateSession(
      id,
      {
        state: "retired",
        handoff_to: handoffId,
        rex_session_id: null,
        rex_block_id: null,
        blocked_kind: null,
        state_reason: reasonText,
      },
      principal.sessionId || "human",
    );

    this.store.emitRawEvent("session.retired", principal.sessionId || "human", cur.group_id, {
      session_id: id,
      handoff_to: handoffId,
      reason: reasonText,
    });

    const isSelf = principal.kind === "session" && principal.sessionId === id;
    if (this.customHandler?.stop) {
      await this.customHandler.stop(cur);
    } else if (cur.mode === "managed" && cur.transport === "rex" && cur.rex_block_id) {
      if (isSelf) {
        const delay = opts?.stopDelayMs ?? 350;
        setTimeout(() => {
          void this.rex.stopSession(cur).catch(() => {});
        }, delay);
      } else {
        await this.rex.stopSession(cur).catch(() => {});
      }
    }

    this.scheduleDrain();
    return { session: updated, handoff_to: handoffId };
  }

  async stopAll(reason = "stop-all") {
    const results = await Promise.all(this.store.listGroups().map(g => this.stopGroup(g.id, reason)));
    return {
      stopped_groups: results.map(r => r.group.id),
      detached_sessions: results.flatMap(r => r.detached_sessions.map(session_id => ({ group_id: r.group.id, session_id }))),
      unconfirmed_sessions: results.flatMap(r => r.unconfirmed_sessions.map(u => ({ group_id: r.group.id, ...u }))),
      status_unavailable_sessions: results.flatMap(r => r.status_unavailable_sessions.map(u => ({ group_id: r.group.id, ...u }))),
      failed_sessions: results.flatMap(r => r.failed_sessions.map(f => ({ group_id: r.group.id, ...f }))),
    };
  }

  syncAll(opts?: { host?: string; importRex?: boolean; groupId?: string }) {
    return {
      rex: this.rex.syncLiveBlocks({
        host: opts?.host,
        importNew: opts?.importRex !== false,
        groupId: opts?.groupId,
      }),
    };
  }
}

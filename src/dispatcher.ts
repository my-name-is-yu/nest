import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canActAs, shouldHoldDelivery } from "./auth.ts";
import { EnvironmentRegistry } from "./environments.ts";
import { HarnessRegistry } from "./harnesses.ts";
import { HostRegistry } from "./hosts.ts";
import { saveSessionToken, type NestPaths } from "./paths.ts";
import { UncertainSubmitError, RexRuntime, type RexRunner } from "./rex.ts";
import { HttpError, NestStore, validateHandle } from "./store.ts";
import { UsageService, type UsageProbeRunner } from "./usage.ts";
import {
  MONITOR_REVALUATION_PROMPT,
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

  private readonly quotaRetries = new Set<string>();
  private readonly busySessions = new Map<string, AbortController>();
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
    },
  ) {
    this.customHandler = opts?.customHandler ?? null;
    this.publicNestUrl = opts?.publicNestUrl ?? process.env.NEST_PUBLIC_URL ?? null;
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
            if (!cur || cur.state === "retired") return;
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
        ev.type === "topic.updated" ||
        ev.type === "session.init" ||
        ev.type === "session.resume" ||
        ev.type === "session.registered" ||
        ev.type === "post.created" ||
        ev.type === "group.resumed" ||
        ev.type === "delivery.approved" ||
        ev.type === "session.state_changed" ||
        ev.type === "host.offline" ||
        ev.type === "host.online" ||
        ev.type === "rex_block_exit" ||
        ev.type === "process.exited" ||
        ev.type.startsWith("external.")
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

  private async runSingleDrainPass(): Promise<boolean> {
    let needsRetry = false;
    const targets = this.store.pendingTargetSessions();
    for (const targetId of targets) {
      if (this.stopped) return false;
      const session = this.store.getSession(targetId);
      if (!session || session.state === "retired" || session.transport === "none") continue;

      if (this.busySessions.has(targetId)) continue;
      const retryQuota = this.quotaRetries.delete(targetId);
      if (session.state === "blocked" && session.blocked_kind === "quota" && !retryQuota) continue;
      if (!this.store.checkCapacity(session.group_id, session).allowed) continue;
      const batch = this.store.claimPendingBatch(targetId, 10);
      if (batch.length === 0) continue;

      const ids = batch.map((d) => d.id);
      const text = this.formatDeliveryPayload(session, batch);

      let result: DeliverResult;
      const signal = this.beginOperation(targetId);
      try {
        if (this.customHandler) {
          result = await this.customHandler.deliver(session, text, batch);
        } else if (session.transport === "rex") {
          result = await this.rex.deliver(session, text, retryQuota, signal);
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
      const parked = this.store.getSession(targetId)?.blocked_kind === "quota";
      if (result.status === "delivered") {
        this.store.completeDeliveries(ids, session.group_id);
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
      if (!group.monitor_enabled || group.stopped || group.last_activity_seq <= group.last_monitor_seq) continue;
      if ([...this.busySessions.keys()].some(id => this.store.getSession(id)?.group_id === group.id)) continue;
      const claim = this.store.claimIdleWake(group.id, s => Boolean(this.customHandler) || this.rex.canWake(s));
      if (!claim) continue;
      const { remaining, ...initial } = claim;
      let wake: typeof initial | undefined = initial;
      while (wake) {
        const { session, id, event, epoch } = wake;
        const signal = this.beginOperation(session.id);
        let result: DeliverResult | undefined;
        try {
          if (!this.store.wakeIsCurrent(session, epoch)) {
            result = undefined;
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
        // Only a definite pre-write rejection can pass this same wake to another target.
        if (!result && !signal.aborted) {
          wake = this.store.nextUnsentWake(id, event, epoch, remaining);
          continue;
        }
        if (signal.aborted || result?.status !== "delivered") {
          if (!result?.uncertain) this.store.endWakeTurn(session.id);
          this.store.cancelDeliveries([id], result?.reason || "Wake interrupted");
        } else {
          this.store.completeDeliveries([id]);
        }
        break;
      }
    }
    return needsRetry;
  }

  private resolveSessionCliContext(session: SessionRecord): {
    context: string;
    callbackReachable: boolean;
    callbackNote?: string;
  } {
    const hostCfg = this.hosts.get(session.host) ?? {
      name: session.host || "local",
      endpoint: session.host && session.host !== "local" ? session.host : null,
    };
    const envCfg = this.environments.resolve(session.environment);
    const isRemoteHost = hostCfg.endpoint !== null;
    const isNonLocalEnv = Boolean(envCfg && envCfg.kind !== "local");
    const urlInfo = this.hosts.resolveEffectiveNestUrl(hostCfg, envCfg, this.nestUrl, this.publicNestUrl);
    const effectiveCli = isNonLocalEnv
      ? (envCfg?.nest_bin || "nest")
      : isRemoteHost
        ? (hostCfg.nest_bin || "nest")
        : this.nestBin;
    // Local processes on either Rex host inherit NEST_URL and NEST_HOME when set.
    const url = isNonLocalEnv && urlInfo.url ? ` url=${urlInfo.url}` : "";
    const post = !isNonLocalEnv && this.harnesses.hasAgyPostRule(session)
      ? " post=unsandboxed (allowed)" : "";
    return {
      context: `cli=${effectiveCli}${url}${post}`,
      callbackReachable: urlInfo.callbackReachable,
      callbackNote: urlInfo.note,
    };
  }

  formatDeliveryPayload(session: SessionRecord, batch: DeliveryRecord[]): string {
    const { context } = this.resolveSessionCliContext(session);
    if (batch.length === 1 && batch[0].event?.type === "session.init") {
      return String(batch[0].event.payload.prompt ?? "");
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
      if (ev.type === "session.init") {
        return `initial_prompt: ${String(p.prompt ?? "")}`;
      }
      return `${ev.type} from=${ev.source} payload=${JSON.stringify(p)}`;
    });

    const summary = parts.join(" | ");
    return `[nest event] ${summary} (${session.id} ${context})`;
  }

  async spawnSession(
    req: SpawnRequest,
    principal: AuthPrincipal,
  ): Promise<{
    session: SessionRecord;
    token: string;
    callback_reachable: boolean;
    callback_note?: string;
    claim_expires_at?: string;
    blocked_reason?: string;
  }> {
    const harnessCfg = this.harnesses.get(req.harness);
    if (!harnessCfg) {
      const available = this.harnesses.list().map((h) => h.name).join(", ");
      throw new HttpError(
        400,
        `Unknown harness "${req.harness}". Configured harnesses: ${available} (edit ${this.paths.harnessesPath} to add new harnesses).`,
      );
    }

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
    const envCfg = this.environments.resolve(req.environment);
    if (!envCfg) {
      const availableEnvs = this.environments.list().map((e) => e.name).join(", ");
      throw new HttpError(
        400,
        `Unknown environment "${req.environment}". Configured environments: ${availableEnvs} (or cloud:<env_id> / remote:<project>; edit ${this.paths.environmentsPath} to add aliases).`,
      );
    }
    if (!this.harnesses.supportsEnvironment(harnessCfg, envCfg)) {
      throw new HttpError(
        400,
        `Harness "${harnessCfg.name}" does not support environment "${envCfg.name}" (kind=${envCfg.kind}).`,
      );
    }
    const environment = envCfg.name;
    const isNonLocalEnv = envCfg.kind !== "local";

    const creator = principal.sessionId || "human";
    const parent = principal.sessionId ? this.store.getSession(principal.sessionId) : null;
    const groupId = req.group_id || parent?.group_id || "default";
    const parentDepth = parent ? parent.spawn_depth : -1;

    const id = validateHandle(req.id || `${harnessCfg.name}-${randomBytes(3).toString("hex")}`);
    // Report conflicts even at capacity. The insert transaction also enforces uniqueness.
    if (this.store.getSession(id)) throw new HttpError(409, `Session "${id}" already exists`);
    const gate = this.store.checkCanSpawn(groupId, parentDepth);
    if (!gate.allowed) {
      throw new HttpError(429, gate.reason || "Spawn blocked by group budget/state");
    }

    // Enforce trust boundary: lower-trust sessions cannot spawn higher-trust sessions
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
      description: req.description || req.prompt.replace(/\s+/g, " ").slice(0, 120),
      state: "idle",
      trust_tier: effectiveTier,
      created_by: creator,
      spawn_depth: Math.max(0, parentDepth + 1),
      issue_token: true,
      create_only: true,
    });

    if (token) saveSessionToken(this.paths, session.id, token);

    // Purely factual identity header (NO workflow/coordination instructions!)
    const cliCtx = this.resolveSessionCliContext(session);
    const hostFlag = hostCfg.name !== "local" ? ` host=${hostCfg.name}` : "";
    const envFlag = environment !== "local" ? ` env=${environment}` : "";
    const claimInfo =
      isNonLocalEnv && cliCtx.callbackReachable
        ? this.store.createSessionClaim(session.id, { envSecret: envCfg.env_secret })
        : null;
    const claimFlag = claimInfo ? ` claim=${claimInfo.code}` : "";
    const factualHeader = `[nest session] id=${session.id} group=${session.group_id}${hostFlag}${envFlag} ${cliCtx.context}${claimFlag}`;
    const fullPrompt = `${factualHeader} ${req.prompt.replace(/[\r\n]+/g, " ").trim()}`;

    const signal = this.beginOperation(session.id);
    try {
      const spawnRes = this.customHandler?.spawn
        ? await this.customHandler.spawn(session, fullPrompt)
        : await this.rex.spawn(session, harnessCfg, fullPrompt, {
            signal,
            rexSessionLabel: req.rex_session,
            mode: "start",
            token,
          });

      signal.throwIfAborted();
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

      // Only a pre-submit block has an initial prompt left to deliver.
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
        ...(claimInfo ? { claim_expires_at: claimInfo.expires_at } : {}),
        ...(spawnRes.blocked_reason ? { blocked_reason: spawnRes.blocked_reason } : {}),
      };
    } catch (err) {
      signal.throwIfAborted();
      // Once a block exists, a failed launch RPC does not prove that the process exited.
      const current = this.store.getSession(session.id);
      if (current && current.state !== "retired" && current.state !== "stopped") {
        this.store.updateSession(session.id, {
          state: current.rex_block_id || err instanceof UncertainSubmitError ? "unknown" : "stopped",
          state_reason: err instanceof UncertainSubmitError ? err.message : "Spawn failed",
        }, "system");
      }
      throw err instanceof HttpError ? err : new HttpError(502, `Spawn failed: ${String(err)}`);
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

    const g = this.store.getGroup(s.group_id)!;
    if (g.stopped) throw new HttpError(409, `Group "${s.group_id}" is stopped`);

    const gate = this.store.checkCapacity(s.group_id, s);
    if (!gate.allowed) throw new HttpError(429, gate.reason!);
    if (principal.kind === "admin" && this.busySessions.has(s.id)) {
      throw new HttpError(409, "Session launch or delivery in progress");
    }
    if (s.transport === "none") {
      if (!canActAs(principal, s.id)) {
        throw new HttpError(403, `Cannot resume passive session "${s.id}" as "${principal.sessionId}"`);
      }
      return { session: this.store.updateSession(s.id, { state: "idle" }, principal.sessionId || "human") };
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
      res = this.customHandler
        ? await this.customHandler.deliver(s, msg, [])
        : await this.rex.deliver(s, msg, quota, signal);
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

  async interruptGroupSessions(
    groupId: string,
    reason = "manual",
    opts?: { detachOnly?: boolean },
  ): Promise<{
    stopped: string[];
    detached: string[];
    unconfirmed: { session_id: string; reason: string }[];
    status_unavailable: { session_id: string; reason: string }[];
    failed: { session_id: string; error: string }[];
    stop_results: SessionStopResult[];
  }> {
    const sessions = this.store.listSessions({ group_id: groupId });
    // Invalidate the whole group before awaiting the first stop, even if it resumes immediately.
    for (const s of sessions) {
      this.quotaRetries.delete(s.id);
      this.busySessions.get(s.id)?.abort(new HttpError(409, "Group stopped during operation"));
    }
    const stopped: string[] = [];
    const detached: string[] = [];
    const unconfirmed: { session_id: string; reason: string }[] = [];
    const statusUnavailable: { session_id: string; reason: string }[] = [];
    const failed: { session_id: string; error: string }[] = [];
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

      stopResults.push({
        session_id: s.id,
        outcome,
        ...(errMsg ? { reason: errMsg } : {}),
      });

      const cur = this.store.getSession(s.id);
      if (outcome === "stopped") {
        if (cur && cur.state !== "retired" && (cur.state !== "stopped" || cur.stop_outcome !== "stopped")) {
          this.store.updateSession(
            s.id,
            {
              state: "stopped",
              stop_outcome: "stopped",
              blocked_kind: null,
              state_reason: `group stopped: ${reason}`,
            },
            "system",
          );
        }
        stopped.push(s.id);
      } else if (outcome === "detached") {
        const dReason = errMsg?.startsWith("detached:")
          ? errMsg
          : `detached: local Rex block closed (${reason})`;
        if (cur && cur.state !== "retired") {
          this.store.updateSession(
            s.id,
            {
              state: "unknown",
              stop_outcome: "detached",
              rex_session_id: null,
              rex_block_id: null,
              blocked_kind: null,
              state_reason: dReason,
            },
            "system",
          );
        }
        detached.push(s.id);
      } else if (outcome === "status_unavailable") {
        const sReason = errMsg?.startsWith("status_unavailable:")
          ? errMsg
          : `status_unavailable: ${errMsg || "status could not be observed (timeout/disconnect)"}`;
        if (cur && cur.state !== "retired") {
          this.store.updateSession(
            s.id,
            {
              state: "unknown",
              stop_outcome: "status_unavailable",
              rex_session_id: null,
              rex_block_id: null,
              blocked_kind: null,
              state_reason: sReason,
            },
            "system",
          );
        }
        statusUnavailable.push({ session_id: s.id, reason: sReason });
        this.store.emitRawEvent("session.stop_status_unavailable", "system", groupId, {
          session_id: s.id,
          reason: sReason,
        });
      } else if (outcome === "stop_unconfirmed") {
        const uReason = errMsg?.startsWith("stop_unconfirmed:")
          ? errMsg
          : `stop_unconfirmed: ${errMsg || "local Rex block closed without remote stop confirmation"}`;
        if (cur && cur.state !== "retired") {
          this.store.updateSession(
            s.id,
            {
              state: "unknown",
              stop_outcome: "stop_unconfirmed",
              rex_session_id: null,
              rex_block_id: null,
              blocked_kind: null,
              state_reason: uReason,
            },
            "system",
          );
        }
        unconfirmed.push({ session_id: s.id, reason: uReason });
        this.store.emitRawEvent("session.stop_unconfirmed", "system", groupId, {
          session_id: s.id,
          reason: uReason,
        });
      } else {
        const failReason = errMsg || "stop failed";
        if (cur && cur.state !== "retired") {
          this.store.updateSession(
            s.id,
            {
              stop_outcome: "stop_failed",
              state_reason: `stop_failed: ${failReason}`,
            },
            "system",
          );
        }
        failed.push({ session_id: s.id, error: failReason });
        this.store.emitRawEvent("session.stop_failed", "system", groupId, {
          session_id: s.id,
          error: failReason,
        });
      }
    }
    return {
      stopped,
      detached,
      unconfirmed,
      status_unavailable: statusUnavailable,
      failed,
      stop_results: stopResults,
    };
  }

  async stopGroup(groupId: string, reason = "manual", opts?: { detachOnly?: boolean }) {
    const res = this.store.stopGroup(groupId, reason);
    const outcome = await this.interruptGroupSessions(groupId, reason, opts);
    return {
      ...res,
      stopped_sessions: outcome.stopped,
      detached_sessions: outcome.detached,
      unconfirmed_sessions: outcome.unconfirmed,
      status_unavailable_sessions: outcome.status_unavailable,
      failed_sessions: outcome.failed,
      stop_results: outcome.stop_results,
    };
  }

  async stopAll(reason = "stop-all") {
    const groups = this.store.listGroups();
    const stopped: string[] = [];
    const detached: { group_id: string; session_id: string }[] = [];
    const unconfirmed: { group_id: string; session_id: string; reason: string }[] = [];
    const statusUnavailable: { group_id: string; session_id: string; reason: string }[] = [];
    const failed: { group_id: string; session_id: string; error: string }[] = [];
    // Start every stop before waiting for slow hosts in any one group.
    const results = await Promise.all(groups.map(g => this.stopGroup(g.id, reason)));
    for (const [i, g] of groups.entries()) {
      const r = results[i];
      stopped.push(g.id);
      for (const sid of r.detached_sessions) detached.push({ group_id: g.id, session_id: sid });
      for (const u of r.unconfirmed_sessions) unconfirmed.push({ group_id: g.id, ...u });
      for (const su of r.status_unavailable_sessions) statusUnavailable.push({ group_id: g.id, ...su });
      for (const f of r.failed_sessions) {
        failed.push({ group_id: g.id, ...f });
      }
    }
    return {
      stopped_groups: stopped,
      detached_sessions: detached,
      unconfirmed_sessions: unconfirmed,
      status_unavailable_sessions: statusUnavailable,
      failed_sessions: failed,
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

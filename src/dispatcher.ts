import { materialize, directory } from "./cas.ts";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { canActAs, shouldHoldDelivery } from "./auth.ts";
import { EnvironmentRegistry } from "./environments.ts";
import { HarnessRegistry } from "./harnesses.ts";
import { HostRegistry } from "./hosts.ts";
import { saveSessionToken, type NestPaths } from "./paths.ts";
import { UncertainSubmitError, RexRuntime, type RexRunner } from "./rex.ts";
import { HttpError, NestStore, validateHandle } from "./store.ts";
import { UsageService, type UsageProbeRunner } from "./usage.ts";
import {
  type AuthPrincipal,
  type BlockedKind,
  type DeliveryRecord,
  type DeliverResult,
  type EnvironmentConfig,
  type HarnessConfig,
  type HostConfig,
  type GroupRecord,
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
  stop?: (
    session: SessionRecord,
  ) => Promise<{ ok: boolean; error?: string } | void> | { ok: boolean; error?: string } | void;
}

// Rex reopens hibernated blocks through its own spawn path. Bind the same
// per-workspace environment on both initial launch and reopen.
class WorkspaceRex extends RexRuntime {
  override spawn(...args: Parameters<RexRuntime["spawn"]>) {
    const [session, cfg, prompt, opts] = args;
    if (
      session.mode === "managed" &&
      session.host === "local" &&
      session.environment === "local" &&
      session.cwd
    ) {
      const env = {
        ...cfg.env,
        NEST_WORK_DIR: session.cwd,
        NEST_INPUT_DIR: join(dirname(session.cwd), "input"),
      };
      return super.spawn(session, { ...cfg, env }, prompt, opts);
    }
    return super.spawn(...args);
  }
}

export class Dispatcher {
  public harnesses: HarnessRegistry;
  public hosts: HostRegistry;
  public environments: EnvironmentRegistry;
  public rex: RexRuntime;
  public usage: UsageService;
  public publicNestUrl: string | null;
  public idleHibernationGraceMs: number;
  public drainConcurrency = 8;

  private readonly quotaRetries = new Set<string>();
  private readonly busySessions = new Map<string, AbortController>();
  private capLock: Promise<void> = Promise.resolve();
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
    },
  ) {
    this.customHandler = opts?.customHandler ?? null;
    this.publicNestUrl = opts?.publicNestUrl ?? process.env.NEST_PUBLIC_URL ?? null;
    this.idleHibernationGraceMs = opts?.idleHibernationGraceMs ?? 45_000;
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

    this.rex = new WorkspaceRex(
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
        onBlockExit: (payload) => {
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
      remoteProbe: (hostName, script, timeoutMs) => this.rex.runEphemeralProbe(hostName, script, timeoutMs),
      isHostOnline: (hostName) => this.rex.probeHost(hostName).online,
    });
  }

  async start(): Promise<{ rex: boolean }> {
    this.stopped = false;
    this.store.recoverInflightDeliveries();
    const rexOk = this.rex.start();

    this.unsubStore = this.store.onEvent((ev) => {
      if (
        ev.type === "workspace.emit" ||
        ev.type === "session.init" ||
        ev.type === "session.resume" ||
        ev.type === "session.registered" ||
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

  private async withCapLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.capLock;
    let release!: () => void;
    this.capLock = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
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
      const staged = new Map<string, number>();
      const failedTargets = new Set<string>();
      try {
        do {
          this.drainAgain = false;
          passes++;
          const retryAt = await this.runSingleDrainPass(staged, failedTargets);
          if (this.retryTimer) clearTimeout(this.retryTimer);
          this.retryTimer = null;
          if (Number.isFinite(retryAt)) this.scheduleRetry(Math.max(0, retryAt - Date.now()));
        } while (!this.stopped && this.drainAgain && passes < 5);
        if (this.drainAgain && !this.stopped && !this.retryTimer) this.scheduleRetry(250);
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
    const candidates = this.store.findHibernatableCandidates(groupId, this.idleHibernationGraceMs, [
      ...this.busySessions.keys(),
      ...excludeSessionIds,
    ]);
    for (const victim of candidates) {
      if (this.stopped) return null;
      if (!this.canSafelyResumeSession(victim)) continue;
      const signal = this.beginOperation(victim.id);
      try {
        const fresh = this.store.getSession(victim.id);
        if (!fresh || fresh.state !== "idle") continue;
        if (
          this.store.listDeliveries({ target_session: victim.id, status: "pending", limit: 1 }).length > 0
        ) {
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

  private async drainTargetSession(
    targetId: string,
    failedTargets: Set<string>,
    capacityLocked = false,
  ): Promise<boolean> {
    if (this.stopped) return false;
    let session = this.store.getSession(targetId);
    if (!session || session.state === "retired" || session.transport === "none") return false;

    if (this.busySessions.has(targetId)) return false;

    const isHibernated = session.state === "stopped" && session.stop_outcome === "hibernated";
    // Keep the slot locked through reopen, including the first active state update.
    if (!capacityLocked && session.state === "stopped" && this.store.getGroup(session.group_id)?.session_cap)
      return this.withCapLock(() => this.drainTargetSession(targetId, failedTargets, true));

    const retryQuota = this.quotaRetries.delete(targetId);
    if (session.state === "blocked" && session.blocked_kind === "quota" && !retryQuota) return false;
    const batch = this.store.claimPendingBatch(targetId, 10);
    if (batch.length === 0) return false;

    const ids = batch.map((d) => d.id);
    const explicitResume = batch.some((d) => d.event?.type === "session.resume");
    const effectiveResume = explicitResume || isHibernated;

    if (session.state === "stopped" && effectiveResume) {
      const targetGroup = this.store.getGroup(session.group_id);
      if (targetGroup?.session_cap != null && targetGroup.session_cap > 0) {
        let active = this.store.countActiveRexSessions(session!.group_id);
        if (active >= targetGroup.session_cap!) {
          await this.hibernateOneIdlePeer(
            session!.group_id,
            `hibernated (LRU idle) to resume ${session!.id}`,
            [session!.id],
          );
          active = this.store.countActiveRexSessions(session!.group_id);
        }
        if (active >= targetGroup.session_cap) {
          const tx = this.store.db.transaction(() => {
            for (const id of ids) {
              this.store.db
                .query(
                  `UPDATE deliveries SET status = 'pending', attempts = MAX(0, attempts - 1), last_error = ? WHERE id = ?`,
                )
                .run(`waiting for group "${session!.group_id}" session_cap capacity`, id);
            }
          });
          tx();
          return true;
        }
      }
    }

    const hasSteer = batch.some((d) => d.event?.payload?.delivery_mode === "steer");
    const allQueue = batch.length > 0 && batch.every((d) => d.event?.payload?.delivery_mode === "queue");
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
        result = await this.rex.deliver(
          session,
          text,
          retryQuota,
          signal,
          effectiveResume,
          workingDeliveryOverride,
          ids,
        );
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
      return false;
    }
    const current = this.store.getSession(targetId);
    const closedDuringResume = session.state !== "stopped" || session.rex_block_id !== current?.rex_block_id;
    if (
      (!effectiveResume || closedDuringResume) &&
      !result.uncertain &&
      current?.state === "stopped" &&
      result.status !== "delivered"
    ) {
      this.store.cancelDeliveries(ids, "Session ended before delivery");
      return false;
    }
    const parked = this.store.getSession(targetId)?.blocked_kind === "quota";
    if (result.status === "delivered") {
      if (!result.pendingConfirm) {
        this.store.completeDeliveries(ids, session.group_id);
      }
      if (isHibernated) {
        this.store.emitRawEvent("session.resumed", "system", session.group_id, {
          session_id: session.id,
          auto_resumed: true,
        });
      }
      return false;
    }
    if (result.status === "deferred") {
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
      return !parked;
    }
    failedTargets.add(targetId);
    this.store.requeueOrFailDeliveries(ids, result.reason || "delivery error", Boolean(result.permanent));
    return !result.permanent && !parked;
  }

  private async runSingleDrainPass(staged: Map<string, number>, failedTargets: Set<string>): Promise<number> {
    let needsRetry = false;
    const retryAt =
      Date.now() +
      (this.store.stageWakes(new Set([...this.busySessions.keys(), ...failedTargets]), staged) ?? Infinity);
    const targets = this.store.pendingTargetSessions();
    if (targets.length > 0) {
      let nextIdx = 0;
      const concurrency = Math.min(targets.length, Math.max(1, this.drainConcurrency));
      const workers = Array.from({ length: concurrency }, async () => {
        while (!this.stopped) {
          const i = nextIdx++;
          if (i >= targets.length) break;
          if (await this.drainTargetSession(targets[i], failedTargets)) {
            needsRetry = true;
          }
        }
      });
      await Promise.all(workers);
    }

    return needsRetry ? Math.min(retryAt, Date.now() + 2000) : retryAt;
  }

  private resolveSessionCliContext(session: SessionRecord): {
    command: string;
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
      ? envCfg?.nest_bin || "nest"
      : isRemoteHost
        ? hostCfg.nest_bin || "nest"
        : this.nestBin;
    const url = !inheritsHostEnv && urlInfo.url ? ` url=${urlInfo.url}` : "";
    const quotedCli = "'" + effectiveCli.replaceAll("'", "'\\''") + "'";
    return {
      command: /^[a-zA-Z0-9_./-]+$/.test(effectiveCli) ? effectiveCli : quotedCli,
      context: `cli=${quotedCli} --as ${session.id}${url}`,
      nestUrl: urlInfo.url,
      callbackReachable: urlInfo.callbackReachable,
      callbackNote: urlInfo.note,
    };
  }

  formatDeliveryPayload(session: SessionRecord, batch: DeliveryRecord[]): string {
    if (batch.length === 1 && batch[0].event?.type === "session.init") {
      return String(batch[0].event.payload.prompt ?? "");
    }

    const prompts = batch.flatMap(({ event }) =>
      event?.type === "session.resume" && typeof event.payload.prompt === "string"
        ? [event.payload.prompt]
        : [],
    );
    if (!batch.some((d) => d.event?.type === "workspace.wake"))
      return prompts.length ? prompts.join("\n") : this.resumeMessage(session);
    const { context } = this.resolveSessionCliContext(session);
    return [`[nest] wake: environment changed (${session.id} ${context})`, ...prompts].join("\n");
  }

  private resumeMessage(s: SessionRecord) {
    return `[nest] session resumed (${s.id} ${this.resolveSessionCliContext(s).context})`;
  }

  private checkForkLimit(g: GroupRecord) {
    const limit = g.max_forks ?? g.session_cap;
    if (
      limit != null &&
      this.store.listSessions({ group_id: g.id, include_retired: true }).filter((x) => x.mode !== "passive")
        .length >= limit
    )
      throw new HttpError(429, "Fork limit reached");
  }

  async forkSession(id: string, source = "self") {
    const s = this.store.session(id);
    const g = this.store.getGroup(s.group_id)!;
    this.checkForkLimit(g);
    const t = source === "clean" || source === "self" ? null : this.store.workspaceTrace(id, source);
    const parent = source === "clean" ? null : (t?.id ?? s.latest_trace_id ?? s.seed_trace_id);
    const seed =
      source === "clean"
        ? g.seed_work_tree_hash
        : (t?.tree_hash ??
          (s.latest_trace_id ? this.store.trace(s.latest_trace_id).tree_hash : s.seed_tree_hash));
    await this.spawnSession(
      {
        group_id: g.id,
        host: s.host,
        harness: s.harness,
        environment: s.environment,
        model: s.model ?? undefined,
      },
      { kind: "session", sessionId: id, trustTier: s.trust_tier },
      { seed, parent },
    );
    if (t) this.store.pullWorkspace(id, t.id);
    return { forked: true, source };
  }

  async spawnSession(
    req: SpawnRequest,
    principal: AuthPrincipal,
    fork?: { seed: string; parent: number | null },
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
      const availableHosts = this.hosts
        .list()
        .map((h) => h.name)
        .join(", ");
      throw new HttpError(
        400,
        `Unknown host "${req.host}". Configured hosts: ${availableHosts} (edit ${this.paths.hostsPath} or run "rex hosts add").`,
      );
    }
    const isRemote = hostCfg.endpoint !== null;

    const creator = principal.sessionId || "human";
    const parent = principal.sessionId ? this.store.getSession(principal.sessionId) : null;
    if (principal.kind === "session") {
      if (!fork || req.prompt || req.description) throw new HttpError(403, "Use a promptless fork");
      if (!parent) throw new HttpError(401, "Caller session not found");
      if (req.group_id && req.group_id.trim() !== parent.group_id) {
        throw new HttpError(
          403,
          `Session "${parent.id}" is isolated to group "${parent.group_id}" and cannot fork into "${req.group_id.trim()}"`,
        );
      }
    }
    const groupId = req.group_id?.trim() || parent?.group_id || "default";
    const existingGroup = this.store.getGroup(groupId);

    const explicitEnv = req.environment?.trim() || "";
    const explicitHarness = req.harness?.trim() || "";
    const requestedEnvName = explicitEnv || existingGroup?.default_env || "local";

    const envCfg = this.environments.resolve(requestedEnvName);
    if (!envCfg) {
      const availableEnvs = this.environments
        .listPublic()
        .map((e) => e.name)
        .join(", ");
      throw new HttpError(
        400,
        `Unknown environment "${requestedEnvName}". Configured environments: ${availableEnvs} (or cloud:<env_id> / remote:<project>; edit ${this.paths.environmentsPath} to add aliases).`,
      );
    }

    const inheritedHarness = parent?.harness && this.harnesses.get(parent.harness) ? parent.harness : "codex";
    let requestedHarness = explicitHarness || inheritedHarness;
    let harnessCfg = this.harnesses.get(requestedHarness);
    if (
      !explicitHarness &&
      envCfg.kind !== "local" &&
      (!harnessCfg || !this.harnesses.supportsEnvironment(harnessCfg, envCfg))
    ) {
      const preferredNames = [...(envCfg.harnesses ?? []), ...this.harnesses.listPublic().map((h) => h.name)];
      const compatible = preferredNames
        .map((name) => this.harnesses.get(name))
        .find((cfg): cfg is HarnessConfig => Boolean(cfg && this.harnesses.supportsEnvironment(cfg, envCfg)));
      if (compatible) {
        requestedHarness = compatible.name;
        harnessCfg = compatible;
      }
    }
    if (!harnessCfg) {
      const available = this.harnesses
        .listPublic()
        .map((h) => h.name)
        .join(", ");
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

    const id = validateHandle(req.id || `${harnessCfg.name}-${randomBytes(3).toString("hex")}`);
    if (this.store.getSession(id)) throw new HttpError(409, `Session "${id}" already exists`);
    if (parent && this.store.getGroup(parent.group_id)?.stopped) {
      throw new HttpError(429, `Group "${parent.group_id}" is stopped`);
    }
    const targetGroup = this.store.ensureGroup(groupId);
    if (targetGroup.stopped) {
      throw new HttpError(429, `Group "${groupId}" is stopped`);
    }
    const requestedTier = req.trust_tier || (principal.trustTier === "untrusted" ? "untrusted" : "standard");
    const effectiveTier =
      principal.trustTier === "untrusted"
        ? "untrusted"
        : principal.kind === "session" && requestedTier === "human"
          ? "standard"
          : requestedTier;

    const root = resolve(req.cwd || join(this.paths.workspacesDir, groupId, id));
    const local = !isNonLocalEnv && !isRemote;
    const defaultCwd = local ? join(root, "work") : req.cwd || hostCfg.default_cwd || "";
    if (!this.customHandler?.spawn && !this.rex.isAvailable()) {
      throw new HttpError(503, "Rex is not available. Start Rex to spawn managed agents.");
    }

    if (local && (hostName !== "local" || environment !== "local"))
      harnessCfg = {
        ...harnessCfg,
        env: { ...harnessCfg.env, NEST_INPUT_DIR: join(root, "input"), NEST_WORK_DIR: defaultCwd },
      };
    const seed = fork?.seed ?? targetGroup.seed_work_tree_hash;
    if (this.busySessions.has(id)) throw new HttpError(409, "Session launch in progress");
    const signal = this.beginOperation(id);
    try {
      const register = async () => {
        signal.throwIfAborted();
        if (targetGroup.session_cap != null && targetGroup.session_cap > 0) {
          let active = this.store.countActiveRexSessions(groupId);
          if (active >= targetGroup.session_cap) {
            await this.hibernateOneIdlePeer(groupId, `hibernated (LRU idle) to free capacity for ${id}`);
            active = this.store.countActiveRexSessions(groupId);
          }
          if (active >= targetGroup.session_cap) {
            throw new HttpError(
              429,
              `Group "${groupId}" reached session cap (${active}/${targetGroup.session_cap}) with no hibernatable idle peers yet`,
            );
          }
        }

        if (fork) this.checkForkLimit(targetGroup);
        signal.throwIfAborted();
        if (this.store.getGroup(groupId)?.stopped) throw new HttpError(429, "Group stopped during launch");
        if (local) {
          const input = join(root, "input");
          if (existsSync(input) || existsSync(defaultCwd))
            throw new HttpError(409, "Workspace already exists");
          directory(root);
          materialize(input, this.store.cas.tree(targetGroup.input_tree_hash), (h) => this.store.cas.read(h));
          materialize(defaultCwd, this.store.cas.tree(seed), (h) => this.store.cas.read(h), false);
          const managed = join(defaultCwd, ".nest");
          directory(managed);
          writeFileSync(
            join(managed, "state.json"),
            JSON.stringify({
              session_id: id,
              group_id: groupId,
              parent_trace_id: fork?.parent ?? null,
              seq: 0,
              input_tree_hash: targetGroup.input_tree_hash,
            }),
          );
        }
        return this.store.registerSession({
          seed_tree_hash: seed,
          seed_trace_id: fork?.parent,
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
      };
      const { session, token } = targetGroup.session_cap
        ? await this.withCapLock(register)
        : await register();
      signal.throwIfAborted();

      if (token) saveSessionToken(this.paths, session.id, token);
      const cliCtx = this.resolveSessionCliContext(session);
      const hostFlag = hostCfg.name !== "local" ? ` host=${hostCfg.name}` : "";
      const envFlag = environment !== "local" ? ` env=${environment}` : "";
      const claimInfo =
        isNonLocalEnv && cliCtx.callbackReachable
          ? this.store.createSessionClaim(session.id, { envSecret: envCfg.env_secret })
          : null;
      const claimFlag = claimInfo ? ` claim=${claimInfo.code}` : "";
      const factualHeader = `[nest session] id=${session.id} group=${session.group_id}${hostFlag}${envFlag} ${cliCtx.context}${claimFlag}`;
      const briefPart = targetGroup.brief
        ? ` | Shared objective: ${targetGroup.brief.replace(/[\r\n]+/g, " ").trim()}`
        : "";
      const bootstrapPart =
        isNonLocalEnv && claimInfo && cliCtx.nestUrl
          ? `Bootstrap: curl -fsSL '${cliCtx.nestUrl.replace(/\/+$/, "")}/cli/bootstrap?url=${encodeURIComponent(cliCtx.nestUrl)}' | sh -s -- ${claimInfo.code} | `
          : "";
      const help = `Workspace: input/ (read-only), work/ (private). Use ${cliCtx.command} emit to publish a snapshot, ${cliCtx.command} log to inspect history, search to find files, diff to compare, pull t<ID> to read under .nest/traces/, or fork [self|t<ID>|--clean] to start a peer. Resting sessions can wake on unseen peer changes.`;
      const fullPrompt =
        factualHeader +
        briefPart +
        " | " +
        bootstrapPart +
        help +
        (!fork && req.prompt ? " | Entry context: " + req.prompt.trim() : "");
      try {
        const warnings: string[] = [];
        const spawnRes = this.customHandler?.spawn
          ? await this.customHandler.spawn(session, fullPrompt)
          : await this.rex.spawn(session, harnessCfg, fullPrompt, {
              signal,
              onWarning: (message) => warnings.push(message),
              rexSessionLabel: req.rex_session,
              mode: "start",
              token,
            });

        signal.throwIfAborted();
        if (this.store.getSession(session.id)?.state === "stopped") {
          throw new HttpError(409, "Session closed during launch");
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
          this.store.updateSession(
            session.id,
            {
              state: this.stateAfterFailedLaunch(current, err),
              state_reason: err instanceof UncertainSubmitError ? err.message : "Spawn failed",
            },
            "system",
          );
        }
        const detail = err instanceof Error ? err.message : String(err);
        throw err instanceof HttpError ? err : new HttpError(502, `Spawn failed: ${detail}`);
      }
    } finally {
      this.busySessions.delete(id);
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
    if (principal.kind === "session") {
      if (!caller) throw new HttpError(401, "Caller session not found");
      if (caller.group_id !== s.group_id) {
        throw new HttpError(
          403,
          `Session "${caller.id}" is isolated to group "${caller.group_id}" and cannot resume "${s.id}" in group "${s.group_id}"`,
        );
      }
    }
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

    const quota = s.state === "blocked" && s.blocked_kind === "quota";
    if (
      quota &&
      !prompt &&
      principal.kind === "admin" &&
      this.store.listDeliveries({ target_session: s.id, status: "pending", limit: 1 }).length
    ) {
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

    const msg = prompt || this.resumeMessage(s);

    const signal = this.beginOperation(s.id);
    let res: DeliverResult;
    try {
      const deliver = async () => {
        signal.throwIfAborted();
        if (s.state === "stopped" && g.session_cap != null && g.session_cap > 0) {
          let active = this.store.countActiveRexSessions(s.group_id);
          if (active >= g.session_cap) {
            await this.hibernateOneIdlePeer(s.group_id, `hibernated (LRU idle) to resume ${s.id}`, [s.id]);
            active = this.store.countActiveRexSessions(s.group_id);
          }
          if (active >= g.session_cap && principal.kind === "admin") {
            throw new HttpError(
              429,
              `Group "${s.group_id}" reached session cap (${active}/${g.session_cap})`,
            );
          }
        }

        if (this.customHandler) {
          if (s.state === "stopped") {
            this.store.updateSession(
              s.id,
              { state: "idle", stop_outcome: null, state_reason: null },
              "human",
            );
          }
          return this.customHandler.deliver(this.store.getSession(s.id)!, msg, []);
        } else {
          return this.rex.deliver(s, msg, quota, signal, true);
        }
      };
      res = s.state === "stopped" && g.session_cap ? await this.withCapLock(deliver) : await deliver();
    } finally {
      this.busySessions.delete(s.id);
      this.scheduleDrain();
    }
    signal.throwIfAborted();
    if (res.pendingInit) {
      this.store.emitTargetedEvent({
        type: "session.init",
        source: "human",
        source_trust_tier: "human",
        target_session: s.id,
        payload: { prompt: msg },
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

    const outcomes = await Promise.all(
      sessions.map(async (s) => {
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

        return { s, outcome, errMsg };
      }),
    );

    for (const { s, outcome, errMsg } of outcomes) {
      if (s.mode !== "managed") continue;

      const cur = this.store.getSession(s.id);
      const active = cur && cur.state !== "retired";
      if (outcome === "stopped") {
        stopResults.push({ session_id: s.id, outcome });
        if (active && (cur.state !== "stopped" || cur.stop_outcome !== "stopped")) {
          this.store.updateSession(
            s.id,
            {
              state: "stopped",
              stop_outcome: outcome,
              blocked_kind: null,
              state_reason: `group stopped: ${reason}`,
            },
            "system",
          );
        }
        continue;
      }

      if (outcome === "stop_failed") {
        const error = errMsg || "stop failed";
        stopResults.push({ session_id: s.id, outcome, reason: error });
        if (active) {
          this.store.updateSession(
            s.id,
            { stop_outcome: outcome, state_reason: `stop_failed: ${error}` },
            "system",
          );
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
        this.store.updateSession(
          s.id,
          {
            state: "unknown",
            stop_outcome: outcome,
            rex_session_id: null,
            rex_block_id: null,
            blocked_kind: null,
            state_reason: detail,
          },
          "system",
        );
      }
      if (outcome !== "detached") {
        const event =
          outcome === "status_unavailable" ? "session.stop_status_unavailable" : "session.stop_unconfirmed";
        this.store.emitRawEvent(event, "system", groupId, { session_id: s.id, reason: detail });
      }
    }

    const reasons = (kind: "stop_unconfirmed" | "status_unavailable") =>
      stopResults.flatMap((r) =>
        r.outcome === kind ? [{ session_id: r.session_id, reason: r.reason }] : [],
      );
    return {
      ...groupStop,
      stopped_sessions: stopResults.filter((r) => r.outcome === "stopped").map((r) => r.session_id),
      detached_sessions: stopResults.filter((r) => r.outcome === "detached").map((r) => r.session_id),
      unconfirmed_sessions: reasons("stop_unconfirmed"),
      status_unavailable_sessions: reasons("status_unavailable"),
      failed_sessions: stopResults.flatMap((r) =>
        r.outcome === "stop_failed" ? [{ session_id: r.session_id, error: r.reason }] : [],
      ),
      stop_results: stopResults,
    };
  }

  async retireSession(
    id: string,
    principal: AuthPrincipal,
    opts?: { reason?: string | null },
  ): Promise<{ session: SessionRecord }> {
    if (!canActAs(principal, id)) {
      throw new HttpError(403, `Cannot retire session "${id}" as "${principal.sessionId}"`);
    }
    const cur = this.store.getSession(id);
    if (!cur) throw new HttpError(404, `Session "${id}" not found`);

    if (principal.kind === "session" && cur.mode === "managed") {
      throw new HttpError(
        403,
        "Managed sessions cannot self-retire; finish your turn to sleep at idle (auto-hibernates at session cap and resumes with full history on new activity)",
      );
    }

    const reasonText = opts?.reason && String(opts.reason).trim() ? String(opts.reason).trim() : "retired";

    this.quotaRetries.delete(id);
    this.busySessions.get(id)?.abort(new HttpError(409, "Session retired"));

    const updated = this.store.updateSession(
      id,
      {
        state: "retired",
        rex_session_id: null,
        rex_block_id: null,
        blocked_kind: null,
        state_reason: reasonText,
      },
      principal.sessionId || "human",
    );

    this.store.emitRawEvent("session.retired", principal.sessionId || "human", cur.group_id, {
      session_id: id,
      reason: reasonText,
    });

    if (this.customHandler?.stop) {
      await this.customHandler.stop(cur);
    } else if (cur.mode === "managed" && cur.transport === "rex" && cur.rex_block_id) {
      await this.rex.stopSession(cur).catch(() => {});
    }

    this.scheduleDrain();
    return { session: updated };
  }

  async stopAll(reason = "stop-all") {
    const results = await Promise.all(this.store.listGroups().map((g) => this.stopGroup(g.id, reason)));
    return {
      stopped_groups: results.map((r) => r.group.id),
      detached_sessions: results.flatMap((r) =>
        r.detached_sessions.map((session_id) => ({ group_id: r.group.id, session_id })),
      ),
      unconfirmed_sessions: results.flatMap((r) =>
        r.unconfirmed_sessions.map((u) => ({ group_id: r.group.id, ...u })),
      ),
      status_unavailable_sessions: results.flatMap((r) =>
        r.status_unavailable_sessions.map((u) => ({ group_id: r.group.id, ...u })),
      ),
      failed_sessions: results.flatMap((r) => r.failed_sessions.map((f) => ({ group_id: r.group.id, ...f }))),
    };
  }

  refreshAll(opts?: { host?: string; importRex?: boolean; groupId?: string }) {
    return {
      rex: this.rex.refreshLiveBlocks({
        host: opts?.host,
        importNew: opts?.importRex !== false,
        groupId: opts?.groupId,
      }),
    };
  }
}

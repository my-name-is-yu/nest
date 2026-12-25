import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { dirname } from "node:path";
import type { SessionRecord, SessionState } from "../types.ts";
import type { AdapterCallbacks, DeliverResult, SpawnResult } from "./types.ts";
import type { NestStore } from "../store.ts";

export class RexAdapter {
  private available = false;
  private globalEventsProc: ChildProcess | null = null;
  private sessionWatchers = new Map<string, ChildProcess>();
  private stopped = false;

  constructor(
    private store: NestStore,
    private cb: AdapterCallbacks,
    private nestUrl: string,
    private nestBin: string,
    private nestHome: string,
    private enabled = true,
  ) {}

  isAvailable(): boolean {
    return this.available;
  }

  start(): boolean {
    if (!this.enabled) {
      this.available = false;
      return false;
    }
    const r = this.runSync(["whoami", "--json"], 5000);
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

  private runSync(args: string[], timeout = 10000): { status: number; stdout: string; stderr: string } {
    const res = spawnSync("rex", args, { encoding: "utf8", timeout });
    return {
      status: res.status ?? 1,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
    };
  }

  private startGlobalEventStream(): void {
    if (this.stopped || !this.available) return;
    const proc = spawn("rex", ["events", "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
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
    const proc = spawn("rex", ["events", "-s", rexSessionId, "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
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

  private handleRexEventLine(line: string): void {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    // Rex wraps block events inside:
    // { type: "session_event", payload: { session_id, event: { type: "block_event", payload: { block_id, name, payload } } } }
    const sessPayload = (raw.payload ?? {}) as Record<string, unknown>;
    const innerEvent = (sessPayload.event ?? raw) as Record<string, unknown>;
    const innerType = String(innerEvent.type ?? "");
    const blockPayload = (innerEvent.payload ?? {}) as Record<string, unknown>;
    const blockId = typeof blockPayload.block_id === "string" ? blockPayload.block_id : null;
    if (!blockId) return;

    const eventKind = String(blockPayload.name ?? blockPayload.event_type ?? blockPayload.type ?? innerType);
    const eventData = (blockPayload.payload ?? blockPayload.event ?? blockPayload.data ?? {}) as Record<string, unknown>;

    if (eventKind === "program_status_changed" || "record" in eventData || Array.isArray(eventData.records)) {
      const rec =
        (eventData.record as Record<string, unknown> | undefined) ??
        (Array.isArray(eventData.records)
          ? (eventData.records[0] as Record<string, unknown> | undefined)
          : undefined);
      const session = this.store.getSessionByRexBlock(blockId);
      if (session && session.state !== "retired" && rec) {
        const mapped = this.mapOscState(String(rec.state ?? ""));
        if (mapped) {
          this.cb.onStateChange(session.id, mapped, "rex_osc7501");
          if (mapped === "idle") this.cb.onActivityReady();
        }
      }
    } else if (eventKind.includes("child_exited") || eventKind.includes("exited") || "exit_code" in eventData) {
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
    const r = this.runSync(
      ["block", "call", "-s", rexSessionId, "-b", rexBlockId, "program_status", "{}"],
      5000,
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

  isHumanFocusedOnBlock(rexSessionId: string, rexBlockId: string): boolean {
    const r = this.runSync(["session", "inspect", rexSessionId, "--json"], 5000);
    if (r.status !== 0 || !r.stdout.trim()) return false;
    try {
      const d = JSON.parse(r.stdout) as Record<string, unknown>;
      const activeWin = d.active_window_id;
      const windows = Array.isArray(d.windows) ? (d.windows as Record<string, unknown>[]) : [];
      const win = windows.find((w) => w.window_id === activeWin);
      if (!win) return false;
      return win.focused_block_id === rexBlockId;
    } catch {
      return false;
    }
  }

  private ensureRexSession(label: string, cwd: string, cmd: string[]): { sessionId: string; blockId: string } {
    const ls = this.runSync(["ls", "--json"], 5000);
    let existingSid: string | null = null;
    if (ls.status === 0 && ls.stdout.trim()) {
      try {
        const parsed = JSON.parse(ls.stdout);
        const list = Array.isArray(parsed) ? parsed : (parsed.sessions ?? parsed.items ?? []);
        const match = (list as Record<string, unknown>[]).find((s) => s.label === label);
        if (match) existingSid = String(match.session_id ?? match.id);
      } catch {}
    }

    if (!existingSid) {
      const cr = this.runSync(["new", label, "--cwd", cwd, "--json", "--", ...cmd], 10000);
      if (cr.status !== 0) {
        throw new Error(`rex new failed: ${cr.stderr.trim()}`);
      }
      const created = JSON.parse(cr.stdout) as Record<string, unknown>;
      const sid = String(created.session_id ?? created.id);
      const bl = JSON.parse(this.runSync(["block", "ls", "-s", sid, "--json"], 5000).stdout);
      const blocks = Array.isArray(bl) ? bl : (bl.blocks ?? bl.items ?? []);
      return { sessionId: sid, blockId: String((blocks[0] as Record<string, unknown>).block_id) };
    }

    const beforeIds = new Set<string>();
    const bBefore = this.runSync(["block", "ls", "-s", existingSid, "--json"], 5000);
    if (bBefore.status === 0 && bBefore.stdout.trim()) {
      const bl = JSON.parse(bBefore.stdout);
      const blocks = Array.isArray(bl) ? bl : (bl.blocks ?? bl.items ?? []);
      for (const b of blocks as Record<string, unknown>[]) beforeIds.add(String(b.block_id));
    }

    const wn = this.runSync(
      ["window", "new", cmd[0] || "agent", "-s", existingSid, "--cwd", cwd, "--json", "--", ...cmd],
      10000,
    );
    if (wn.status !== 0) {
      throw new Error(`rex window new failed: ${wn.stderr.trim()}`);
    }
    const bAfter = JSON.parse(this.runSync(["block", "ls", "-s", existingSid, "--json"], 5000).stdout);
    const afterBlocks = Array.isArray(bAfter) ? bAfter : (bAfter.blocks ?? bAfter.items ?? []);
    const added = (afterBlocks as Record<string, unknown>[]).find(
      (b) => !beforeIds.has(String(b.block_id)),
    );
    if (!added) throw new Error("Failed to locate newly opened Rex block");
    return { sessionId: existingSid, blockId: String(added.block_id) };
  }

  async spawn(
    session: SessionRecord,
    initialPrompt: string,
    opts?: { rexSessionLabel?: string },
  ): Promise<SpawnResult> {
    if (!this.available) throw new Error("Rex server is not available");
    const cwd = session.cwd || process.cwd();
    const label = opts?.rexSessionLabel || `nest-${session.group_id}`;

    const binDir = dirname(this.nestBin);
    const envPrefix = [
      "env",
      `PATH=${binDir}:${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
      `NEST_HOME=${this.nestHome}`,
      `NEST_SESSION_ID=${session.id}`,
      `NEST_URL=${this.nestUrl}`,
      `NEST_BIN=${this.nestBin}`,
    ];

    let cmd: string[];
    if (session.harness === "agy") {
      cmd = [...envPrefix, "agy", "--no-server"];
      const agyMode = process.env.NEST_AGY_MODE || "auto";
      if (agyMode) cmd.push("--mode", agyMode);
      if (session.trust_tier === "untrusted") cmd.push("--sandbox");
      if (process.env.NEST_AGY_SKIP_PERMS === "1" && session.trust_tier !== "untrusted") {
        cmd.push("--dangerously-skip-permissions");
      }
      if (session.model) cmd.push("--model", session.model);
      if (session.native_id) cmd.push("-r", session.native_id);
    } else if (session.harness === "codex") {
      cmd = [...envPrefix, "codex"];
      if (session.model) cmd.push("-m", session.model);
      if (session.native_id) cmd.push("resume", session.native_id);
    } else {
      throw new Error(`Rex spawn does not support harness "${session.harness}"`);
    }

    const { sessionId, blockId } = this.ensureRexSession(label, cwd, cmd);
    this.watchSession(sessionId);
    // Label the block with the Nest session handle for human clarity
    this.runSync(["block", "rename", "-s", sessionId, "-b", blockId, session.id], 3000);

    // Wait up to 15s for OSC 7501 state == "idle" (avoids typing during auth/startup or trust prompt!)
    const deadline = Date.now() + 15000;
    let ready = false;
    let lastMsg: string | null = null;
    while (Date.now() < deadline) {
      const st = this.getBlockProgramStatus(sessionId, blockId);
      lastMsg = st.msg;
      if (st.rawState === "idle") {
        ready = true;
        break;
      }
      await Bun.sleep(300);
    }

    if (!ready) {
      this.runSync(["block", "close", "-s", sessionId, "-b", blockId], 3000);
      throw new Error(
        `Rex block did not reach idle within 15s (still blocked: ${lastMsg ?? "startup/permission prompt"}; use a trusted cwd or open in Rex)`,
      );
    }

    // Send initial prompt as a single sanitized line (safe against accidental mid-text newlines)
    const singleLine = initialPrompt.replace(/[\r\n]+/g, " ").trim();
    const sRes = this.runSync(["send", "-s", sessionId, "-b", blockId, singleLine], 5000);
    if (sRes.status !== 0) {
      throw new Error(`rex send failed: ${sRes.stderr.trim()}`);
    }
    await Bun.sleep(150);
    this.runSync(["send-key", "-s", sessionId, "-b", blockId, "enter"], 5000);

    return {
      rex_session_id: sessionId,
      rex_block_id: blockId,
      state: "working",
    };
  }

  async deliver(session: SessionRecord, line: string): Promise<DeliverResult> {
    if (!this.available) {
      return { status: "deferred", reason: "Rex server unavailable" };
    }
    if (!session.rex_session_id || !session.rex_block_id) {
      return { status: "failed", reason: "Session missing rex_session_id/rex_block_id" };
    }
    this.watchSession(session.rex_session_id);

    const st = this.getBlockProgramStatus(session.rex_session_id, session.rex_block_id);
    if (!st.exists) {
      // If we have native_id and it's a managed session, automatically reopen the TUI tab in Rex!
      if (session.mode === "managed" && session.native_id) {
        try {
          const reopened = await this.spawn(session, line);
          this.store.updateSession(
            session.id,
            {
              rex_session_id: reopened.rex_session_id ?? null,
              rex_block_id: reopened.rex_block_id ?? null,
              state: "working",
            },
            "rex_reopen",
          );
          return { status: "delivered" };
        } catch (e) {
          return { status: "failed", reason: `Rex reopen failed: ${String(e)}` };
        }
      }
      return { status: "failed", reason: "Rex block no longer exists" };
    }

    // Never type into a blocked prompt (auth/permission/question)!
    if (st.rawState === "blocked") {
      return { status: "deferred", reason: `Rex block is blocked (${st.msg ?? "waiting on user"})` };
    }

    // For human-attached panes, avoid clobbering half-typed input when user is focused on that exact pane
    if (
      session.mode === "attached" &&
      this.isHumanFocusedOnBlock(session.rex_session_id, session.rex_block_id)
    ) {
      return { status: "deferred", reason: "Human currently focused on attached Rex pane" };
    }

    const singleLine = line.replace(/[\r\n]+/g, " ").trim();
    const sRes = this.runSync(
      ["send", "-s", session.rex_session_id, "-b", session.rex_block_id, singleLine],
      5000,
    );
    if (sRes.status !== 0) {
      return { status: "failed", reason: `rex send failed: ${sRes.stderr.trim()}` };
    }
    await Bun.sleep(120);
    const eRes = this.runSync(
      ["send-key", "-s", session.rex_session_id, "-b", session.rex_block_id, "enter"],
      5000,
    );
    if (eRes.status !== 0) {
      return { status: "failed", reason: `rex send-key enter failed: ${eRes.stderr.trim()}` };
    }

    return { status: "delivered" };
  }

  closeBlock(session: SessionRecord): void {
    if (!this.available || !session.rex_session_id || !session.rex_block_id) return;
    if (session.mode !== "managed") return; // Never close human's attached tabs!
    this.runSync(["block", "close", "-s", session.rex_session_id, "-b", session.rex_block_id], 5000);
  }

  syncLiveBlocks(opts?: { importNew?: boolean; groupId?: string }): {
    synced: number;
    imported: string[];
  } {
    if (!this.available) return { synced: 0, imported: [] };
    const lsRes = this.runSync(["ls", "--json"], 5000);
    if (lsRes.status !== 0 || !lsRes.stdout.trim()) return { synced: 0, imported: [] };
    let synced = 0;
    const imported: string[] = [];

    try {
      const parsed = JSON.parse(lsRes.stdout);
      const sessions = Array.isArray(parsed) ? parsed : (parsed.sessions ?? parsed.items ?? []);
      for (const s of sessions as Record<string, unknown>[]) {
        const rsid = String(s.session_id ?? s.id ?? "");
        if (!rsid) continue;
        const blRes = this.runSync(["block", "ls", "-s", rsid, "--json"], 5000);
        if (blRes.status !== 0 || !blRes.stdout.trim()) continue;
        const blParsed = JSON.parse(blRes.stdout);
        const blocks = Array.isArray(blParsed) ? blParsed : (blParsed.blocks ?? blParsed.items ?? []);
        for (const b of blocks as Record<string, unknown>[]) {
          const bid = String(b.block_id ?? "");
          if (!bid) continue;
          const st = this.getBlockProgramStatus(rsid, bid);
          const existing = this.store.getSessionByRexBlock(bid);
          if (existing) {
            if (st.state && existing.state !== "retired" && existing.state !== st.state) {
              this.store.updateSession(existing.id, { state: st.state }, "rex_sync");
            }
            synced++;
            continue;
          }
          if (!opts?.importNew) continue;
          if (st.app !== "antigravity" && st.app !== "codex") continue;
          const procRes = this.runSync(["block", "call", "-s", rsid, "-b", bid, "process", "{}"], 5000);
          let cwd = "";
          if (procRes.status === 0 && procRes.stdout.trim()) {
            try {
              const pr = JSON.parse(procRes.stdout) as { foreground?: { cwd?: string } };
              cwd = pr.foreground?.cwd ?? "";
            } catch {}
          }
          const harness = st.app === "antigravity" ? "agy" : "codex";
          const shortBid = bid.replace(/^block:/, "").slice(-6);
          const handle = `${harness}-rex-${shortBid}`;
          this.store.registerSession({
            id: handle,
            group_id: opts.groupId || "default",
            harness,
            mode: "attached",
            transport: "rex_tui",
            rex_session_id: rsid,
            rex_block_id: bid,
            cwd,
            description: st.msg || `${harness} in Rex`,
            state: st.state || "idle",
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

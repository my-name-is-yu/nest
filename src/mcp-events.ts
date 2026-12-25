import { shouldHoldDelivery } from "./auth.ts";
import type { TrustTier } from "./types.ts";
import { Database } from "bun:sqlite";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import { BlockList, isIPv4 } from "node:net";
import type { NestPaths } from "./paths.ts";

const name = "nest.mentioned";
export const mentionEvent = {
  name, description: "A new board post directly mentions your registered Nest session.",
  delivery: ["webhook"],
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  payloadSchema: {
    type: "object", additionalProperties: false, required: ["topic_id", "post_id"],
    properties: { topic_id: { type: "integer" }, post_id: { type: "integer" } },
  },
};

const blocked = new BlockList();
for (const cidr of ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8",
  "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24",
  "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3"]) {
  const [ip, bits] = cidr.split("/");
  blocked.addSubnet(ip, Number(bits));
}

export type Sender = (url: URL, headers: string[], body: string) => Promise<{ status: number; body: string }>;

export const sendWebhook: Sender = async (url, headers, body) => {
  const host = url.hostname;
  const ips = await resolve4(host);
  if (!ips.length || ips.some(ip => !isIPv4(ip) || blocked.check(ip))) throw Error();
  // Pin this connection while preserving SNI. Keep callback paths and headers off argv.
  const config = [`url = ${JSON.stringify(url.href)}`, ...headers.map(h => `header = ${JSON.stringify(h)}`),
    `data-binary = ${JSON.stringify(body)}`].join("\n");
  const proc = Bun.spawn(["curl", "-q", "--silent", "--globoff", "--proxy", "", "--proto", "=https",
    "--resolve", `${host}:443:${ips[0]}`, "--max-time", "8", "--max-filesize", "4096",
    "--write-out", "\n%{http_code}", "--config", "-"],
    { stdin: new Blob([config]), stdout: "pipe", stderr: "ignore" });
  const output = await new Response(proc.stdout).text();
  if (await proc.exited) throw Error();
  return { status: Number(output.slice(-3)), body: output.slice(0, -4) };
};

type Route = {
  id: string; owner: string; session: string; url: string; secret: string;
  previous?: string; verified: number; expires: number; after: number;
};

async function post(send: Sender, route: Route, id: string, payload: object) {
  const body = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const keys = [route.secret];
  if (route.previous && Date.now() < route.verified + 60000) keys.push(route.previous);
  const signatures = keys.map(key => "v1," + createHmac("sha256", Buffer.from(key, "base64"))
    .update(`${id}.${ts}.${body}`).digest("base64"));
  return send(new URL(route.url), ["Content-Type: application/json", `webhook-id: ${id}`,
    `webhook-timestamp: ${ts}`, `webhook-signature: ${signatures.join(" ")}`,
    `X-MCP-Subscription-Id: ${route.id}`], body);
}

const invalid = { error: { code: -32602, message: "Invalid mention subscription" } };

export class MentionEvents {
  private state: Database;
  private board: Database;
  private timer: ReturnType<typeof setInterval>;
  private pending = new Map<string, symbol>();
  private running = new Set<string>();
  private closed = false;

  constructor(paths: NestPaths, private origin: string, private send: Sender = sendWebhook) {
    const url = new URL(origin);
    if (url.origin !== origin || url.protocol !== "https:" || url.port ||
        !/^[a-z0-9.-]+$/.test(url.hostname) || isIPv4(url.hostname)) throw Error("Expected HTTPS callback origin");
    this.board = new Database(paths.dbPath, { readonly: true });
    this.state = new Database(paths.mcpDbPath);
    this.state.exec("CREATE TABLE IF NOT EXISTS mention_routes (id TEXT PRIMARY KEY, route TEXT NOT NULL)");
    this.timer = setInterval(() => void this.tick().catch(() => console.warn("Mention scan failed")), 1000);
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.board.close();
    this.state.close();
  }

  private remove(id: string) {
    this.state.query("DELETE FROM mention_routes WHERE id=?").run(id);
  }

  private current(id: string): Route | undefined {
    if (this.closed) return;
    const row = this.state.query("SELECT route FROM mention_routes WHERE id=?").get(id) as {route: string} | null;
    if (row) return JSON.parse(row.route);
  }

  async change(subscribe: boolean, owner: string, session: string, params: Record<string, unknown>) {
    const d = params.delivery as Record<string, unknown>;
    const args = params.arguments ?? {};
    if (params.name !== name || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length ||
        params.cursor != null || d?.mode !== "webhook" || typeof d.url !== "string" ||
        !d.url.startsWith(this.origin + "/") || d.url.includes("#") || new URL(d.url).origin !== this.origin) return invalid;
    const id = createHash("sha256").update(JSON.stringify([owner, session, name, d.url])).digest("hex");
    this.pending.delete(id);
    if (!subscribe) {
      this.remove(id);
      return { result: {} };
    }
    const ttl = params.ttlMs ?? 3600000;
    if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl <= 0 ||
        typeof d.secret !== "string" || !/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/.test(d.secret)) return invalid;
    const secret = d.secret.slice(6);
    const key = Buffer.from(secret, "base64");
    if (key.length < 24 || key.length > 64 || key.toString("base64") !== secret) return invalid;
    const old = this.current(id);
    const now = Date.now();
    const active = old && old.expires > now ? old : undefined;
    const route: Route = { id, owner, session, url: d.url, secret, verified: now,
      expires: now + Math.min(ttl, 3600000), after: 0 };
    if (active && active.secret !== secret) route.previous = active.secret;
    if (active?.secret === secret && now - active.verified < 300000) {
      route.verified = active.verified;
      route.previous = active.previous;
    } else {
      const challenge = randomUUID();
      const attempt = Symbol();
      this.pending.set(id, attempt);
      try {
        const res = await post(this.send, route, randomUUID(), { type: "verification", challenge });
        const echo = JSON.parse(res.body).challenge;
        if (this.pending.get(id) !== attempt || res.status < 200 || res.status >= 300 ||
            typeof echo !== "string" || !timingSafeEqual(Buffer.from(challenge), Buffer.from(echo))) throw Error();
      } catch {
        return { error: { code: -32015, message: "Callback verification failed", data: { reason: "challenge_failed" } } };
      } finally {
        if (this.pending.get(id) === attempt) this.pending.delete(id);
      }
    }
    const latest = this.current(id);
    if (this.closed || !this.allowed(route) || latest?.verified !== old?.verified || route.expires <= Date.now()) return invalid;
    route.after = active && latest ? latest.after :
      (this.board.query("SELECT coalesce(max(id),0) AS n FROM posts").get() as {n:number}).n;
    this.state.query("INSERT OR REPLACE INTO mention_routes VALUES (?,?)").run(id, JSON.stringify(route));
    return { result: { id, refreshBefore: new Date(route.expires).toISOString(), cursor: null, truncated: false } };
  }

  private allowed(r: Route) {
    const binding = this.state.query("SELECT native_id FROM mcp_bindings WHERE binding_key=? AND session_id=?")
      .get(r.owner, r.session) as {native_id:string} | null;
    return binding && this.board.query(`SELECT trust_tier FROM sessions WHERE id=? AND native_id=?
      AND state!='retired' AND mode='passive' AND transport='none'`).get(r.session, binding.native_id) as { trust_tier: TrustTier } | null;
  }

  async tick() {
    if (this.closed) return;
    const rows = this.state.query("SELECT id, route FROM mention_routes").all() as {id:string; route:string}[];
    await Promise.all(rows.map(async ({ id, route }) => {
      if (this.running.has(id)) return;
      this.running.add(id);
      try {
        await this.deliver(JSON.parse(route));
      } finally {
        this.running.delete(id);
      }
    }));
  }

  private async deliver(route: Route) {
    const { id, session } = route;
    if (route.expires <= Date.now() || !this.allowed(route) || !route.url.startsWith(this.origin + "/")) {
      this.remove(id);
      return;
    }
    const rows = this.board.query("SELECT id, topic_id, author, author_trust_tier, mentions_json, created_at FROM posts WHERE id>? ORDER BY id LIMIT 100")
      .all(route.after) as {id:number; topic_id:number; author:string; author_trust_tier:TrustTier | null; mentions_json:string; created_at:string}[];
    for (const row of rows) {
      const authorTierAtPost = row.author_trust_tier;
      if (authorTierAtPost && row.author !== session && JSON.parse(row.mentions_json).includes(session)) {
        const eventId = `${id}-${row.id}`;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt) await Bun.sleep(1000 * attempt);
          const current = this.current(id);
          if (!current || current.expires <= Date.now() || current.after !== route.after) return;
          const passiveRecipient = this.allowed(current);
          if (!passiveRecipient) return;
          const pullOnly = shouldHoldDelivery(authorTierAtPost, passiveRecipient.trust_tier);
          if (pullOnly) break;
          const { status } = await post(this.send, current, eventId, { eventId, name, timestamp: row.created_at,
            data: { topic_id: row.topic_id, post_id: row.id }, cursor: null }).catch(() => ({ status: 0 }));
          if (this.closed || this.current(id)?.verified !== current.verified) return;
          if (status >= 200 && status < 300) break;
          console.warn("Mention callback failed", { status, attempt: attempt + 1 });
          if (status === 410) return this.remove(id);
          if (status && status < 500 && status !== 429 && status !== 408) break;
        }
      }
      route.after = row.id;
      this.state.query("UPDATE mention_routes SET route=json_set(route,'$.after',?) WHERE id=?").run(row.id, id);
    }
  }
}

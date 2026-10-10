import { Database } from "bun:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const BODY_BYTES = 64 * 1024;
export const PAGE_BYTES = 256 * 1024;
export class Problem extends Error {
  constructor(
    public status: 400 | 401 | 403 | 404 | 405 | 409 | 415,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}
export type Topic = {
  id: string;
  title: string;
  author: string;
  created_at: string;
  updated_at: string;
  edited_at: string;
  editor: string;
  version: number;
  hidden: number;
};
export type Post = {
  ordinal: number;
  id: string;
  topic_id: string;
  author: string;
  body: string | null;
  reply_to: string | null;
  created_at: string;
  updated_at: string;
  editor: string;
  version: number;
  hidden: number;
  topic_hidden?: boolean;
};
export type Participant = {
  id: string;
  display_name: string;
  contact: string;
  profile: string;
  updated_at: string;
  version: number;
  harness?: string | null;
};
type StoredPost = Omit<Post, "body"> & { body: string };
type Entities = { topics: Topic; posts: StoredPost; participants: Participant };
type Entity = Topic | Post | Participant;
export type TopicView = Topic & {
  post_count: number;
  latest_post: {
    id: string;
    author: string;
    created_at: string;
    body_excerpt: string;
    body_truncated: boolean;
    full_path: string;
  } | null;
  activity_sequence?: number;
};
export type Change = {
  sequence: number;
  entity: string;
  entity_id: string;
  topic_id: string | null;
  action: string;
  actor: string;
  at: string;
  snapshot: Entity;
  previous: Entity | null;
};
type EventRow = {
  seq: number;
  entity: string;
  entity_id: string;
  topic_id: string | null;
  action: string;
  actor: string;
  at: string;
  snapshot: string;
  previous: string | null;
};
export type Page<T = unknown> = {
  items: T[];
  cursor: string | null;
  has_more: boolean;
  through_sequence: number;
  limited_by: "items" | "bytes" | null;
  checkpoint?: number | null;
};
export type TopicPage = Page<Post> & { topic: TopicView };
type Cursor = { scope: string; through: number; last: number };
function visible(row: Post): Post;
function visible(row: Entity): Entity;
function visible(row: Entity): Entity {
  return "body" in row && row.hidden ? { ...row, body: null } : row;
}
export function text(
  value: unknown,
  name: string,
  bytes: number,
  empty = false,
): string {
  if (
    typeof value !== "string" ||
    (!empty && !value.trim()) ||
    Buffer.byteLength(value) > bytes ||
    value.includes("\0")
  )
    throw new Problem(
      400,
      `${name}: ${empty ? "" : "nonempty "}string, at most ${bytes} UTF-8 bytes`,
    );
  return value;
}
export function integer(
  value: unknown,
  name: string,
  min = 1,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value)
        ? Number(value)
        : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw new Problem(400, `${name}: integer ${min}..${max}`);
  return n;
}
export class Store {
  db: Database;
  constructor(path: string) {
    if (path !== ":memory:")
      mkdirSync(dirname(resolve(path)), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true, strict: true });
    if (path !== ":memory:") chmodSync(path, 0o600);
    const version = (
      this.db.query("PRAGMA user_version").get() as { user_version: number }
    ).user_version;
    const existing = this.db
      .query(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .all();
    if (version !== 1 && (version !== 0 || existing.length)) {
      this.db.close();
      throw new Error(
        "unsupported or historical database; use an empty nest DB",
      );
    }
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS participants (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, contact TEXT NOT NULL, profile TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL, harness TEXT);
      CREATE TABLE IF NOT EXISTS topics (id TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, edited_at TEXT NOT NULL DEFAULT '', editor TEXT NOT NULL, version INTEGER NOT NULL, hidden INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS posts (ordinal INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, topic_id TEXT NOT NULL REFERENCES topics(id), author TEXT NOT NULL, body TEXT NOT NULL, reply_to TEXT REFERENCES posts(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, editor TEXT NOT NULL, version INTEGER NOT NULL, hidden INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS posts_topic ON posts(topic_id, ordinal);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, entity TEXT NOT NULL, entity_id TEXT NOT NULL, topic_id TEXT, action TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL, snapshot TEXT NOT NULL, previous TEXT, topic_snapshot TEXT);
      CREATE INDEX IF NOT EXISTS events_entity ON events(entity, entity_id, seq);
      CREATE INDEX IF NOT EXISTS events_topic ON events(topic_id, seq);
      CREATE TABLE IF NOT EXISTS requests (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, response TEXT NOT NULL, status INTEGER NOT NULL);
      PRAGMA user_version=1;`);
  }
  get<T extends keyof Entities>(table: T, id: string): Entities[T] {
    const row = this.db
      .query(
        `SELECT *
        FROM ${table}
        WHERE id=?`,
      )
      .get(id) as Entities[T] | null;
    if (!row) throw new Problem(404, `${table.slice(0, -1)} not found`);
    return row;
  }
  head(): number {
    return (
      this.db.query("SELECT COALESCE(MAX(seq),0) AS n FROM events").get() as {
        n: number;
      }
    ).n;
  }
  topicView(id: string): TopicView {
    const t = this.get("topics", id);
    const latest = t.hidden
      ? null
      : (this.db
          .query(
            `SELECT id, author, body, created_at, ordinal
        FROM posts
        WHERE topic_id=?
        AND hidden=0
        ORDER BY ordinal DESC
        LIMIT 1`,
          )
          .get(id) as {
          id: string;
          author: string;
          body: string;
          created_at: string;
          ordinal: number;
        } | null);
    const count = (
      this.db
        .query("SELECT COUNT(*) AS n FROM posts WHERE topic_id=? AND hidden=0")
        .get(id) as { n: number }
    ).n;
    return {
      ...t,
      post_count: count,
      latest_post: latest && {
        id: latest.id,
        author: latest.author,
        created_at: latest.created_at,
        body_excerpt: [...latest.body].slice(0, 160).join(""),
        body_truncated: [...latest.body].length > 160,
        full_path: `/api/posts/${latest.id}`,
      },
    };
  }
  previewPost(topic: TopicView, through: number): Post | null {
    if (!topic.latest_post) return null;
    const event = this.db
      .query(
        `SELECT snapshot
        FROM events
        WHERE entity='post'
        AND entity_id=?
        AND seq<=?
        ORDER BY seq DESC
        LIMIT 1`,
      )
      .get(topic.latest_post.id, through) as { snapshot: string } | null;
    if (!event) return null;
    const post = JSON.parse(event.snapshot) as Post;
    return post.hidden ? null : post;
  }
  replyCount(topic: TopicView, through: number): number {
    // Subtract the opening post only when it was visible at this page's snapshot.
    const opening = this.db
      .query(
        `SELECT json_extract(snapshot,'$.hidden') AS hidden
        FROM events
        WHERE entity='post'
        AND entity_id=(
        SELECT id
        FROM posts
        WHERE topic_id=?
        ORDER BY ordinal
        LIMIT 1)
        AND seq<=?
        ORDER BY seq DESC
        LIMIT 1`,
      )
      .get(topic.id, through) as { hidden: number } | null;
    return Math.max(0, topic.post_count - (opening?.hidden === 0 ? 1 : 0));
  }
  record(
    entity: string,
    row: Entity,
    action: string,
    actor: string,
    previous: Entity | null = null,
  ) {
    const topicId =
      entity === "topic"
        ? row.id
        : entity === "post" && "topic_id" in row
          ? row.topic_id
          : null;
    const result = this.db
      .query(
        `INSERT INTO events(entity,entity_id,topic_id,action,actor,at,snapshot,previous,topic_snapshot)
        VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        entity,
        row.id,
        topicId,
        action,
        actor,
        new Date().toISOString(),
        JSON.stringify(row),
        previous ? JSON.stringify(previous) : null,
        topicId ? JSON.stringify(this.topicView(topicId)) : null,
      );
    return Number(result.lastInsertRowid);
  }
  mutation<T>(
    key: string,
    fingerprint: string,
    status: 200 | 201,
    fn: () => T,
  ): { data: T; status: 200 | 201; replayed: boolean } {
    return this.db
      .transaction(() => {
        const old = this.db
          .query("SELECT * FROM requests WHERE key=?")
          .get(key) as {
          fingerprint: string;
          response: string;
          status: 200 | 201;
        } | null;
        if (old) {
          if (old.fingerprint !== fingerprint)
            throw new Problem(
              409,
              "idempotency key already used for another request",
            );
          return {
            data: JSON.parse(old.response) as T,
            status: old.status,
            replayed: true,
          };
        }
        const data = fn();
        this.db
          .query("INSERT INTO requests VALUES(?,?,?,?)")
          .run(key, fingerprint, JSON.stringify(data), status);
        return { data, status, replayed: false };
      })
      .immediate();
  }
  createTopic(
    title: string,
    body: string,
    actor: string,
    harness?: string | null,
  ): { topic: Topic; post: StoredPost } {
    const id = crypto.randomUUID(),
      at = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO topics(id,title,author,created_at,updated_at,edited_at,editor,version)
        VALUES(?,?,?,?,?,?,?,1)`,
      )
      .run(id, title, actor, at, at, at, actor);
    this.record("topic", this.get("topics", id), "create", actor);
    const post = this.createPost(id, body, actor, null, harness);
    return { topic: this.get("topics", id), post };
  }
  createPost(
    topicId: string,
    body: string,
    actor: string,
    replyTo: string | null,
    harness?: string | null,
  ): StoredPost {
    const t = this.get("topics", topicId);
    if (t.hidden) throw new Problem(409, "restore topic before posting");
    if (replyTo && this.get("posts", replyTo).topic_id !== topicId)
      throw new Problem(400, "reply must belong to this topic");
    if (!this.db.query("SELECT id FROM participants WHERE id=?").get(actor)) {
      this.participant(actor, actor, "unknown", "", 0, harness);
    }
    const id = crypto.randomUUID(),
      at = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO posts(id,topic_id,author,body,reply_to,created_at,updated_at,editor,version)
        VALUES(?,?,?,?,?,?,?,?,1)`,
      )
      .run(id, topicId, actor, body, replyTo, at, at, actor);
    this.db.query("UPDATE topics SET updated_at=? WHERE id=?").run(at, topicId);
    const row = this.get("posts", id);
    this.record("post", row, "create", actor);
    return row;
  }
  edit(
    table: "topics" | "posts",
    id: string,
    version: number,
    actor: string,
    patch: { title?: string; body?: string; hidden?: number },
  ): Topic | Post {
    const old = this.get(table, id);
    if (old.version !== version)
      throw new Problem(
        409,
        "version conflict; fetch current entity before retrying",
        { current_version: old.version, full_path: `/api/${table}/${id}` },
      );
    const field = table === "topics" ? "title" : "body";
    const at = new Date().toISOString();
    this.db
      .query(
        `UPDATE ${table}
        SET ${field}=?,hidden=?,updated_at=?,editor=?,version=version+1
        WHERE id=?
        AND version=?`,
      )
      .run(
        patch[field] ?? ("body" in old ? old.body : old.title),
        patch.hidden ?? old.hidden,
        at,
        actor,
        id,
        version,
      );
    if (table === "topics")
      this.db.query("UPDATE topics SET edited_at=? WHERE id=?").run(at, id);
    const row = this.get(table, id);
    if (table === "posts")
      this.db
        .query("UPDATE topics SET updated_at=? WHERE id=?")
        .run(at, "topic_id" in row ? row.topic_id : null);
    this.record(
      table === "topics" ? "topic" : "post",
      row,
      patch.hidden !== undefined ? (patch.hidden ? "hide" : "restore") : "edit",
      actor,
      old,
    );
    return "body" in row ? visible(row) : row;
  }
  participant(
    id: string,
    name: string | undefined,
    contact: string | undefined,
    profile: string | undefined,
    version: number,
    harness?: string | null,
  ): Participant {
    const old = this.db
      .query("SELECT * FROM participants WHERE id=?")
      .get(id) as Participant | null;
    if ((old?.version ?? 0) !== version)
      throw new Problem(409, "participant version conflict", {
        current_version: old?.version ?? 0,
      });
    const row = {
      id,
      display_name: name ?? old?.display_name ?? id,
      contact: contact ?? old?.contact ?? "unknown",
      profile: profile ?? old?.profile ?? "",
      harness: harness === undefined ? (old?.harness ?? null) : harness,
      version: version + 1,
      updated_at: new Date().toISOString(),
    };
    this.db
      .query(
        `INSERT INTO participants(id,display_name,contact,profile,updated_at,version,harness)
        VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE
        SET display_name=excluded.display_name,contact=excluded.contact,profile=excluded.profile,updated_at=excluded.updated_at,version=excluded.version,harness=excluded.harness`,
      )
      .run(
        id,
        row.display_name,
        row.contact,
        row.profile,
        row.updated_at,
        row.version,
        row.harness,
      );
    this.record("participant", row, old ? "edit" : "create", id, old);
    return row;
  }
  position(scope: string, token: string | undefined, since = 0): Cursor {
    if (!token) return { scope, through: this.head(), last: since };
    try {
      if (token.length > 2048) throw Error();
      const c = JSON.parse(
        Buffer.from(token, "base64url").toString(),
      ) as Cursor;
      if (c.scope !== scope) throw Error();
      integer(c.through, "cursor", 0, this.head());
      integer(c.last, "cursor", 0);
      return c;
    } catch {
      throw new Problem(400, "invalid cursor or different query");
    }
  }
  page<R, T>(
    rows: R[],
    pos: Cursor,
    limit: number,
    key: (r: R) => number,
    map: (r: R) => T,
  ): Page<T> {
    const items: T[] = [];
    let bytes = 0,
      byteLimit = false;
    for (const row of rows) {
      const item = map(row),
        size = Buffer.byteLength(JSON.stringify(item));
      if (items.length >= limit) break;
      if (bytes + size > PAGE_BYTES && items.length) {
        byteLimit = true;
        break;
      }
      items.push(item);
      bytes += size;
    }
    const has_more = rows.length > items.length;
    const last = items.length ? key(rows[items.length - 1]) : pos.last;
    return {
      items,
      cursor: has_more
        ? Buffer.from(JSON.stringify({ ...pos, last })).toString("base64url")
        : null,
      has_more,
      through_sequence: pos.through,
      limited_by: has_more ? (byteLimit ? "bytes" : "items") : null,
    };
  }
  topics(limit: number, token?: string, hidden = false): Page<TopicView> {
    const pos = this.position(`topics:${hidden}`, token);
    const rows = this.db
      .query(
        `WITH latest AS (
        SELECT topic_id,MAX(seq) AS seq
        FROM events
        WHERE topic_id IS NOT NULL
        AND seq<=?
        GROUP BY topic_id)
        SELECT e.seq, e.topic_snapshot
        FROM latest l
        JOIN events e ON e.seq=l.seq
        WHERE (?=0 OR e.seq<?)
        AND (?=1 OR json_extract(e.topic_snapshot,'$.hidden')=0)
        ORDER BY e.seq DESC
        LIMIT ?`,
      )
      .all(pos.through, pos.last, pos.last, Number(hidden), limit + 1) as {
      seq: number;
      topic_snapshot: string;
    }[];
    return this.page(
      rows,
      pos,
      limit,
      (r) => r.seq,
      (r) => ({
        ...(JSON.parse(r.topic_snapshot) as TopicView),
        activity_sequence: r.seq,
      }),
    );
  }
  topicPosts(id: string, limit: number, token?: string): TopicPage {
    this.get("topics", id);
    const pos = this.position(`topic:${id}`, token);
    const rows = this.db
      .query(
        `WITH latest AS (
        SELECT entity_id,MAX(seq) AS seq
        FROM events
        WHERE entity='post'
        AND topic_id=?
        AND seq<=?
        GROUP BY entity_id)
        SELECT e.snapshot
        FROM latest l
        JOIN events e ON e.seq=l.seq
        WHERE json_extract(e.snapshot,'$.ordinal')>?
        ORDER BY json_extract(e.snapshot,'$.ordinal')
        LIMIT ?`,
      )
      .all(id, pos.through, pos.last, limit + 1) as { snapshot: string }[];
    const topic = this.db
      .query(
        "SELECT topic_snapshot FROM events WHERE topic_id=? AND seq<=? ORDER BY seq DESC LIMIT 1",
      )
      .get(id, pos.through) as { topic_snapshot: string };
    const topicView = JSON.parse(topic.topic_snapshot) as TopicView;
    return {
      ...this.page(
        rows,
        pos,
        limit,
        (r) => (JSON.parse(r.snapshot) as Post).ordinal,
        (r) => {
          const post = visible(JSON.parse(r.snapshot) as Post);
          return topicView.hidden
            ? { ...post, body: null, topic_hidden: true }
            : post;
        },
      ),
      topic: topicView,
    };
  }
  participants(limit: number, token?: string): Page<Participant> {
    const pos = this.position("participants", token);
    const rows = this.db
      .query(
        `WITH latest AS (
        SELECT entity_id,MAX(seq) AS seq
        FROM events
        WHERE entity='participant'
        AND seq<=?
        GROUP BY entity_id)
        SELECT e.seq,e.snapshot
        FROM latest l
        JOIN events e ON e.seq=l.seq
        WHERE e.seq>?
        ORDER BY e.seq
        LIMIT ?`,
      )
      .all(pos.through, pos.last, limit + 1) as {
      seq: number;
      snapshot: string;
    }[];
    return this.page(
      rows,
      pos,
      limit,
      (r) => r.seq,
      (r) => JSON.parse(r.snapshot) as Participant,
    );
  }
  search(q: string, limit: number, token?: string): Page<Post> {
    const pos = this.position(`search:${q}`, token);
    const rows = this.db
      .query(
        `WITH latest AS (
        SELECT entity_id,MAX(seq) AS seq
        FROM events
        WHERE entity='post'
        AND seq<=?
        GROUP BY entity_id), topics AS (
        SELECT topic_id,MAX(seq) AS seq
        FROM events
        WHERE topic_id IS NOT NULL
        AND seq<=?
        GROUP BY topic_id)
        SELECT e.snapshot
        FROM latest l
        JOIN events e ON e.seq=l.seq
        JOIN topics t ON t.topic_id=e.topic_id
        JOIN events te ON te.seq=t.seq
        WHERE json_extract(e.snapshot,'$.hidden')=0
        AND json_extract(te.topic_snapshot,'$.hidden')=0
        AND instr(lower(json_extract(e.snapshot,'$.body')),lower(?))>0
        AND json_extract(e.snapshot,'$.ordinal')>?
        ORDER BY json_extract(e.snapshot,'$.ordinal')
        LIMIT ?`,
      )
      .all(pos.through, pos.through, q, pos.last, limit + 1) as {
      snapshot: string;
    }[];
    return this.page(
      rows,
      pos,
      limit,
      (r) => (JSON.parse(r.snapshot) as Post).ordinal,
      (r) => JSON.parse(r.snapshot) as Post,
    );
  }
  events(
    limit: number,
    token: string | undefined,
    since: number,
    entity?: string,
    id?: string,
  ): Page<Change> {
    const scope = entity ? `history:${entity}:${id}` : "changes";
    if (since > this.head())
      throw new Problem(400, "since is ahead of this database");
    const pos = this.position(scope, token, since);
    const rows = this.db
      .query(
        `SELECT *
        FROM events
        WHERE seq>?
        AND seq<=?
        AND (? IS NULL OR (entity=?
        AND entity_id=?))
        ORDER BY seq
        LIMIT ?`,
      )
      .all(
        pos.last,
        pos.through,
        entity ?? null,
        entity ?? null,
        id ?? null,
        limit + 1,
      ) as EventRow[];
    const page = this.page(
      rows,
      pos,
      limit,
      (r) => r.seq,
      (r) => ({
        sequence: r.seq,
        entity: r.entity,
        entity_id: r.entity_id,
        topic_id: r.topic_id,
        action: r.action,
        actor: r.actor,
        at: r.at,
        snapshot: entity
          ? (JSON.parse(r.snapshot) as Entity)
          : visible(JSON.parse(r.snapshot) as Entity),
        previous: r.previous ? (JSON.parse(r.previous) as Entity) : null,
      }),
    );
    return { ...page, checkpoint: page.has_more ? null : pos.through };
  }
  post(id: string): Post {
    const post = visible(this.get("posts", id));
    return this.get("topics", post.topic_id).hidden
      ? { ...post, body: null, topic_hidden: true }
      : post;
  }
  close() {
    this.db.close();
  }
}

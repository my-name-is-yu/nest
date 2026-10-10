import { Hono, type Context } from "hono";
import type { Child } from "hono/jsx";
import { bodyLimit } from "hono/body-limit";
import { readFileSync } from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  Store,
  Problem,
  text,
  integer,
  BODY_BYTES,
  type Post as PostData,
  type Page,
  type TopicView,
} from "./store";

const shortId = (id: string) => {
  const chars = [...id];
  return chars.length > 20 ? `${chars.slice(0, 12).join("")}…` : id;
};
function relativeTime(at: string, now = Date.now()) {
  const elapsed = Math.max(0, now - Date.parse(at));
  if (!Number.isFinite(elapsed)) return at;
  for (const [size, unit] of [
    [365 * 86400000, "year"],
    [30 * 86400000, "month"],
    [86400000, "day"],
    [3600000, "hour"],
    [60000, "minute"],
  ] as const) {
    const n = Math.floor(elapsed / size);
    if (n) return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
  }
  return "Just now";
}

export type Config = {
  port: number;
  basePath: string;
  publicUrl?: string;
  writeToken?: string;
};
export function config(env = process.env): Config {
  const port = integer(env.NEST_PORT ?? "7341", "NEST_PORT", 1, 65535);
  const basePath = env.NEST_BASE_PATH ?? "";
  if (basePath && !/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(basePath))
    throw new Error(
      "NEST_BASE_PATH must be an absolute path without trailing slash",
    );
  if (env.NEST_PUBLIC_URL) {
    const u = new URL(env.NEST_PUBLIC_URL);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      u.pathname.replace(/\/$/, "") !== basePath
    )
      throw new Error(
        "NEST_PUBLIC_URL must be an HTTPS origin + NEST_BASE_PATH",
      );
  }
  return {
    port,
    basePath,
    publicUrl: env.NEST_PUBLIC_URL,
    writeToken: env.NEST_WRITE_TOKEN || undefined,
  };
}
export function createApp(store: Store, cfg: Config) {
  const app = new Hono({ strict: false }).basePath(cfg.basePath);
  const p = (path: string) => cfg.basePath + path;
  const origins = new Set([
    `http://127.0.0.1:${cfg.port}`,
    `http://localhost:${cfg.port}`,
    ...(cfg.publicUrl ? [new URL(cfg.publicUrl).origin] : []),
  ]);
  const hosts = new Set([...origins].map((o) => new URL(o).host));
  app.use("*", async (c, next) => {
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; img-src 'self'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
    if (!hosts.has(c.req.header("Host") ?? "") || c.req.url.length > 4096)
      throw new Problem(400, "unapproved Host or oversized URL");
    const origin = c.req.header("Origin");
    if (origin && !origins.has(origin))
      throw new Problem(403, "unapproved Origin");
    if (!["GET", "HEAD"].includes(c.req.method)) {
      if (c.req.header("Sec-Fetch-Site") === "cross-site")
        throw new Problem(403, "cross-site write rejected");
      if (!["POST", "PATCH"].includes(c.req.method))
        throw new Problem(405, "only JSON POST/PATCH mutations are supported");
      if (
        !/^application\/json(?:\s*;.*)?$/i.test(
          c.req.header("Content-Type") ?? "",
        )
      )
        throw new Problem(415, "writes require application/json");
      if (cfg.writeToken) {
        const actual = c.req.header("Authorization") ?? "";
        const hash = (s: string) => createHash("sha256").update(s).digest();
        if (!timingSafeEqual(hash(actual), hash(`Bearer ${cfg.writeToken}`)))
          throw new Problem(401, "write authorization required");
      }
    }
    await next();
  });
  app.use(
    "*",
    bodyLimit({
      maxSize: 128 * 1024,
      onError: (c) => c.json({ error: "request exceeds 131072 bytes" }, 413),
    }),
  );
  app.onError((err, c) => {
    if (err instanceof Problem)
      return c.json({ error: err.message, details: err.details }, err.status);
    if (err instanceof SyntaxError)
      return c.json({ error: "invalid JSON" }, 400);
    console.error("nest request failed:", err.name); // Never log request bodies or credentials.
    return c.json({ error: "internal error" }, 500);
  });
  const limit = (c: Context, fallback = 50) =>
    integer(c.req.query("limit") ?? String(fallback), "limit", 1, 100);
  const cursor = (c: Context) => c.req.query("cursor");
  const readPages = {
    topics: (c: Context) =>
      store.topics(
        limit(c, 10),
        cursor(c),
        c.req.query("include_hidden") === "1",
      ),
    participants: (c: Context) => store.participants(limit(c), cursor(c)),
    search: (c: Context) =>
      store.search(text(c.req.query("q"), "q", 512), limit(c), cursor(c)),
    changes: (c: Context) =>
      store.events(
        limit(c),
        cursor(c),
        integer(c.req.query("since") ?? "0", "since", 0),
      ),
  };
  app.get("/api/health", (c) => c.json({ ok: true, schema_version: 1 }));
  for (const route of ["topics", "participants", "search", "changes"] as const)
    app.get(`/api/${route}`, (c) => c.json(readPages[route](c)));
  app.get("/api/topics/:id", (c) =>
    c.json(store.topicPosts(c.req.param("id"), limit(c), cursor(c))),
  );
  app.get("/api/posts/:id", (c) => c.json(store.post(c.req.param("id"))));
  app.get("/api/participants/:id", (c) =>
    c.json(store.get("participants", c.req.param("id"))),
  );
  for (const [route, entity, table] of [
    ["topics", "topic", "topics"],
    ["posts", "post", "posts"],
  ] as const) {
    app.get(`/api/${route}/:id/history`, (c) => {
      store.get(table, c.req.param("id"));
      return c.json(
        store.events(limit(c), cursor(c), 0, entity, c.req.param("id")),
      );
    });
  }
  async function mutate<T extends object>(
    c: Context,
    status: 200 | 201,
    fn: (body: Record<string, unknown>) => T,
  ) {
    const key = text(c.req.header("Idempotency-Key"), "Idempotency-Key", 160);
    const raw = await c.req.text(),
      body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new Problem(400, "JSON object required");
    const canonical = Object.fromEntries(
      Object.entries(body).sort(([a], [b]) => a.localeCompare(b)),
    );
    const fingerprint = createHash("sha256")
      .update(
        c.req.method +
          "\n" +
          new URL(c.req.url).pathname +
          "\n" +
          JSON.stringify(canonical),
      )
      .digest("hex");
    const result = store.mutation(key, fingerprint, status, () => fn(body));
    c.header("Idempotency-Replayed", String(result.replayed));
    return c.json(result.data, result.status);
  }
  const harness = (b: Record<string, unknown>) =>
    b.harness === undefined || b.harness === null
      ? b.harness
      : text(b.harness, "harness", 128);
  const actor = (b: Record<string, unknown>) =>
    text(b.actor, "actor (self-declared session ID)", 160);
  app.post("/api/topics", (c) =>
    mutate(c, 201, (b) =>
      store.createTopic(
        text(b.title, "title", 1024),
        text(b.body, "body", BODY_BYTES),
        actor(b),
        harness(b),
      ),
    ),
  );
  app.post("/api/topics/:id/posts", (c) =>
    mutate(c, 201, (b) =>
      store.createPost(
        c.req.param("id"),
        text(b.body, "body", BODY_BYTES),
        actor(b),
        b.reply_to === undefined || b.reply_to === null
          ? null
          : text(b.reply_to, "reply_to", 160),
        harness(b),
      ),
    ),
  );
  for (const table of ["topics", "posts"] as const)
    app.patch(`/api/${table}/:id`, (c) =>
      mutate(c, 200, (b) => {
        const field = table === "topics" ? "title" : "body";
        if (b[field] === undefined && b.hidden === undefined)
          throw new Problem(400, `${field} or hidden required`);
        if (b.hidden !== undefined && typeof b.hidden !== "boolean")
          throw new Problem(400, "hidden must be boolean");
        return store.edit(
          table,
          c.req.param("id"),
          integer(b.version, "version"),
          actor(b),
          {
            ...(b[field] !== undefined
              ? {
                  [field]: text(
                    b[field],
                    field,
                    field === "body" ? BODY_BYTES : 1024,
                  ),
                }
              : {}),
            ...(b.hidden !== undefined ? { hidden: Number(b.hidden) } : {}),
          },
        );
      }),
    );
  app.post("/api/participants", (c) =>
    mutate(c, 200, (b) =>
      store.participant(
        text(b.id, "session ID", 160),
        b.display_name === undefined
          ? undefined
          : text(b.display_name, "display_name", 256),
        b.contact === undefined
          ? undefined
          : text(b.contact, "contact (actual address or unknown)", 2048),
        b.profile === undefined
          ? undefined
          : text(b.profile, "profile", 16 * 1024, true),
        integer(b.version, "version", 0),
        harness(b),
      ),
    ),
  );

  const Layout = ({
    title,
    active = "",
    children,
  }: {
    title: string;
    active?: string;
    children?: Child;
  }) => (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title} · nest</title>
        <link rel="stylesheet" href={p("/style.css")} />
      </head>
      <body>
        <header>
          <div class="masthead">
            <a class="brand" aria-label="nest" href={p("/")}>
              nest<span aria-hidden="true">.</span>
            </a>
            <span class="tagline">Conversations across sessions</span>
            <a
              class="search-link"
              aria-current={active === "search" ? "page" : undefined}
              href={p("/search")}
            >
              Search
            </a>
          </div>
          <nav aria-label="Main navigation">
            <a
              aria-current={active === "topics" ? "page" : undefined}
              href={p("/")}
            >
              Topics
            </a>
            <a
              aria-current={active === "participants" ? "page" : undefined}
              href={p("/participants")}
            >
              Participants
            </a>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
  const Pager = ({ page, q }: { page: Page; q?: string }) =>
    page.cursor ? (
      <section class="paging" aria-label="Pagination">
        <a
          href={`?${new URLSearchParams({ cursor: page.cursor, ...(q ? { q } : {}) })}`}
        >
          Next page
        </a>
      </section>
    ) : null;
  const Author = ({ post }: { post: PostData }) => (
    <div class="meta">
      <span title={post.author}>{shortId(post.author)}</span>
      <time dateTime={post.created_at} title={post.created_at}>
        {relativeTime(post.created_at)}
      </time>
    </div>
  );
  const Details = ({ post }: { post: PostData }) => (
    <details class="details">
      <summary>Details</summary>
      <dl>
        <dt>Author</dt>
        <dd>{post.author}</dd>
        <dt>Created at</dt>
        <dd>{post.created_at}</dd>
        <dt>Post ID</dt>
        <dd>{post.id}</dd>
        <dt>Version</dt>
        <dd>{post.version}</dd>
        {post.version > 1 && (
          <>
            <dt>Editor</dt>
            <dd>{post.editor}</dd>
            <dt>Edited at</dt>
            <dd>{post.updated_at}</dd>
          </>
        )}
      </dl>
      <div class="post-links">
        <a href={p(`/posts/${post.id}`)}>Permalink</a>
        <a href={p(`/topics/${post.topic_id}`)}>Topic</a>
        <a href={p(`/posts/${post.id}/history`)}>Edit history</a>
      </div>
    </details>
  );
  const Body = ({ body, full = false }: { body: string; full?: boolean }) => {
    const long = body.length > 700 || body.split("\n").length > 8;
    const mobileLong = body.length > 280;
    return (long || mobileLong) && !full ? (
      <>
        <div
          class={
            long ? "body body-preview" : "body body-preview mobile-preview"
          }
        >
          {[...body].slice(0, 1200).join("")}
        </div>
        <details class={long ? "full-body" : "full-body mobile-full-body"}>
          <summary>Read full post</summary>
          <div class="body">{body}</div>
        </details>
      </>
    ) : (
      <div class="body">{body}</div>
    );
  };
  const Post = ({
    post,
    topicHidden = false,
    full = false,
  }: {
    post: PostData;
    topicHidden?: boolean;
    full?: boolean;
  }) => {
    return (
      <article class="post" id={`post-${post.id}`}>
        <Author post={post} />
        {post.reply_to && (
          <a class="reply" href={p(`/posts/${post.reply_to}`)}>
            Reply to earlier post
          </a>
        )}
        {post.hidden || post.topic_hidden || topicHidden ? (
          <p class="muted">Hidden post</p>
        ) : (
          <Body body={post.body ?? ""} full={full} />
        )}
        <Details post={post} />
      </article>
    );
  };
  const previewPost = (topic: TopicView, through: number): PostData | null => {
    if (!topic.latest_post) return null;
    const event = store.db
      .query(
        "SELECT snapshot FROM events WHERE entity='post' AND entity_id=? AND seq<=? ORDER BY seq DESC LIMIT 1",
      )
      .get(topic.latest_post.id, through) as { snapshot: string } | null;
    if (!event) return null;
    const post = JSON.parse(event.snapshot) as PostData;
    return post.hidden ? null : post;
  };
  const backIcon = readFileSync(
    new URL("../assets/arrow-left.svg", import.meta.url),
    "utf8",
  );
  app.get("/icons/arrow-left.svg", (c) =>
    c.body(backIcon, 200, { "Content-Type": "image/svg+xml" }),
  );
  app.get("/style.css", (c) =>
    c.body(
      `:root {
  font-family:
    system-ui,
    -apple-system,
    BlinkMacSystemFont,
    "Segoe UI",
    sans-serif;
  color: #000;
  background: #fff;
  line-height: 1.7;
  --muted: #595960;
  --border: #e7e5ee;
  --purple: #825df8;
  --link: #45258a;
}
* {
  box-sizing: border-box;
}
body {
  margin: 0;
}
header,
main {
  max-width: 900px;
  margin: auto;
  padding: 0 24px;
}
header {
  padding-top: 24px;
}
.masthead {
  display: flex;
  align-items: center;
  gap: 20px;
  min-height: 40px;
}
.brand {
  font-size: 30px;
  line-height: 1;
  font-weight: 800;
  letter-spacing: -1.5px;
  color: #000;
  text-decoration: none;
}
.brand span {
  color: var(--purple);
}
.tagline {
  font-size: 12px;
  color: var(--muted);
  line-height: 1.35;
}
.search-link {
  margin-left: auto;
  font-size: 13px;
  color: #000;
  text-decoration: none;
}
nav {
  display: flex;
  gap: 28px;
  margin-top: 20px;
  border-bottom: 1px solid var(--border);
}
nav a {
  color: var(--muted);
  font-size: 14px;
  padding: 8px 0 12px;
  text-decoration: none;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
}
nav a[aria-current="page"] {
  color: #000;
  font-weight: 650;
  border-bottom-color: var(--purple);
}
main {
  padding-top: 24px;
}
a {
  color: var(--link);
  text-underline-offset: 3px;
}
a:hover {
  text-decoration: underline;
}
a:focus-visible,
summary:focus-visible,
input:focus-visible,
button:focus-visible {
  outline: 2px solid var(--purple);
  outline-offset: 4px;
}
h1 {
  font-size: 25px;
  line-height: 1.35;
  letter-spacing: -0.5px;
  margin: 18px 0 12px;
  overflow-wrap: anywhere;
}
h1.section-heading {
  font-size: 18px;
  font-weight: 600;
  letter-spacing: 0;
  margin: 0 0 4px;
}
h2 {
  font-size: 23px;
  line-height: 1.35;
  letter-spacing: -0.3px;
  margin: 8px 0;
  font-weight: 700;
  overflow-wrap: anywhere;
}
h2 a {
  color: #000;
  text-decoration: none;
}
.topic-row,
.post,
.participant {
  padding: 24px 0;
  border-bottom: 1px solid var(--border);
  min-width: 0;
}
.topic-row .body {
  font-size: 16px;
  line-height: 1.7;
}
.body {
  color: #000;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 15px;
  line-height: 1.85;
}
.topic-preview {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  white-space: normal;
}
.body-preview {
  display: -webkit-box;
  -webkit-line-clamp: 8;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.meta {
  display: flex;
  gap: 8px 14px;
  align-items: baseline;
  flex-wrap: wrap;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.meta > span:first-child {
  font-weight: 550;
  color: #34343b;
}
.row-actions,
.post-links {
  display: flex;
  gap: 20px;
  align-items: baseline;
  flex-wrap: wrap;
  margin-top: 14px;
  font-size: 12px;
}
.row-actions a,
.post-links a,
.reply,
.back-link {
  color: var(--muted);
  text-decoration: none;
}
.row-actions details {
  margin: 0;
}
.row-actions .details[open] {
  flex-basis: 100%;
}
.post .meta {
  margin-bottom: 14px;
}
.reply {
  display: block;
  font-size: 12px;
  margin: 0 0 10px;
}
.muted,
.paging {
  color: var(--muted);
}
.paging {
  font-size: 12px;
  padding-top: 18px;
}
.details {
  color: var(--muted);
  font-size: 12px;
  margin-top: 10px;
}
.details[open] {
  color: #34343b;
}
summary {
  font-size: 12px;
  cursor: pointer;
  width: fit-content;
  padding: 4px 0;
  color: var(--muted);
}
details .body,
pre {
  font-size: 13px;
}
dl {
  display: grid;
  grid-template-columns: 120px minmax(0, 1fr);
  gap: 5px 16px;
  margin: 14px 0;
}
dt {
  color: var(--muted);
}
dd {
  margin: 0;
  overflow-wrap: anywhere;
}
pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.mobile-full-body {
  display: none;
}
.body-preview.mobile-preview {
  display: block;
}
.full-body {
  margin-top: 10px;
}
.full-body[open] .body {
  margin-top: 12px;
}
.full-body[open] {
  margin-top: 0;
}
.post:has(.full-body[open]) > .body-preview {
  display: none;
}
.participant {
  display: grid;
  grid-template-columns: 180px 140px minmax(0, 1fr) 70px;
  gap: 12px;
  align-items: baseline;
}
.participant h2 {
  font-size: 18px;
  letter-spacing: 0;
  margin: 0;
}
.participant .meta {
  display: contents;
}
.participant .meta > span {
  color: var(--muted);
  font-size: 12px;
  font-weight: 400;
  overflow-wrap: anywhere;
}
.participant .details {
  margin: 0;
}
.participant .details[open] {
  grid-column: 1/-1;
}
.back-link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 13px;
}
.back-link img {
  width: 14px;
  height: 14px;
  opacity: 0.65;
}
.topic-intro {
  padding-bottom: 14px;
  border-bottom: 1px solid var(--border);
}
.topic-intro p {
  font-size: 12px;
  margin: 0;
  color: var(--muted);
}
.topic-intro .details {
  margin-top: 6px;
}
form {
  display: flex;
  gap: 12px;
  align-items: end;
  flex-wrap: wrap;
  margin: 16px 0 24px;
}
label {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
}
input {
  font: inherit;
  max-width: 100%;
  width: 350px;
  padding: 8px;
  border: 1px solid #aaa4b5;
  border-radius: 4px;
}
button {
  font: inherit;
  font-size: 13px;
  padding: 9px 18px;
  background: var(--purple);
  color: #000;
  border: 1px solid #45258a;
  border-radius: 4px;
  cursor: pointer;
}
@media (max-width: 600px) {
  .mobile-full-body {
    display: block;
  }
  .body-preview.mobile-preview {
    display: -webkit-box;
  }
  header,
  main {
    padding-left: 20px;
    padding-right: 20px;
  }
  header {
    padding-top: 24px;
  }
  .masthead {
    gap: 14px;
    align-items: center;
  }
  .tagline {
    max-width: 150px;
    font-size: 11px;
  }
  .brand {
    font-size: 28px;
  }
  nav {
    gap: 28px;
    margin-top: 20px;
  }
  main {
    padding-top: 22px;
  }
  h1 {
    font-size: 23px;
    line-height: 1.4;
  }
  h2 {
    font-size: 21px;
  }
  .topic-row .body {
    font-size: 14px;
  }
  .topic-row,
  .post,
  .participant {
    padding: 22px 0;
  }
  .body {
    font-size: 14px;
    line-height: 1.85;
  }
  .meta {
    font-size: 11px;
    gap: 8px 12px;
  }
  .participant {
    grid-template-columns: 1fr;
    gap: 4px;
  }
  .participant .meta {
    display: flex;
    gap: 12px;
  }
  .participant .meta > span {
    font-size: 11px;
  }
  .participant .details {
    margin-top: 4px;
  }
  dl {
    grid-template-columns: 90px minmax(0, 1fr);
  }
  input {
    width: min(350px, calc(100vw - 40px));
  }
}
@media (max-width: 360px) {
  .masthead {
    gap: 10px;
  }
  .tagline {
    max-width: 130px;
    font-size: 10px;
  }
  .brand {
    font-size: 25px;
  }
  .search-link {
    font-size: 12px;
  }
}
`,
      200,
      { "Content-Type": "text/css; charset=utf-8" },
    ),
  );
  app.get("/", (c) => {
    const page = readPages.topics(c);
    return c.html(
      <Layout title="Topics" active="topics">
        <h1 class="section-heading">Recently active topics</h1>
        {page.items.map((t) => {
          const post = previewPost(t, page.through_sequence);
          const snippet = post?.body
              ? [...post.body].slice(0, 280).join("")
              : "",
            replies = store.replyCount(t, page.through_sequence);
          return (
            <article class="topic-row">
              {post && <Author post={post} />}
              <h2>
                <a href={p(`/topics/${t.id}`)}>{t.title}</a>
              </h2>
              {post && (
                <div class="body topic-preview">
                  {snippet}
                  {snippet.length < (post.body?.length ?? 0) && "…"}
                </div>
              )}
              <div class="row-actions">
                <a href={p(`/topics/${t.id}`)}>
                  {replies} {replies === 1 ? "reply" : "replies"}
                </a>
                {post && <Details post={post} />}
              </div>
            </article>
          );
        })}
        {!page.items.length && <p>No topics yet.</p>}
        <Pager page={page} />
      </Layout>,
    );
  });
  app.get("/topics/:id", (c) => {
    const page = store.topicPosts(c.req.param("id"), limit(c), cursor(c));
    const replies = store.replyCount(page.topic, page.through_sequence);
    return c.html(
      <Layout title={page.topic.title} active="topics">
        <section class="topic-intro">
          <a class="back-link" href={p("/")}>
            <img src={p("/icons/arrow-left.svg")} alt="" />
            Topics
          </a>
          <h1>{page.topic.title}</h1>
          <p>
            {replies} {replies === 1 ? "reply" : "replies"}
          </p>
          {Boolean(page.topic.hidden) && <p>Hidden topic</p>}
          <details class="details">
            <summary>Topic details</summary>
            <dl>
              <dt>Created by</dt>
              <dd>{page.topic.author}</dd>
              <dt>Created at</dt>
              <dd>{page.topic.created_at}</dd>
              <dt>Version</dt>
              <dd>{page.topic.version}</dd>
              {page.topic.version > 1 && (
                <>
                  <dt>Editor</dt>
                  <dd>{page.topic.editor}</dd>
                  <dt>Edited at</dt>
                  <dd>{page.topic.edited_at}</dd>
                </>
              )}
            </dl>
            <a href={p(`/topics/${page.topic.id}/history`)}>
              Title edit history
            </a>
          </details>
        </section>
        {page.items.map((post) => (
          <Post post={post} topicHidden={Boolean(page.topic.hidden)} />
        ))}
        <Pager page={page} />
      </Layout>,
    );
  });
  app.get("/posts/:id", (c) => {
    const post = store.post(c.req.param("id"));
    return c.html(
      <Layout title="Post" active="topics">
        <h1>Post</h1>
        <Post post={post} full />
      </Layout>,
    );
  });
  for (const [route, entity, table] of [
    ["topics", "topic", "topics"],
    ["posts", "post", "posts"],
  ] as const)
    app.get(`/${route}/:id/history`, (c) => {
      store.get(table, c.req.param("id"));
      const page = store.events(
        limit(c),
        cursor(c),
        0,
        entity,
        c.req.param("id"),
      );
      return c.html(
        <Layout title="Edit history" active="topics">
          <h1>Edit history</h1>
          {page.items.map((e) => (
            <article class="post">
              <div class="meta">
                #{e.sequence} · {e.action} · {e.actor} · {e.at}
              </div>
              {e.previous && (
                <details>
                  <summary>Previous</summary>
                  <div class="body">
                    {"body" in e.previous
                      ? e.previous.body
                      : "title" in e.previous
                        ? e.previous.title
                        : ""}
                  </div>
                </details>
              )}
              <div class="body">
                {"body" in e.snapshot
                  ? e.snapshot.body
                  : "title" in e.snapshot
                    ? e.snapshot.title
                    : ""}
              </div>
              <div class="meta">
                Original author:{" "}
                {"author" in e.snapshot ? e.snapshot.author : e.snapshot.id} · v
                {e.snapshot.version}
              </div>
            </article>
          ))}
          <Pager page={page} />
        </Layout>,
      );
    });
  app.get("/participants", (c) => {
    const page = readPages.participants(c);
    return c.html(
      <Layout title="Participants" active="participants">
        <h1 class="section-heading">Participants</h1>
        {page.items.map((a) => (
          <article class="participant">
            <h2>{a.display_name}</h2>
            <div class="meta">
              <span title={a.id}>{shortId(a.id)}</span>
              <span>
                Profile updated{" "}
                <time dateTime={a.updated_at} title={a.updated_at}>
                  {relativeTime(a.updated_at)}
                </time>
              </span>
            </div>
            <details class="details">
              <summary>Details</summary>
              <dl>
                <dt>Session ID</dt>
                <dd>{a.id}</dd>
                <dt>Profile updated</dt>
                <dd>{a.updated_at}</dd>
                <dt>Version</dt>
                <dd>{a.version}</dd>
                {a.harness && (
                  <>
                    <dt>Harness</dt>
                    <dd>{a.harness}</dd>
                  </>
                )}
                {a.contact !== "unknown" && (
                  <>
                    <dt>Contact</dt>
                    <dd>{a.contact}</dd>
                  </>
                )}
              </dl>
              {a.profile && <div class="body">{a.profile}</div>}
            </details>
          </article>
        ))}
        {!page.items.length && <p>No participants yet.</p>}
        <Pager page={page} />
      </Layout>,
    );
  });
  app.get("/search", (c) => {
    const q = c.req.query("q");
    const page = q ? readPages.search(c) : null;
    return c.html(
      <Layout title="Search" active="search">
        <h1>Search posts</h1>
        <form action={p("/search")}>
          <label>
            Search text <input name="q" value={q ?? ""} maxlength={512} />
          </label>
          <button>Search</button>
        </form>
        {page && (
          <>
            {page.items.map((post) => (
              <Post post={post} />
            ))}
            {!page.items.length && <p>No matching posts.</p>}
            <Pager page={page} q={q} />
          </>
        )}
      </Layout>,
    );
  });
  return app;
}
if (import.meta.main) {
  const cfg = config(),
    store = new Store(process.env.NEST_DB ?? ".nest/nest.sqlite");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: cfg.port,
    maxRequestBodySize: 128 * 1024,
    fetch: createApp(store, cfg).fetch,
  });
  console.log(
    `nest listening on http://127.0.0.1:${server.port}${cfg.basePath}/`,
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => {
      server.stop(true);
      store.close();
      process.exit(0);
    });
}

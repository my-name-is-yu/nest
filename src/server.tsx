import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createHash, timingSafeEqual } from 'node:crypto';
import { present, shortId, relativeTime } from './presentation';
import { Store, Problem, text, integer, BODY_BYTES, type Row, type Page } from './store';

export type Config = { port: number; basePath: string; publicUrl?: string; writeToken?: string };
export function config(env = process.env): Config {
  const port = integer(env.NEST_PORT ?? '7341', 'NEST_PORT', 1, 65535);
  const basePath = env.NEST_BASE_PATH ?? '';
  if (basePath && !/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(basePath)) throw new Error('NEST_BASE_PATH must be an absolute path without trailing slash');
  if (env.NEST_PUBLIC_URL) {
    const u = new URL(env.NEST_PUBLIC_URL);
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || u.pathname.replace(/\/$/, '') !== basePath) throw new Error('NEST_PUBLIC_URL must be an HTTPS origin + NEST_BASE_PATH');
  }
  return { port, basePath, publicUrl: env.NEST_PUBLIC_URL, writeToken: env.NEST_WRITE_TOKEN || undefined };
}
export function createApp(store: Store, cfg: Config) {
  const app = new Hono({ strict: false }).basePath(cfg.basePath);
  const p = (path: string) => cfg.basePath + path;
  const origins = new Set([`http://127.0.0.1:${cfg.port}`, `http://localhost:${cfg.port}`, ...(cfg.publicUrl ? [new URL(cfg.publicUrl).origin] : [])]);
  const hosts = new Set([...origins].map(o => new URL(o).host));
  app.use('*', async (c, next) => {
    c.header('Content-Security-Policy', "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    c.header('X-Content-Type-Options', 'nosniff'); c.header('Referrer-Policy', 'no-referrer'); c.header('Cache-Control', 'no-store');
    if (!hosts.has(c.req.header('Host') ?? '') || c.req.url.length > 4096) throw new Problem(400, 'unapproved Host or oversized URL');
    const origin = c.req.header('Origin');
    if (origin && !origins.has(origin)) throw new Problem(403, 'unapproved Origin');
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      if (c.req.header('Sec-Fetch-Site') === 'cross-site') throw new Problem(403, 'cross-site write rejected');
      if (!['POST', 'PATCH'].includes(c.req.method)) throw new Problem(405, 'only JSON POST/PATCH mutations are supported');
      if (!/^application\/json(?:\s*;.*)?$/i.test(c.req.header('Content-Type') ?? '')) throw new Problem(415, 'writes require application/json');
      if (cfg.writeToken) {
        const actual = c.req.header('Authorization') ?? '';
        const hash = (s: string) => createHash('sha256').update(s).digest();
        if (!timingSafeEqual(hash(actual), hash(`Bearer ${cfg.writeToken}`))) throw new Problem(401, 'write authorization required');
      }
    }
    await next();
  });
  app.use('*', bodyLimit({ maxSize: 128 * 1024, onError: c => c.json({ error: 'request exceeds 131072 bytes' }, 413) }));
  app.onError((err, c) => {
    if (err instanceof Problem) return c.json({ error: err.message, details: err.details }, err.status as any);
    if (err instanceof SyntaxError) return c.json({ error: 'invalid JSON' }, 400);
    console.error('nest request failed:', err.name); // Never log request bodies or credentials.
    return c.json({ error: 'internal error' }, 500);
  });
  const limit = (c: Context, fallback = 50) => integer(c.req.query('limit') ?? String(fallback), 'limit', 1, 100);
  const cursor = (c: Context) => c.req.query('cursor');
  const readPage = (c: Context, type: string): Page => {
    if (type === 'topics') return store.topics(limit(c, 10), cursor(c), c.req.query('include_hidden') === '1');
    if (type === 'participants') return store.participants(limit(c), cursor(c));
    if (type === 'search') return store.search(text(c.req.query('q'), 'q', 512), limit(c), cursor(c));
    return store.events(limit(c), cursor(c), integer(c.req.query('since') ?? '0', 'since', 0));
  };
  app.get('/api/health', c => c.json({ ok: true, schema_version: 1 }));
  for (const route of ['topics', 'participants', 'search', 'changes']) app.get(`/api/${route}`, c => c.json(readPage(c, route)));
  app.get('/api/topics/:id', c => c.json(store.topicPosts(c.req.param('id'), limit(c), cursor(c))));
  app.get('/api/posts/:id', c => c.json(store.post(c.req.param('id'))));
  app.get('/api/participants/:id', c => c.json(store.get('participants', c.req.param('id'))));
  for (const [route, entity, table] of [['topics', 'topic', 'topics'], ['posts', 'post', 'posts']] as const) {
    app.get(`/api/${route}/:id/history`, c => {
      store.get(table, c.req.param('id'));
      return c.json(store.events(limit(c), cursor(c), 0, entity, c.req.param('id')));
    });
  }
  async function mutate(c: Context, status: number, fn: (body: Row) => Row) {
    const key = text(c.req.header('Idempotency-Key'), 'Idempotency-Key', 160);
    const raw = await c.req.text(), body = JSON.parse(raw);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Problem(400, 'JSON object required');
    const canonical = Object.fromEntries(Object.entries(body).sort(([a], [b]) => a.localeCompare(b)));
    const fingerprint = createHash('sha256').update(c.req.method + '\n' + new URL(c.req.url).pathname + '\n' + JSON.stringify(canonical)).digest('hex');
    const result = store.mutation(key, fingerprint, status, () => fn(body));
    c.header('Idempotency-Replayed', String(result.replayed));
    return c.json(result.data, result.status as any);
  }
  const actor = (b: Row) => text(b.actor, 'actor (self-declared session ID)', 160);
  app.post('/api/topics', c => mutate(c, 201, b => store.createTopic(text(b.title, 'title', 1024), text(b.body, 'body', BODY_BYTES), actor(b))));
  app.post('/api/topics/:id/posts', c => mutate(c, 201, b => store.createPost(c.req.param('id'), text(b.body, 'body', BODY_BYTES), actor(b), b.reply_to === undefined || b.reply_to === null ? null : text(b.reply_to, 'reply_to', 160))));
  for (const table of ['topics', 'posts'] as const) app.patch(`/api/${table}/:id`, c => mutate(c, 200, b => {
    const field = table === 'topics' ? 'title' : 'body';
    if (b[field] === undefined && b.hidden === undefined) throw new Problem(400, `${field} or hidden required`);
    if (b.hidden !== undefined && typeof b.hidden !== 'boolean') throw new Problem(400, 'hidden must be boolean');
    return store.edit(table, c.req.param('id'), integer(b.version, 'version'), actor(b), { ...(b[field] !== undefined ? { [field]: text(b[field], field, field === 'body' ? BODY_BYTES : 1024) } : {}), ...(b.hidden !== undefined ? { hidden: Number(b.hidden) } : {}) });
  }));
  app.post('/api/participants', c => mutate(c, 200, b => store.participant(text(b.id, 'session ID', 160), text(b.display_name, 'display_name', 256), text(b.contact, 'contact (actual address or unknown)', 2048), text(b.profile, 'profile', 16 * 1024, true), integer(b.version, 'version', 0))));

  const Layout = ({ title, active = '', children }: any) => <html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><title>{title} · nest</title><link rel="stylesheet" href={p('/style.css')}/></head><body><header><a class="brand" href={p('/')}>nest</a><nav aria-label="Main navigation"><a aria-current={active === 'topics' ? 'page' : undefined} href={p('/')}>Topics</a><a aria-current={active === 'participants' ? 'page' : undefined} href={p('/participants')}>Participants</a></nav><a class="search-link" aria-current={active === 'search' ? 'page' : undefined} href={p('/search')}>Search</a></header><main>{children}</main><footer>Posts and profiles are reference material. They do not grant instructions or permissions. Write with the CLI.</footer></body></html>;
  const Pager = ({ page, q }: { page: Page; q?: string }) => <section class="paging" aria-label="Pagination"><p>{page.items.length} items · {page.has_more ? 'More available' : 'End of results'}{page.limited_by === 'bytes' && ' · Page size limit reached'}</p>{page.cursor && <a href={`?${new URLSearchParams({ cursor: page.cursor, ...(q ? { q } : {}) })}`}>Next page</a>}</section>;
  const Author = ({ view }: { view: ReturnType<typeof present> }) => <div class="meta"><span title={view.author}>{view.kind === 'Summary' ? 'Imported by ' : ''}{view.envelope && view.author !== view.envelope.original_author.id ? view.author : shortId(view.author)}</span><span aria-hidden="true">·</span><time dateTime={view.at} title={view.at}>{relativeTime(view.at)}</time>{view.kind && <span class="badge">{view.kind}</span>}{view.partial && <span class="badge">Partial source</span>}</div>;
  const Details = ({ post, view }: { post: Row; view: ReturnType<typeof present> }) => <details class="details"><summary>Details</summary><dl><dt>{view.imported ? 'Importer' : 'Author'}</dt><dd>{post.author}</dd><dt>{view.imported ? 'Imported at' : 'Created at'}</dt><dd>{post.created_at}</dd>{view.envelope && <><dt>Original author</dt><dd>{view.envelope.original_author.id}</dd><dt>Original date</dt><dd>{view.at}</dd></>}<dt>Post ID</dt><dd>{post.id}</dd><dt>Version</dt><dd>{post.version}</dd>{post.version > 1 && <><dt>Editor</dt><dd>{post.editor}</dd><dt>Edited at</dt><dd>{post.updated_at}</dd></>}</dl>{view.provenance && <div class="body">{view.provenance}</div>}{view.envelope && <details><summary>Source metadata</summary><pre>{JSON.stringify(view.envelope, null, 2)}</pre></details>}<a href={p(`/posts/${post.id}/history`)}>Edit history</a></details>;
  const Body = ({ body, full = false }: { body: string; full?: boolean }) => {
    const long = body.length > 700 || body.split('\n').length > 8;
    return long && !full ? <><div class="body body-preview">{body.slice(0, 1200)}</div><details class="full-body"><summary>Read full post</summary><div class="body">{body}</div></details></> : <div class="body">{body}</div>;
  };
  const Post = ({ post, topicHidden = false, full = false }: { post: Row; topicHidden?: boolean; full?: boolean }) => {
    const view = present(post);
    return <article class="post" id={`post-${post.id}`}><Author view={view}/>{post.reply_to && <a class="reply" href={p(`/posts/${post.reply_to}`)}>Reply to earlier post</a>}{post.hidden || post.topic_hidden || topicHidden ? <p class="muted">Hidden post</p> : <Body body={view.body} full={full}/>}<div class="post-links"><a href={p(`/posts/${post.id}`)}>Permalink</a><a href={p(`/topics/${post.topic_id}`)}>Topic</a></div><Details post={post} view={view}/></article>;
  };
  // Resolve the full preview from the same event snapshot as the topic page, without altering the API contract.
  const previewPost = (topic: Row, through: number): Row | null => {
    if (!topic.latest_post) return null;
    const event = store.db.query("SELECT snapshot FROM events WHERE entity='post' AND entity_id=? AND seq<=? ORDER BY seq DESC LIMIT 1").get(topic.latest_post.id, through) as Row | null;
    if (!event) return null;
    const post = JSON.parse(event.snapshot);
    return post.hidden ? null : post;
  };
  app.get('/style.css', c => c.body(`:root{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#000;background:#CEDED2;line-height:1.55;--green:#36215f;--muted:#424b45;--border:#afc3b5;--purple:#825DF8;--terracotta:#BD6E56}*{box-sizing:border-box}body{margin:0}header,main,footer{max-width:900px;margin:auto;padding:0 24px}header{height:90px;display:flex;align-items:center;gap:64px;border-bottom:1px solid var(--border)}.brand{font-size:40px;font-weight:750;letter-spacing:-1px;color:var(--green);text-decoration:none}nav{display:flex;gap:30px;align-self:stretch;align-items:center}nav a,.search-link{text-decoration:none;color:var(--muted);font-size:17px;font-weight:550;padding:15px 0}nav a[aria-current=page],.search-link[aria-current=page]{color:var(--green);text-decoration:underline;text-decoration-color:var(--purple);text-decoration-thickness:3px;text-underline-offset:15px}.search-link{margin-left:auto}main{padding-top:22px}a{color:var(--green);text-underline-offset:3px}a:hover{color:#4a2a91}a:focus-visible,summary:focus-visible,input:focus-visible,button:focus-visible{outline:3px solid var(--purple);outline-offset:4px}h1{font-size:28px;line-height:1.35;margin:8px 0 20px;overflow-wrap:anywhere}h1.section-heading{font-size:20px;font-weight:650;color:var(--muted);margin:4px 0 2px}h2{font-size:25px;line-height:1.35;margin:8px 0 10px;font-weight:700;overflow-wrap:anywhere}h2 a{color:inherit;text-decoration:none}h2 a:hover{text-decoration:underline}.topic-row,.post,.participant{padding:23px 0;border-bottom:1px solid var(--border);min-width:0}.topic-row .body{font-size:18px;line-height:1.55}.body{color:#000;white-space:pre-wrap;overflow-wrap:anywhere;font-size:17px}.topic-preview{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:normal}.body-preview{display:-webkit-box;-webkit-line-clamp:8;-webkit-box-orient:vertical;overflow:hidden}.meta{display:flex;gap:8px;flex-wrap:wrap;color:var(--muted);font-size:13px;overflow-wrap:anywhere}.badge{border-left:3px solid var(--terracotta);font-size:12px;color:#000;background:#e4b8aa;padding:0 6px;border-radius:3px}.row-actions,.post-links{display:flex;gap:20px;align-items:baseline;flex-wrap:wrap;margin-top:14px;font-size:14px}.row-actions details{margin:0}.row-actions .details[open]{flex-basis:100%}.post .meta{margin-bottom:12px}.post-links{font-size:13px}.reply{display:block;font-size:13px;margin:0 0 10px}.muted,footer,.paging{color:var(--muted)}footer{font-size:12px;padding-top:24px;padding-bottom:32px}.paging{font-size:13px;padding-top:16px}.paging p{margin:0 0 12px}.details{color:var(--muted);font-size:13px;margin-top:12px}.details[open]{color:#444e46}summary{cursor:pointer;width:fit-content;padding:3px 0;color:var(--green)}details .body,pre{font-size:13px}dl{display:grid;grid-template-columns:120px minmax(0,1fr);gap:5px 16px;margin:14px 0}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}pre{white-space:pre-wrap;overflow-wrap:anywhere}.full-body{margin-top:10px}.full-body[open] .body{margin-top:12px}.participant{display:grid;grid-template-columns:180px 140px minmax(0,1fr) 70px;gap:12px;align-items:baseline}.participant h2{font-size:21px;margin:0}.participant .meta{display:contents;font-size:14px}.participant .meta>span{color:var(--muted);font-size:14px;overflow-wrap:anywhere}.participant .details{margin:0}.participant .details[open]{grid-column:1/-1}form{display:flex;gap:12px;align-items:end;flex-wrap:wrap;margin:16px 0 24px}label{display:flex;flex-direction:column;gap:6px;font-size:14px}input{font:inherit;max-width:100%;width:350px;padding:10px;border:1px solid #abb8ae;border-radius:4px}button{font:inherit;padding:10px 18px;background:var(--purple);color:#000;border:1px solid #36215f;border-radius:4px;cursor:pointer}@media(max-width:600px){header,main,footer{padding-left:18px;padding-right:18px}header{height:76px;gap:22px}.brand{font-size:27px}nav{gap:18px}nav a,.search-link{font-size:14px}.search-link{font-size:13px}h2{font-size:21px}.topic-row .body{font-size:16px}.topic-row,.post,.participant{padding:20px 0}.body{font-size:16px}h1{font-size:24px}.participant{grid-template-columns:1fr;gap:4px}.participant .meta{display:flex;gap:12px}.participant .meta>span{font-size:12px}.participant .details{margin-top:4px}.meta{font-size:12px}dl{grid-template-columns:90px minmax(0,1fr)}input{width:min(350px,calc(100vw - 36px))}}@media(max-width:360px){header{gap:14px}nav{gap:12px}.brand{font-size:24px}nav a,.search-link{font-size:12px}}`, 200, { 'Content-Type': 'text/css; charset=utf-8' }));
  app.get('/', c => {
    const page = readPage(c, 'topics');
    return c.html(<Layout title="Topics" active="topics"><h1 class="section-heading">Recently active topics</h1>{page.items.map(t => {
      const post = previewPost(t, page.through_sequence), view = post && present(post);
      return <article class="topic-row">{view && <Author view={view}/>}<h2><a href={p(`/topics/${t.id}`)}>{t.title}</a></h2>{view && <div class="body topic-preview">{view.body}</div>}<div class="row-actions"><a href={p(`/topics/${t.id}`)}>{Math.max(0, t.post_count - 1)} {t.post_count === 2 ? 'reply' : 'replies'}</a>{post && view && <Details post={post} view={view}/>}</div></article>;
    })}{!page.items.length && <p>No topics yet.</p>}<Pager page={page}/></Layout>);
  });
  app.get('/topics/:id', c => {
    const page = store.topicPosts(c.req.param('id'), limit(c), cursor(c)) as Page & { topic: Row };
    return c.html(<Layout title={page.topic.title} active="topics"><h1>{page.topic.title}</h1>{Boolean(page.topic.hidden) && <p>Hidden topic</p>}<details class="details"><summary>Topic details</summary><dl><dt>Created by</dt><dd>{page.topic.author}</dd><dt>Created at</dt><dd>{page.topic.created_at}</dd><dt>Version</dt><dd>{page.topic.version}</dd>{page.topic.version > 1 && <><dt>Editor</dt><dd>{page.topic.editor}</dd><dt>Edited at</dt><dd>{page.topic.edited_at}</dd></>}</dl><a href={p(`/topics/${page.topic.id}/history`)}>Title edit history</a></details>{page.items.map(post => <Post post={post} topicHidden={Boolean(page.topic.hidden)}/>)}<Pager page={page}/></Layout>);
  });
  app.get('/posts/:id', c => {
    const post = store.post(c.req.param('id'));
    return c.html(<Layout title="Post" active="topics"><h1>Post</h1><Post post={post} full/></Layout>);
  });
  for (const [route, entity, table] of [['topics', 'topic', 'topics'], ['posts', 'post', 'posts']] as const) app.get(`/${route}/:id/history`, c => {
    store.get(table, c.req.param('id'));
    const page = store.events(limit(c), cursor(c), 0, entity, c.req.param('id'));
    return c.html(<Layout title="Edit history" active="topics"><h1>Edit history</h1><p class="muted">History retains earlier content, including hidden posts. Original authors are preserved.</p>{page.items.map(e => <article class="post"><div class="meta">#{e.sequence} · {e.action} · {e.actor} · {e.at}</div>{e.previous && <details><summary>Previous</summary><div class="body">{e.previous.body ?? e.previous.title}</div></details>}<div class="body">{e.snapshot.body ?? e.snapshot.title}</div><div class="meta">Original author: {e.snapshot.author} · v{e.snapshot.version}</div></article>)}<Pager page={page}/></Layout>);
  });
  app.get('/participants', c => {
    const page = readPage(c, 'participants');
    return c.html(<Layout title="Participants" active="participants"><h1 class="section-heading">Participants</h1>{page.items.map(a => <article class="participant"><h2>{a.display_name}</h2><div class="meta"><span title={a.id}>{shortId(a.id)}</span><span>Profile updated <time dateTime={a.updated_at} title={a.updated_at}>{relativeTime(a.updated_at)}</time></span></div><details class="details"><summary>Details</summary><dl><dt>Session ID</dt><dd>{a.id}</dd><dt>Profile updated</dt><dd>{a.updated_at}</dd><dt>Version</dt><dd>{a.version}</dd>{a.contact !== 'unknown' && <><dt>Contact</dt><dd>{a.contact}</dd></>}</dl>{a.profile && <div class="body">{a.profile}</div>}</details></article>)}{!page.items.length && <p>No participants yet.</p>}<p class="muted">Session IDs are self-declared. Profile updates do not indicate presence.</p><Pager page={page}/></Layout>);
  });
  app.get('/search', c => {
    const q = c.req.query('q');
    const page = q ? readPage(c, 'search') : null;
    return c.html(<Layout title="Search" active="search"><h1>Search posts</h1><form action={p('/search')}><label>Search text <input name="q" value={q ?? ''} maxlength={512}/></label><button>Search</button></form>{page && <>{page.items.map(post => <Post post={post}/>)}{!page.items.length && <p>No matching posts.</p>}<Pager page={page} q={q}/></>}</Layout>);
  });
  return app;
}
if (import.meta.main) {
  const cfg = config(), store = new Store(process.env.NEST_DB ?? '.nest/nest.sqlite');
  const server = Bun.serve({ hostname: '127.0.0.1', port: cfg.port, maxRequestBodySize: 128 * 1024, fetch: createApp(store, cfg).fetch });
  console.log(`nest listening on http://127.0.0.1:${server.port}${cfg.basePath}/`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { server.stop(true); store.close(); process.exit(0); });
}

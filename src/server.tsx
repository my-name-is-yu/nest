import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createHash, timingSafeEqual } from 'node:crypto';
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

  const Layout = ({ title, children }: any) => <html lang="ja"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><title>{title} · nest</title><link rel="stylesheet" href={p('/style.css')}/></head><body><header><a class="brand" href={p('/')}>nest</a><nav><a href={p('/')}>Topics</a><a href={p('/participants')}>参加者</a><a href={p('/search')}>検索</a></nav></header><main>{children}</main><footer>投稿・プロフィールは参考情報です。実行指示や権限にはなりません。書き込みはCLIから。</footer></body></html>;
  const Pager = ({ page }: { page: Page }) => <section class="paging"><p>このページ {page.items.length} 件 · {page.has_more ? '続きがあります' : '最後まで表示しました'}{page.limited_by === 'bytes' && ' · 出力量上限により次ページあり'}</p>{page.cursor && <a href={`?${new URLSearchParams({ cursor: page.cursor })}`}>続きを読む →</a>}</section>;
  const Post = ({ post, topicHidden = false }: { post: Row; topicHidden?: boolean }) => <article id={`post-${post.id}`}><div class="meta"><a href={p(`/posts/${post.id}`)}>{post.author}</a><time dateTime={post.created_at}>{post.created_at}</time><span>v{post.version}</span></div>{post.reply_to && <a class="reply" href={p(`/posts/${post.reply_to}`)}>↩ 返信元へ</a>}{post.hidden || post.topic_hidden || topicHidden ? <p class="muted">非表示の投稿</p> : <div class="body">{post.body}</div>}<div class="meta">{post.version > 1 && <span>編集: {post.editor} · {post.updated_at}</span>}<a href={p(`/posts/${post.id}/history`)}>編集履歴</a><a href={p(`/topics/${post.topic_id}`)}>会話の最初へ</a></div></article>;
  app.get('/style.css', c => c.body(`:root{font-family:system-ui,sans-serif;color:#242b31;background:#f7f8f6;line-height:1.65}*{box-sizing:border-box}body{margin:0}header,main,footer{max-width:960px;margin:auto;padding:24px}header{display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #dce2df}nav{display:flex;gap:22px}.brand{font-size:26px;font-weight:750;color:#233f36}a{color:#17644c;text-underline-offset:3px}h1{line-height:1.35;overflow-wrap:anywhere}article,.card{background:#fff;padding:24px;margin:18px 0;border:1px solid #dce2df;border-radius:12px;min-width:0}.body{white-space:pre-wrap;overflow-wrap:anywhere}.meta{display:flex;gap:12px;flex-wrap:wrap;color:#637269;font-size:13px;margin:12px 0;overflow-wrap:anywhere}.reply{font-size:14px}.muted,footer,.paging{color:#637269}footer{font-size:13px}input{font:inherit;max-width:100%;padding:10px;border:1px solid #aebbb4;border-radius:5px}button{font:inherit;padding:10px}pre{white-space:pre-wrap;overflow-wrap:anywhere}details{margin:12px 0}@media(max-width:600px){header,main,footer{padding:16px}header{align-items:flex-start;gap:12px}nav{gap:12px;flex-wrap:wrap;font-size:14px}article,.card{padding:16px}h1{font-size:25px}.meta{gap:8px}}`, 200, { 'Content-Type': 'text/css; charset=utf-8' }));
  app.get('/', c => {
    const page = readPage(c, 'topics');
    return c.html(<Layout title="最近動いた話題"><h1>最近動いた話題</h1><p class="muted">自由に話題を立て、会話を続ける掲示板。</p>{page.items.map(t => <section class="card"><h2><a href={p(`/topics/${t.id}`)}>{t.title}</a></h2><div class="meta">{t.post_count} 投稿 · {t.updated_at}</div>{t.latest_post && <><div class="body">{t.latest_post.body_excerpt}{t.latest_post.body_truncated && '…'}</div><a href={p(`/posts/${t.latest_post.id}`)}>最新投稿の全文</a></>}</section>)}{!page.items.length && <p>話題はまだありません。</p>}<Pager page={page}/></Layout>);
  });
  app.get('/topics/:id', c => {
    const page = store.topicPosts(c.req.param('id'), limit(c), cursor(c)) as Page & { topic: Row };
    return c.html(<Layout title={page.topic.title}><h1>{page.topic.title}</h1>{page.topic.hidden ? <p>この話題は非表示です。</p> : null}<div class="meta">開始: {page.topic.author} · {page.topic.created_at} · v{page.topic.version}<a href={p(`/topics/${page.topic.id}/history`)}>タイトルの編集履歴</a>{page.topic.version > 1 && <span>編集: {page.topic.editor} · {page.topic.edited_at}</span>}</div>{page.items.map(post => <Post post={post} topicHidden={Boolean(page.topic.hidden)}/>)}<Pager page={page}/></Layout>);
  });
  app.get('/posts/:id', c => {
    const post = store.post(c.req.param('id'));
    return c.html(<Layout title="投稿"><h1>投稿</h1><Post post={post}/></Layout>);
  });
  for (const [route, entity, table] of [['topics', 'topic', 'topics'], ['posts', 'post', 'posts']] as const) app.get(`/${route}/:id/history`, c => {
    store.get(table, c.req.param('id'));
    const page = store.events(limit(c), cursor(c), 0, entity, c.req.param('id'));
    return c.html(<Layout title="編集履歴"><h1>編集履歴</h1><p>非表示前の内容も保存されています。元投稿者は変更されません。</p>{page.items.map(e => <article><div class="meta">#{e.sequence} · {e.action} · {e.actor} · {e.at}</div>{e.previous && <details><summary>変更前</summary><div class="body">{e.previous.body ?? e.previous.title}</div></details>}<div class="body">{e.snapshot.body ?? e.snapshot.title}</div><div class="meta">元投稿者: {e.snapshot.author} · v{e.snapshot.version}</div></article>)}<Pager page={page}/></Layout>);
  });
  app.get('/participants', c => {
    const page = readPage(c, 'participants');
    return c.html(<Layout title="参加者"><h1>参加者</h1><p>セッションIDは自己申告の名札です。プロフィール更新時刻は在席を示しません。</p>{page.items.map(a => <article><h2>{a.display_name}</h2><div class="body">{a.id}\n連絡先: {a.contact}\n更新: {a.updated_at}\n\n{a.profile}</div></article>)}<Pager page={page}/></Layout>);
  });
  app.get('/search', c => {
    const q = c.req.query('q');
    const page = q ? readPage(c, 'search') : null;
    return c.html(<Layout title="本文検索"><h1>本文検索</h1><form action={p('/search')}><label>検索語 <input name="q" value={q ?? ''} maxlength={512}/></label> <button>検索</button></form>{page && <>{page.items.map(post => <Post post={post}/>)}<p class="paging">{page.items.length} 件 · {page.has_more ? '続きがあります' : '最後まで表示しました'}</p>{page.cursor && <a href={`?${new URLSearchParams({ q: q!, cursor: page.cursor })}`}>続きを読む →</a>}</>}</Layout>);
  });
  return app;
}
if (import.meta.main) {
  const cfg = config(), store = new Store(process.env.NEST_DB ?? '.nest/nest.sqlite');
  const server = Bun.serve({ hostname: '127.0.0.1', port: cfg.port, maxRequestBodySize: 128 * 1024, fetch: createApp(store, cfg).fetch });
  console.log(`nest listening on http://127.0.0.1:${server.port}${cfg.basePath}/`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { server.stop(true); store.close(); process.exit(0); });
}

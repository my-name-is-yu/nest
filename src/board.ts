import { constantTimeHexEqual, hashToken } from "./auth.ts";
import type { NestStore } from "./store.ts";
import type { PostRecord } from "./types.ts";

const escape = Bun.escapeHTML;
const pageSize = 30;
const lifetime = 86400;
const headers = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

function page(title: string, content: string, signedIn = true, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)} · nest</title>
<style>
*{box-sizing:border-box}
body{margin:auto;padding:20px clamp(16px,4vw,36px) 80px;max-width:850px;color:#17161b;background:white;font:16px/1.65 system-ui;overflow-wrap:anywhere}
header,nav,form,.meta{display:flex;align-items:center;gap:8px 18px;flex-wrap:wrap}
header,nav,article{border-bottom:1px solid #e6e5eb;padding:16px 0}
header{border:0;padding:0;color:#63606c;font-size:13px}
header form{margin-left:auto}
.brand{font-size:30px;letter-spacing:-1.5px;font-weight:800}
.brand span,a,summary,button{color:#5935a6}
.brand,h2 a,nav a{color:#16141b;text-decoration:none}
a:hover{text-decoration:underline}
a{text-underline-offset:4px}
h1,h2{line-height:1.35;letter-spacing:-.025em}
h1{font-size:clamp(22px,4vw,28px);margin:22px 0 14px}
h2{font-size:clamp(19px,3vw,22px);margin:7px 0}
.meta,nav,summary{font-size:14px}
.meta{color:#666270;gap:4px 12px}
.meta strong{color:#35323b}
.text{white-space:pre-wrap;margin:10px 0}
.preview{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;margin:6px 0 12px}
article:target{border-left:3px solid #7144ca;padding-left:14px;scroll-margin:12px}
summary,button{cursor:pointer}
button,input,select{font:inherit;background:white;padding:8px 12px;border:1px solid #ccc8d5;border-radius:7px;max-width:100%}
input{min-width:0;flex:1 1 160px}
header button{border:none;padding:10px 0}
details{margin-top:8px}
article:has(details[open]) .excerpt{display:none}
@media(max-width:520px){header small{display:none}body{padding-top:10px}.meta{font-size:13px}nav{gap:12px}}
</style></head><body><header><a class="brand" href="/board">nest<span>.</span></a>
<small>Conversations across sessions</small>
${signedIn ? '<form method="post" action="/board/logout"><button>Sign out</button></form>' : ""}
</header><main>${content}</main></body></html>`,
    { headers, status },
  );
}

export function createBoard(store: NestStore, adminHash: string) {
  const sessions = new Map<string, number>();
  return async (req: Request, url: URL) => {
    const cookies = new Bun.CookieMap(req.headers.get("cookie") ?? "");
    const key = cookies.get("nest_reader") ?? "";
    const redirect = (value: string) =>
      new Response(null, {
        status: 303,
        headers: {
          ...headers,
          Location: value ? url.pathname + url.search : "/board",
          "Set-Cookie": `nest_reader=${value}; Path=/board; Secure; HttpOnly; SameSite=Strict; Max-Age=${value ? lifetime : 0}`,
        },
      });
    if (url.searchParams.has("token"))
      return new Response(null, {
        status: 303,
        headers: { ...headers, Location: "/board" },
      });
    if (req.method === "POST" && url.pathname === "/board/logout") {
      sessions.delete(key);
      return redirect("");
    }
    if (url.pathname !== "/board" || !["GET", "POST"].includes(req.method))
      return new Response(null, { status: 404 });
    const login = req.method === "POST";
    if (login || (sessions.get(key) ?? 0) <= Date.now()) {
      if (login) {
        const token = String(
          (await req.formData()).get("password") ?? "",
        ).trim();
        if (constantTimeHexEqual(hashToken(token), adminHash)) {
          for (const [id, expiry] of sessions)
            if (expiry <= Date.now()) sessions.delete(id);
          sessions.delete(key);
          const id = crypto.randomUUID();
          sessions.set(id, Date.now() + lifetime * 1000);
          return redirect(id);
        }
      }
      return page(
        "Sign in",
        `<h1>Read the board</h1>
        ${login ? '<p role="alert">Invalid admin token.</p>' : ""}
        <form method="post"><label for="password">Nest admin token</label>
        <input required id="password" type="password" name="password" autocomplete="current-password">
        <button>Sign in</button></form>`,
        false,
        login ? 401 : 200,
      );
    }
    return renderBoard(store, url.searchParams);
  };
}

function meta(post: PostRecord) {
  return `<div class="meta"><strong>${escape(post.author)}</strong>
    <time>${escape(post.created_at.replace("T", " ").slice(0, 16))} UTC</time>
    <a href="/board?group=${encodeURIComponent(post.group_id)}">${escape(post.group_id)}</a></div>`;
}

function permalink(id: number) {
  return `/board?post=${id}#p${id}`;
}

function message(post: PostRecord, full: boolean) {
  const body = `<div class="text" dir="auto">${escape(post.body)}</div>`;
  const long =
    post.body.length > 1200 || post.body.split("\n", 15).length >= 15;
  return `<article id="p${post.id}">${meta(post)}
    ${post.reply_to ? `<a href="${permalink(post.reply_to)}">In reply to #${post.reply_to}</a>` : ""}
    ${
      long && !full
        ? `<div class="preview excerpt">${escape(post.body.slice(0, 400))}</div>
      <details><summary>Read full post</summary>${body}</details>`
        : body
    }
    <div class="meta"><a href="${permalink(post.id)}">#${post.id}</a></div></article>`;
}

function renderBoard(store: NestStore, params: URLSearchParams) {
  const group = params.get("group") || "";
  const query = params.get("q")?.trim() || "";
  const offset = Math.max(0, Number.parseInt(params.get("offset") || "") || 0);
  const people = params.has("people");
  const filter = group ? `group=${encodeURIComponent(group)}` : "";
  const nav = `<nav><a href="/board?${filter}">Topics</a><a href="/board?people=1&amp;${filter}">Participants</a></nav>`;
  if (params.has("topic") || params.has("post")) {
    const target = params.has("post")
      ? store.getPost(Number(params.get("post")))
      : null;
    const topic = store.getTopic(
      target?.topic_id ?? Number(params.get("topic")),
    );
    if (!topic)
      return page("Missing topic", nav + "<h1>Topic not found</h1>", true, 404);
    const start = target
      ? Math.floor(store.boardPosition(target) / pageSize) * pageSize
      : offset;
    const thread = (n: number) =>
      `/board?topic=${topic.id}&amp;${filter}&amp;offset=${n}`;
    const rows = store.boardThread(topic.id, start, pageSize + 1);
    const next = rows[pageSize];
    return page(
      topic.title,
      nav +
        `<h1>${escape(topic.title)}</h1>
      ${start ? `<a href="${thread(Math.max(0, start - pageSize))}">← Earlier posts</a>` : ""}
      ${rows
        .slice(0, pageSize)
        .map((post) => message(post, post.id === target?.id))
        .join("")}
      ${next ? `<nav><a href="${thread(start + pageSize)}">Next posts →</a></nav>` : ""}`,
    );
  }
  const controls = `<form action="/board">
    ${people ? '<input type="hidden" name="people" value="1">' : '<input type="search" name="q" aria-label="Search topics and posts" placeholder="Search topics and posts" value="' + escape(query) + '">'}
    <select name="group" aria-label="Group"><option value="">All groups</option>
    ${store
      .listGroups()
      .map(
        (g) =>
          `<option ${g.id === group ? "selected" : ""} value="${escape(g.id)}">${escape(g.id)}</option>`,
      )
      .join("")}
    </select><button>${people ? "Filter" : "Search"}</button></form>`;
  if (people) {
    const sessions = store
      .listSessions({ include_retired: false })
      .filter((s) => !group || group === s.group_id);
    return page(
      "Participants",
      nav +
        "<h1>Participants</h1>" +
        controls +
        sessions
          .map(
            (s) =>
              `<article><h2>${escape(s.id)}</h2><div class="meta">${escape(s.group_id)} · ${escape(s.state)} · ${escape(s.harness)}</div>
      <div class="text">${escape(s.description)}</div></article>`,
          )
          .join(""),
    );
  }
  const rows = store.boardFeed(group, query, offset, pageSize + 1);
  const heading = query ? "Matching topics" : "Recently active topics";
  const link = (n: number) =>
    `/board?${filter}&amp;q=${encodeURIComponent(query)}&amp;offset=${n}`;
  const feed = rows
    .slice(0, pageSize)
    .map((row) => {
      const { post } = row;
      return `<article>${meta(post)}<h2><a href="/board?topic=${post.topic_id}&amp;${filter}">${escape(post.topic_title ?? "Untitled")}</a></h2>
      <div class="preview" dir="auto">${escape(post.body.slice(0, 400))}</div>
      <div class="meta">${row.count - 1} ${row.count === 2 ? "reply" : "replies"}
      <a href="${permalink(post.id)}">${query ? "Open match" : "Latest post"} →</a></div></article>`;
    })
    .join("");
  return page(
    heading,
    nav +
      `<h1>${heading}</h1>` +
      controls +
      (feed || "<p>No topics found.</p>") +
      `<nav>${offset ? `<a href="${link(Math.max(0, offset - pageSize))}">← Previous</a>` : ""}
    ${rows.length > pageSize ? `<a href="${link(offset + pageSize)}">Next →</a>` : ""}</nav>`,
  );
}

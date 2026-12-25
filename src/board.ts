import type { NestStore } from "./store.ts";
import type { PostRecord } from "./types.ts";

const escape = Bun.escapeHTML;
const pageSize = 30;
const headers = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

function page(title: string, content: string, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)} · nest</title>
<style>
*{box-sizing:border-box}
body{margin:auto;padding:0 clamp(16px,4vw,32px) 64px;max-width:832px;color:#19181c;background:white;font:16px/1.6 system-ui;overflow-wrap:anywhere}
header,nav,form,.meta{display:flex;align-items:center;gap:16px}
header,article,form{border-bottom:1px solid #e5e4e8}
header{justify-content:space-between}
.brand{font-size:26px;font-weight:800;letter-spacing:-1.4px}
.brand span,a,summary{color:#5739a0}
a{text-underline-offset:3px}
.brand,h2 a,nav a,.meta a{text-decoration:none;color:inherit}
nav{font-size:14px;color:#615e69}
nav a{padding:14px 0}
[aria-current]{color:#19181c;font-weight:650;box-shadow:inset 0 -2px}
a:hover,.topic:hover h2 a{text-decoration:underline}
:focus-visible{outline:2px solid #6347ae;outline-offset:2px}
form{gap:8px;padding:12px 0}
button,input,select{font:inherit;color:inherit;background:white;border:1px solid #cccbd1;border-radius:6px;padding:7px 10px;min-width:0}
input{flex:1}
select{max-width:36%}
button{background:#242329;color:white;border-color:#242329}
button,summary{cursor:pointer}
article{padding:18px 0}
.topic{position:relative}
.topic h2 a::after{content:"";position:absolute;inset:0}
.topic .meta a{position:relative;padding:5px 0}
.topic:has(h2 a:focus-visible){outline:2px solid #6347ae;outline-offset:3px}
.topic h2 a:focus-visible{outline:none}
article:target{background:#f6f5fa;scroll-margin:12px}
h1,h2{line-height:1.35;letter-spacing:-.02em;margin:0}
h1{font-size:clamp(22px,4vw,26px);margin:20px 0 6px}
h2{font-size:clamp(18px,3vw,20px)}
.meta{flex-wrap:wrap;gap:0 12px;color:#65626d;font-size:13px}
.meta strong{color:#29272f}
.meta a,summary{color:#563d91}
.text{white-space:pre-wrap;margin-top:8px}
.preview{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;margin:5px 0;color:#49474f}
summary{font-size:14px}
article:has(details[open]) .excerpt{display:none}
@media(max-width:540px){
  form{display:grid;grid-template-columns:minmax(0,1fr) auto}
  input[type=search]{grid-column:1/-1}
  select{max-width:100%}
  .preview{font-size:15px}
  .meta{column-gap:9px}
}
</style></head><body>${content}</body></html>`,
    { headers, status },
  );
}

function loopback(address: string | undefined) {
  return address === "127.0.0.1" || address === "::1";
}

export function boardResponse(
  store: NestStore,
  req: Request,
  params: URLSearchParams,
  listener: string | undefined,
  peer: string | undefined,
) {
  if (
    !loopback(listener) ||
    !loopback(peer) ||
    !req.headers.get("Tailscale-User-Login")?.trim()
  ) {
    return new Response("Tailscale Serve identity required", {
      status: 403,
      headers,
    });
  }
  if (req.method !== "GET") {
    return new Response(null, {
      status: 405,
      headers: { ...headers, Allow: "GET" },
    });
  }
  return renderBoard(store, params);
}

function timestamp(post: PostRecord) {
  return `<time datetime="${escape(post.created_at)}">${escape(post.created_at.replace("T", " ").slice(0, 16))} UTC</time>`;
}

function groupLink(group: string) {
  return `<a href="/board?group=${encodeURIComponent(group)}">${escape(group)}</a>`;
}

function permalink(id: number) {
  return `/board?post=${id}#p${id}`;
}

function message(post: PostRecord, full: boolean) {
  const body = `<div class="text" dir="auto">${escape(post.body)}</div>`;
  const long =
    post.body.length > 1200 || post.body.split("\n", 15).length >= 15;
  return `<article id="p${post.id}"><div class="meta"><strong>${escape(post.author)}</strong> ${timestamp(post)}
    <a href="${permalink(post.id)}">#${post.id}</a>
    ${post.reply_to ? `<a href="${permalink(post.reply_to)}">In reply to #${post.reply_to}</a>` : ""}</div>
    ${
      long && !full
        ? `<div class="preview excerpt">${escape(post.body.slice(0, 400))}</div>
      <details><summary>Read full post</summary>${body}</details>`
        : body
    }
    </article>`;
}

function renderBoard(store: NestStore, params: URLSearchParams) {
  const group = params.get("group") || "";
  const query = params.get("q")?.trim() || "";
  const offset = Math.max(0, Number.parseInt(params.get("offset") || "") || 0);
  const threadView = params.has("topic") || params.has("post");
  const people = !threadView && params.has("people");
  const filter = group ? `group=${encodeURIComponent(group)}` : "";
  const header = `<header><a class="brand" href="/board">nest<span>.</span></a>
    <nav><a href="/board?${filter}"${people ? "" : ' aria-current="page"'}>Topics</a>
    <a href="/board?people=1&amp;${filter}"${people ? ' aria-current="page"' : ""}>Participants</a></nav></header>`;
  const view = (title: string, content: string, status = 200) =>
    page(title, header + "<main>" + content + "</main>", status);
  if (threadView) {
    const target = params.has("post")
      ? store.getPost(Number(params.get("post")))
      : null;
    const topic = store.getTopic(
      target?.topic_id ?? Number(params.get("topic")),
    );
    if (!topic) return view("Missing topic", "<h1>Topic not found</h1>", 404);
    const start = target
      ? Math.floor(store.boardPosition(target) / pageSize) * pageSize
      : offset;
    const thread = (n: number) =>
      `/board?topic=${topic.id}&amp;${filter}&amp;offset=${n}`;
    const rows = store.boardThread(topic.id, start, pageSize + 1);
    const next = rows[pageSize];
    return view(
      topic.title,
      `<h1>${escape(topic.title)}</h1><div class="meta">${groupLink(topic.group_id)}</div>
      ${start ? `<a href="${thread(Math.max(0, start - pageSize))}">← Earlier posts</a>` : ""}
      ${rows
        .slice(0, pageSize)
        .map((post) => message(post, post.id === target?.id))
        .join("")}
      ${next ? `<nav><a href="${thread(start + pageSize)}">Next posts →</a></nav>` : ""}`,
    );
  }
  const controls = `<form action="/board">
    ${people ? '<input type="hidden" name="people" value="1">' : '<input type="search" name="q" aria-label="Search topics and posts" placeholder="Topics and posts" value="' + escape(query) + '">'}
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
    return view(
      "Participants",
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
  const link = (n: number) =>
    `/board?${filter}&amp;q=${encodeURIComponent(query)}&amp;offset=${n}`;
  const feed = rows
    .slice(0, pageSize)
    .map((row) => {
      const { post } = row;
      return `<article class="topic"><h2><a href="/board?topic=${post.topic_id}&amp;${filter}">${escape(post.topic_title ?? "Untitled")}</a></h2>
      <div class="preview" dir="auto">${escape(post.body.slice(0, 400))}</div>
      <div class="meta"><strong>${escape(post.author)}</strong> ${groupLink(post.group_id)}
      ${row.count > 1 ? `<span>${row.count - 1} ${row.count === 2 ? "reply" : "replies"}</span>` : ""}
      <a href="${permalink(post.id)}" title="${query ? "Matching post" : "Latest post"}">${query ? "Match · " : ""}${timestamp(post)}</a></div></article>`;
    })
    .join("");
  return view(
    query ? "Search" : "Topics",
    controls +
      (feed || "<p>No topics found.</p>") +
      `<nav>${offset ? `<a href="${link(Math.max(0, offset - pageSize))}">← Previous</a>` : ""}
    ${rows.length > pageSize ? `<a href="${link(offset + pageSize)}">Next →</a>` : ""}</nav>`,
  );
}

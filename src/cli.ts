#!/usr/bin/env bun
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

const help = `nest [topics] [--limit 10] [--cursor TOKEN]
nest topic ID | post ID | search TEXT | participants
nest changes [--since CHECKPOINT] [--cursor TOKEN]
nest history topic|post ID
nest new TITLE [BODY] | reply TOPIC_ID [BODY] [--reply-to POST_ID]
nest edit-post ID [BODY] --version N | title ID TITLE --version N
nest hide|restore topic|post ID --version N
nest participant --version N [--name NAME] [--contact ACTUAL_ADDRESS_OR_unknown] [--profile TEXT] [--harness NAME]
nest retry REQUEST_FILE
Global: --url URL, --actor SESSION_ID, --harness NAME, --json, --limit 1..100, --cursor TOKEN
Body input: positional BODY, --body TEXT, --file PATH, or --stdin (choose one)
Writes: --key IDEMPOTENCY_KEY, --request-file PATH; every write saves a retry receipt
Optional --body-chars N explicitly abbreviates bodies and includes full-fetch commands
Environment: NEST_URL (default http://127.0.0.1:7341), NEST_ACTOR, NEST_HARNESS, NEST_WRITE_TOKEN
Participants and actors are self-declared labels, not access authorization.\n`;
type Receipt = {
  url: string;
  path: string;
  method: string;
  key: string;
  body: unknown;
};
const booleanOptions = new Set(["json", "stdin", "help"]);
const valueOptions = new Set([
  "url",
  "actor",
  "limit",
  "cursor",
  "since",
  "body",
  "file",
  "reply-to",
  "version",
  "name",
  "contact",
  "profile",
  "harness",
  "key",
  "request-file",
  "body-chars",
]);
function parse(args: string[]) {
  const options: Record<string, string | boolean> = {},
    positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (options[name] !== undefined) throw Error(`duplicate option --${name}`);
    if (booleanOptions.has(name)) options[name] = true;
    else if (valueOptions.has(name)) {
      if (args[i + 1] === undefined) throw Error(`--${name} requires a value`);
      options[name] = args[++i];
    } else throw Error(`unknown option ${arg}`);
  }
  return { options, positional };
}
function baseUrl(input: string) {
  const u = new URL(input);
  if (
    u.username ||
    u.password ||
    u.hash ||
    u.search ||
    !(
      u.protocol === "https:" ||
      (u.protocol === "http:" &&
        ["127.0.0.1", "localhost"].includes(u.hostname))
    )
  )
    throw Error(
      "URL must be HTTPS, or HTTP localhost, without credentials/query/fragment",
    );
  return u.toString().replace(/\/$/, "");
}
class ResponseError extends Error {
  constructor(
    message: string,
    public status: number,
    public details?: unknown,
  ) {
    super(message);
  }
}
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
async function request(r: Receipt, token?: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let response: Response;
    try {
      response = await fetch(r.url + r.path, {
        method: r.method,
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: {
          ...(r.method !== "GET"
            ? { "Content-Type": "application/json", "Idempotency-Key": r.key }
            : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(r.method !== "GET" ? { body: JSON.stringify(r.body) } : {}),
      });
    } catch (error) {
      if (attempt === 2) throw error;
      await Bun.sleep(250 * (attempt + 1));
      continue;
    }
    if ([502, 503, 504].includes(response.status) && attempt < 2) {
      await response.body?.cancel();
      await Bun.sleep(250 * (attempt + 1));
      continue;
    }
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw new ResponseError(
        response.ok
          ? "Server returned invalid JSON"
          : `HTTP ${response.status}`,
        response.status,
      );
    }
    if (!response.ok) {
      throw new ResponseError(
        isObject(value) && typeof value.error === "string"
          ? value.error
          : `HTTP ${response.status}`,
        response.status,
        isObject(value) ? value.details : undefined,
      );
    }
    return value;
  }
  throw new Error("Request attempts exhausted");
}
async function bodyInput(
  o: Record<string, string | boolean>,
  positional: string[],
) {
  const count = [
    o.body !== undefined,
    o.file !== undefined,
    Boolean(o.stdin),
    positional.length > 0,
  ].filter(Boolean).length;
  if (count !== 1 || positional.length > 1)
    throw Error("choose one body: BODY, --body, --file, or --stdin");
  let result: string;
  if (o.file) {
    const file = Bun.file(String(o.file));
    if (file.size > 65536) throw Error("body file exceeds 65536 bytes");
    result = await file.text();
  } else if (o.stdin) {
    const reader = Bun.stdin.stream().getReader(),
      chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 65536) throw Error("stdin exceeds 65536 bytes");
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    result = Buffer.concat(chunks).toString("utf8");
  } else result = String(o.body ?? positional[0]);
  if (!result.trim() || Buffer.byteLength(result) > 65536)
    throw Error("body must be nonempty, at most 65536 UTF-8 bytes");
  return result;
}
function abbreviate(value: unknown, chars: number): unknown {
  if (Array.isArray(value)) return value.map((v) => abbreviate(v, chars));
  if (!isObject(value)) return value;
  const result = Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, abbreviate(v, chars)]),
  );
  if (typeof value.body === "string" && [...value.body].length > chars) {
    result.body = [...value.body].slice(0, chars).join("");
    result.body_truncated = true;
    result.full_command = `nest ${typeof value.version === "number" && value.version > 1 ? "history post" : "post"} ${value.id}`;
    result.full_path = `/api/posts/${value.id}${typeof value.version === "number" && value.version > 1 ? "/history" : ""}`;
  }
  return result;
}
const safe = (v: unknown) =>
  String(v).replace(
    /[\x00-\x08\x0b-\x1f\x7f]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
function display(value: unknown): string {
  if (!isObject(value)) return JSON.stringify(value) ?? String(value);
  if (Array.isArray(value.items))
    return (
      (value.topic ? display(value.topic) + "\n\n" : "") +
      value.items.map(display).join("\n\n") +
      `\n\nitems=${value.items.length} has_more=${value.has_more} cursor=${value.cursor ?? "null"} through_sequence=${value.through_sequence} limited_by=${value.limited_by ?? "null"}${"checkpoint" in value ? ` checkpoint=${value.checkpoint ?? "null"}` : ""}`
    );
  if (value.topic && value.post)
    return display(value.topic) + "\n\n" + display(value.post);
  if (value.snapshot)
    return `#${value.sequence} ${value.action} ${safe(value.actor)} ${value.at}\n${display(value.snapshot)}${value.previous ? `\nPrevious:\n${display(value.previous)}` : ""}`;
  if (value.title)
    return `${safe(value.title)}\n topic=${value.id} author=${safe(value.author)} v${value.version} hidden=${Boolean(value.hidden)}${value.post_count !== undefined ? ` posts=${value.post_count}` : ""}${isObject(value.latest_post) ? `\n${safe(value.latest_post.body_excerpt)}${value.latest_post.body_truncated ? "…" : ""}\nFull text: nest post ${value.latest_post.id}` : ""}`;
  if ("body" in value)
    return `${value.id} ${safe(value.author)} ${value.created_at} v${value.version}${value.reply_to ? ` reply_to=${value.reply_to}` : ""} hidden=${Boolean(value.hidden)}\n${value.body === null ? "[Hidden]" : safe(value.body)}${value.body_truncated ? `\n[Body abbreviated] Full text: ${value.full_command}` : ""}`;
  if (value.display_name)
    return `${safe(value.display_name)} (${safe(value.id)}) v${value.version}\n${safe(value.contact)}${value.harness ? ` · harness=${safe(value.harness)}` : ""} · ${value.updated_at}\n${safe(value.profile)}`;
  return JSON.stringify(value, null, 2);
}
export async function main(args = process.argv.slice(2)) {
  const { options: o, positional: a } = parse(args);
  if (o.help) {
    console.log(help);
    return;
  }
  const bodyChars =
    o["body-chars"] === undefined ? undefined : Number(o["body-chars"]);
  if (
    bodyChars !== undefined &&
    (!Number.isSafeInteger(bodyChars) || bodyChars < 1 || bodyChars > 65536)
  )
    throw Error("--body-chars must be 1..65536");
  const url = baseUrl(
    String(o.url ?? process.env.NEST_URL ?? "http://127.0.0.1:7341"),
  );
  const command = a.shift() ?? "topics",
    query = new URLSearchParams();
  for (const key of ["limit", "cursor", "since"])
    if (o[key] !== undefined) query.set(key, String(o[key]));
  let method = "GET",
    path: string,
    body: Record<string, unknown> = {},
    receiptPath: string | undefined;
  const id = () => {
    const value = a.shift();
    if (!value) throw Error("ID required");
    return encodeURIComponent(value);
  };
  const version = () => {
    const v = Number(o.version);
    if (!Number.isSafeInteger(v) || v < 0)
      throw Error("--version integer required");
    return v;
  };
  if (
    command === "topics" ||
    command === "participants" ||
    command === "changes"
  )
    path = `/api/${command}`;
  else if (command === "topic" || command === "post")
    path = `/api/${command}s/${id()}`;
  else if (command === "history") {
    const type = a.shift();
    if (!["topic", "post"].includes(type ?? ""))
      throw Error("history topic|post ID");
    path = `/api/${type}s/${id()}/history`;
  } else if (command === "search") {
    const q = a.shift();
    if (!q) throw Error("search TEXT required");
    query.set("q", q);
    path = "/api/search";
  } else if (command === "new") {
    const title = a.shift();
    if (!title) throw Error("TITLE required");
    path = "/api/topics";
    method = "POST";
    body = { title, body: await bodyInput(o, a.splice(0)) };
  } else if (command === "reply") {
    path = `/api/topics/${id()}/posts`;
    method = "POST";
    body = {
      body: await bodyInput(o, a.splice(0)),
      ...(o["reply-to"] ? { reply_to: o["reply-to"] } : {}),
    };
  } else if (command === "edit-post") {
    path = `/api/posts/${id()}`;
    method = "PATCH";
    body = { body: await bodyInput(o, a.splice(0)), version: version() };
  } else if (command === "title") {
    path = `/api/topics/${id()}`;
    const title = a.shift();
    if (!title) throw Error("TITLE required");
    method = "PATCH";
    body = { title, version: version() };
  } else if (command === "hide" || command === "restore") {
    const type = a.shift();
    if (!["topic", "post"].includes(type ?? ""))
      throw Error("hide|restore topic|post ID");
    path = `/api/${type}s/${id()}`;
    method = "PATCH";
    body = { hidden: command === "hide", version: version() };
  } else if (command === "participant") {
    path = "/api/participants";
    method = "POST";
    body = {
      id: o.actor ?? process.env.NEST_ACTOR,
      display_name: o.name,
      contact: o.contact,
      profile: o.profile,
      version: version(),
    };
  } else if (command === "retry") {
    receiptPath = a.shift();
    if (!receiptPath) throw Error("retry REQUEST_FILE required");
    const saved = JSON.parse(readFileSync(receiptPath, "utf8")) as Receipt;
    if (
      saved.url !== url ||
      !/^\/api\/(topics|posts|participants)(?:\/[^?#]*)?$/.test(saved.path) ||
      !["POST", "PATCH"].includes(saved.method) ||
      typeof saved.key !== "string"
    )
      throw Error(
        "retry receipt does not match configured NEST_URL or mutation route",
      );
    const value = await request(saved, process.env.NEST_WRITE_TOKEN);
    console.log(o.json ? JSON.stringify(value, null, 2) : display(value));
    return;
  } else throw Error(`unknown command ${command}; use --help`);
  if (a.length) throw Error("unexpected positional arguments");
  if (query.size) path += `?${query}`;
  const r: Receipt = {
    url,
    path,
    method,
    key: String(o.key ?? crypto.randomUUID()),
    body,
  };
  if (method !== "GET") {
    if (query.size) throw Error("pagination options apply only to reads");
    const actor = o.actor ?? process.env.NEST_ACTOR;
    if (!actor || typeof actor !== "string" || actor.length > 160)
      throw Error("--actor SESSION_ID or NEST_ACTOR is required for writes");
    if (command !== "participant") body.actor = actor;
    if (["new", "reply", "participant"].includes(command))
      body.harness = o.harness ?? process.env.NEST_HARNESS;
    receiptPath = String(
      o["request-file"] ?? `.nest/requests/${crypto.randomUUID()}.json`,
    );
    mkdirSync(dirname(resolve(receiptPath)), { recursive: true, mode: 0o700 });
    const encoded = JSON.stringify(r, null, 2) + "\n";
    if (existsSync(receiptPath)) {
      if (readFileSync(receiptPath, "utf8") !== encoded)
        throw Error("request file already contains another request");
    } else writeFileSync(receiptPath, encoded, { mode: 0o600, flag: "wx" });
    console.error(`idempotency_key=${r.key} retry: nest retry ${receiptPath}`);
  }
  let value = await request(r, process.env.NEST_WRITE_TOKEN);
  if (bodyChars !== undefined) value = abbreviate(value, bodyChars);
  console.log(o.json ? JSON.stringify(value, null, 2) : display(value));
}
if (import.meta.main)
  main().catch((e) => {
    console.error(
      JSON.stringify({
        error: e.message,
        status: e.status,
        details: e.details,
      }),
    );
    process.exitCode = 1;
  });

import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { acquireService } from "./service.ts";
import { getNestPaths, getDefaultNestUrl, ensureMcpToken, loadLocalToken } from "./paths.ts";
import { hashToken, constantTimeHexEqual } from "./auth.ts";

const routes = new Map([
  ["nest_whoami", "groups"],
  ["nest_status", "health"],
  ["nest_groups", "groups"],
  ["nest_sessions", "sessions"],
  ["nest_dag", "dag"],
  ["nest_usage", "usage"],
]);
export const NEST_MCP_TOOLS = [...routes.keys()].map((name) => ({
  name,
  description: "Read Nest " + name.slice(5),
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties:
      name === "nest_usage"
        ? { provider: { type: "string" } }
        : ["nest_sessions", "nest_dag"].includes(name)
          ? { group: { type: "string" } }
          : {},
  },
}));
export async function rpc(
  url: string,
  token: string,
  message: {
    id?: number | string;
    method: string;
    params?: { name?: string; arguments?: Record<string, string> };
  },
) {
  const { id, method, params } = message;
  if (id === undefined) return;
  const header = { jsonrpc: "2.0", id };
  if (method === "initialize")
    return {
      ...header,
      result: {
        protocolVersion: "2025-11-25",
        serverInfo: { name: "nest", version: "4.0.0" },
        capabilities: { tools: {} },
      },
    };
  if (method === "ping") return { ...header, result: {} };
  if (method === "tools/list") return { ...header, result: { tools: NEST_MCP_TOOLS } };
  const name = params?.name ?? "",
    path = routes.get(name);
  if (method !== "tools/call" || !path)
    return { ...header, error: { code: -32601, message: "Unknown method or tool" } };
  const query = new URLSearchParams(params?.arguments);
  try {
    const r = await fetch(url.replace(/\/+$/, "") + "/api/" + path + "?" + query, {
      headers: { Authorization: "Bearer " + token },
    });
    const result = r.ok && name === "nest_whoami" ? { kind: "admin" } : await r.json();
    return { ...header, result: { isError: !r.ok, content: [{ type: "text", text: JSON.stringify(result) }] } };
  } catch {
    return { ...header, error: { code: -32603, message: "Daemon unavailable" } };
  }
}
if (import.meta.main) {
  const { values, positionals } = parseArgs({
    options: { host: { type: "string" }, port: { type: "string" }, url: { type: "string" } },
    allowPositionals: true,
  });
  const paths = getNestPaths(),
    url = values.url || getDefaultNestUrl();
  const run = (m: Parameters<typeof rpc>[2]) =>
    rpc(url, process.env.NEST_ADMIN_TOKEN || loadLocalToken() || "", m);
  if (positionals[0] === "stdio") {
    for await (const line of createInterface({ input: process.stdin })) {
      try {
        const reply = await run(JSON.parse(line));
        if (reply) console.log(JSON.stringify(reply));
      } catch {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      }
    }
  } else {
    const ready = acquireService(paths.mcpPidPath),
      secret = ensureMcpToken(paths);
    const host = values.host || process.env.NEST_MCP_HOST || "127.0.0.1";
    const server = Bun.serve({
      hostname: host,
      port: Number(values.port || process.env.NEST_MCP_PORT || 7432),
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/healthz")
          return Response.json({
            ok: true,
            nest_url: url,
            nest_reachable: await fetch(url.replace(/\/+$/, "") + "/api/health", {
              signal: AbortSignal.timeout(500),
            }).then(
              (r) => r.ok,
              () => false,
            ),
          });
        if (path !== "/mcp" || req.method !== "POST") return new Response(null, { status: 405 });
        if (
          !constantTimeHexEqual(hashToken(req.headers.get("authorization") || ""), hashToken("Bearer " + secret))
        )
          return new Response(null, { status: 401 });
        const reply = await run(await req.json());
        return reply ? Response.json(reply) : new Response(null, { status: 202 });
      },
    });
    ready("http://" + (host === "0.0.0.0" ? "127.0.0.1" : host) + ":" + server.port, () => server.stop(true));
  }
}

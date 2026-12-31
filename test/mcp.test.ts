import { expect, test } from "bun:test";
import { NEST_MCP_TOOLS, rpc } from "../src/mcp.ts";
test("operator MCP exposes six read-only tools and preserves URL prefix and bearer", async () => {
  expect(await rpc("", "", {id:1,method:"initialize"})).toMatchObject({result:{serverInfo:{version:"4.0.0"}}});
  expect(NEST_MCP_TOOLS.map((t) => t.name)).toEqual([
    "nest_whoami",
    "nest_status",
    "nest_groups",
    "nest_sessions",
    "nest_dag",
    "nest_usage",
  ]);
  const paths: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (req.headers.get("Authorization") !== "Bearer operator" || req.method !== "GET")
        return new Response(null, { status: 403 });
      paths.push(new URL(req.url).pathname);
      return Response.json({ ok: true });
    },
  });
  try {
    for (const t of NEST_MCP_TOOLS) {
      const result = await rpc("http://127.0.0.1:" + server.port + "/base/", "operator", {
        id: 1,
        method: "tools/call",
        params: { name: t.name },
      });
      expect(result).toMatchObject({ result: { isError: false } });
    }
    expect(paths).toEqual(["groups", "health", "groups", "sessions", "dag", "usage"].map((x) => "/base/api/" + x));
    expect(await rpc("", "", { id: 2, method: "tools/call", params: { name: "nest_spawn" } })).toMatchObject({
      error: { code: -32601 },
    });
  } finally {
    await server.stop(true);
  }
});

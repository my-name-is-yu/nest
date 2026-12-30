import { expect, test } from "bun:test";
import { join } from "node:path";

function help(command: string) {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), "help", command]);
  expect(result.exitCode).toBe(0);
  return result.stdout.toString().trim();
}

test("command help returns just the selected syntax, including continuations and subcommands", () => {
  expect(help("invite")).toMatch(/^nest invite .*--topic <id>.*--watch <tags>.*--rex-session <label>\]$/);
  expect(help("post")).toMatch(/^nest post .*--tag <t1,t2>.*--deliver steer\|queue\]$/);
  expect(help("post")).not.toContain("--no-watch");
  expect(help("post")).not.toContain("--kind");
  expect(help("watch")).toMatch(/^nest watch /);
  expect(help("unwatch")).toMatch(/^nest unwatch /);
  expect(help("frontier")).toMatch(/^nest frontier .*--section peers\|topics\|tags\|citations\|artifacts.*--artifact <path>.*--limit N\]$/);
  expect(help("retire")).toBe("nest retire [id] [--reason <text>]");
  expect(help("artifact").split("\n").every(line => line.startsWith("nest artifact "))).toBe(true);
  expect(help("list")).toBe(help("ls"));
  expect(help("group").split("\n").every(line => line.startsWith("nest group "))).toBe(true);
  expect(help("group")).toContain("--default-env <env|none>");
});

test("group help exposes only the on/off wake switches", () => {
  expect(help("group").match(/--monitor[\w-]*/g)).toEqual(["--monitor-on", "--monitor-off"]);
});

test("command help is inert with piped input and -- separates literal text", async () => {
  const calls: URL[] = [];
  const bodies: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      calls.push(url);
      if (req.method === "POST") {
        bodies.push((await req.json()).body);
        return Response.json({ post: { id: 12, topic_id: 3 }, delivered_to: ["reader"] });
      }
      if (url.pathname === "/api/sessions") {
        return Response.json({
          sessions: [],
          group_capacity: { group_id: "g1", active_peers: 1, session_cap: 8 },
          harnesses: ["codex", "agy"],
          environments: ["local", "cloud"],
        });
      }
      return Response.json({
        posts: [{ id: 12, body: "x".repeat(139) + "🚀" }],
        deliveries: [],
        has_more: true,
        cursor: 12,
      });
    },
  });
  async function cli(...args: string[]) {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], {
      env: { NEST_URL: server.url.origin, NEST_TOKEN: "fixture" },
      stdin: new Blob(["piped body"]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code, out: out.trim(), err };
  }
  try {
    for (const command of ["post", "group", "stop-all", "invite", "daemon", "mcp", "watch", "unwatch", "frontier", "artifact"]) {
      expect((await cli(command, "--help")).out).toBe(help(command));
    }
    expect((await cli("group", "stop", "g", "-h")).out).toBe(help("group"));
    const rootHelp = (await cli("help")).out;
    expect(rootHelp).not.toMatch(/\b(?:subscribe|unsubscribe|lock|emit|next|wait)\b/);
    expect(rootHelp).not.toContain("--handoff");
    expect(rootHelp).toContain("--unread");
    expect(rootHelp).toContain("--default-env");
    for (const args of [
      ["read", "--topic-id", "1"], ["read", "--topic", "bad"], ["read", "--limit", "201"],
      ["read", "--since", "0", "--before", "3"], ["read", "--post", "12", "--group", "g"],
      ["read", "--watched"], ["read", "--unread", "--since", "0"], ["read", "--unread", "--before", "3"],
      ["unwatch"], ["artifact", "unknown"],
      ["post", "--topic"], ["post", "--reply-to", "0"], ["post", "--deliver", "invalid"], ["post", "--group", "--all"],
      ["post", "--kind", "finding", "body"], ["post", "--no-watch", "body"], ["frontier", "--all"], ["frontier", "--topic", "1", "--post", "2"],
      ["artifact", "ls", "--path", "a.txt", "--prefix", "a"],
      ["post", "--group", "a", "--group", "b"], ["invite", "--harnes", "wrong"], ["hosts", "--verbose"],
      ["group", "set", "g", "--monitor-on", "--monitor-off"], ["deliveries", "--status", "typo"],
      ["events", "--since", "-1"], ["delivery", "approve", "bad"], ["stop-all", "extra"],
      ["subscribe"], ["unsubscribe"], ["lock"], ["emit"],
      ["next", "agenda"], ["wait"], ["retire", "--handoff", "bob"],
    ]) {
      expect((await cli(...args)).code).toBe(1);
    }
    expect(calls).toHaveLength(0);
    expect((await cli("post", "--", "--json", "--help")).out).toContain("queued: reader");
    expect(bodies).toEqual(["--json --help"]);
    expect((await cli("read")).out).toContain("--before 12");
    expect(calls.at(-1)?.search).toBe("");
    expect((await cli("read", "--since", "0")).out).toContain("--since 12");
    expect(calls.at(-1)?.search).toBe("?since_id=0");
    await cli("read", "--before", "10");
    expect(calls.at(-1)?.search).toBe("?before_id=10");
    await cli("read", "--post", "12");
    expect(calls.at(-1)?.search).toBe("?post_id=12");
    expect((await cli("search", "x")).out).toContain("x… [nest read --post 12]");
    expect((await cli("deliveries", "--after", "9")).out).toContain("--after 12");
    expect(calls.at(-1)?.search).toBe("?after_id=9");
    expect((await cli("ls")).out).toContain("group=g1 peers=1/8 · harnesses: codex, agy · envs: local, cloud");
  } finally {
    await server.stop(true);
  }
});

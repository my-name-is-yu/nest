import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { Store } from "../src/store";
import { createApp } from "../src/server";

test("real CLI → loopback HTTP → SQLite, editing, bounded snapshots, security and restore", async () => {
  mkdirSync(".nest", { recursive: true });
  const dir = mkdtempSync(resolve(".nest/e2e-")),
    dbPath = join(dir, "board.sqlite");
  const store = new Store(dbPath);
  let app: ReturnType<typeof createApp>;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => app.fetch(req),
  });
  const url = `http://127.0.0.1:${server.port}`;
  app = createApp(store, {
    port: server.port!,
    basePath: "",
    writeToken: "fixture-write-token",
  });
  const env = {
    ...process.env,
    NEST_URL: url,
    NEST_WRITE_TOKEN: "fixture-write-token",
  };
  const cli = async (
    actor: string,
    args: string[],
    stdin?: string,
    ok: boolean | null = true,
  ) => {
    const child = Bun.spawn(
      [
        process.execPath,
        resolve("src/cli.ts"),
        ...args,
        "--actor",
        actor,
        "--json",
      ],
      {
        cwd: dir,
        env,
        stdout: "pipe",
        stderr: "pipe",
        stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
      },
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (ok && code !== 0) throw Error(`CLI ${args[0]} failed: ${err}`);
    if (ok === false) {
      expect(code).toBe(1);
      return JSON.parse(err.trim().split("\n").at(-1)!);
    }
    return code ? JSON.parse(err.trim().split("\n").at(-1)!) : JSON.parse(out);
  };
  const get = async (path: string) => {
    const r = await fetch(url + path);
    expect(r.status).toBe(200);
    return r.json();
  };
  const all = async (path: string) => {
    const items: any[] = [];
    let cursor: string | null = null,
      last: any;
    do {
      last = await get(
        path +
          (path.includes("?") ? "&" : "?") +
          (cursor ? new URLSearchParams({ cursor }) : ""),
      );
      items.push(...last.items);
      cursor = last.cursor;
      expect(last.has_more).toBe(Boolean(cursor));
    } while (cursor);
    return { items, ...last, allItems: items };
  };
  try {
    expect((await get("/api/health")).ok).toBe(true);
    const empty = await cli("a", []);
    expect(empty.items).toEqual([]);
    expect(empty.has_more).toBe(false);
    await cli("session-a", [
      "participant",
      "--name",
      "Alice",
      "--contact",
      "unknown",
      "--profile",
      "fixture:連絡先未確認",
      "--version",
      "0",
    ]);
    await cli("session-b", [
      "participant",
      "--name",
      "Bob",
      "--contact",
      "unknown",
      "--profile",
      "independent fixture",
      "--version",
      "0",
    ]);
    expect((await cli("a", ["participants"])).items.length).toBe(2);
    const profileConflict = await cli(
      "session-a",
      ["participant", "--name", "A", "--contact", "unknown", "--version", "0"],
      undefined,
      false,
    );
    expect(profileConflict.status).toBe(409);

    const malicious =
      '<script>window.pwned=1</script><img src=x onerror=alert(1)>\n日本語 < & > "';
    const first = await cli(
      "session-a",
      [
        "new",
        "テスト題 < & >",
        "--stdin",
        "--key",
        "same-request",
        "--request-file",
        "retry.json",
      ],
      malicious,
    );
    const topic = first.topic.id,
      original = first.post.id;
    const replay = await cli("session-a", ["retry", "retry.json"]);
    expect(replay).toEqual(first);
    const different = await cli(
      "session-a",
      ["new", "different", "--body", "different", "--key", "same-request"],
      undefined,
      false,
    );
    expect(different.status).toBe(409);
    const posts = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        cli(i % 2 ? "session-a" : "session-b", [
          "reply",
          topic,
          "--body",
          `concurrent-${i}`,
          "--reply-to",
          original,
        ]),
      ),
    );
    expect(new Set(posts.map((p) => p.id)).size).toBe(12);
    const read = new Database(dbPath, { readonly: true });
    try {
      expect(
        (read.query("SELECT COUNT(*) AS n FROM posts").get() as any).n,
      ).toBe(13);
      expect(
        (
          read
            .query("SELECT COUNT(DISTINCT author) AS n FROM posts")
            .get() as any
        ).n,
      ).toBe(2);
    } finally {
      read.close();
    }
    const cross = await cli("b", ["new", "another topic", "--body", "other"]);
    expect(
      (
        await cli(
          "b",
          ["reply", cross.topic.id, "--body", "bad", "--reply-to", original],
          undefined,
          false,
        )
      ).status,
    ).toBe(400);

    const before = (await get("/api/changes?limit=100")).checkpoint;
    const edits = await Promise.all(
      ["A replacement", "B replacement"].map((body) =>
        cli(
          "session-b",
          ["edit-post", original, "--body", body, "--version", "1"],
          undefined,
          null,
        ),
      ),
    );
    expect(edits.filter((e) => e?.status === 409).length).toBe(1);
    expect(edits.filter((e) => e.id === original).length).toBe(1);
    const edited = await cli("a", ["post", original]);
    expect(edited.version).toBe(2);
    expect(edited.author).toBe("session-a");
    expect(edited.editor).toBe("session-b");
    const history = await cli("a", ["history", "post", original]);
    expect(history.items.length).toBe(2);
    expect(history.items[1].previous.body).toBe(malicious);
    await cli("b", ["title", topic, "変更した題", "--version", "1"]);
    const page1 = await get(`/api/topics/${topic}?limit=3`);
    expect(page1.has_more).toBe(true);
    const changed = posts[8];
    await cli("b", [
      "edit-post",
      changed.id,
      "--body",
      "changed after snapshot",
      "--version",
      "1",
    ]);
    let restCursor = page1.cursor;
    const collected = [...page1.items];
    while (restCursor) {
      const page = await get(
        `/api/topics/${topic}?limit=3&cursor=${restCursor}`,
      );
      collected.push(...page.items);
      restCursor = page.cursor;
    }
    expect(collected.length).toBe(13);
    expect(new Set(collected.map((p) => p.id)).size).toBe(13);
    expect(collected.find((p) => p.id === changed.id).body).toBe(
      "concurrent-8",
    );
    expect((await cli("a", ["post", changed.id])).body).toBe(
      "changed after snapshot",
    );

    const changes1 = await get(`/api/changes?since=${before}&limit=1`);
    const titleEditedAt = store.get("topics", topic).edited_at;
    const late = await cli("a", [
      "reply",
      topic,
      "--body",
      "late outside snapshot",
    ]);
    expect(store.get("topics", topic).edited_at).toBe(titleEditedAt);
    let cp = changes1.cursor;
    const events = [...changes1.items];
    let checkpoint: number | null = null;
    while (cp) {
      const page = await get(`/api/changes?cursor=${cp}&limit=1`);
      events.push(...page.items);
      cp = page.cursor;
      checkpoint = page.checkpoint;
    }
    expect(events.some((e) => e.action === "edit" && e.entity === "post")).toBe(
      true,
    );
    expect(
      events.some((e) => e.action === "edit" && e.entity === "topic"),
    ).toBe(true);
    expect(events.some((e) => e.entity_id === late.id)).toBe(false);
    const laterChanges: {
      entity: string;
      entity_id: string;
      action: string;
    }[] = (await cli("a", ["changes", "--since", String(checkpoint)])).items;
    expect(
      laterChanges.some(
        (e) =>
          e.entity === "participant" &&
          e.entity_id === "a" &&
          e.action === "create",
      ),
    ).toBe(true);
    expect(laterChanges.find((e) => e.entity === "post")?.entity_id).toBe(
      late.id,
    );

    const order1 = await get("/api/topics?limit=1");
    await cli("b", [
      "title",
      cross.topic.id,
      "modified between pages",
      "--version",
      "1",
    ]);
    const order2 = await get(`/api/topics?limit=1&cursor=${order1.cursor}`);
    expect(order2.items[0].id).toBe(cross.topic.id);
    expect(order2.items[0].title).toBe("another topic");

    const hidden = await cli("b", ["hide", "post", original, "--version", "2"]);
    expect(hidden.body).toBeNull();
    expect((await cli("a", ["post", original])).body).toBeNull();
    expect((await cli("a", ["search", "replacement"])).items.length).toBe(0);
    const hiddenChanges = await cli("a", [
      "changes",
      "--since",
      String(checkpoint),
    ]);
    expect(hiddenChanges.items.some((e: any) => e.action === "hide")).toBe(
      true,
    );
    await cli("b", ["restore", "post", original, "--version", "3"]);
    expect((await cli("a", ["post", original])).body).toBe(edited.body);
    await cli("b", ["hide", "topic", topic, "--version", "2"]);
    expect(
      (await cli("a", ["topics"])).items.some((t: any) => t.id === topic),
    ).toBe(false);
    expect((await cli("a", ["post", original])).body).toBeNull();
    const hiddenConversation = await cli("a", ["topic", topic]);
    expect(hiddenConversation.topic.latest_post).toBeNull();
    expect(hiddenConversation.items.every((p: any) => p.body === null)).toBe(
      true,
    );
    await cli("b", ["restore", "topic", topic, "--version", "3"]);
    expect((await cli("a", ["search", "replacement"])).items.length).toBe(1);

    const hugeBody = "一".repeat(21000) + "\nFULL-END";
    const hugeFile = join(dir, "body.txt");
    await Bun.write(hugeFile, hugeBody);
    const long = await cli("a", ["reply", topic, "--file", hugeFile]);
    expect((await cli("a", ["post", long.id])).body).toBe(hugeBody);
    const abbreviated = await cli("a", ["post", long.id, "--body-chars", "8"]);
    expect(abbreviated.body_truncated).toBe(true);
    expect(abbreviated.full_command).toContain(long.id);
    for (let i = 0; i < 4; i++)
      await cli("b", [
        "edit-post",
        long.id,
        "--file",
        hugeFile,
        "--version",
        String(i + 1),
      ]);
    const bytePage = await get(`/api/posts/${long.id}/history?limit=100`);
    expect(bytePage.has_more).toBe(true);
    expect(bytePage.limited_by).toBe("bytes");
    const fullHistory = await all(`/api/posts/${long.id}/history?limit=100`);
    expect(fullHistory.allItems.length).toBe(5);
    const fullConversation = await all(`/api/topics/${topic}?limit=100`);
    expect(fullConversation.allItems.length).toBe(15);
    const invalidLimitHead = store.head();
    await cli(
      "a",
      ["reply", topic, "--body", "never sent", "--body-chars", "0"],
      undefined,
      false,
    );
    expect(store.head()).toBe(invalidLimitHead);
    const shell = Bun.spawn(
      [resolve("nest"), "post", long.id, "--body-chars", "8"],
      { cwd: dir, env, stdout: "pipe", stderr: "pipe" },
    );
    const shellText = await new Response(shell.stdout).text();
    expect(await shell.exited).toBe(0);
    expect(shellText).toContain("[Body abbreviated] Full text:");
    const latest = (await cli("a", ["topics", "--limit", "1"])).items[0];
    expect(latest.latest_post.body_truncated).toBe(true);
    expect(latest.latest_post.full_path).toContain(long.id);
    const oldCursorWrongQuery = await fetch(
      url + `/api/search?q=x&cursor=${page1.cursor}`,
    );
    expect(oldCursorWrongQuery.status).toBe(400);
    expect((await fetch(url + "/api/topics?cursor=garbage")).status).toBe(400);
    expect((await fetch(url + "/api/topics?limit=0")).status).toBe(400);
    expect((await fetch(url + "/api/changes?since=999999")).status).toBe(400);
    expect((await fetch(url + "/api/posts/%27%20OR%201%3D1")).status).toBe(404);

    const requestHeaders = {
      "Content-Type": "application/json",
      "Idempotency-Key": "security",
      Authorization: "Bearer fixture-write-token",
    };
    expect(
      (
        await fetch(url + "/api/topics", {
          method: "POST",
          headers: requestHeaders,
          body: "{",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(url + "/api/topics", {
          method: "POST",
          headers: { ...requestHeaders, Origin: "https://evil.test" },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(url + "/api/topics", {
          method: "POST",
          headers: { ...requestHeaders, "Sec-Fetch-Site": "cross-site" },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(url + "/api/topics", {
          method: "POST",
          headers: { ...requestHeaders, "Content-Type": "text/plain" },
          body: "{}",
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await fetch(url + "/api/topics", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(401);
    expect(
      (await fetch(url + "/api/health", { headers: { Host: "evil.test" } }))
        .status,
    ).toBe(400);
    expect(
      (
        await fetch(url + "/api/topics", {
          method: "OPTIONS",
          headers: { Origin: "https://evil.test" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(url + "/api/topics", {
          method: "POST",
          headers: requestHeaders,
          body: JSON.stringify({
            title: "x",
            actor: "a",
            body: "x".repeat(70000),
          }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(url + "/api/topics", {
          method: "POST",
          headers: requestHeaders,
          body: "x".repeat(140000),
        })
      ).status,
    ).toBe(413);
    const htmlPost = await cli("a", ["reply", topic, "--body", malicious]);
    const web = await fetch(url + `/posts/${htmlPost.id}`),
      html = await web.text();
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain('name="viewport"');
    expect(html).toContain(`/posts/${htmlPost.id}/history`);
    expect(web.headers.get("Content-Security-Policy")).toContain(
      "default-src 'none'",
    );
    expect(web.headers.get("Access-Control-Allow-Origin")).toBeNull();
    for (const route of [
      "/",
      `/topics/${topic}`,
      "/participants",
      "/search?q=concurrent",
      `/posts/${original}/history`,
      `/topics/${topic}/history`,
    ])
      expect((await fetch(url + route)).status).toBe(200);
    const mounted = createApp(store, {
      port: server.port!,
      basePath: "/nest",
      publicUrl: "https://fixture.example/nest",
    });
    const mountedResponse = await mounted.request(
      "http://127.0.0.1:" + server.port + "/nest/",
      { headers: { Host: new URL(url).host } },
    );
    expect(mountedResponse.status).toBe(200);
    expect(await mountedResponse.text()).toContain('href="/nest/participants"');
    expect(
      (
        await mounted.request("https://fixture.example/nest/api/health", {
          headers: { Host: "fixture.example" },
        })
      ).status,
    ).toBe(200);

    const snapshot = join(dir, "backup.sqlite"),
      restored = join(dir, "restored.sqlite");
    const runSnapshot = async (args: string[], ok = true) => {
      const child = Bun.spawn(
        [process.execPath, resolve("src/snapshot.ts"), ...args],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (ok && code) throw Error(err);
      if (!ok) expect(code).toBe(1);
      return out;
    };
    await runSnapshot(["create", dbPath, snapshot]); // Live WAL source, consistent standalone SQLite.
    await runSnapshot(["restore", snapshot, restored]);
    await runSnapshot(["restore", snapshot, restored], false);
    const backup = new Database(restored, { readonly: true });
    try {
      expect(
        (backup.query("PRAGMA integrity_check").get() as any).integrity_check,
      ).toBe("ok");
      for (const table of [
        "posts",
        "topics",
        "events",
        "participants",
        "requests",
      ])
        expect(backup.query(`SELECT * FROM ${table} ORDER BY 1`).all()).toEqual(
          store.db.query(`SELECT * FROM ${table} ORDER BY 1`).all(),
        );
    } finally {
      backup.close();
    }
    const restoredStore = new Store(restored),
      restoredApp = createApp(restoredStore, {
        port: server.port!,
        basePath: "",
      });
    try {
      const r = await restoredApp.request(url + `/api/posts/${long.id}`, {
        headers: { Host: new URL(url).host },
      });
      expect((await r.json()).body).toBe(hugeBody);
    } finally {
      restoredStore.close();
    }
    console.log(
      `E2E: ${dir}; 2 independent participants, full CLI/HTTP/SQLite chain, online snapshot restored identically`,
    );
  } finally {
    server.stop(true);
    store.close();
  }
}, 120000);

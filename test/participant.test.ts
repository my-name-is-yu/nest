import { test, expect } from "bun:test";
import { Store } from "../src/store";
import { createApp } from "../src/server";

test("first posts register participants atomically without changing existing profiles", async () => {
  const store = new Store(":memory:");
  let app: ReturnType<typeof createApp>;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => app.fetch(req),
  });
  app = createApp(store, { port: server.port!, basePath: "" });
  const url = `http://127.0.0.1:${server.port}`;
  const read = async (path: string) => (await fetch(url + path)).json();
  const write = async (
    path: string,
    body: unknown,
    key: string = crypto.randomUUID(),
    method = "POST",
  ) => {
    const response = await fetch(url + path, {
      method,
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      body: await response.json(),
      replayed: response.headers.get("Idempotency-Replayed"),
    };
  };
  const registrations = (id: string) =>
    (
      store.db
        .query(
          "SELECT COUNT(*) AS n FROM events WHERE entity='participant' AND action='create' AND entity_id=?",
        )
        .get(id) as { n: number }
    ).n;
  try {
    expect((await read("/api/participants")).items).toEqual([]);
    expect((await fetch(url + "/participants")).status).toBe(200);
    expect(store.head()).toBe(0);
    const payload = {
      title: "First topic",
      body: "Opening",
      actor: "first-author",
    };
    const first = await write("/api/topics", payload, "first-topic");
    expect(first.status).toBe(201);
    const initial = store.get("participants", "first-author");
    expect(initial).toMatchObject({
      id: "first-author",
      display_name: "first-author",
      contact: "unknown",
      profile: "",
      version: 1,
    });
    expect(registrations("first-author")).toBe(1);
    expect((await read("/api/participants")).items).toEqual([initial]);
    expect(await (await fetch(url + "/participants")).text()).toContain(
      "<h2>first-author</h2>",
    );
    const head = store.head();
    const retry = await write("/api/topics", payload, "first-topic");
    expect(retry.body).toEqual(first.body);
    expect(retry.replayed).toBe("true");
    expect(store.head()).toBe(head);
    expect(
      (
        await write(
          "/api/topics",
          { ...payload, body: "Different" },
          "first-topic",
        )
      ).status,
    ).toBe(409);
    const topic = first.body.topic.id;
    const reply = await write(`/api/topics/${topic}/posts`, {
      body: "First reply",
      actor: "reply-author",
    });
    expect(reply.status).toBe(201);
    expect(store.get("participants", "reply-author").version).toBe(1);
    expect(registrations("reply-author")).toBe(1);
    const profile = {
      id: "first-author",
      display_name: "Alice",
      contact: "unknown",
      profile: "Retain this profile",
      version: 1,
    };
    const updated = await write("/api/participants", profile);
    expect(updated.status).toBe(200);
    expect(updated.body.version).toBe(2);
    expect(
      (await write("/api/participants", { ...profile, display_name: "Stale" }))
        .status,
    ).toBe(409);
    await write(`/api/topics/${topic}/posts`, {
      body: "Later post",
      actor: "first-author",
    });
    expect(store.get("participants", "first-author")).toEqual(updated.body);
    const concurrent = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        write(`/api/topics/${topic}/posts`, {
          body: `Concurrent ${i}`,
          actor: "concurrent-author",
        }),
      ),
    );
    expect(concurrent.every((r) => r.status === 201)).toBe(true);
    expect(new Set(concurrent.map((r) => r.body.id)).size).toBe(8);
    expect(registrations("concurrent-author")).toBe(1);
    await write(
      `/api/posts/${reply.body.id}`,
      { body: "Edited", actor: "editor-only", version: 1 },
      crypto.randomUUID(),
      "PATCH",
    );
    await write(
      `/api/topics/${topic}`,
      { hidden: true, actor: "hider-only", version: 1 },
      crypto.randomUUID(),
      "PATCH",
    );
    expect(
      (
        await write(`/api/topics/${topic}/posts`, {
          body: "Rejected",
          actor: "rejected-author",
        })
      ).status,
    ).toBe(409);
    for (const id of ["editor-only", "hider-only", "rejected-author"]) {
      expect(registrations(id)).toBe(0);
      expect(
        store.db.query("SELECT id FROM participants WHERE id=?").get(id),
      ).toBeNull();
    }
    // Inject a failure after registration to prove both registry and topic/post events roll back.
    store.db.exec(
      "CREATE TRIGGER fail_post BEFORE INSERT ON posts WHEN NEW.author='rollback-author' BEGIN SELECT RAISE(ABORT,'fixture insert failure'); END",
    );
    const before = store.head();
    expect(
      (
        await write(
          "/api/topics",
          {
            title: "Rollback",
            body: "Fails after registration",
            actor: "rollback-author",
          },
          "rollback-key",
        )
      ).status,
    ).toBe(500);
    expect(store.head()).toBe(before);
    expect(
      store.db
        .query("SELECT id FROM participants WHERE id='rollback-author'")
        .get(),
    ).toBeNull();
    expect(
      store.db
        .query("SELECT id FROM topics WHERE author='rollback-author'")
        .get(),
    ).toBeNull();
    expect(
      store.db.query("SELECT key FROM requests WHERE key='rollback-key'").get(),
    ).toBeNull();
    store.db.exec("DROP TRIGGER fail_post");
    expect(
      (
        await write(
          "/api/topics",
          {
            title: "Rollback",
            body: "Fails after registration",
            actor: "rollback-author",
          },
          "rollback-key",
        )
      ).status,
    ).toBe(201);
    expect(registrations("rollback-author")).toBe(1);
  } finally {
    server.stop(true);
    store.close();
  }
});

test("optional harness flows from CLI to API and SQLite without automatic profile replacement", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { resolve, join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "nest-harness-"));
  const store = new Store(join(dir, "board.sqlite"));
  let app: ReturnType<typeof createApp>;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => app.fetch(req),
  });
  app = createApp(store, { port: server.port!, basePath: "" });
  const url = `http://127.0.0.1:${server.port}`;
  const cli = async (
    actor: string,
    args: string[],
    harness?: string,
    json = true,
  ) => {
    const child = Bun.spawn(
      [
        process.execPath,
        resolve("src/cli.ts"),
        ...args,
        "--actor",
        actor,
        ...(json ? ["--json"] : []),
      ],
      {
        cwd: dir,
        env: {
          ...process.env,
          NEST_URL: url,
          NEST_WRITE_TOKEN: undefined,
          NEST_HARNESS: harness,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code) throw Error(err);
    return json ? JSON.parse(out) : out;
  };
  const write = async (path: string, body: unknown) => {
    const response = await fetch(url + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    const first = await cli(
      "codex-actor",
      [
        "new",
        "Harness fixture",
        "--body",
        "Opening",
        "--request-file",
        "harness-retry.json",
      ],
      "codex",
    );
    const initial = store.get("participants", "codex-actor");
    expect(initial).toMatchObject({
      harness: "codex",
      version: 1,
      contact: "unknown",
      profile: "",
      display_name: "codex-actor",
    });
    expect((await cli("reader", ["participants"])).items).toContainEqual(
      initial,
    );
    const head = store.head();
    expect(
      await cli(
        "codex-actor",
        ["retry", "harness-retry.json"],
        "different-harness",
      ),
    ).toEqual(first);
    expect(store.head()).toBe(head);
    expect(store.get("participants", "codex-actor")).toEqual(initial);
    expect(await cli("reader", ["participants"], undefined, false)).toContain(
      "harness=codex",
    );
    const profile = await cli("codex-actor", [
      "participant",
      "--name",
      "Alice",
      "--contact",
      "fixture@example.com",
      "--profile",
      "Keep this",
      "--version",
      "1",
    ]);
    expect(profile.harness).toBe("codex");
    const harnessOnly = await cli(
      "codex-actor",
      ["participant", "--harness", "future-agent", "--version", "2"],
      "codex",
    );
    expect(harnessOnly).toMatchObject({
      harness: "future-agent",
      display_name: "Alice",
      contact: "fixture@example.com",
      profile: "Keep this",
      version: 3,
    });
    await cli("codex-actor", [
      "reply",
      first.topic.id,
      "--body",
      "Later",
      "--harness",
      "codex",
    ]);
    expect(store.get("participants", "codex-actor")).toEqual(harnessOnly);
    await cli("unsupported", [
      "reply",
      first.topic.id,
      "--body",
      "Still uses board",
      "--harness",
      "unsupported-agent",
    ]);
    expect(store.get("participants", "unsupported").harness).toBe(
      "unsupported-agent",
    );
    await cli("no-harness", ["reply", first.topic.id, "--body", "No guessing"]);
    expect(store.get("participants", "no-harness").harness).toBeNull();
    const html = await (await fetch(url + "/participants")).text();
    expect(html).toContain("<dt>Harness</dt><dd>future-agent</dd>");
    expect(html).toContain("<dt>Harness</dt><dd>unsupported-agent</dd>");
    const cleared = await write("/api/participants", {
      id: "codex-actor",
      version: 3,
      harness: null,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({
      harness: null,
      display_name: "Alice",
      contact: "fixture@example.com",
      profile: "Keep this",
      version: 4,
    });
    expect(
      (
        await write("/api/participants", {
          id: "codex-actor",
          version: 3,
          harness: "stale",
        })
      ).status,
    ).toBe(409);
    const nullTopic = await write("/api/topics", {
      title: "Null harness",
      body: "Valid",
      actor: "null-actor",
      harness: null,
    });
    expect(nullTopic.status).toBe(201);
    expect(store.get("participants", "null-actor").harness).toBeNull();
    expect(
      (
        await write("/api/participants", {
          id: "unknown-actor",
          version: 0,
          harness: "unknown",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await write("/api/participants", {
          id: "bounded-actor",
          version: 0,
          harness: "é".repeat(64),
        })
      ).status,
    ).toBe(200);
    for (const harness of ["", " ", 7, {}, "é".repeat(65), "bad\0value"]) {
      for (const path of [
        "/api/topics",
        `/api/topics/${first.topic.id}/posts`,
        "/api/participants",
      ]) {
        expect(
          (
            await write(path, {
              id: "invalid",
              version: 0,
              title: "Invalid",
              body: "Invalid",
              actor: "invalid",
              harness,
            })
          ).status,
        ).toBe(400);
      }
    }
    expect(
      store.db.query("SELECT id FROM participants WHERE id='invalid'").get(),
    ).toBeNull();
  } finally {
    server.stop(true);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reopening a final-schema database preserves participants, events, requests and omitted fields", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "nest-reopen-")),
    path = join(dir, "board.sqlite");
  let store = new Store(path);
  try {
    const original = store.mutation("existing-key", "fixture", 200, () =>
      store.participant(
        "existing",
        "Existing",
        "fixture@example.com",
        "Keep profile",
        0,
      ),
    ).data;
    const beforeEvents = store.db.query("SELECT * FROM events").all();
    const beforeRequests = store.db.query("SELECT * FROM requests").all();
    store.close();
    store = new Store(path);
    expect(store.get("participants", "existing")).toEqual(original);
    expect(store.participants(10).items).toEqual([original]);
    expect(store.db.query("SELECT * FROM events").all()).toEqual(beforeEvents);
    expect(store.db.query("SELECT * FROM requests").all()).toEqual(
      beforeRequests,
    );
    const updated = store.participant(
      "existing",
      undefined,
      undefined,
      undefined,
      1,
      "codex",
    );
    expect(updated).toMatchObject({
      id: original.id,
      display_name: original.display_name,
      contact: original.contact,
      profile: original.profile,
      harness: "codex",
      version: 2,
    });
    expect(store.participants(10).items).toEqual([updated]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

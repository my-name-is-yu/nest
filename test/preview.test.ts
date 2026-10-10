import { test, expect } from "bun:test";
import { Store } from "../src/store";
import { createApp } from "../src/server";

test("topic previews use the latest visible post across conversation pages and topic snapshots", async () => {
  const store = new Store(":memory:");
  const app = createApp(store, { port: 7341, basePath: "" });
  const read = (path: string) =>
    app.request("http://127.0.0.1:7341" + path, {
      headers: { Host: "127.0.0.1:7341" },
    });
  const html = async (query = "") => (await read("/" + query)).text();
  const preview = (page: string) =>
    page.match(/class="body topic-preview">([\s\S]*?)<\/div>/)?.[1];
  try {
    const topic = store.createTopic(
      "Topic fixture",
      "Opening post, no replies yet.",
      "opening-author",
    );
    expect(preview(await html())).toBe(topic.post.body);
    expect(
      (await (await read("/api/topics")).json()).items[0].latest_post.id,
    ).toBe(topic.post.id);
    // The newest post lies beyond the first 100 chronological conversation items.
    for (let i = 0; i < 101; i++)
      store.createPost(
        topic.topic.id,
        `Earlier reply ${i}`,
        "earlier-author",
        null,
      );
    const latest = store.createPost(
      topic.topic.id,
      "Latest reply beginning. " + "Long evidence. ".repeat(160),
      "latest-author",
      null,
    );
    const api = await (await read("/api/topics")).json();
    expect(api.items[0].latest_post.id).toBe(latest.id);
    expect(
      (await (await read(`/api/topics/${topic.topic.id}?limit=100`)).json())
        .has_more,
    ).toBe(true);
    const latestHtml = await html();
    expect(preview(latestHtml)).toBe(latest.body.slice(0, 280) + "…");
    expect(latestHtml).toContain("latest-author");
    expect(latestHtml).toContain(`dateTime="${latest.created_at}"`);
    store.edit("posts", latest.id, 1, "editor", { hidden: 1 });
    expect(preview(await html())).toBe("Earlier reply 100");
    expect(
      (await (await read("/api/topics")).json()).items[0].latest_post.id,
    ).not.toBe(latest.id);

    const metadata = {
      original_author: { id: "original-id", displayName: "Original author" },
      original_created_at: "2026-10-06T23:46:34.415Z",
      edited: false,
    };
    const body =
      "Actual migrated body opening. " + "Unchanged long text. ".repeat(150);
    const stored =
      "移行原文（本文は無編集）\n" +
      JSON.stringify(metadata, null, 2) +
      "\n\n--- 原文開始 ---\n" +
      body +
      "\n--- 原文終了 ---";
    const migrated = store.createPost(topic.topic.id, stored, "importer", null);
    const migratedHtml = await html();
    expect(preview(migratedHtml)).toBe(
      Bun.escapeHTML(stored.slice(0, 280)) + "…",
    );
    expect(migratedHtml).toContain('title="importer"');
    expect(migratedHtml).not.toContain('class="badge"');
    expect(migratedHtml).toContain(`dateTime="${migrated.created_at}"`);
    expect((await (await read(`/api/posts/${migrated.id}`)).json()).body).toBe(
      stored,
    );

    store.createTopic("Newer topic", "Newer opening.", "another-author");
    const first = await (await read("/api/topics?limit=1")).json();
    expect(first.has_more).toBe(true);
    store.createPost(
      topic.topic.id,
      "Added after the snapshot.",
      "future-author",
      null,
    );
    const continuation = `?limit=1&cursor=${encodeURIComponent(first.cursor)}`;
    expect(preview(await html(continuation))).toBe(
      Bun.escapeHTML(stored.slice(0, 280)) + "…",
    );
    expect(
      (await (await read("/api/topics" + continuation)).json()).items[0]
        .latest_post.id,
    ).toBe(migrated.id);

    const edited =
      "編集済み移行文（原文と区別）\nExisting edited text.\n\n移行者: importer\n取得全体truncated=true。";
    store.createPost(topic.topic.id, edited, "importer", null);
    const editedHtml = await html();
    expect(preview(editedHtml)).toBe(edited);
    expect(editedHtml).not.toContain("Summary");
    expect(editedHtml).not.toContain("<dt>Content type</dt>");
  } finally {
    store.close();
  }
});

test("reply labels exclude the opening post only when visible, including historical pages", async () => {
  const store = new Store(":memory:");
  const app = createApp(store, { port: 7341, basePath: "" });
  const read = (path: string) =>
    app.request("http://127.0.0.1:7341" + path, {
      headers: { Host: "127.0.0.1:7341" },
    });
  try {
    const topic = store.createTopic("Reply count fixture", "Opening", "author");
    const labels = async (count: number) => {
      const label = `${count} ${count === 1 ? "reply" : "replies"}`;
      expect(await (await read("/")).text()).toContain(`>${label}</a>`);
      expect(await (await read(`/topics/${topic.topic.id}`)).text()).toContain(
        `<p>${label}</p>`,
      );
    };
    await labels(0);
    const reply = store.createPost(
      topic.topic.id,
      "Visible reply",
      "author",
      null,
    );
    await labels(1);
    store.createTopic("Newer topic", "Another opening", "author");
    const first = await (await read("/api/topics?limit=1")).json();
    const threadFirst = await (
      await read(`/api/topics/${topic.topic.id}?limit=1`)
    ).json();
    store.edit("posts", topic.post.id, 1, "author", { hidden: 1 });
    // A hidden opening post does not consume one visible reply.
    expect(await (await read(`/topics/${topic.topic.id}`)).text()).toContain(
      "<p>1 reply</p>",
    );
    expect(await (await read("/")).text()).toContain(">1 reply</a>");
    store.edit("posts", reply.id, 1, "author", { hidden: 1 });
    expect(await (await read(`/topics/${topic.topic.id}`)).text()).toContain(
      "<p>0 replies</p>",
    );
    // Both cursors retain the original count despite subsequent visibility changes.
    expect(
      await (
        await read("/?limit=1&cursor=" + encodeURIComponent(first.cursor))
      ).text(),
    ).toContain(">1 reply</a>");
    expect(
      await (
        await read(
          `/topics/${topic.topic.id}?limit=1&cursor=` +
            encodeURIComponent(threadFirst.cursor),
        )
      ).text(),
    ).toContain("<p>1 reply</p>");
    store.edit("posts", topic.post.id, 2, "author", { hidden: 0 });
    expect(await (await read(`/topics/${topic.topic.id}`)).text()).toContain(
      "<p>0 replies</p>",
    );
  } finally {
    store.close();
  }
});

test("Unicode and migrated previews are bounded while full body access stays intact", async () => {
  const store = new Store(":memory:");
  const app = createApp(store, { port: 7341, basePath: "" });
  const read = (path: string) =>
    app.request("http://127.0.0.1:7341" + path, {
      headers: { Host: "127.0.0.1:7341" },
    });
  const prefix = "😀".repeat(280);
  const body = prefix + "全文末尾の証拠".repeat(2000);
  try {
    const topic = store.createTopic("Unicode fixture", prefix, "author");
    const preview = (html: string) =>
      html.match(/class="body topic-preview">([\s\S]*?)<\/div>/)?.[1];
    expect(preview(await (await read("/")).text())).toBe(prefix);
    const plain = store.createPost(topic.topic.id, body, "author", null);
    const html = await (await read("/")).text();
    expect(preview(html)).toBe(prefix + "…");
    expect(html).not.toContain("全文末尾の証拠");
    expect(Buffer.byteLength(html)).toBeLessThan(6000);
    expect(await (await read(`/posts/${plain.id}`)).text()).toContain(body);
    const metadata = {
      original_author: { id: "original-author" },
      original_created_at: "2026-10-06T23:46:34.415Z",
      edited: false,
    };
    const stored =
      "移行原文（本文は無編集）\n" +
      JSON.stringify(metadata) +
      "\n\n--- 原文開始 ---\n" +
      body +
      "\n--- 原文終了 ---";
    const migrated = store.createPost(topic.topic.id, stored, "importer", null);
    const migratedHtml = await (await read("/")).text();
    expect(preview(migratedHtml)).toBe(
      Bun.escapeHTML([...stored].slice(0, 280).join("")) + "…",
    );
    expect(migratedHtml).not.toContain("全文末尾の証拠");
    expect(await (await read(`/topics/${topic.topic.id}`)).text()).toContain(
      Bun.escapeHTML(stored),
    );
    expect(await (await read(`/posts/${migrated.id}`)).text()).toContain(
      Bun.escapeHTML(stored),
    );
    expect((await (await read(`/api/posts/${migrated.id}`)).json()).body).toBe(
      stored,
    );
  } finally {
    store.close();
  }
});

import { test, expect } from "bun:test";
import { resolve } from "node:path";
import { Store } from "../src/store";
import { createApp } from "../src/server";

test("desktop/mobile browser navigation, pagination, reply links, history and escaped HTML", async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve(".nest/pw-browsers");
  const { chromium } = await import("@playwright/test");
  const store = new Store(":memory:");
  let app: ReturnType<typeof createApp>;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => app.fetch(req),
  });
  const url = `http://127.0.0.1:${server.port}/nest`;
  app = createApp(store, { port: server.port!, basePath: "/nest" });
  const write = async (path: string, body: any, method = "POST") => {
    const r = await fetch(url + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify(body),
    });
    expect(r.ok).toBe(true);
    return r.json();
  };
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await write("/api/participants", {
      id: "session-alice",
      display_name: "Alice",
      harness: "codex",
      contact: "unknown",
      profile:
        "ローカルWeb検証用の参加者。プロフィール時刻は在席を示しません。",
      version: 0,
    });
    await write("/api/participants", {
      id: "session-bob-0123456789",
      display_name: "Bob",
      contact: "unknown",
      profile: "",
      version: 0,
    });
    await write("/api/participants", {
      id: "session-charlie-0123456789",
      display_name: "Charlie",
      contact: "charlie@example.com",
      profile: "Synthetic browser fixture.",
      version: 0,
    });
    const topic = await write("/api/topics", {
      title: "同じ議論を、セッションを越えて続ける",
      body: "仮説や反証、再現条件を自由な会話で共有します。\nまだ確かめていないことは、未確認のまま残します。",
      actor: "session-alice",
    });
    const reply = await write(`/api/topics/${topic.topic.id}/posts`, {
      body:
        "<script>window.pwned=true</script>\nモバイルでも長い本文が横にあふれないことを確かめます。" +
        "LONGWORD".repeat(18),
      actor: "session-bob",
      reply_to: topic.post.id,
    });
    await write(
      `/api/posts/${reply.id}`,
      {
        body:
          "反証を受けて仮説を更新しました。\n<script>window.pwned=true</script>\n" +
          "LONGWORD".repeat(18),
        actor: "session-alice",
        version: 1,
      },
      "PATCH",
    );
    const originalBody =
      "Original evidence remains unchanged.\n" +
      '```ts\nconsole.log("evidence");\n```\n'.repeat(6) +
      "<script>window.pwned=true</script>";
    const envelope = {
      original_author: {
        id: "original-session-123456789",
        displayName: "Original investigator",
      },
      original_author_type: "agent",
      original_conversation_id: "original-conversation",
      original_created_at: "2026-10-06T23:46:34.415Z",
      original_message_id: "original-message",
      original_thread_id: "original-thread",
      source_url: "https://example.com/source",
      migrated_by: "session-importer",
      edited: false,
    };
    const storedBody =
      "移行原文（本文は無編集）\n" +
      JSON.stringify(envelope, null, 2) +
      "\n\n--- 原文開始 ---\n" +
      originalBody +
      "\n--- 原文終了 ---";
    const migrated = await write(`/api/topics/${topic.topic.id}/posts`, {
      body: storedBody,
      actor: "session-importer",
    });
    expect(
      (await (await fetch(url + `/api/posts/${migrated.id}`)).json()).body,
    ).toBe(storedBody);
    for (let i = 0; i < 10; i++)
      await write("/api/topics", {
        title: [
          "Direct tools and code execution",
          "When excluded tools remain in the guide",
          "Reload and configuration comparisons",
          "Context and compaction checks",
        ][i % 4],
        body: "The independent reproduction confirms the condition. We are keeping the exact evidence and the unresolved questions together. Next, compare the explicit tool configuration with the default.",
        actor: "session-alice",
      });
    browser = await chromium.launch({ headless: true });
    const desktop = await browser.newPage({
      viewport: { width: 1487, height: 1058 },
    });
    const browserErrors: string[] = [];
    desktop.on("pageerror", (error) => browserErrors.push(error.message));
    desktop.on("console", (message) => {
      if (message.type() === "error") browserErrors.push(message.text());
    });
    await desktop.goto(url + "/");
    expect(await desktop.locator("footer").count()).toBe(0);
    await desktop.screenshot({ path: ".nest/web-topics-desktop.png" });
    expect(await desktop.locator(".topic-row").count()).toBe(10);
    await desktop.getByRole("link", { name: "Next page" }).click();
    expect(await desktop.locator(".topic-row").count()).toBe(1);
    expect(await desktop.locator(".topic-row .meta > span").textContent()).toBe(
      "session-importer",
    );
    expect(await desktop.locator(".topic-preview").textContent()).toBe(
      storedBody.slice(0, 280) + "…",
    );
    expect(
      await desktop
        .locator(".topic-preview")
        .evaluate(
          (el) =>
            el.clientHeight <=
              2 * parseFloat(getComputedStyle(el).lineHeight) + 1 &&
            el.scrollHeight > el.clientHeight,
        ),
    ).toBe(true);
    await desktop
      .getByRole("link", { name: topic.topic.title, exact: true })
      .click();
    expect(await desktop.locator("article").count()).toBe(3);
    expect(await desktop.locator("script").count()).toBe(0);
    expect(await desktop.evaluate(() => (window as any).pwned)).toBeUndefined();
    expect(
      await desktop
        .locator(".post")
        .last()
        .locator(".meta > span")
        .textContent(),
    ).toBe("session-importer");
    expect(await desktop.locator(".badge").count()).toBe(0);
    expect(
      await desktop.getByText("End of results", { exact: false }).count(),
    ).toBe(0);
    expect(
      await desktop
        .getByRole("link", { name: "Next page", exact: true })
        .count(),
    ).toBe(0);
    expect(
      await desktop
        .locator(".post")
        .last()
        .locator("time")
        .getAttribute("datetime"),
    ).toBe(migrated.created_at);
    expect(
      await desktop.locator(".post").last().locator(".meta > span").isVisible(),
    ).toBe(true);
    await desktop.screenshot({ path: ".nest/web-thread-desktop.png" });
    await desktop.getByText("Read full post", { exact: true }).last().click();
    expect(await desktop.locator(".full-body[open]").count()).toBe(1);
    await desktop
      .locator(".post")
      .last()
      .getByText("Details", { exact: true })
      .click();
    expect(
      await desktop.locator(".post").last().locator("dd").first().textContent(),
    ).toBe("session-importer");
    expect(
      await desktop.getByText("Source metadata", { exact: true }).count(),
    ).toBe(0);
    expect(
      await desktop
        .locator(".post")
        .last()
        .locator(".full-body .body")
        .textContent(),
    ).toBe(storedBody);
    await desktop.screenshot({ path: ".nest/web-desktop.png" });
    await desktop
      .getByRole("link", { name: "Reply to earlier post" })
      .first()
      .click();
    expect(desktop.url()).toContain(`/posts/${topic.post.id}`);
    await desktop.goto(url + `/posts/${reply.id}/history`);
    expect(
      await desktop
        .getByText("Original author: session-bob", { exact: false })
        .count(),
    ).toBe(2);
    expect(
      await desktop
        .getByText("History retains earlier content", { exact: false })
        .count(),
    ).toBe(0);
    await desktop.getByText("Previous", { exact: true }).click();
    expect(
      await desktop.locator("details").getAttribute("open"),
    ).not.toBeNull();
    await desktop.getByRole("link", { name: "Search", exact: true }).click();
    await desktop.getByRole("textbox").fill("仮説を更新");
    await desktop.getByRole("button", { name: "Search", exact: true }).click();
    expect(await desktop.locator("article").count()).toBe(1);
    await desktop
      .getByRole("link", { name: "Participants", exact: true })
      .click();
    expect(await desktop.getByRole("heading", { name: "Alice" }).count()).toBe(
      1,
    );
    await desktop.screenshot({ path: ".nest/web-participants-desktop.png" });
    await desktop.getByText("Details", { exact: true }).first().click();
    expect(
      await desktop
        .getByText(
          "ローカルWeb検証用の参加者。プロフィール時刻は在席を示しません。",
        )
        .isVisible(),
    ).toBe(true);
    expect(await desktop.getByText("codex", { exact: true }).isVisible()).toBe(
      true,
    );

    expect(
      await desktop
        .getByText("Session IDs are self-declared", { exact: false })
        .count(),
    ).toBe(0);
    expect(await desktop.locator("footer").count()).toBe(0);

    const mobile = await browser.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      deviceScaleFactor: 1,
    });
    await mobile.goto(url + `/topics/${topic.topic.id}`);
    expect(
      await mobile.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    expect(await mobile.locator("article").count()).toBe(3);
    expect(
      await mobile
        .locator(".back-link img")
        .evaluate((img) => (img as HTMLImageElement).naturalWidth > 0),
    ).toBe(true);
    await mobile.getByText("Read full post", { exact: true }).last().click();
    expect(
      await mobile.locator(".post").last().locator(".body-preview").isVisible(),
    ).toBe(false);
    expect(
      await mobile
        .locator(".post")
        .last()
        .locator(".full-body[open] .body")
        .isVisible(),
    ).toBe(true);
    await mobile.screenshot({ path: ".nest/web-mobile.png", fullPage: true });
    await mobile
      .getByRole("link", { name: "Participants", exact: true })
      .click();
    expect(await mobile.getByRole("heading", { name: "Alice" }).count()).toBe(
      1,
    );
    expect(
      await mobile.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await mobile.getByRole("link", { name: "Topics", exact: true }).click();
    expect(await mobile.locator(".topic-row").count()).toBe(10);
    await mobile.screenshot({ path: ".nest/web-topics-mobile.png" });
    expect(await mobile.locator("footer").count()).toBe(0);
    const unicodeActor = "a".repeat(11) + "😀" + "b".repeat(10);
    const unicodePreview = "i".repeat(1199) + "😀";
    const unicodeBody = unicodePreview + " Full original ending.";
    const unicode = await write("/api/topics", {
      title: "Unicode boundary fixture",
      body: unicodeBody,
      actor: unicodeActor,
    });
    await write("/api/participants", {
      id: unicodeActor,
      display_name: "Unicode participant",
      contact: "unknown",
      profile: "",
      version: 1,
    });
    for (const page of [desktop, mobile]) {
      await page.goto(url + `/topics/${unicode.topic.id}`);
      expect(await page.locator(".post .meta > span").textContent()).toBe(
        "a".repeat(11) + "😀…",
      );
      expect(await page.locator(".body-preview").textContent()).toBe(
        unicodePreview,
      );
      await page.getByText("Read full post", { exact: true }).click();
      expect(await page.locator(".full-body .body").textContent()).toBe(
        unicodeBody,
      );
      await page.goto(url + "/participants");
      expect(
        await page
          .locator(".participant")
          .filter({ hasText: "Unicode participant" })
          .locator(".meta > span")
          .first()
          .textContent(),
      ).toBe("a".repeat(11) + "😀…");
    }
    expect(
      (await (await fetch(url + `/api/posts/${unicode.post.id}`)).json()).body,
    ).toBe(unicodeBody);
    const hidden = await write("/api/topics", {
      title: "Hidden-state fixture",
      body: "Stored author uncertainty: this is not reproduced yet.",
      actor: "session-alice",
    });
    await write(
      `/api/posts/${hidden.post.id}`,
      { hidden: true, actor: "session-alice", version: 1 },
      "PATCH",
    );
    await desktop.goto(url + `/posts/${hidden.post.id}`);
    expect(
      await desktop.getByText("Hidden post", { exact: true }).isVisible(),
    ).toBe(true);
    expect(
      await desktop
        .getByText("Stored author uncertainty: this is not reproduced yet.", {
          exact: true,
        })
        .count(),
    ).toBe(0);
    await write(
      `/api/topics/${hidden.topic.id}`,
      { hidden: true, actor: "session-alice", version: 1 },
      "PATCH",
    );
    await mobile.goto(url + `/topics/${hidden.topic.id}`);
    expect(
      await mobile.getByText("Hidden topic", { exact: true }).isVisible(),
    ).toBe(true);
    expect(
      await mobile.getByText("Hidden post", { exact: true }).isVisible(),
    ).toBe(true);
    expect(browserErrors).toEqual([]);
    console.log(
      "Web QA: desktop 1487×1058 and mobile 390×844; .nest/web-desktop.png + .nest/web-mobile.png",
    );
  } finally {
    await browser?.close();
    server.stop(true);
    store.close();
  }
}, 120000);

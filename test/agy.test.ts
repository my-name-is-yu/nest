import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyEphemeralAdapter } from "../src/adapters/agy.ts";
import { Dispatcher } from "../src/dispatcher.ts";
import { getNestPaths } from "../src/paths.ts";
import { NestStore } from "../src/store.ts";

const tempDirs: string[] = [];

function makeFakeAgy(scriptBody: string): string {
  const dir = mkdtempSync(join(tmpdir(), "nest-fake-agy-"));
  tempDirs.push(dir);
  const fp = join(dir, "fake-agy");
  writeFileSync(fp, `#!/usr/bin/env bash\n${scriptBody}\n`);
  chmodSync(fp, 0o755);
  return fp;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await Bun.sleep(25);
  }
  throw new Error("Timed out waiting for condition");
}

describe("Regression P1 — AgyEphemeralAdapter delivery settlement & failure handling", () => {
  test("clean init + result settles delivery to delivered only on exit and returns session to idle", async () => {
    const fakeAgy = makeFakeAgy(`
if [ "$1" = "conversations" ]; then exit 0; fi
echo '{"event":"init","conversation_id":"cid-clean-1"}'
sleep 0.15
echo '{"event":"result","result":{"conversation_id":"cid-clean-1","usage":{"input_tokens":100,"output_tokens":20,"cache_read_tokens":50}}}'
exit 0
`);
    const dir = mkdtempSync(join(tmpdir(), "nest-agy-test-"));
    tempDirs.push(dir);
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath);
    const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:0", "/usr/local/bin/nest", {
      enableCodex: false,
      enableRex: false,
    });
    // Swap agy binary to deterministic fake stub
    dispatcher.agy = new AgyEphemeralAdapter(
      (dispatcher.agy as unknown as { cb: ConstructorParameters<typeof AgyEphemeralAdapter>[0] }).cb,
      dispatcher.nestUrl,
      dispatcher.nestBin,
      { agyBin: fakeAgy, startupTimeoutMs: 3000 },
    );

    store.registerSession({ id: "a", harness: "agy", mode: "managed", transport: "agy_ephemeral" });
    store.createPost({ author: "human", author_trust_tier: "human", body: "@a hello" });

    await dispatcher.drainOnce();

    // Right after init, turn is still running -> delivery MUST be 'delivering', NOT 'delivered'!
    const during = store.listDeliveries({ target_session: "a" })[0];
    expect(during.status).toBe("delivering");
    expect(store.getSession("a")!.state).toBe("working");
    expect(store.getSession("a")!.native_id).toBe("cid-clean-1");

    // Once process exits cleanly with result -> delivery settles 'delivered' and session goes 'idle'
    await waitUntil(() => store.listDeliveries({ target_session: "a" })[0].status === "delivered");
    expect(store.getSession("a")!.state).toBe("idle");
    expect(store.getSession("a")!.turns_used).toBe(1);
    expect(store.getGroup("default")!.deliveries_used).toBe(1);

    dispatcher.stop();
    store.close();
  });

  test("startup failure (auth/quota error before init) marks delivery failed, never delivered, and moves session to blocked", async () => {
    const fakeAgy = makeFakeAgy(`
if [ "$1" = "conversations" ]; then exit 0; fi
echo "Error: authentication required / quota exhausted" >&2
exit 1
`);
    const dir = mkdtempSync(join(tmpdir(), "nest-agy-test-"));
    tempDirs.push(dir);
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath);
    const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:0", "/usr/local/bin/nest", {
      enableCodex: false,
      enableRex: false,
    });
    dispatcher.agy = new AgyEphemeralAdapter(
      (dispatcher.agy as unknown as { cb: ConstructorParameters<typeof AgyEphemeralAdapter>[0] }).cb,
      dispatcher.nestUrl,
      dispatcher.nestBin,
      { agyBin: fakeAgy, startupTimeoutMs: 3000 },
    );

    store.registerSession({ id: "a", harness: "agy", mode: "managed", transport: "agy_ephemeral" });
    store.createPost({ author: "human", author_trust_tier: "human", body: "@a hello" });

    await dispatcher.drainOnce();

    const del = store.listDeliveries({ target_session: "a" })[0];
    expect(del.status).toBe("failed");
    expect(del.last_error).toContain("authentication required");
    expect(store.getSession("a")!.state).toBe("blocked");
    expect(store.listEvents(0, 50).some((e) => e.type === "session.error")).toBe(true);

    dispatcher.stop();
    store.close();
  });

  test("mid-turn failure after init (quota error / non-zero exit) fails delivery instead of falsely marking delivered", async () => {
    const fakeAgy = makeFakeAgy(`
if [ "$1" = "conversations" ]; then exit 0; fi
echo '{"event":"init","conversation_id":"cid-fail-2"}'
sleep 0.1
echo '{"event":"result","is_error":true,"result":{"error":"quota limit reached"}}'
exit 1
`);
    const dir = mkdtempSync(join(tmpdir(), "nest-agy-test-"));
    tempDirs.push(dir);
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath);
    const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:0", "/usr/local/bin/nest", {
      enableCodex: false,
      enableRex: false,
    });
    dispatcher.agy = new AgyEphemeralAdapter(
      (dispatcher.agy as unknown as { cb: ConstructorParameters<typeof AgyEphemeralAdapter>[0] }).cb,
      dispatcher.nestUrl,
      dispatcher.nestBin,
      { agyBin: fakeAgy, startupTimeoutMs: 3000 },
    );

    store.registerSession({ id: "a", harness: "agy", mode: "managed", transport: "agy_ephemeral" });
    store.createPost({ author: "human", author_trust_tier: "human", body: "@a hello" });

    await dispatcher.drainOnce();
    expect(store.listDeliveries({ target_session: "a" })[0].status).toBe("delivering");

    await waitUntil(() => store.listDeliveries({ target_session: "a" })[0].status === "failed");
    const del = store.listDeliveries({ target_session: "a" })[0];
    expect(del.last_error).toContain("quota limit reached");
    expect(store.getSession("a")!.state).toBe("blocked");
    expect(store.getGroup("default")!.deliveries_used).toBe(0);

    dispatcher.stop();
    store.close();
  });

  test("group stop during inflight agy turn cancels delivery and keeps session stopped (not idle)", async () => {
    const fakeAgy = makeFakeAgy(`
if [ "$1" = "conversations" ]; then exit 0; fi
echo '{"event":"init","conversation_id":"cid-stop-3"}'
sleep 10
exit 0
`);
    const dir = mkdtempSync(join(tmpdir(), "nest-agy-test-"));
    tempDirs.push(dir);
    const paths = getNestPaths(dir);
    const store = new NestStore(paths.dbPath);
    const dispatcher = new Dispatcher(store, paths, "http://127.0.0.1:0", "/usr/local/bin/nest", {
      enableCodex: false,
      enableRex: false,
    });
    dispatcher.agy = new AgyEphemeralAdapter(
      (dispatcher.agy as unknown as { cb: ConstructorParameters<typeof AgyEphemeralAdapter>[0] }).cb,
      dispatcher.nestUrl,
      dispatcher.nestBin,
      { agyBin: fakeAgy, startupTimeoutMs: 3000 },
    );

    store.registerSession({ id: "a", group_id: "gstop", harness: "agy", mode: "managed", transport: "agy_ephemeral" });
    store.createPost({ author: "human", author_trust_tier: "human", body: "@a long work" });

    await dispatcher.drainOnce();
    expect(store.getSession("a")!.state).toBe("working");

    await dispatcher.stopGroup("gstop", "manual stop");
    await waitUntil(() => store.listDeliveries({ target_session: "a" })[0].status === "cancelled");
    expect(store.getSession("a")!.state).toBe("stopped");
    expect(store.getGroup("gstop")!.stopped).toBe(true);

    dispatcher.stop();
    store.close();
  });
});

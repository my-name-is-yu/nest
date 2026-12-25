import { describe, expect, test } from "bun:test";
import { HarnessRegistry } from "../src/harnesses.ts";
import { HostRegistry } from "../src/hosts.ts";
import {
  deduplicateUsageReports,
  parseGoogleUsage,
  parseOpenAIUsage,
  UsageService,
  type UsageProbeRunner,
} from "../src/usage.ts";

describe("Pull-only Provider Usage (OpenAI, Google, Harness/Provider Independence)", () => {
  test("parseOpenAIUsage normalizes Codex app-server account/rateLimits/read payload", () => {
    const raw = {
      ordinaryUsageAllowed: true,
      rateLimits: {
        limitId: "codex",
        limitName: null,
        normalModelSlug: null,
        primary: { usedPercent: 54, windowDurationMins: 10080, resetsAt: 1798591819 },
        secondary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1798000000 },
        credits: { hasCredits: true, unlimited: false, balance: "7163.5661035000" },
        spendControlReached: false,
        planType: "pro",
        rateLimitReachedType: "secondary",
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          limitName: null,
          normalModelSlug: null,
          primary: { usedPercent: 54, windowDurationMins: 10080, resetsAt: 1798591819 },
          secondary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1798000000 },
          credits: { hasCredits: true, unlimited: false, balance: "7163.5661035000" },
          spendControlReached: false,
          planType: "pro",
          rateLimitReachedType: "secondary",
        },
      },
      accountId: "should-not-be-returned",
    };

    const parsed = parseOpenAIUsage(raw);
    expect(parsed.pools.length).toBe(1);
    const pool = parsed.pools[0];
    expect(pool.id).toBe("codex");
    expect(pool.plan_type).toBe("pro");
    expect(pool.limit_reached).toBe(true);
    expect(pool.limit_reached_type).toBe("secondary");
    expect(pool.windows.length).toBe(2);
    expect(pool.windows[0]).toEqual({
      id: "codex-primary",
      label: "Primary Limit",
      window: "weekly",
      window_minutes: 10080,
      used_percent: 54,
      remaining_percent: 46,
      resets_at: new Date(1798591819 * 1000).toISOString(),
    });
    expect(pool.windows[1].window).toBe("5h");
    expect(pool.windows[1].remaining_percent).toBe(0);
    expect(pool.credits?.balance).toBe("7163.5661035000");
    // Private accountId is hashed into an 8-char account_key and raw ID is never leaked
    expect(parsed.account_key).toMatch(/^[0-9a-f]{8}$/);
    expect(JSON.stringify(parsed)).not.toContain("should-not-be-returned");
  });

  test("parseGoogleUsage normalizes agy usage --json payload with shared model groups", () => {
    const raw = {
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          description: "Within each group, models share a weekly limit and a 5-hour limit.",
          groups: [
            {
              name: "Gemini Models",
              description: "Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.92472,
                  reset_time: "2026-12-31T23:32:21Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.96381,
                  reset_time: "2026-12-25T09:32:21Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
              buckets: [
                { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0 },
              ],
            },
          ],
        },
      },
    };

    const parsed = parseGoogleUsage(raw);
    expect(parsed.description).toContain("share a weekly limit");
    expect(parsed.pools.length).toBe(2);
    expect(parsed.pools[0].models).toEqual(["Gemini Neon", "Gemini Carbon", "Gemini Helium"]);
    expect(parsed.pools[0].limit_reached).toBe(false);
    expect(parsed.pools[0].windows[0].remaining_percent).toBe(92.5);
    expect(parsed.pools[0].windows[0].used_percent).toBe(7.5);
    expect(parsed.pools[0].windows[0].window_minutes).toBe(10080);
    expect(parsed.pools[0].windows[1].window_minutes).toBe(300);
    expect(parsed.pools[1].limit_reached).toBe(true);
    expect(parsed.pools[1].models).toEqual(["Claude Opus 5.5", "Claude Sonnet 5.5"]);
  });

  test("Regression P2: Sub-0.1% remaining (e.g. 0.04%) is NOT falsely marked limit_reached due to rounding", () => {
    const gRaw = {
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "g-5h", name: "5h", window: "5h", remaining_fraction: 0.0004 },
              ],
            },
          ],
        },
      },
    };
    const g = parseGoogleUsage(gRaw);
    expect(g.pools[0].limit_reached).toBe(false);
    expect(g.pools[0].windows[0].remaining_percent).toBe(0.04);

    const oRaw = {
      ordinaryUsageAllowed: true,
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 99.96, windowDurationMins: 300, resetsAt: 1798591819 },
        secondary: null,
        rateLimitReachedType: null,
        spendControlReached: false,
      },
    };
    const o = parseOpenAIUsage(oRaw);
    expect(o.pools[0].limit_reached).toBe(false);
    expect(o.pools[0].windows[0].remaining_percent).toBe(0.04);
  });

  test("UsageService isolates errors, maps harnesses to providers independently, and handles unsupported providers cleanly", async () => {
    const harnesses = new HarnessRegistry(undefined, {
      "my-codex-profile": { start_cmd: ["codex"], provider: "openai" },
      "local-ollama": { start_cmd: ["ollama", "run", "qwen"] }, // no provider at all!
    });

    const runner: UsageProbeRunner = {
      async queryOpenAI() {
        throw new Error("codex CLI not signed in");
      },
      async queryGoogle() {
        return {
          command: {
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [{ id: "g-5h", name: "5h", window: "5h", remaining_fraction: 0.8 }],
                },
              ],
            },
          },
        };
      },
    };

    const svc = new UsageService(harnesses, runner);

    // Default query checks OpenAI + Google in parallel; OpenAI failure does NOT break Google report
    const all = await svc.query();
    expect(all.providers.length).toBe(2);
    const oai = all.providers.find((p) => p.provider === "openai")!;
    const ggl = all.providers.find((p) => p.provider === "google")!;
    expect(oai.status).toBe("error");
    expect(oai.error).toContain("not signed in");
    expect(oai.harnesses).toContain("codex");
    expect(oai.harnesses).toContain("my-codex-profile");

    expect(ggl.status).toBe("ok");
    expect(ggl.harnesses).toEqual(["agy"]);
    expect(ggl.pools[0].windows[0].remaining_percent).toBe(80);

    // Unsupported provider (e.g. anthropic / custom) returns status="unavailable" cleanly
    const ant = await svc.query("anthropic");
    expect(ant.providers.length).toBe(1);
    expect(ant.providers[0].status).toBe("unavailable");
    expect(ant.providers[0].harnesses).toEqual(["claude"]);
  });

  test("Multi-host & Cloud account-aware usage reports hosts/environments and deduplicates shared accounts without double-counting", async () => {
    const harnesses = new HarnessRegistry();
    const hosts = new HostRegistry(undefined, {
      macbook: {
        endpoint: "https://macbook.example.ts.net",
        harnesses: ["codex", "agy"],
      },
    });
    const runner: UsageProbeRunner = {
      async queryOpenAI() {
        return {
          ordinaryUsageAllowed: true,
          accountId: "acct-shared-openai-1",
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1798591819 },
            secondary: null,
          },
        };
      },
      async queryGoogle() {
        return {
          command: {
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [{ id: "g-5h", name: "5h", window: "5h", remaining_fraction: 0.9 }],
                },
              ],
            },
          },
        };
      },
    };

    const svc = new UsageService(harnesses, runner, 10000, hosts);
    const res = await svc.query();
    const oai = res.providers.find((p) => p.provider === "openai")!;
    const ggl = res.providers.find((p) => p.provider === "google")!;

    expect(oai.account_key).toMatch(/^[0-9a-f]{8}$/);
    expect(oai.hosts).toEqual(["local", "macbook"]);
    expect(oai.environments).toEqual(["local", "cloud"]);
    expect(ggl.hosts).toEqual(["local", "macbook"]);
    expect(ggl.environments).toEqual(["local", "remote"]);

    // Deduplicate same account across hosts while preserving distinct accounts separately
    const merged = deduplicateUsageReports([
      {
        provider: "openai",
        account_key: "aaaa1111",
        harnesses: ["codex"],
        hosts: ["local"],
        environments: ["local"],
        status: "ok",
        fetched_at: "2026-12-25T00:00:00Z",
        pools: [],
      },
      {
        provider: "openai",
        account_key: "aaaa1111",
        harnesses: ["codex"],
        hosts: ["macbook"],
        environments: ["local", "cloud"],
        status: "ok",
        fetched_at: "2026-12-25T00:00:00Z",
        pools: [],
      },
      {
        provider: "google",
        account_key: "bbbb2222",
        harnesses: ["agy"],
        hosts: ["local"],
        environments: ["local"],
        status: "ok",
        fetched_at: "2026-12-25T00:00:00Z",
        pools: [],
      },
      {
        provider: "google",
        account_key: "cccc3333",
        harnesses: ["agy"],
        hosts: ["macbook"],
        environments: ["local"],
        status: "ok",
        fetched_at: "2026-12-25T00:00:00Z",
        pools: [],
      },
    ]);

    expect(merged.length).toBe(3);
    const oaiMerged = merged.find((p) => p.provider === "openai")!;
    expect(oaiMerged.hosts).toEqual(["local", "macbook"]);
    expect(oaiMerged.environments).toEqual(["local", "cloud"]);
    expect(merged.filter((p) => p.provider === "google").map((p) => p.account_key)).toEqual([
      "bbbb2222",
      "cccc3333",
    ]);
  });
});

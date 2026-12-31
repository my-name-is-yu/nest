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
    expect(pool.windows[1].id).toBe("codex-secondary");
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

  test("Multi-host per-host probing: merges verified same accounts, separates distinct accounts, marks offline hosts unknown, and never claims unverified environments", async () => {
    const harnesses = new HarnessRegistry();
    const hosts = new HostRegistry(undefined, {
      macbook: {
        endpoint: "https://macbook.example.ts.net",
        harnesses: ["codex", "agy"],
      },
      studio: {
        endpoint: "https://studio.example.ts.net",
        harnesses: ["codex"],
      },
    });

    const probedCalls: string[] = [];

    // Case 1: Different OpenAI accounts (local=0% Account A vs macbook=95% Account B),
    // same Google account (hashed email), and studio offline -> unknown!
    const runnerDistinct: UsageProbeRunner = {
      async queryOpenAI(_timeoutMs, host) {
        const hn = host?.name ?? "local";
        probedCalls.push(`openai:${hn}`);
        if (hn === "local") {
          return {
            ordinaryUsageAllowed: false,
            accountId: "acct-mini-A",
            rateLimits: {
              limitId: "codex",
              primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1798591819 },
              rateLimitReachedType: "primary",
            },
          };
        }
        return {
          ordinaryUsageAllowed: true,
          accountId: "acct-macbook-B",
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1798591819 },
          },
        };
      },
      async queryGoogle(_timeoutMs, host) {
        const hn = host?.name ?? "local";
        probedCalls.push(`google:${hn}`);
        return {
          accountEmail: "shared-user@example.com",
          usage: {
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
          },
        };
      },
    };

    const svc = new UsageService(harnesses, runnerDistinct, 10000, hosts, {
      isHostOnline: (h) => h !== "studio",
    });
    const res = await svc.query();

    // Actually probed BOTH local and macbook (NOT local-only!)
    expect(probedCalls).toContain("openai:local");
    expect(probedCalls).toContain("openai:macbook");
    expect(probedCalls).not.toContain("openai:studio");

    const oaiReports = res.providers.filter((p) => p.provider === "openai");
    expect(oaiReports.length).toBe(3); // local (A, 0%), macbook (B, 95%), studio (unknown)
    const oaiLocal = oaiReports.find((r) => r.hosts?.includes("local"))!;
    const oaiMb = oaiReports.find((r) => r.hosts?.includes("macbook"))!;
    const oaiStudio = oaiReports.find((r) => r.hosts?.includes("studio"))!;

    expect(oaiLocal.status).toBe("ok");
    expect(oaiLocal.hosts).toEqual(["local"]);
    expect(oaiLocal.pools[0].limit_reached).toBe(true);
    expect(oaiLocal.pools[0].windows[0].remaining_percent).toBe(0);
    // Unverified environments (like "cloud") must NOT be fabricated
    expect(oaiLocal.environments).toBeUndefined();

    expect(oaiMb.status).toBe("ok");
    expect(oaiMb.hosts).toEqual(["macbook"]);
    expect(oaiMb.account_key).not.toBe(oaiLocal.account_key);
    expect(oaiMb.pools[0].limit_reached).toBe(false);
    expect(oaiMb.pools[0].windows[0].remaining_percent).toBe(95);

    expect(oaiStudio.status).toBe("unknown");
    expect(oaiStudio.hosts).toEqual(["studio"]);

    // Google had matching hashed email on both local and macbook -> cleanly merged into ONE report!
    const gglReports = res.providers.filter((p) => p.provider === "google");
    expect(gglReports.length).toBe(1);
    expect(gglReports[0].hosts).toEqual(["local", "macbook"]);
    expect(gglReports[0].account_key).toMatch(/^[0-9a-f]{8}$/);
    expect(JSON.stringify(res)).not.toContain("shared-user@example.com");
    expect(JSON.stringify(res)).not.toContain("acct-mini-A");
    expect(JSON.stringify(res)).not.toContain("acct-macbook-B");

    // Case 2: Same OpenAI account across both local and macbook -> merged into ONE report!
    const runnerSame: UsageProbeRunner = {
      async queryOpenAI() {
        return {
          ordinaryUsageAllowed: true,
          accountId: "acct-identical-99",
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1798591819 },
          },
        };
      },
      async queryGoogle() {
        // Without accountEmail (null account_key), two hosts MUST NOT be merged!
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
    const twoHosts = new HostRegistry(undefined, {
      macbook: { endpoint: "https://macbook.example.ts.net", harnesses: ["codex", "agy"] },
    });
    const svc2 = new UsageService(harnesses, runnerSame, 10000, twoHosts);
    const res2 = await svc2.query();
    const oai2 = res2.providers.filter((p) => p.provider === "openai");
    expect(oai2.length).toBe(1);
    expect(oai2[0].hosts).toEqual(["local", "macbook"]);

    const ggl2 = res2.providers.filter((p) => p.provider === "google");
    expect(ggl2.length).toBe(2); // account_key is null -> NEVER falsely merged!
    expect(ggl2.map((r) => r.hosts)).toEqual([["local"], ["macbook"]]);
  });
});

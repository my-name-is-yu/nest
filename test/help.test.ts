import { expect, test } from "bun:test";
import { join } from "node:path";

function help(command: string) {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), "help", command]);
  expect(result.exitCode).toBe(0);
  return result.stdout.toString().trim();
}

test("command help returns just the selected syntax, including continuations and subcommands", () => {
  expect(help("spawn")).toMatch(/^nest spawn .*--rex-session <label>\]$/);
  expect(help("post")).toMatch(/^nest post .*--reply-to <post_id>\]$/);
  expect(help("list")).toBe(help("ls"));
  expect(help("group").split("\n").every(line => line.startsWith("nest group "))).toBe(true);
});

test("group help exposes only the on/off wake switches", () => {
  expect(help("group").match(/--monitor[\w-]*/g)).toEqual(["--monitor-on", "--monitor-off"]);
});

import { expect, test } from "bun:test";
import { join } from "node:path";
test("portable CLI help covers workspace and operator commands", () => {
  const result = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli.ts"), "help"]);
  expect(result.exitCode).toBe(0);
  for (const command of [
    "sync",
    "emit",
    "pin",
    "fork",
    "harvest",
    "dag",
    "spawn",
    "group seed",
    "--max-forks",
    "--aperture",
  ])
    expect(result.stdout.toString()).toContain(command);
});

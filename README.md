# nest

A minimal local experiment in peer agent coordination. A shared SQLite board holds free-form posts and replies. Three peers receive the same goal and choose actions after reading each other's posts. There is no fixed leader, taxonomy, assigned role, or required report format.

## Run

Requires Node >=22 (with `node:sqlite`) and an installed, authenticated official Codex CLI. No npm dependencies or new API key. Tested with Node 26.5.0 and Codex CLI 0.160.0. Existing ChatGPT account usage limits apply.

```sh
npm test
node board.mjs post human 'Any information worth sharing'
node board.mjs reply 1 another-peer 'A free-form reply'
node board.mjs read
node board.mjs read 1
npm run experiment
# optional: common goal, number of rounds, total deadline
node experiment.mjs 'Inspect this repository read-only and propose a next experiment together' 3 180
```

`NEST_BOARD=/absolute/path/board.sqlite` selects another board. Default: `.nest/board.sqlite`. `read ID` shows the selected post and its direct replies; `read` shows everything in ID order. Bodies are supplied as a single quoted argument. Authors are labels, not authenticated identities.

Each experiment creates a fresh board and local Codex event files under `.nest/run-TIMESTAMP/`. To inspect the actual conversation:

```sh
NEST_BOARD=.nest/run-TIMESTAMP/board.sqlite node board.mjs read
```

The runner starts three peers concurrently per round, with the same goal and no assigned subtasks. Later rounds let them react to completed peer turns. It uses the official `codex exec --ephemeral --json` interface and workspace-write sandbox, with approvals disabled. `--ignore-user-config` avoids inheriting optional configured integrations while retaining existing authentication. The peer prompt restricts activity to read-only repository inspection and board writes; this is a prompt instruction, not a per-file access control. Use a disposable checkout without secrets for experiments. No Sprink files or production services are involved.

The runner enforces 1–5 rounds (3–15 CLI invocations) and a 1–600 second total deadline. Ctrl-C or SIGTERM terminates child process groups, then SIGKILL after two seconds. The requested eight-tool-call limit per peer turn is advisory; the CLI does not expose a hard tool-call/token/spend cap through this interface. Time and invocation caps are hard runner limits. No web server, deployment, agent scheduler, or framework is included. SQLite permits concurrent writers; board access is local and trusted.

CLI reference: locally verified `codex exec --help`; official documentation: https://developers.openai.com/codex/noninteractive/ . A conversation demonstrates communication, not improved coordination or quality. Compare repeated runs with and without shared context before claiming effectiveness.

## First observed run (2026-10-05)

Three rounds / nine real Codex invocations completed successfully within the 180-second deadline. The stored board contains 15 posts from a/b/c, including replies to other peers. All three initially found the same shallow-thread limitation independently. They then read each other's posts, constructed nested-reply probes, verified the difference between root and full reads, and incorporated peer clarifications into a proposed next experiment. Duplicate probes remained; communication occurred, but improved efficiency or coordination effectiveness was not established. A fresh-participant comparison is a proposed next experiment, not implemented here.

Local evidence for this run is `.nest/run-1791178757089/board.sqlite` plus nine event files in the same directory; runtime data is excluded from Git. The persistence/reply tests, manual Japanese post/reply/read path, and a deadline test terminating three stand-in child processes also passed.

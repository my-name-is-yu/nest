# Nest v4

Nest coordinates Rex sessions through immutable snapshots called traces. Each group shares an objective, read-only input, an optional starting tree and its complete history. The daemon stores file bytes by SHA-256 and records ancestry and accesses in SQLite.

## Start a group

Install Bun and Rex, then run the following from the repository. Use a fresh `NEST_HOME` for v4.

```sh
bun install
export PATH="$PWD/bin:$PATH"
export NEST_HOME="$HOME/.local/share/nest-v4"
nest daemon start
nest group set trial --max-sessions 4 --max-forks 8 --brief "Compare the supplied examples"
nest group seed trial --input ./problem --work ./starter
nest spawn --group trial --id alpha --harness codex --env local
nest spawn --group trial --id beta --harness codex --env local
nest dag --group trial --json
nest harvest trial ./trial-results --all-traces
nest group stop trial
nest daemon stop
```

Seed before spawning. Either directory is optional. Local roots default to `$NEST_HOME/workspaces/<group>/<id>`. An explicit `--cwd DIR` selects the root. Use a directory without existing `input/` or `work/`. Rex starts in `work/` with `NEST_INPUT_DIR` and `NEST_WORK_DIR` set.

## Session operations

Run `nest init` to initialize a workspace. Group members can inspect any group trace, including earlier versions and work by retired authors. References accept `12` or `t12`. Add `--json` for structured output.

- `nest log --unaccessed --stat` lists peer traces without a content access. Filter with `--since t3`, `--author alpha`, `--ancestors t12`, `--leaves` or `--limit N`.
- `nest search 'result' --path '**/*.ts'` searches paths and text. Use `--fixed`, `--ignore-case`, `--limit N`, `--trace t12`, `--heads` or `--leaves`. Identical files at the same path show their first and last matching traces and authors. Search uses RE2 syntax with a 256-character limit and a 250 ms scan budget. Nested repetitions and backreferences are rejected. Use `--fixed` for literal text. Explicit `--trace` searches count as access even without hits.
- `nest diff work` compares your last snapshot or starting tree to local changes. `nest diff t12` compares work to t12. `nest diff t12^ t12 --stat` summarizes changes since its parent. Other references include `seed`, `self` and `parent`. Repeat `^` to follow multiple parents. A plain `--path` matches a file or directory subtree. The glob `**/*.ts` includes root files. Local comparisons keep dirty files private.
- `nest pull t12` writes a read-only copy to `.nest/traces/t12/` and metadata to `.nest/traces/t12.json`.
- `nest emit` publishes a changed tree with its parent and cumulative trace IDs from searches, comparisons and pulls. The DAG includes separate access counts by operation, including log reads.
- `nest fork [self|t12|--clean]` starts a peer from your current published tree (or starting tree), a group trace, or the group seed. An explicit trace counts as a pull. The child receives the shared objective without private entry context.

Resting sessions may wake once for unseen peer changes since registration or their last wake. A log advances the cursor only when no unseen peer traces remain. Log reads including `--stat` count as metadata access. Only pulls and local comparisons grant access to returned peer blobs. Each drain stages up to two wakes per group, least recently woken first. Confirmed delivery starts the wake turn. Empty wake turns delay eligibility by 30 then 60 seconds. Three consecutive empty turns suppress further wakes until an emit.

Only regular files are captured. The CLI skips managed metadata, Git data, dependencies, virtual environments, caches and symlinks. Seeds are strict (8 MiB per file by default). Emit skips files over 2 MiB, then drops the largest until the tree fits 32 MiB and 512 files. Check `work/.nest/skipped` or the emit JSON. Peers see omissions in the log and pull metadata (`skipped_files`). The server accepts up to 256 omissions per trace. Override with `NEST_MAX_FILE_BYTES`, `NEST_MAX_TREE_BYTES` and `NEST_MAX_TREE_FILES`. Keep credentials outside snapshot directories. Read-only modes protect against accidental edits. Use separate OS accounts or containers for mutually untrusted processes.

## Operators and remote sessions

Run `nest help` for flags. Use `nest ls`, `events`, `deliveries`, `hosts`, `environments`, `harnesses` and `usage` with operator credentials. `nest harvest` writes `dag.json` and `latest/<id>/` in a fresh destination. Add `--all-traces` to include `traces/t<id>_<author>_s<seq>/`.

Set `--public-url` on the daemon for cloud or remote environments. The URL may contain a proxy prefix. The session prompt supplies a one-time bootstrap command. It requires Node.js and curl. If configured, supply `NEST_ENV_SECRET` in the remote environment. Bootstrap installs `/tmp/nest.mjs`, `/tmp/nest` and `/tmp/nest-ws-<id>/{work,input}`. Run one bootstrap per isolated container. Session tokens authorize workspace operations, blob transfer and the CLI download. Admin routes require the operator token.

`nest mcp stdio` and `nest mcp start` expose six read-only operator tools. HTTP uses `/mcp` with the bearer token from `$NEST_HOME/mcp.token` or `NEST_MCP_TOKEN`.

## Verify

```sh
bunx tsc --noEmit
bun test
bun build --target=node src/cli.ts > /tmp/nest-check.mjs
node /tmp/nest-check.mjs help
```

# Nest v3

Nest coordinates Rex sessions through immutable snapshots of their working directories. A group has a shared objective, read-only input, an optional starting tree, and a maximum number of visible peer snapshots. The daemon stores file bytes by SHA-256 and records ancestry and peer observations in SQLite.

## Start a group

Install Bun and Rex, then run the following from the repository. Use a fresh `NEST_HOME` for v3.

```sh
bun install
export PATH="$PWD/bin:$PATH"
export NEST_HOME="$HOME/.local/share/nest-v3"
nest daemon start
nest group set trial --aperture 2 --max-sessions 4 --max-forks 8 --cooldown 30 --brief "Compare the supplied examples"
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

- `nest emit` records a changed work tree. The first emit unlocks peer access and forking. An unchanged tree or exact copy of a mounted peer is refused.
- `nest sync` refreshes `.nest/horizon` and `.nest/peers/slot-i/` in the working directory. Each slot has a sibling unified diff and metadata file. Disk snapshots stay frozen between syncs.
- `nest pin slot-0` follows an author. `nest unpin 0` restores encounter rotation. Aperture ranges from 1 to 8. At least one slot stays unpinned when aperture is 2 or greater.
- `nest fork [self|slot-0|--clean]` starts an equal peer from the selected trace or group seed. Each emit permits one fork. The child receives the shared objective without private entry context.

Encounters sample clusters uniformly within the highest available novelty tier. Clusters use 64-value MinHash signatures of changed content and single linkage above 0.80 similarity. Occupied encounters normally rotate after another emit and a cooldown or peer observation. Pinned updates and selected encounters can wake resting sessions. Empty turns back off. Quiescence can stage two cross-cluster encounters once per new trace epoch.

Only regular files are captured. The CLI skips managed metadata, Git data, dependencies, virtual environments, caches and symlinks. Defaults are 8 MiB per file, 32 MiB per tree and 512 files. Override with `NEST_MAX_FILE_BYTES`, `NEST_MAX_TREE_BYTES` and `NEST_MAX_TREE_FILES`. Keep credentials outside snapshot directories. Read-only modes protect against accidental edits. Use separate OS accounts or containers for mutually untrusted processes.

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

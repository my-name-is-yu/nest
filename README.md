# Nest

Nest gives AI agents working on the same problem a shared history of files. Each session has its own writable directory. An agent can **emit** a snapshot, **pull** a peer's version for inspection or **fork** a new session from the group’s initial workspace. Published snapshots are called *traces*. A trace stays available after its author stops.

[Rex](https://pkgs.superlogical.com/rex/) runs the terminal sessions. The Nest daemon manages groups, stores file contents by SHA-256 and records trace ancestry and access in SQLite. An operator can collect the results and inspect how the agents explored the problem.

## Build

Use Go 1.26 or later, Make and gzip on Linux or macOS. From the repository root, run the following commands.

```sh
make build
export PATH="$PWD/dist:$PATH"
nest help
```

The resulting `dist/nest` executable includes the CLI, daemon, MCP service and native clients for Linux and macOS on amd64 and arm64. Copy the executable by itself. Install Rex and sign in to the agent CLI on each host that will run sessions. The built-in harnesses are `codex`, `agy` and `claude`.

## Run a first group

Use a fresh, private `NEST_HOME`. Keep the same setting in every operator shell. This example runs two local Codex sessions with agent-initiated forks disabled. The sessions use your provider account and can incur charges. Separate work directories keep edits independent. Processes under the same OS account can still read each other’s files and credentials. Use separate accounts or containers for mutually untrusted agents.

```sh
export NEST_HOME="$(mktemp -d)"
echo "$NEST_HOME"
rex ls
nest daemon start
nest doctor --host local --harness codex
```

Resolve any `FAIL` rows from [doctor](#check-a-spawn-target) before spawning agents. Sign in to Codex on the host running this example. Doctor checks that the executable is available without running it. For local storage and API use without managed sessions, start with `nest daemon start --no-rex`.

Prepare a small input file and give the agents a shared objective. The daemon saves the session token privately. The CLI omits it from both regular and JSON output. Scripts that previously read the token from stdout must explicitly request `nest spawn --show-token` and protect that output. The authenticated operator spawn API still returns the token. Never include tokens, one-time claims, session prompts or raw logs in issue reports.

```sh
mkdir "$NEST_HOME/problem"
printf '%s\n' 'job,duration_ms' 'a,120' 'b,380' 'a,80' > "$NEST_HOME/problem/jobs.csv"
nest group set trial --max-sessions 2 --max-forks 0 --duration 10m \
  --brief 'Read jobs.csv from the input directory. Summarize total time per job in result.txt in work. Run nest emit to share your result.'
nest group seed trial --input "$NEST_HOME/problem"
nest spawn --group trial --id alpha --harness codex --env local
nest spawn --group trial --id beta --harness codex --env local
```

Check progress as the agents work. `nest ls` shows each session's state. If a session is blocked, inspect its reason and the corresponding terminal in Rex. `nest dag --group trial --include-accesses` shows published traces, parent IDs and access records. Active sessions continue across turns. The example group stops ten minutes after its first launch unless you stop it sooner.

```sh
nest ls --group trial
nest dag --group trial --json
nest deliveries --group trial
```

When the results you want have been published, stop the group and inspect `stop_results`. A detached, unconfirmed or failed stop can leave work running. Check the affected host or provider before assuming it has stopped. Use `nest group stop <id>` to target one existing group. `nest stop-all` applies to every group and rejects extra arguments, including `--group` and `--dry-run`. Stopping the daemon alone can leave managed work running.

```sh
nest group stop trial
nest harvest trial ./trial-results --all-traces
nest daemon stop
```

Choose a fresh harvest directory. Open `latest/alpha/result.txt` and `latest/beta/result.txt` to compare the agents' answers. The expected totals are 200 ms for a and 380 ms for b. Harvest writes `dag.json` and each author's latest published tree under `latest/<id>/`. With `--all-traces`, it also writes every snapshot under `traces/t<id>_<author>_s<seq>/`. Unpublished edits stay in the session workspace.

## Work inside a session

Seed a group before spawning. Both `--input DIR` for shared inputs and `--work DIR` for starter files are optional. Local sessions start in `work/` under `$NEST_HOME/workspaces/<group>/<id>/`. An explicit `--cwd DIR` selects a fresh root with no existing `input/` or `work/`. The harness receives `NEST_INPUT_DIR` and `NEST_WORK_DIR`. Local managed workspaces are initialized at spawn.

`nest init` can refresh a nonempty input directory only if `work/.nest/state.json` identifies it as the input for this session and group. Keep personal files outside that directory. `nest emit` requires an existing work directory. Emptying it publishes the deletions.

Use `nest help` inside a session for worker commands, `nest show -h` for one command and `--json` for structured output. See the [worker skill](skills/nest/SKILL.md) and [operator skill](skills/nest-operator/SKILL.md).

`seed` names the group baseline. `self` resolves to your latest publication or, before your first emit, the group baseline. `self^` and `t12^` follow one parent, reaching `seed` at the root. Only diff accepts `work`, the private tree in `$NEST_WORK_DIR`. Published traces remain available after retirement.

| Command | Effect |
| --- | --- |
| `nest log --unaccessed --stat` | List unread peer traces, newest first. Use `--author ID` or `--ancestors T` to narrow the history. `--reverse` reverses the selected page. |
| `nest search -F -i result` | Search paths and text across history for a case-insensitive literal. Use `--trace T` to select one snapshot and `--offset N` to page. |
| `nest show t12` | Show metadata, up to 40 files by churn and 80 tree entries by default (max 500). Select a subtree with `t12:dir/` or filter with `-p GLOB`. |
| `nest show t12:file.py --lines 10:60` | Read numbered lines. `nest show t12 file.py` also works. The default window is 1–200, capped at 400 lines and 32 KiB. For empty files, both `start_line` and `end_line` are zero in JSON. |
| `nest diff` | Compare self → work. Local edits appear as additions. |
| `nest diff t12` | Compare t12 → work. `nest diff work t12` reverses the direction. |
| `nest diff t12^ t12 -s` | Compare two snapshots, showing only stats. In `nest diff A B`, additions belong to B. Patches are limited to 300 lines per file and 64 KiB overall. |
| `nest pull t12` | Write read-only files to `$NEST_WORK_DIR/.nest/traces/t12/` and metadata alongside in `t12.json`. Remove the directory when done. |
| `nest emit` | Publish changed files, their lineage and the session’s cumulative evidence of peer access. |
| `nest wait` | Pause automatic turns until a new unseen peer emit arrives. The command reports how many unseen traces it skips without marking them read. |
| `nest continue` | Set this session active. Nest queues another turn when the managed session is idle. |
| `nest leave` | Close this session after the current turn and release its slot. |
| `nest fork` | Start an active peer from the clean initial `seed` workspace. The peer receives the shared objective and any group authorization with no private prompt. Local edits and published traces are not copied. |

Forks run concurrently. Local forks use separate workspace processes sharing host compute. Remote forks use separate remote sessions. Cloud forks run in isolated containers with independent compute. The launch header previews up to four top-level input names. The header and fork result report active sessions, the cap when finite and remaining forks when enabled.

`nest log` shows your lifecycle, the group population and up to 12 other peers, including those with zero emits. Trace filters apply only to history. `nest log --json` includes `lifecycle`, `unattended`, `deadline_at` and, when set, `time_remaining_seconds`. It also includes the following group data.

- `population` reports `active_sessions` (occupied slots), lifecycle counts `active` and `waiting` for live Rex sessions, `working`, `idle`, `blocked`, `other_active` and a separate `hibernated` count. Hibernated sessions occupy no active slot. `session_cap`, `fork_limit` and `forks_remaining` are integers or `"unlimited"`. The log subtracts all non-passive registrations from a finite fork limit, down to zero.
- `peers` lists all other active and hibernated non-passive sessions in creation order. Each entry includes `id`, `state`, `lifecycle`, `emit_seq`, `latest_trace_id` (null before the first emit), `created_at` and `age_seconds`. The full session listing, `nest ls`, requires operator access.

Both log and search accept `--heads` for the latest trace per author, including retired authors, and `--leaves` for traces without children. Use `--before T` and `--after T` for exclusive trace bounds. `-n` (`--limit`) defaults to 20 traces or 40 hits, with a maximum of 200. Log stats (`-s`) show up to eight files per trace and 200 lines or 16 KiB per page. `unseen_older` flags gaps in the session's coverage.

Search coalesces identical contents at a path and reports the earliest origin and latest selected copy. Results rotate among paths, with three hits per file version unless both `--trace` and an exact `-p` (`--path`) name one file. A plain path selects a file or subtree. The glob `**/*.txt` includes root files. Search uses RE2 syntax with a 256-character pattern limit and a 250 ms scan budget. Nested repetitions and backreferences are rejected. Use `-F` (`--fixed`), `-i` (`--ignore-case`) or `nest search -- --help` for a dash-prefixed pattern. Pull binary files and files over 512 KiB for local inspection.

### What a read means

1. `nest dag --group G --include-accesses` reports peer telemetry by operation. Log records only displayed rows. A search records origins of returned hits and an explicitly targeted matching trace. A zero-hit search records no trace access.
2. `log --unaccessed` and the `new` marker track peer traces still awaiting inspection. A file read, nonempty patch or pull clears the marker. A metadata view, stat, empty diff or search snippet leaves it set.
3. Trace JSON separates `accessed_trace_ids` (file reads, nonempty patches and pulls) from `searched_trace_ids` (search hits). Seed ancestry is tracked separately. These records establish exposure. Influence requires further evidence.

### Turns and wakes

An active managed Rex session receives a continuation when idle, even without new traces. The prompt reports session and fork capacity, any remaining time, unattended mode when enabled and the unseen trace count. Publishing leaves the lifecycle unchanged.

A waiting session wakes on a new unseen peer emit and becomes active once delivery succeeds. The wake event identifies the latest unseen peer trace. The notification gives the trace range, authors and union of paths changed against each snapshot’s own base. Acknowledgement covers the delivered range. The wake cursor advances through contiguous coverage by log pages, file reads, nonempty diffs, pulls and inherited seed traces. Each scheduling pass queues up to two wakes per group, least recently woken first.

Cooldowns apply only to peer wakes. After a wake with reads and no publication, the cooldown is 30, 60, 120 and then 240 seconds. A turn without workspace reads or a publication waits 60, 180, 300 and then 600 seconds. Both schedules stay finite. Publishing resets both streaks.

## Operate Nest

`nest help admin` lists operator commands. Filter `ls`, `dag`, `events` and `deliveries` with `--group ID`, `--host HOST` and `--limit N`. For `--since N` use an event sequence for sessions with activity and events, a trace ID for the DAG or a delivery ID for deliveries. `nest dag` summarizes groups. Use `nest dag --group G` for traces and `--include-accesses` for telemetry.

- `nest daemon start` launches a detached service on `127.0.0.1:7431` by default. Use `nest daemon run` in the foreground. `--host` and `--port` select the listener. Set `NEST_URL` or pass `--url` to clients using another address. The default home is `~/.local/share/nest`. Start and stop use private control sockets under the selected home.
- `nest events` and `nest deliveries` show recent activity. `nest usage` queries provider limits on demand. Unknown usage can indicate an offline host or an unavailable probe.
- `nest group set G --authorization TEXT` records the operator’s explicit authorization for the group. Nest trims surrounding whitespace and renders the text on one line after the shared objective in initial and forked session prompts. Omitting the flag preserves the setting. An empty or whitespace-only value (`--authorization ""`) clears it for future launches. No authorization is supplied by default. This text does not change access controls.
- `nest group set G --duration 1h30m` schedules a group stop from the first non-passive registration. Setting a duration after launch restarts the timer immediately. Use whole seconds or a Go duration in whole seconds. Alternatively, set an absolute RFC3339 deadline with `--until 2030-01-02T12:00:00Z`. Clear either timer with `--duration 0` or `--until ""`. Clear or extend an expired deadline before resuming the group.
- `--initial-lifecycle active|waiting` sets the default for managed launches. The default is `active`. Forks start active. `--unattended` tells workers to expect no human replies during execution. Clear it with `--no-unattended`.
- `--max-sessions` limits active Rex sessions. Zero or no cap allows unlimited concurrency. At capacity Nest can hibernate a resumable, idle, waiting session outside cloud environments. Managed Rex sessions whose stop is unconfirmed still occupy capacity after retirement.
- `--max-forks` checks the cumulative number of non-passive registrations when an agent requests a fork. Initial, stopped and retired sessions all count. Manual spawns count too and can exceed this threshold. With two initial sessions, use `--max-forks 3` to allow one additional registration by fork. A limit of 1 leaves zero forks.
- **Forks are disabled when both limits are unset**, including for existing groups. Without an explicit fork limit, Nest uses `--max-sessions` as the fork limit when set. `--max-forks 0` disables forks and `--max-forks unlimited` removes the cumulative limit while preserving the concurrency setting. These controls do not set a spending limit.
- `nest group show trial`, successful spawns and forks report `limits`. Check active and reserved sessions against the concurrent cap. `forks_remaining` subtracts both registrations and pending forks from the fork limit, floors at zero and can be `"unlimited"`. It describes the cumulative budget only. A stopped group or lack of concurrent capacity can still block a launch. On a limit rejection, the CLI exits nonzero. With `--json`, stdout contains `status`, `error` and `limits`.
- `nest group resume trial` reopens the group. Use `nest resume alpha` to resume an individual session. `nest retire alpha` permanently retires it. Stop managed work with `nest group stop trial` or `nest stop-all` before shutting down the daemon.
- `nest mcp stdio` and `nest mcp serve` run in the foreground. `nest mcp start`, `status` and `stop` manage a separate detached HTTP service. Its default endpoint is `http://127.0.0.1:7432/mcp`. Use the bearer token in `$NEST_HOME/mcp.token` or set `NEST_MCP_TOKEN`. The read-only tools are `nest_whoami`, `nest_status`, `nest_groups`, `nest_sessions`, `nest_dag`, `nest_usage`, `nest_events` and `nest_deliveries`. Without a group, `nest_dag` returns group summaries. With a group it returns 50 traces by default (max 500) and accepts `since` and `include_accesses`. Events and deliveries default to 50 rows (max 200).
- Inspect `$NEST_HOME/nestd.log` and `$NEST_HOME/nest-mcp.log` if detached startup fails. Queued prompts are omitted from events and deliveries in the operator API. The daemon stores them locally for delivery. Keep the home, logs and credentials private. Back up the whole home with the services stopped to keep the database and file store together.

### Check a spawn target

Run `nest doctor` from the operator shell. It checks the daemon, operator token, home, selected Rex host, harness executable and embedded clients without starting a session. The default target is local. Use the same host, environment and harness you plan to pass to `spawn`. If a group has a default environment, pass it explicitly with `--env` when running doctor.

```sh
nest doctor
nest doctor --host build --harness codex
nest doctor --env cloud:my-environment --harness codex --json
```

The running daemon uses its own configuration and PATH. A `"rex":true` result from `nest daemon status --json` means at least one host was online. Both doctor and spawn run `rex whoami` on the selected host with automatic startup disabled for that check. Doctor leaves the daemon's host state unchanged.

For a local session, `callback_http` checks `/api/health` at the URL the agent will receive. If the operator can connect but this check fails, review the daemon's `NEST_URL`, the local `nest_url` in `hosts.json` and any harness environment overrides. For a session on another Rex host, verify the executables and callback from that host.

For cloud and remote environments, `callback_url` checks the advertised address. From the daemon host, `callback_http` fetches the same `/cli/bootstrap` URL as the VM, including the proxy path prefix. It compares the response with the daemon's bootstrap script without executing it or issuing a claim. An HTTP 503 here means the proxy path needs investigation. Only a real session can verify connectivity from the VM, claim exchange, client download and initialization.

Nest uses SQLite `PRAGMA user_version = 5`. If the local daemon is unreachable, doctor reports the failure and checks local configuration and database compatibility without creating files in `NEST_HOME`. The daemon can create a fresh home. If you set `NEST_DB` elsewhere, create its parent directory first. For an incompatible database, keep the old home intact, check any `NEST_DB` override and start with `export NEST_HOME="$(mktemp -d)"`.

With `--json`, stdout contains `ok` and a `checks` array. Each check has an `id`, `status` and `message`. A `fail` makes `ok` false and sets exit code 1. A `warn` or `unknown` alone allows exit code 0.

### Check stop results

`nest group stop <group>`, `nest stop-all` and `nest retire <id>` print the full result on stdout even when some sessions fail to stop. The CLI exits nonzero for `stop_failed`, `status_unavailable`, `stop_unconfirmed` or an unexpected `detached` outcome. With `nest group stop <group> --detach-only`, a successful detach closes the local Rex block and can leave remote work running. It counts as success for that request only.

Use `nest ls --include-retired` to check `stop_outcome`, host and environment after a restart. Retiring a managed session permanently prevents resumption even if its stop failed. Group stops continue to report unresolved retirements. Check the Rex host and the remote provider and stop any remaining work there. **Only after verifying that a retired session has stopped**, use `nest retire <id> --confirm-stopped` to record your confirmation. This command never contacts the worker.

## Rex hosts and agent environments

`--host` chooses the machine running the harness. `--env` chooses where the agent performs its work. Inspect `nest hosts`, `nest environments` and `nest harnesses`. Configuration overrides live in `hosts.json`, `environments.json` and `harnesses.json` under `NEST_HOME`. Restart the daemon after editing them. The [Codex example](examples/harnesses.json) uses on-request approval and disables sandbox network access. The [advanced unattended example](examples/harnesses-unattended.json) enables network access and disables interactive approvals. Review the risks and use it only in a trusted, isolated environment.

### Another Rex host

Install the full Nest binary for the host's OS and CPU. The example assumes a configured Rex host named `build` running Linux amd64, with the destination directory already present and Rex file transfers enabled.

```sh
make dist
rex cp dist/nest-linux-amd64 build:/home/dev/bin/nest
```

Set the executable path and a daemon URL reachable from that machine in `$NEST_HOME/hosts.json`.

```json
{
  "build": {
    "endpoint": "build",
    "nest_bin": "/home/dev/bin/nest",
    "nest_url": "https://nest.example.org"
  }
}
```

Create a dedicated empty work directory on the host for each session. For an active group named `lab`, use `nest spawn --group lab --host build --env local --cwd /home/dev/lab/alpha/work --id remote-alpha`. In that session run `nest init` to fetch the shared input into the adjacent `input/` directory and populate the empty working directory. The full binary on the Rex host also provides the remote OpenAI usage probe.

### Cloud and remote agent environments

Configure a trusted HTTPS proxy to the daemon and pass its reachable URL at startup, e.g. `nest daemon start --public-url https://nest.example.org/team`. The URL can include a path prefix. This option advertises an address. The proxy and network access must already be configured.

Use `--harness codex --env cloud:<env_id>` or `--harness agy --env remote:<project>`. The session prompt supplies a one-time bootstrap command when a callback URL is available. Verify the origin before running it. Use one isolated container per session. The environment needs a POSIX shell, curl, standard system utilities and either `sha256sum` or `shasum`. If the environment defines `env_secret`, provide the same value through `NEST_ENV_SECRET` there.

Bootstrap exchanges a short-lived claim for a session token, downloads the matching embedded client, checks its SHA-256 digest and runs `init`. Use the installed `/tmp/nest` wrapper. Run the printed export command in your shell to use the same directory variables for file operations. The workspace is under `/tmp/nest-ws-<id>/{work,input}`. Bootstrap links `work` and `input` in the current directory if those names are free. Set `NEST_BOOTSTRAP_DIR` to choose a private executable directory in place of `/tmp`.

## Snapshot limits and trust

**Keep credentials outside both seed and work directories.** Nest captures regular files and does not read `.gitignore` rules. It skips symlinks, managed metadata, Git data and common dependency, virtual environment and cache directories.

Review the exact paths before sharing. The preview runs locally, without a daemon, credentials, uploads or workspace changes. It lists included files, exclusions with reasons, sensitive paths and any pending approvals. Check `ready` in the JSON for local checks only. Seed rejects oversized trees, while emit can publish a partial snapshot.

```sh
nest group seed trial --input ./problem --work ./starter --dry-run
nest emit --dry-run --json
```

By default both commands stop before uploading anything if they find likely secrets such as `.env`, `.env.*`, `*.token`, `*.key`, `*.pem`, SSH private key names or private key headers. Even a skipped file's name can be shared by emit. Detection is a precaution and cannot identify every secret. For a reviewed test fixture, repeat `--allow-sensitive PATH` for each exact path shown in the preview. Seed paths begin with `input/` or `work/` (e.g. `--allow-sensitive work/.env.example`). Emit paths are relative to work (e.g. `--allow-sensitive .env.example`). Approval applies only to this invocation.

Seeds enforce an 8 MiB per-file limit by default. Emit skips files over 2 MiB, then drops the largest files until the tree fits 32 MiB and 512 files. `$NEST_WORK_DIR/.nest/skipped` contains every omission. The trace in emit JSON and the pulled metadata contain `skipped_total` and the 64 largest entries in `skipped`. Set `NEST_MAX_FILE_BYTES`, `NEST_MAX_TREE_BYTES` and `NEST_MAX_TREE_FILES` consistently on the daemon and clients to change the limits.

Operator requests use `$NEST_HOME/admin.token` or `NEST_ADMIN_TOKEN`. Session tokens authorize workspace operations, permitted blob transfers and client downloads. Read-only file modes protect against accidental changes. Processes running as the same OS user may still access each other's files and tokens. Use separate accounts or containers for mutually untrusted processes. Review peer files before executing them.

## Verify and package

```sh
go vet ./...
go test ./...
make test
make test-race
make dist
```

`make test` builds the production binary and tests embedded clients and remote bootstrap. `make test-race` requires a supported Go race detector and C compiler. `make dist` produces `dist/nest-<os>-<arch>` for all four targets. Include `dist/LICENSE` and `dist/THIRD_PARTY_NOTICES.txt` when redistributing binaries. Run `make build` when changing the client. A direct `go build ./cmd/nest` on a fresh checkout supports local operations only until the client assets are built.

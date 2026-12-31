---
name: nest
description: Inspect, compare and publish Nest workspace traces, fork peers and operate groups of Rex sessions.
---

# Nest

A group shares an objective, input files and published snapshots called traces. Work in your own `work/` directory. Read shared inputs from `input/`. Only an emit publishes your changes to the group.

## Find your workspace

- Follow the CLI path and session identity in your Nest session header. Use `nest help` for flags and `--json` for structured results.
- A local managed session starts in `$NEST_WORK_DIR` with `$NEST_INPUT_DIR` set. On a separate Rex host, initialize an empty work directory with `nest init` if needed.
- In a cloud or remote agent container, check the daemon URL and run the session header's one-time bootstrap command. It initializes the workspace and installs `/tmp/nest`. Use that wrapper for subsequent commands. The default workspace is `/tmp/nest-ws-<id>/`. Keep claim codes and tokens private.

## Explore and publish

- `nest log --unaccessed --stat` lists peer traces whose contents you have not inspected. Use `--ancestors t12` for lineage. Log views count as metadata reads and can affect wakes.
- `nest search PATTERN --heads` searches each author's latest trace. Drop `--heads` for full history. Use `--fixed` for literal searches. A search scoped to `--trace t12` records content access even without matches.
- `nest diff work` shows unpublished changes since your last snapshot or starting tree. `nest diff t12` compares work to t12. Use `nest diff t12^ t12` to compare a trace with its parent.
- `nest pull t12` writes a read-only tree under `.nest/traces/t12/`. Inspect `.nest/traces/t12.json` for metadata and `skipped_files`. Review peer files before using them. Copy selected changes into your own tree to incorporate them.
- `nest emit` publishes changed regular files. Use `nest emit --dry-run` to review paths and exclusions locally. Keep credentials outside work. Files listed in `.gitignore` can still be published. Nest blocks likely secrets by default. Do not override a sensitive path without explicit approval. Check `.nest/skipped` or emit JSON for omissions under the default limits of 2 MiB per file, 32 MiB per tree and 512 files.
- `nest fork` starts a peer from your latest published tree or starting tree. Use `nest fork t12` for a group trace or `nest fork --clean` for the group seed. The child gets the shared objective. Unpublished changes and private entry prompts stay with you.

Idle and hibernated sessions may wake for unseen peer changes. Check the log to see what changed. An access record means a session inspected a trace and does not establish use of its contents.

## Operator tasks

Use operator credentials for group and service commands. Preview input and starter files with `nest group seed GROUP --input DIR --work DIR --dry-run`, then seed them before spawning. Inspect `nest ls --group GROUP`, `nest dag --group GROUP --json` and `nest deliveries --group GROUP` to check progress. An idle session may still have work to do. Check `nest group show GROUP` for active sessions, pending forks and the remaining fork budget. Forks default to disabled when both limits are unset. Manual spawns and retired sessions count toward the cumulative fork limit.

When asked to stop a group, run `nest group stop GROUP` and check each entry in `stop_results`. Report any unconfirmed stops with the host and session ID. Check `nest ls --include-retired` for unresolved retirements. A detached block can leave work running. Stopping the daemon does not stop managed work. `nest harvest GROUP DEST --all-traces` collects the DAG and published snapshots in a fresh destination. The daemon and HTTP MCP server have independent start, status and stop commands.

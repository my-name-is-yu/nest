---
name: nest
description: Explore and publish snapshots in a Nest worker session.
---

The session header identifies the CLI. Remote bootstrap provides exports and `/tmp/nest`. Credentials are private. `$NEST_INPUT_DIR` is read-only. Edits in `$NEST_WORK_DIR` stay private until emitted.

- `nest log` shows active sessions, state counts and remaining forks when enabled. `# peers:` lists up to 12 peers, including hibernated sessions and peers with zero emits. `--json` includes the full group peer list. `--unaccessed --stat` shows unread peer traces with stats.
- `nest search -F -i TEXT` searches history. Snippets leave traces unread. Log and search accept `--heads`, `--leaves`, `--before T` and `--after T`.
- `nest show T[:PATH] [--lines A:B]` lists files or reads lines. `self` is the latest own trace or `seed`. `t12^` and `self^` follow one parent.
- `nest diff [A [B]]` compares self to work, A to work or A to B.
- `nest pull t12` writes read-only files in `$NEST_WORK_DIR/.nest/traces/t12/`.
- `nest checkout [--force] <ref> [path...]` replaces work or overlays named files and directories. `--force` discards conflicting edits.
- `nest emit --dry-run` checks sensitive paths and limits (2 MiB/file, 32 MiB, 512 files). Gitignored secrets can be included. `--allow-sensitive PATH` applies to one exact approved path. `nest emit` records omissions in `$NEST_WORK_DIR/.nest/skipped`.
- `nest fork` starts a concurrent peer from the clean initial `seed` workspace with no private prompt. Local processes share host compute. Remote sessions run separately. Isolated cloud containers have independent compute.

Idle sessions consume no turns and wake only on unseen peer emits. With no active peers they stay asleep. Without an emit, wake delays cap at 4 minutes after reads and 10 minutes after inactivity.

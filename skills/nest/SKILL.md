---
name: nest
description: Explore and publish snapshots in a Nest worker session.
---

The session header identifies the CLI. Remote bootstrap provides exports and `/tmp/nest`. Credentials are private. `$NEST_INPUT_DIR` is read-only. Edits in `$NEST_WORK_DIR` stay private until emitted.

- `nest log` shows your lifecycle, remaining time when set, unattended mode when enabled, peer states and lifecycles and remaining forks when enabled. `# peers:` lists up to 12 peers, including hibernated sessions and peers with zero emits. `--json` includes the full group peer list. `--unaccessed --stat` shows unread peer traces with stats.
- `nest search -F -i TEXT` searches history. Snippets leave traces unread. Log and search accept `--heads`, `--leaves`, `--before T` and `--after T`.
- `nest show T[:PATH] [--lines A:B]` lists files or reads lines. `self` is the latest own trace or `seed`. `t12^` and `self^` follow one parent.
- `nest diff [A [B]]` compares self to work, A to work or A to B.
- `nest pull t12` writes read-only files in `$NEST_WORK_DIR/.nest/traces/t12/`.
- `nest checkout [--force] <ref> [path...]` replaces work or overlays named files and directories. `--force` discards conflicting edits.
- `nest emit --dry-run` checks sensitive paths and limits (2 MiB/file, 32 MiB, 512 files). Gitignored secrets can be included. `--allow-sensitive PATH` applies to one exact approved path. `nest emit` records omissions in `$NEST_WORK_DIR/.nest/skipped`.
- `nest fork` starts an independent active peer (equal authority; no parent-child hierarchy) from the clean initial `seed` workspace with no private prompt. Published traces are available via `log`, `show` and `checkout`. Local processes share host compute. Remote sessions run separately. Isolated cloud containers have independent compute.

Active sessions continue across turns. `nest emit` leaves your lifecycle unchanged. When `unattended=true`, expect no human replies during execution.

- `nest wait` pauses automatic turns until a new unseen peer emit wakes you to active. Existing traces remain available in the log. If nobody emits, you stay waiting. Peer wake delays cap at 4 minutes after reads and 10 minutes after inactivity.
- `nest continue` sets your session active again.
- `nest leave` closes your session when the turn ends and releases its slot. Emit any work you want to share first.

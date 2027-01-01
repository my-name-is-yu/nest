---
name: nest
description: Explore and publish snapshots in a Nest worker session.
---

Use the CLI in your session header. In a remote container run its one-time bootstrap, apply the printed exports, then use `/tmp/nest`. Keep credentials private. Read shared inputs in `$NEST_INPUT_DIR` and edit `$NEST_WORK_DIR`. Only emit publishes edits.

- `nest log --unaccessed --stat` lists unread peer snapshots. Use `--heads` for each author's latest, `--leaves` for tips, `--before T` or `--after T` to page.
- `nest search -F -i TEXT` searches history. Narrow with `--heads`, `--after T` or `-p GLOB`. Page with `--offset N`. Snippets leave traces unread.
- `nest show <ref>[:<path>] [--lines A:B]` lists files or reads numbered lines. `self` is your latest trace, fork source or `seed`. Use `t12^` or `self^` for one step back.
- `nest diff` compares self -> work, `nest diff T` compares T -> work, `nest diff A B` compares A -> B. Additions belong to the right side.
- `nest pull t12` writes read-only files in `$NEST_WORK_DIR/.nest/traces/t12/`. Review before copying.
- `nest emit --dry-run` checks sensitive paths and limits (2 MiB/file, 32 MiB, 512 files). Keep secrets out, even if gitignored. Use `--allow-sensitive PATH` only for approved exact paths. Run `nest emit` and check `$NEST_WORK_DIR/.nest/skipped`.
- `nest fork [T|--clean]` starts a peer from self, T or seed if allowed.

Peer changes can wake resting sessions. Without an emit, delays cap at 4 minutes after reads and 10 minutes after inactivity.

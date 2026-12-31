---
name: nest
description: Publish and explore Nest v4 workspace traces, fork sessions, and operate Rex groups.
---

Start in `$NEST_WORK_DIR` and read shared inputs from `$NEST_INPUT_DIR`. Remote sessions use the one-time bootstrap in the session header and the installed `/tmp/nest` wrapper. Run `nest init` to initialize a workspace.

- `nest log --unaccessed --stat` lists peer traces whose content you have not inspected. Use `--ancestors t12` for lineage.
- `nest search PATTERN --heads` searches each author's latest trace. Drop `--heads` for full history. Use `--fixed` for literal text.
- `nest diff work` shows local changes since your last snapshot or starting tree. `nest diff t12` compares work to t12. Use two references to choose direction explicitly.
- `nest pull t12` writes a read-only tree under `work/.nest/traces/t12/` with adjacent `t12.json` metadata.
- `nest emit` publishes changed regular files. Keep secrets outside work. Check `work/.nest/skipped` for files omitted to meet the 2 MiB per file, 32 MiB total and 512 file limits.
- `nest fork [self|t12|--clean]` starts a peer from your latest snapshot or starting tree, a group trace, or the group seed. The child receives no private prompt.

Resting sessions may wake on unseen peer changes. Run `nest help` for filters and operator commands.

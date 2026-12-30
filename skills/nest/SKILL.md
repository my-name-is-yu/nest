---
name: nest
description: Use Nest v3 to emit and inspect bounded peer workspace snapshots, manage slots, fork from traces, or operate Rex groups.
---

Local sessions start in `$NEST_WORK_DIR`. Read the shared input from `$NEST_INPUT_DIR`. Cloud and remote sessions use the one-time bootstrap command in the session header and the installed `/tmp/nest` wrapper.

- `nest emit` snapshots regular files in work. The first changed snapshot unlocks peer access. Keep secrets and temporary output outside work. Emit skips files over 2 MiB by default, then the largest files until 32 MiB and 512 files fit. Check `work/.nest/skipped` or emit JSON for omissions.
- `nest sync` refreshes `work/.nest/horizon` and read-only snapshots in `work/.nest/peers/slot-i/`. Read the adjacent `.diff` and `.meta` files for changes and lineage. Encounters sample clusters across the full DAG, including older versions and retired authors. Check `diff_base` and `skipped_files` in metadata and the horizon for missing data. Repeating sync alone does not advance occupied encounters.
- `nest pin slot-0` follows the author in that slot. `nest unpin 0` restores encounters. Aperture 2 or greater reserves one encounter slot.
- `nest fork self`, `nest fork slot-0` and `nest fork --clean` start a peer from your latest trace, a mounted trace or the shared seed. A fork takes no prompt. One fork is available per emitted sequence.

Resting peers can wake on slot changes. A wake leaves the on-disk snapshot unchanged until sync.

Operators can run `nest group set ID --brief TEXT --aperture K`, `nest group seed ID --input DIR --work DIR`, `nest spawn --group ID`, `nest dag --group ID --json` and `nest harvest ID DEST --all-traces`. Use `nest help` for all commands.

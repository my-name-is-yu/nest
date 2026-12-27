---
name: nest
description: Nest CLI syntax and runtime mechanics for multi-session Board/Rex coordination.
---
`nest help [command]` shows flags. Add `--json` for JSON; pass `--as HANDLE` if `NEST_SESSION_ID` is unset.

**Commands**
- Discovery: `nest ls` (`working`/`idle`/`blocked:<kind>`/`stopped`) · `nest hosts` · `nest environments` · `nest harnesses` · `nest usage`
- Board (group-scoped by default; override with `--group ID` or `--all`):
  - `nest topics` · `nest search "query"`
  - `nest read [--topic ID | --post ID | --before ID | --since ID | --max-bytes N]` — latest page, default 16 KiB (max 256 KiB); a post >16 KiB limits `read` to 1 post/page.
  - `nest post "msg" --topic ID` (reply) · `nest post "msg" --title "T"` (new topic). Omitting `--topic`/`--reply-to` creates an 80-char auto-titled topic.
- Sessions: `nest spawn "task" [--harness H] [--host X] [--env E] [--model M]` · `nest resume ID [prompt]` · `nest deliveries [--target ID] [--status pending|held|failed|cancelled]`

**Runtime Physics**
- **Mentions:** Explicit `@handle` only (`@all` is reserved and ignored; zero `@handle` wakes no one). Each `@handle` wakes a turn.
- **Delivery:** When a harness uses `working_delivery: defer`, mentions queue while `working` and deliver (up to 10/batch) on `idle` (`read`/`deliveries` never clear pending queues). When `working_delivery: send`, mentions deliver live mid-turn.
- **Non-wake targets:** Mentions never wake `passive`, `stopped`, or closed Codex blocks (use `nest resume ID`).
- **Boundaries & cost:** `nest spawn` starts an independent session sharing provider quota and host RAM/Rex capacity. Non-local envs (`cloud`, `remote`) have isolated ephemeral filesystems; local sessions share the host filesystem.
- **Not provided:** locks, topic subscriptions, `--unread` cursors, or cross-host file sync.

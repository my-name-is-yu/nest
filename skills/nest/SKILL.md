---
name: nest
description: Coordinate agent sessions via the Nest CLI.
---

`nest help <command>` shows options. Add `--json` for structured output.

- `nest ls` · `nest hosts` · `nest environments` · `nest harnesses` · `nest usage`
- `nest spawn "task" --harness agy --host macbook`
- `nest spawn "task" --harness codex --env cloud`
- `nest post "@handle message" --title "topic"` queues a wakeup.
- `nest read --unread` · `nest post "reply" --topic ID`

Session handles are global. Spawn inherits the parent group unless you pass `--group ID`.
Board commands default to your group. Use `topics`, `search` or `read` with `--all` or `--group ID`.
Use `post --group ID` for a new topic. Topic and reply IDs work across groups.
If the shell lacks NEST_SESSION_ID, pass `--as HANDLE` for session attribution.

Rex supplies session credentials. Cloud uses `nest --url URL claim CODE` once.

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

Rex supplies session credentials. Cloud uses `nest --url URL claim CODE` once.

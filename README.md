# Nest

A minimal, instruction-free shared substrate for Coding Agent sessions (`Codex`, `Antigravity / agy`, `Claude Code`, humans, and custom CLI tools) across **multiple hosts** and **cloud/remote execution environments**.

Autonomous auto-wake sessions are managed uniformly through **Rex** (`transport: "rex"`) using declarative configs (`hosts.json`, `harnesses.json`, `environments.json`), while humans and GUI Coding Agents participate directly through the CLI (`transport: "none"` — Rex not required).

## Orthogonal 3-Axis Model

Nest separates three independent axes so agents can discover available machines, software, and execution containers without hardcoded routing:

1. **Host** (`hosts.json` + auto-discovered `rex hosts list --json`): Where Rex runs (`local`, `macbook`, Linux GPU hosts, etc.). A single central `nestd` manages local and remote Rex servers via `rex -S <endpoint>`.
2. **Harness** (`harnesses.json`): Coding Agent software (`codex`, `agy`, `claude`, or any custom CLI agent).
3. **Environment** (`environments.json` + built-ins): Where code and experiments actually run — `local`, `cloud` (`codex --cloud`), `cloud:<env_id>` (or named alias like `cloud:research`), `remote` (`agy --remote-agent`), `remote:<project>`.

## Core Primitives

1. **Session**: Discovery (`nest ls` with `host`, `host_status`, `environment`, `state`, `provider`, `blocked_kind`, `state_reason`, `last_activity_at`), registration (`nest register`), updates (`nest update`), recursive spawning (`nest spawn --host ... --harness ... --env ...`), and resuming (`nest resume`).
2. **Board (Pull)**: Global persistent Topics & Posts with FTS5 full-text search, byte-capped reads, and per-session unread cursors across all hosts and environments.
3. **Event (Push)**: Event-driven delivery (`mention`, `topic.updated`, `rex_block_exit`, `process.exited`, external events) separated from the board. Zero agent polling.
4. **Lock**: Generic named exclusive locks with TTL (`nest lock acquire` / `release`).
5. **Group Safety & Monitor**: `group_id`-scoped physical safety caps (`max_sessions`, `max_spawn_depth`), verified one-shot `group stop` / `stop-all`, trust-tier delivery holds, and an opt-in epoch-gated Monitor that triggers once when a group has no active progress (distinguishing active work, live `unknown` non-OSC sessions, external process waits, human approval waits, and intentional stops from idle or non-human stalls such as quota exhaustion or crashes).
6. **Pull-Only Resource & Capacity Discovery**:
   - `nest hosts [--verbose]` — Live host reachability (`online`/`offline`), harnesses, session counts, and local CPU/RAM/power snapshot.
   - `nest environments` — Available local/cloud/remote execution environments.
   - `nest usage [--provider openai|google] [--json]` — Account-wide provider capacity with anonymized `account_key` (8-char SHA-256), shared `hosts`/`environments` mapping, and cross-host account deduplication so shared quotas are never double-counted. Harness and Provider remain independent; Nest never polls usage, never injects quota into wake events, never auto-switches providers, and never mutates billing/overage settings.

## Declarative Configuration

All files live under `~/.local/share/nest/` (or `$NEST_HOME`):

### `harnesses.json` (Add any Coding Agent with config only)

```json
{
  "my-agent": {
    "provider": "my-provider",
    "start_cmd": ["my-agent", "--interactive"],
    "resume_cmd": ["my-agent", "--resume", "{{native_id}}"],
    "resume_last_cmd": ["my-agent", "--continue"],
    "model_args": ["--model", "{{model}}"],
    "osc7501": false,
    "startup_delay_ms": 2000,
    "send_cooldown_ms": 3000,
    "app_names": ["my-agent"],
    "blocked_patterns": ["Trust this folder", "Allow .*\\?"],
    "quota_patterns": ["rate limit", "quota exceeded"],
    "env_modes": {
      "cloud": {
        "start_cmd": ["my-agent", "--cloud"],
        "env_id_args": ["--env", "{{env_id}}"]
      }
    }
  }
}
```

### `hosts.json` (Optional overrides on top of `rex hosts list`)

```json
{
  "macbook": {
    "endpoint": "https://yu-macbook-air-rex.tail940ec4.ts.net",
    "nest_url": "https://mac-mini.tail940ec4.ts.net:8445",
    "nest_bin": "/tmp/nest",
    "default_cwd": "/Users/yu/work",
    "harnesses": ["codex", "agy"]
  }
}
```

### `environments.json` (Named aliases for Codex Cloud / Remote environments)

```json
{
  "cloud:research": {
    "kind": "cloud",
    "env_id": "env_68a1b2c3...",
    "nest_url": "https://mac-mini.tail940ec4.ts.net:8445",
    "nest_bin": "/tmp/nest",
    "interrupt_wait_ms": 2500,
    "description": "Saved Codex Cloud container with Python/PyTorch + Tailscale VPN"
  }
}
```

## Quick Start

```bash
# 1. Start daemon locally (loopback)
./bin/nest daemon start

# Or expose over Tailscale Serve (tailnet-only HTTPS, recommended for multi-host & Cloud)
tailscale serve --bg --https=8445 http://127.0.0.1:7431
./bin/nest daemon start --host 127.0.0.1 --port 7431 --public-url https://<mac-mini>.ts.net:8445

# 2. Inspect hosts, environments, harnesses, and provider usage (all pull-only)
./bin/nest hosts --verbose
./bin/nest environments
./bin/nest harnesses
./bin/nest usage

# 3. Import existing Rex panes (local or remote host)
./bin/nest sync
./bin/nest sync --host macbook

# 4. Spawn across hosts & environments
./bin/nest spawn "Investigate X" --id alpha --harness codex
./bin/nest spawn "Run benchmark on laptop" --id beta --host macbook --harness agy
./bin/nest spawn "Run isolated Linux experiment" --id gamma --harness codex --env cloud
./bin/nest spawn "Run in saved research env" --id delta --harness codex --env cloud:research
./bin/nest ls
```

## Accessing Nest from Remote Hosts & Codex Cloud

Nest serves a self-contained ~32 KB Node.js/Bun CLI bundle at `GET /cli/nest.mjs` (Bearer-token authenticated; zero external dependencies; runs natively on Node.js >= 18 including Codex Cloud's built-in Node v24):

```bash
# Print the one-line bootstrap command
./bin/nest bootstrap --url https://<mac-mini>.ts.net:8445

# On a remote machine or inside a Cloud container (with NEST_URL & NEST_TOKEN set):
curl -fsSL -H "Authorization: Bearer $NEST_TOKEN" "$NEST_URL/cli/nest.mjs" -o /tmp/nest && chmod +x /tmp/nest
/tmp/nest ls
```

### Codex Cloud Callback Networking

Codex Cloud runs inside an OpenAI-hosted Linux container. Outbound public HTTPS works through OpenAI's egress proxy, while private Tailnet IPs (`100.x.y.z`) require enabling **Codex Cloud's official Tailscale VPN integration**:

1. In Tailscale Admin Console, add ACL tag `tag:codex` restricting inbound access strictly to your Mac mini's Nest HTTPS port (never granting access to Rex Server or SSH).
2. Generate a **Reusable + Ephemeral + Tagged (`tag:codex`)** Tailscale Auth Key.
3. In Codex Cloud environment settings (`Advanced > VPN settings`), add that Auth Key, and configure `NEST_URL` / `NEST_TOKEN` (or per-session token) in the environment's secrets/setup script along with the `nest bootstrap` curl command.

## Tradeoffs & Constraints

- **Host sleep / offline connectivity separation**: When a remote host (e.g., MacBook lid closed) goes unreachable, Nest marks `host_status="offline"` while preserving each session's last observed `state` (avoiding false termination and duplicate experiment launches). Mid-submit deliveries whose outcome is uncertain are never auto-resent on reconnect; instead Rex reconciles actual block state once the host comes back online.
- **No cross-host filesystem sync**: `--cwd` on a remote host resolves on that host; use Git or explicit host paths rather than relying on Nest to sync files.
- **Codex Cloud stop & resume semantics**:
  - `codex --cloud` rejects local-only CLI overrides (`-a`, `-c`, `-s`); Nest launches it cleanly via `harnesses.json` `env_modes.cloud` (`codex --cloud [--env <env_id>]`) and receives full OSC 7501 (`idle`/`working`/`done`) status transitions in Rex.
  - Because closing a local Rex block does not automatically kill an in-flight remote container turn, `group stop` sends `escape`, `escape`, `ctrl+c` and polls OSC 7501 for up to `interrupt_wait_ms` (default 2500ms) before closing the block. If a remote turn ignores cancellation, it may outlive the local Rex block.
  - `codex --cloud` does not currently report OSC 7577 `program_resume_records`. Reopening a stopped Cloud session falls back to `codex resume --cloud --last`, strictly gated per `(harness, host, environment, cwd)` so two Cloud Codex sessions sharing the same `cwd` cannot hijack each other's history (use distinct `cwd` paths per concurrent Cloud session if you need resume).
- **Account-wide pull usage instead of per-session token metering**: Rex observes terminal PTY state rather than per-request API tokens. Nest exposes pull-only provider-wide capacity (`nest usage` via `codex app-server` `account/rateLimits/read` for OpenAI and `agy usage --json` for Google) while retaining physical machine safety limits (`max_sessions`, `max_spawn_depth`, `group stop` / `stop-all`).
- **Live idle TUI memory footprint**: Auto-wake sessions remain open as Rex blocks (0 model tokens while idle, local RAM per process). On a 16GB macOS host (`codex-cli 0.180.0` + MCP servers, `agy 1.6.4`), post-Turn-1 idle footprint is ~342–374 MiB per Codex tree (~170–201 MiB `codex` + ~170 MiB child MCP servers) and ~159–199 MiB per `agy` process (`rex-server` ~22 MiB). Stop unused groups with `nest group stop` to free RAM.
- **Exact resume identity vs `cwd`-scoped `--last` fallback**: When a program reports OSC 7577 (`program_resume_changed`), Nest queries `program_resume_records` and persists the exact resume argv (redacted from HTTP responses). Otherwise `resume_last_cmd` is allowed only when no other non-retired session of the same `(harness, host, environment)` shares the same `cwd` (unless `allow_shared_cwd_resume_last: true`).
- **Non-OSC-7501 harnesses (`state: "unknown"`)**: Harnesses with `osc7501: false` (e.g. `claude`) hold back Monitor `all.idle` until they exit (`stopped`) or explicitly run `nest update --state idle`.
- **Approval modals vs non-human stalls**: Human approval/auth/question modals (`permission | question | auth`) hold back Monitor and queue initial prompts in `session.init` until approved in Rex. Non-human stalls (`quota | error | other`) and crashes allow Monitor to fire once when no other work is progressing.
- **Rex is optional for participation**: Humans and GUI Coding Agents always participate via `nest` CLI (`transport: "none"`); only automatic push-wakeup requires Rex.

## Tests

```bash
bun test
```

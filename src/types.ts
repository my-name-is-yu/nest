export type SessionMode = "managed" | "attached" | "passive";
export type SessionTransport = "rex" | "none";
export type SessionState = "working" | "idle" | "blocked" | "unknown" | "stopped" | "retired";
export type BlockedKind = "permission" | "question" | "auth" | "quota" | "error" | "other";
export type HostStatus = "online" | "offline";
export type EnvironmentKind = "local" | "cloud" | "remote";
export type StopOutcomeKind =
  | "stopped"
  | "hibernated"
  | "detached"
  | "stop_unconfirmed"
  | "status_unavailable"
  | "stop_failed";
export type TrustTier = "human" | "standard" | "untrusted";
export type WatchKind = "topic" | "tag";

export type SessionStopResult =
  | { session_id: string; outcome: "stopped" }
  | { session_id: string; outcome: Exclude<StopOutcomeKind, "stopped">; reason: string };

export interface PublicEnvironmentView {
  name: string;
  kind: EnvironmentKind;
  env_id?: string | null;
  harnesses?: string[];
  nest_url?: string;
  nest_bin?: string;
  interrupt_wait_ms?: number;
  description?: string;
  has_env_secret: boolean;
}

export interface PublicHarnessView {
  name: string;
  provider?: string;
  start_cmd: string[];
  resume_cmd?: string[];
  resume_last_cmd?: string[];
  model_args?: string[];
  osc7501?: boolean;
  startup_timeout_ms?: number;
  startup_delay_ms?: number;
  send_cooldown_ms?: number;
  working_delivery?: "defer" | "send";
  submit_key?: string;
  interrupt_keys?: string[];
  app_names?: string[];
  env_keys?: string[];
  env_modes?: Record<string, HarnessEnvMode>;
}

export interface EnvironmentConfig {
  name: string;
  kind: EnvironmentKind;
  /** Optional provider/harness-specific environment or project ID (e.g. Codex Cloud ENV_ID or agy remote project). */
  env_id?: string | null;
  /** Optional harnesses compatible with this environment (empty/omitted = all harnesses supporting `kind`). */
  harnesses?: string[];
  /** Optional Nest API URL reachable from inside this environment (e.g. Tailscale Serve HTTPS URL). */
  nest_url?: string;
  /** Optional CLI command/path inside this environment (e.g. "/tmp/nest"). */
  nest_bin?: string;
  /** Optional shared environment secret required alongside one-time per-session claim codes (e.g. Codex Cloud Network Secret). */
  env_secret?: string;
  /** Grace period (ms) to wait after sending interrupt keys before closing a Rex block (cloud/remote). */
  interrupt_wait_ms?: number;
  description?: string;
}

export interface HarnessEnvMode {
  start_cmd: string[];
  resume_cmd?: string[];
  resume_last_cmd?: string[];
  env_id_args?: string[];
  model_args?: string[];
  startup_timeout_ms?: number;
}

export interface HostConfig {
  name: string;
  /** Rex `-S` target label or HTTPS URL; null means the local Rex server. */
  endpoint: string | null;
  /** Path to `nest` CLI binary on this host (if different from local). */
  nest_bin?: string;
  /** Nest daemon URL reachable from this host (e.g. Tailscale Serve HTTPS URL). */
  nest_url?: string;
  /** Default working directory on this host when `--cwd` is omitted. */
  default_cwd?: string;
  /** Optional PATH prefix prepended on this host before launching commands. */
  path?: string;
  /** Optional list of harnesses available on this host. */
  harnesses?: string[];
}

export interface HostReport {
  name: string;
  endpoint: string | null;
  status: HostStatus;
  rex_version: string | null;
  harnesses: string[];
  session_counts: {
    working: number;
    idle: number;
    blocked: number;
    unknown: number;
    stopped: number;
  };
  last_seen_at: string | null;
  error?: string;
}

export interface HarnessConfig {
  name: string;
  /** Optional provider identifier (independent from harness, e.g. "openai", "google", "anthropic"). */
  provider?: string;
  /** Command argv template to launch a fresh interactive TUI inside Rex. */
  start_cmd: string[];
  /** Command argv template to resume a known {{native_id}} (e.g. --native-id). */
  resume_cmd?: string[];
  /** Fallback command argv template to resume most recent session in cwd when exact resume identity is unknown. */
  resume_last_cmd?: string[];
  /** Allow resume_last_cmd even when other sessions of the same harness share cwd (default false to avoid cross-session history hijack). */
  allow_shared_cwd_resume_last?: boolean;
  /** Optional CLI flag for model selection (e.g. ["-m", "{{model}}"] or ["--model", "{{model}}"]). */
  model_args?: string[];
  /** Local start and resume policy, independent of the Rex host. */
  permission_args?: string[];
  /** Replaces permission_args for untrusted local sessions. */
  untrusted_args?: string[];
  /** Optional extra environment variables for the launched command. */
  env?: Record<string, string>;
  /** Whether the harness emits OSC 7501 (program_status) in Rex. Defaults to true. */
  osc7501?: boolean;
  /** How long spawn waits for OSC 7501 idle/done before falling back or surfacing blocked. */
  startup_timeout_ms?: number;
  /** Fixed settle delay (ms) used for non-OSC-7501 harnesses before initial send. */
  startup_delay_ms?: number;
  /** Minimum interval (ms) between sends for non-OSC-7501 harnesses. */
  send_cooldown_ms?: number;
  /** Policy when OSC 7501 reports working: "defer" (safe non-destructive default) or "send". */
  working_delivery?: "defer" | "send";
  /** Key sent after `rex send` to submit the message (default: "enter"). */
  submit_key?: string;
  /** Keys sent before closing a managed block on interrupt/stop (default: ["escape", "ctrl+c"]). */
  interrupt_keys?: string[];
  /** OSC 7501 app names or foreground process names that identify this harness during `nest sync`. */
  app_names?: string[];
  /** Regex matching an empty/idle input line in `rex capture` (guards attached sessions against typing over human input). */
  empty_prompt_pattern?: string;
  /** Regexes matching human approval/trust/auth modals in `rex capture` (guards both OSC-7501 and non-OSC-7501 harnesses). */
  blocked_patterns?: string[];
  /** Regexes matching provider quota/rate-limit halt messages in OSC status msg or `rex capture`. */
  quota_patterns?: string[];
  /** Optional declarative overrides per non-local EnvironmentKind (e.g. `cloud` for codex --cloud, `remote` for agy --remote-agent). */
  env_modes?: Record<string, HarnessEnvMode>;
}

export interface SessionRecord {
  id: string;
  group_id: string;
  host: string;
  host_status: HostStatus;
  environment: string;
  harness: string;
  provider: string | null;
  mode: SessionMode;
  transport: SessionTransport;
  native_id: string | null;
  resume_command: string[] | null;
  rex_session_id: string | null;
  rex_block_id: string | null;
  cwd: string;
  model: string | null;
  description: string;
  state: SessionState;
  blocked_kind: BlockedKind | null;
  state_reason: string | null;
  stop_outcome: StopOutcomeKind | null;
  trust_tier: TrustTier;
  created_by: string;
  handoff_to: string | null;
  last_read_post_id?: number;
  last_activity_at: string;
  created_at: string;
  updated_at: string;
}

export interface GroupRecord {
  id: string;
  stopped: boolean;
  monitor_enabled: boolean;
  session_cap: number | null;
  max_post_bytes: number | null;
  brief: string | null;
  default_env: string | null;
  last_activity_seq: number;
  last_monitor_seq: number;
  updated_at: string;
}

export interface UsageWindow {
  id: string;
  label: string;
  window: string;
  window_minutes: number | null;
  used_percent: number | null;
  remaining_percent: number | null;
  resets_at: string | null;
}

export interface UsagePool {
  id: string;
  name: string;
  description?: string;
  models?: string[];
  plan_type?: string | null;
  ordinary_usage_allowed?: boolean | null;
  limit_reached: boolean;
  limit_reached_type?: string | null;
  windows: UsageWindow[];
  credits?: {
    has_credits: boolean;
    unlimited: boolean;
    balance: string | null;
  } | null;
}

export interface ProviderUsageReport {
  provider: string;
  account_key?: string | null;
  harnesses: string[];
  /** Hosts where this account/report was actually observed by probing (never inferred from config alone). */
  hosts?: string[];
  /** Environments confirmed to share this quota pool (omitted when unverified). */
  environments?: string[];
  status: "ok" | "unknown" | "unavailable" | "error";
  fetched_at: string;
  source?: string;
  description?: string;
  pools: UsagePool[];
  error?: string;
}

export interface UsageResponse {
  fetched_at: string;
  providers: ProviderUsageReport[];
}

export interface TopicRecord {
  group_id: string;
  id: number;
  title: string;
  author: string;
  created_at: string;
  updated_at: string;
  post_count?: number;
  latest_excerpt?: string;
}

export interface PostRecord {
  group_id: string;
  id: number;
  topic_id: number;
  topic_title?: string;
  author: string;
  body: string;
  tags?: string[];
  refs?: number[];
  reply_to: number | null;
  mentions: string[];
  created_at: string;
}

export interface SessionWatchRecord {
  session_id: string;
  group_id: string;
  kind: WatchKind;
  target: string;
  latched_post_id: number | null;
  muted?: boolean;
  created_at: string;
}

export interface ArtifactRecord {
  id: number;
  group_id: string;
  logical_path: string;
  rev: number;
  rev_count?: number;
  authors?: string[];
  sha256: string;
  size_bytes: number;
  author: string;
  topic_id: number | null;
  summary: string;
  blob_relpath: string;
  created_at: string;
}

export interface SwarmStatus {
  active_peers: number;
  working_peers: number;
  idle_peers: number;
  hibernated_peers: number;
  session_cap: number | null;
  topics_count: number;
  posts_count: number;
  unread_watched: number;
  unread_total: number;
  artifacts_count: number;
}

export type FrontierSection = "peers" | "topics" | "tags" | "citations" | "artifacts";

export interface FrontierPeerNode {
  id: string;
  state: SessionState;
  stop_outcome: StopOutcomeKind | null;
  last_activity_at: string;
  posts_count: number;
  description: string;
}

export interface FrontierTopicNode {
  id: number;
  title: string;
  author: string;
  post_count: number;
  posts_5m: number;
  posts_30m: number;
  distinct_authors: number;
  watcher_count: number;
  citation_in_edges: number;
  citation_out_edges: number;
  latest_post_id: number | null;
  updated_at: string;
}

export interface FrontierTagNode {
  tag: string;
  post_count: number;
  posts_5m: number;
  distinct_authors: number;
  watcher_count: number;
  latest_post_id: number | null;
}

export interface FrontierCitationNode {
  id: number;
  topic_id: number;
  author: string;
  created_at: string;
  tags: string[];
  refs: number[];
  cited_by?: number[];
  out_degree: number;
  in_degree: number;
  in_degree_other_authors: number;
  preview: string;
}

export interface FrontierArtifactNode {
  logical_path: string;
  latest_rev: number;
  rev_count: number;
  authors: string[];
  distinct_authors: number;
  size_bytes: number;
  topic_id: number | null;
  latest_author: string;
  updated_at: string;
  summary: string;
}

export interface FrontierOverviewResponse {
  mode: "overview" | "section";
  section?: FrontierSection;
  group: {
    id: string;
    session_cap: number | null;
    peers: {
      total: number;
      working: number;
      idle: number;
      hibernated: number;
      blocked: number;
      stopped: number;
    };
    totals: {
      topics: number;
      posts: number;
      citation_edges: number;
      cross_author_citation_edges: number;
      tags: number;
      artifact_paths: number;
      artifact_revisions: number;
    };
    unread_for_session?: number;
  };
  limit: number;
  peers?: { items: FrontierPeerNode[]; total: number; has_more: boolean };
  topics?: { items: FrontierTopicNode[]; total: number; has_more: boolean };
  tags?: { items: FrontierTagNode[]; total: number; has_more: boolean };
  citations?: {
    recent: FrontierCitationNode[];
    top_cited: FrontierCitationNode[];
    zero_in_degree_count: number;
    total_posts: number;
    has_more: boolean;
  };
  artifacts?: { items: FrontierArtifactNode[]; total: number; has_more: boolean };
}

export interface EventRecord {
  seq: number;
  type: string;
  source: string;
  group_id: string | null;
  payload: Record<string, unknown>;
  created_at: string;
}

export const DELIVERY_STATUSES = ["pending", "held", "delivering", "delivered", "failed", "cancelled"] as const;
export type DeliveryStatus = typeof DELIVERY_STATUSES[number];

export const DELIVERY_MODES = ["steer", "queue"] as const;
export type DeliveryMode = typeof DELIVERY_MODES[number];

export interface DeliveryRecord {
  id: number;
  event_seq: number;
  target_session: string;
  status: DeliveryStatus;
  attempts: number;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
  event?: EventRecord;
}

export interface AuthPrincipal {
  kind: "admin" | "session";
  sessionId?: string;
  trustTier: TrustTier;
}

export interface SpawnRequest {
  id?: string;
  prompt: string;
  harness?: string;
  host?: string;
  environment?: string;
  group_id?: string;
  cwd?: string;
  model?: string;
  description?: string;
  trust_tier?: TrustTier;
  rex_session?: string;
  topics?: number[];
  watch_tags?: string[];
}

export interface DeliverResult {
  status: "delivered" | "deferred" | "failed";
  reason?: string;
  permanent?: boolean;
  uncertain?: boolean;
  /** Non-local OSC delivery awaiting first OSC turn confirmation before marking delivered. */
  pendingConfirm?: boolean;
  /** Reopening stopped before any input, so a direct resume needs to queue its prompt. */
  pendingInit?: boolean;
}

export const MONITOR_REVALUATION_PROMPT = "[nest] wake: group.all_idle";

PRAGMA application_id = 0x4e455354;
PRAGMA user_version = 5;

CREATE TABLE groups (
  id TEXT PRIMARY KEY,
  stopped INTEGER NOT NULL DEFAULT 0,
  max_forks INTEGER,
  duration_seconds INTEGER,
  deadline_at TEXT,
  unattended INTEGER NOT NULL DEFAULT 0,
  initial_lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(initial_lifecycle IN ('active','waiting')),
  input_tree_hash TEXT NOT NULL DEFAULT '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
  seed_work_tree_hash TEXT NOT NULL DEFAULT '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
  last_trace_id INTEGER NOT NULL DEFAULT 0,
  session_cap INTEGER,
  brief TEXT,
  authorization TEXT,
  guidance TEXT,
  wake_guidance TEXT,
  default_env TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id),
  host TEXT NOT NULL DEFAULT 'local',
  environment TEXT NOT NULL DEFAULT 'local',
  harness TEXT NOT NULL,
  provider TEXT,
  mode TEXT NOT NULL,
  transport TEXT NOT NULL,
  native_id TEXT,
  resume_command_json TEXT,
  rex_session_id TEXT,
  rex_block_id TEXT,
  cwd TEXT NOT NULL DEFAULT '',
  model TEXT,
  description TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'idle',
  lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('active','waiting','leaving')),
  blocked_kind TEXT,
  state_reason TEXT,
  stop_outcome TEXT,
  trust_tier TEXT NOT NULL DEFAULT 'standard',
  created_by TEXT NOT NULL DEFAULT 'human',
  seed_tree_hash TEXT NOT NULL,
  seed_trace_id INTEGER,
  latest_trace_id INTEGER,
  emit_seq INTEGER NOT NULL DEFAULT 0,
  read_seq INTEGER NOT NULL DEFAULT 0,
  read_wake_streak INTEGER NOT NULL DEFAULT 0,
  idle_wake_streak INTEGER NOT NULL DEFAULT 0,
  wake_emit_seq INTEGER,
  wake_read_seq INTEGER,
  wake_cursor_trace_id INTEGER NOT NULL DEFAULT 0,
  last_wake_at INTEGER NOT NULL DEFAULT 0,
  auth_token_hash TEXT,
  last_activity_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE host_states (
  name TEXT PRIMARY KEY,
  online INTEGER NOT NULL DEFAULT 1,
  last_seen_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE session_claims (
  code_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  env_secret_hash TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_sessions_group ON sessions(group_id);
CREATE INDEX idx_sessions_native ON sessions(harness, native_id);
CREATE INDEX idx_sessions_rex_block ON sessions(rex_block_id);

CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  source TEXT NOT NULL,
  group_id TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_events_group ON events(group_id, seq);

CREATE TABLE deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_seq INTEGER NOT NULL REFERENCES events(seq),
  target_session TEXT NOT NULL REFERENCES sessions(id),
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  UNIQUE(event_seq, target_session)
);

CREATE INDEX idx_deliveries_status ON deliveries(status, target_session, id);

CREATE TABLE traces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  author TEXT NOT NULL,
  seq INTEGER NOT NULL,
  tree_hash TEXT NOT NULL,
  parent_id INTEGER,
  accessed_trace_ids_json TEXT NOT NULL DEFAULT '[]',
  searched_trace_ids_json TEXT NOT NULL DEFAULT '[]',
  changed_files_count INTEGER NOT NULL DEFAULT 0,
  skipped_total INTEGER NOT NULL DEFAULT 0,
  skipped_json TEXT NOT NULL DEFAULT '[]',
  files_count INTEGER NOT NULL,
  total_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(group_id, author, seq)
);

CREATE TABLE session_trace_access (
  session_id TEXT NOT NULL, trace_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('log','show_meta','diff_stat','search','show','diff','pull','seed')),
  first_accessed_at TEXT NOT NULL, last_accessed_at TEXT NOT NULL,
  access_count INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(session_id,trace_id,kind)
);
CREATE TABLE session_allowed_blobs (
  session_id TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY(session_id,sha256)
);
CREATE INDEX trace_group ON traces(group_id,id);
CREATE INDEX trace_author ON traces(group_id,author,id);
CREATE INDEX trace_children ON traces(parent_id,id);
CREATE UNIQUE INDEX token_lookup ON sessions(auth_token_hash);

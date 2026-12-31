import { EMPTY_TREE_HASH } from "../src/cas.ts";
import type { NestStore } from "../src/store.ts";

export const workspaceDefaults = {
  seed_tree_hash: EMPTY_TREE_HASH,
  seed_trace_id: null,
  latest_trace_id: null,
  emit_seq: 0,
  empty_wake_streak: 0,
  emitted_in_current_turn: 0,
  env_cursor_trace_id: 0,
  last_wake_at: 0,
};

export function queueWake(store: NestStore, target_session: string, delivery_mode?: "steer" | "queue") {
  // Transport fixtures need an actual unseen change for a queued wake to be valid.
  const group = store.session(target_session).group_id;
  const trace = store.db
    .query(
      `INSERT INTO traces(group_id,author,seq,tree_hash,files_count,total_bytes,created_at)
    SELECT ?, 'test-peer', count(*)+1, ?,0,0,? FROM traces`,
    )
    .run(group, EMPTY_TREE_HASH, new Date().toISOString());
  store.db.query("UPDATE groups SET last_trace_id=? WHERE id=?").run(trace.lastInsertRowid, group);
  store.db
    .query(
      `INSERT INTO session_trace_access SELECT id,?,'log',?,?,1 FROM sessions WHERE group_id=? AND id<>?`,
    )
    .run(trace.lastInsertRowid, "now", "now", group, target_session);
  store.emitTargetedEvent({
    target_session,
    type: "workspace.wake",
    source: "system",
    source_trust_tier: "human",
    payload: { delivery_mode, trace_id: Number(trace.lastInsertRowid) },
  });
}

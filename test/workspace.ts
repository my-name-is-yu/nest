import { EMPTY_TREE_HASH } from "../src/cas.ts";
import type { NestStore } from "../src/store.ts";

export const genesis = {
  seed_tree_hash: EMPTY_TREE_HASH,
  seed_trace_id: null,
  latest_trace_id: null,
  emit_seq: 0,
  last_fork_emit_seq: 0,
  empty_wake_streak: 0,
  emitted_in_current_turn: 0,
  last_encounter_rotated_at: 0,
  last_wake_at: 0,
};

// Runtime fixtures inject a delivery independently of the slot selection tests.
export function queueWake(store: NestStore, target_session: string, delivery_mode?: "steer" | "queue") {
  store.emitTargetedEvent({
    target_session,
    type: "workspace.wake",
    source: "system",
    source_trust_tier: "human",
    payload: { reason: "pin_updated(slot-0)", delivery_mode },
  });
}

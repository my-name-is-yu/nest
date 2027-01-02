package model

import (
	"encoding/json"
	"fmt"
)

// Session is a value snapshot. ResumeCommand may contain credentials.
type Session struct {
	ID                string   `json:"id"`
	GroupID           string   `json:"group_id"`
	Host              string   `json:"host"`
	HostStatus        string   `json:"host_status"`
	Environment       string   `json:"environment"`
	Harness           string   `json:"harness"`
	Provider          string   `json:"provider"`
	Mode              string   `json:"mode"`
	Transport         string   `json:"transport"`
	NativeID          string   `json:"native_id"`
	ResumeCommand     []string `json:"-"`
	Guidance          string   `json:"-"`
	RexSessionID      string   `json:"rex_session_id"`
	RexBlockID        string   `json:"rex_block_id"`
	CWD               string   `json:"cwd"`
	Model             string   `json:"model"`
	Description       string   `json:"description"`
	State             string   `json:"state"`
	Lifecycle         string   `json:"lifecycle"`
	BlockedKind       string   `json:"blocked_kind"`
	StateReason       string   `json:"state_reason"`
	StopOutcome       string   `json:"stop_outcome"`
	TrustTier         string   `json:"trust_tier"`
	CreatedBy         string   `json:"created_by"`
	LatestTraceID     int      `json:"latest_trace_id"`
	SeedTraceID       int      `json:"seed_trace_id"`
	EmitSeq           int      `json:"emit_seq"`
	ReadSeq           int      `json:"read_seq"`
	ReadWakeStreak    int      `json:"read_wake_streak"`
	IdleWakeStreak    int      `json:"idle_wake_streak"`
	WakeCursorTraceID int      `json:"wake_cursor_trace_id"`
	LastWakeAt        int      `json:"last_wake_at"`
	SeedTreeHash      string   `json:"seed_tree_hash"`
	LastActivityAt    string   `json:"last_activity_at"`
	CreatedAt         string   `json:"created_at"`
	UpdatedAt         string   `json:"updated_at"`
}

func optional[T comparable](x T) *T {
	var z T
	if x == z {
		return nil
	}
	return &x
}
func (s Session) MarshalJSON() ([]byte, error) {
	type wire Session
	return json.Marshal(struct {
		wire
		Provider         *string `json:"provider"`
		NativeID         *string `json:"native_id"`
		RexSessionID     *string `json:"rex_session_id"`
		RexBlockID       *string `json:"rex_block_id"`
		Model            *string `json:"model"`
		BlockedKind      *string `json:"blocked_kind"`
		StateReason      *string `json:"state_reason"`
		StopOutcome      *string `json:"stop_outcome"`
		LatestTraceID    *int    `json:"latest_trace_id"`
		SeedTraceID      *int    `json:"seed_trace_id"`
		HasResumeCommand bool    `json:"has_resume_command"`
	}{wire(s), optional(s.Provider), optional(s.NativeID), optional(s.RexSessionID), optional(s.RexBlockID), optional(s.Model), optional(s.BlockedKind), optional(s.StateReason), optional(s.StopOutcome), optional(s.LatestTraceID), optional(s.SeedTraceID), len(s.ResumeCommand) > 0})
}

type Peer struct {
	ID            string `json:"id"`
	State         string `json:"state"`
	Lifecycle     string `json:"lifecycle"`
	EmitSeq       int    `json:"emit_seq"`
	LatestTraceID *int   `json:"latest_trace_id"`
	CreatedAt     string `json:"created_at"`
	AgeSeconds    int    `json:"age_seconds"`
}

func CompactDuration(seconds int) string {
	if seconds < 60 {
		return fmt.Sprintf("%ds", seconds)
	}
	if seconds < 3600 {
		return fmt.Sprintf("%dm", seconds/60)
	}
	return fmt.Sprintf("%dh%dm", seconds/3600, seconds/60%60)
}

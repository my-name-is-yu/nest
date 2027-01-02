package core

import (
	"encoding/json"
	"fmt"
)

// Keep NULL for inheritance. Unlimited is an explicit choice, independent
// of the concurrent session cap. Its SQLite sentinel is never accepted on the wire.
type limit int

const unlimited limit = -1

func (n limit) MarshalJSON() ([]byte, error) {
	if n == unlimited {
		return []byte(`"unlimited"`), nil
	}
	return json.Marshal(int(n))
}

func (n *limit) UnmarshalJSON(raw []byte) error {
	if string(raw) == `"unlimited"` {
		*n = unlimited
		return nil
	}
	var count int
	if json.Unmarshal(raw, &count) != nil || count < 0 {
		return fmt.Errorf("expected a nonnegative integer or unlimited")
	}
	*n = limit(count)
	return nil
}

func (n limit) String() string {
	if n == unlimited {
		return "unlimited"
	}
	return fmt.Sprint(int(n))
}

type groupLimits struct {
	Active     int    `json:"active_sessions"`
	SessionCap limit  `json:"session_cap"`
	Reserved   int    `json:"reserved_sessions"`
	Registered int    `json:"registered_sessions"`
	ForkLimit  limit  `json:"fork_limit"`
	Pending    int    `json:"pending_forks"`
	Remaining  limit  `json:"forks_remaining"`
	ForkReason string `json:"fork_reason,omitempty"`
}

const activeSession = `transport='rex' AND (
	state NOT IN ('stopped','retired') OR
	(mode='managed' AND state='retired' AND stop_outcome IN ('stop_failed','status_unavailable','stop_unconfirmed','detached'))
)`

func (g Group) configuredLimits() groupLimits {
	l := groupLimits{SessionCap: unlimited}
	if g.SessionCap != nil && *g.SessionCap > 0 {
		l.SessionCap = limit(*g.SessionCap)
		l.ForkLimit = l.SessionCap
	}
	if g.MaxForks != nil {
		l.ForkLimit = *g.MaxForks
	}
	return l
}

func (l groupLimits) remaining() limit {
	if l.ForkLimit == unlimited {
		return unlimited
	}
	return max(0, l.ForkLimit-limit(l.Registered+l.Pending))
}

// Read under the coordinator so reservations and committed counts agree.
// Exclude the requesting operation on recheck. Its own reservation should
// neither block it nor appear in a rejection after it is cancelled.
func (d *dispatcher) limits(g Group, exclude *operation) (groupLimits, error) {
	l := g.configuredLimits()
	err := d.s.db.QueryRow(`SELECT count(*) FILTER (WHERE `+activeSession+`),
		count(*) FILTER (WHERE mode!='passive')
		FROM sessions WHERE group_id=?`, g.ID).Scan(&l.Active, &l.Registered)
	if err != nil {
		return l, err
	}
	for _, op := range d.busy {
		if op.group != g.ID || op == exclude {
			continue
		}
		if op.slot {
			l.Reserved++
		}
		if op.fork {
			l.Pending++
		}
	}
	l.Remaining = l.remaining()
	switch {
	case g.Stopped:
		l.ForkReason = "Group stopped"
	case l.ForkLimit == 0:
		l.ForkReason = "Forks disabled"
	case l.Remaining == 0:
		l.ForkReason = "Fork limit reached"
	}
	return l, nil
}

func (l groupLimits) summary() string {
	text := fmt.Sprintf("sessions=%d", l.Active)
	if l.SessionCap != unlimited {
		text += "/" + l.SessionCap.String()
	}
	if l.ForkLimit != 0 {
		text += " forks_remaining=" + l.Remaining.String()
	}
	return text
}

func (l groupLimits) denied(group, reason string) error {
	msg := fmt.Sprintf("%s for group %q (active %d/%s, reserved %d, registered %d, fork limit %s, pending forks %d, remaining %s)",
		reason, group, l.Active, l.SessionCap, l.Reserved, l.Registered, l.ForkLimit, l.Pending, l.Remaining)
	return &apiError{429, msg, M{"limits": l}}
}

func (d *dispatcher) checkFork(g Group, exclude *operation) error {
	l, err := d.limits(g, exclude)
	if err != nil {
		return err
	}
	if l.ForkReason != "" {
		return l.denied(g.ID, l.ForkReason)
	}
	return nil
}

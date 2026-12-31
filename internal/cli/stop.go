package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
)

// Keep the complete response on stdout even on a partial stop. HTTP success
// means the daemon handled the request, not that every worker stopped.
func (f Flags) stop(path string, body object) error {
	var raw json.RawMessage
	if err := f.api(path, body, &raw); err != nil {
		return err
	}
	if err := f.show(raw); err != nil {
		return err
	}
	var report struct {
		Results []struct {
			ID                         string `json:"session_id"`
			Host, Environment, Outcome string
		} `json:"stop_results"`
	}
	if err := json.Unmarshal(raw, &report); err != nil || report.Results == nil {
		return errors.New("missing stop results, check the Rex host and provider before assuming work stopped")
	}
	var result error
	for _, s := range report.Results {
		if s.Outcome == "stopped" {
			continue
		}
		fmt.Fprintf(os.Stderr, "Session %s (host %s, environment %s) %s. Check the Rex host and provider for running work. Inspect nest ls --include-retired.\n", s.ID, s.Host, s.Environment, s.Outcome)
		if s.Outcome != "detached" || body["detach_only"] != true {
			result = ErrReported
		}
	}
	return result
}

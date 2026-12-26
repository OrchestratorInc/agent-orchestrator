package pilotupdate

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"
)

// State is the record in state.json. `ao-pilot update status` prints it.
type State struct {
	Phase         string    `json:"phase"` // idle, checked, building, staged, failed
	Current       string    `json:"current,omitempty"`
	Target        string    `json:"target,omitempty"`
	UpdateReady   bool      `json:"updateReady"` // a checked build waits in staging
	Staged        string    `json:"staged,omitempty"`
	Message       string    `json:"message,omitempty"`
	UpdatedAt     time.Time `json:"updatedAt"`
	CheckedRemote string    `json:"checkedRemote,omitempty"`
}

func statePath(root string) string { return filepath.Join(root, "state.json") }

// ReadState returns the saved state, or an idle state when none exists.
func ReadState(root string) (State, error) {
	data, err := os.ReadFile(statePath(root))
	if errors.Is(err, os.ErrNotExist) {
		return State{Phase: "idle"}, nil
	}
	if err != nil {
		return State{}, err
	}
	var st State
	if err := json.Unmarshal(data, &st); err != nil {
		return State{}, errorf("state.json is not valid: %w", err)
	}
	return st, nil
}

// WriteState saves the state with a rename, so a reader never sees half a file.
func WriteState(root string, st State) error {
	if err := os.MkdirAll(root, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := statePath(root) + ".tmp"
	if err := os.WriteFile(tmp, append(data, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, statePath(root))
}

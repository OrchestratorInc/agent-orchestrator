package pilotupdate

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

// Relaunch tells the updater how to start the pilot again after a swap. The
// desktop app writes it before it starts an update. It holds paths and
// settings only, never a secret value.
//
// On Windows the updater starts Exe with Args. On Linux it restarts the
// systemd user Units in order. Env gives the settings that the pilot daemon
// needs, such as AO_DATA_DIR, AO_RUN_FILE and AO_PORT. The updater uses them
// for `ao status` and passes them to the started app.
type Relaunch struct {
	Exe   string            `json:"exe,omitempty"`
	Args  []string          `json:"args,omitempty"`
	Dir   string            `json:"dir,omitempty"`
	Env   map[string]string `json:"env,omitempty"`
	Units []string          `json:"units,omitempty"`
	// AppPID is the desktop app to wait for. 0 means no app runs.
	AppPID int `json:"appPid,omitempty"`
}

func relaunchPath(root string) string { return filepath.Join(root, "relaunch.json") }

// ReadRelaunch loads relaunch.json. A missing file gives an empty value.
func ReadRelaunch(root string) (Relaunch, error) {
	data, err := os.ReadFile(relaunchPath(root))
	if errors.Is(err, os.ErrNotExist) {
		return Relaunch{}, nil
	}
	if err != nil {
		return Relaunch{}, err
	}
	var r Relaunch
	if err := json.Unmarshal(data, &r); err != nil {
		return Relaunch{}, errorf("relaunch.json is not valid: %w", err)
	}
	return r, nil
}

// WriteRelaunch saves relaunch.json for the next apply.
func WriteRelaunch(root string, r Relaunch) error {
	if err := os.MkdirAll(root, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(relaunchPath(root), append(data, '\n'), 0o600)
}

func (r Relaunch) envList() []string {
	out := make([]string, 0, len(r.Env))
	for k, v := range r.Env {
		out = append(out, k+"="+v)
	}
	return out
}

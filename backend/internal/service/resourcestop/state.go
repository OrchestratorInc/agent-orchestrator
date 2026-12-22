package resourcestop

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// stateBytes is the fixed size of the state file. The file is made at full size while there is room and rewritten in
// place, which a full disk still allows.
const stateBytes = 64 << 10

func (t *Tracker) statePath() string { return filepath.Join(t.deps.DataDir, "resource-stops.json") }

func (t *Tracker) load() {
	if t.deps.DataDir == "" {
		return
	}
	body, err := os.ReadFile(t.statePath())
	if err != nil {
		// Make the file now, while there may still be room for it.
		_ = t.write(nil)
		return
	}
	var stops []Stop
	if json.Unmarshal(bytes.TrimSpace(body), &stops) != nil {
		return
	}
	for _, stop := range stops {
		if stop.SessionID != "" && (stop.Cause == CauseDisk || stop.Cause == CauseMemory) {
			t.stops[stop.SessionID] = &stop
		}
	}
	t.saved = encodeStops(stops)
}

// save writes the stops when they changed. A failure is tried again on the next tick.
func (t *Tracker) save() {
	if t.deps.DataDir == "" {
		return
	}
	stops := t.snapshot()
	body := encodeStops(stops)
	t.saveMu.Lock()
	defer t.saveMu.Unlock()
	if body == t.saved {
		return
	}
	if err := t.write([]byte(body)); err != nil {
		t.deps.Logger.Debug("keep the stopped agents list", "err", err)
		return
	}
	t.saved = body
}

func encodeStops(stops []Stop) string {
	if len(stops) == 0 {
		return ""
	}
	body, err := json.Marshal(stops)
	if err != nil {
		return ""
	}
	return string(body)
}

func (t *Tracker) write(body []byte) error {
	if len(body) > stateBytes {
		return errors.Errorf("%d bytes of stopped agents do not fit", len(body))
	}
	file, err := os.OpenFile(t.statePath(), os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return errors.WithStack(err)
	}
	defer func() { _ = file.Close() }()
	if len(body) == 0 {
		body = []byte("[]")
	}
	padded := bytes.Repeat([]byte{' '}, stateBytes)
	copy(padded, body)
	if _, err := file.WriteAt(padded, 0); err != nil {
		return errors.WithStack(err)
	}
	return errors.WithStack(file.Sync())
}

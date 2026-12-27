package resourcestop

import (
	"bytes"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// stateBytes is the fixed size of the state file. The file is made at full size while there is room and rewritten in
// place, which a full disk still allows.
const stateBytes = 64 << 10

type state struct {
	Stops []Stop `json:"stops"`
	// Screens is, by session, the launch whose end was already read from its terminal's screen.
	Screens map[domain.SessionID]string `json:"screens,omitempty"`
}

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
	var kept state
	if json.Unmarshal(bytes.TrimSpace(body), &kept) != nil {
		return
	}
	for _, stop := range kept.Stops {
		if stop.SessionID != "" && (stop.Cause == CauseDisk || stop.Cause == CauseMemory) {
			t.stops[stop.SessionID] = &stop
		}
	}
	maps.Copy(t.screens, kept.Screens)
	t.saved = encodeState(kept)
}

// save writes the stops when they changed. A failure is tried again on the next tick.
func (t *Tracker) save() {
	if t.deps.DataDir == "" {
		return
	}
	t.saveMu.Lock()
	defer t.saveMu.Unlock()
	t.mu.Lock()
	body := encodeState(state{Stops: t.snapshotLocked(), Screens: t.screens})
	t.mu.Unlock()
	if body == t.saved {
		return
	}
	if err := t.write([]byte(body)); err != nil {
		t.deps.Logger.Debug("keep the stopped agents list", "err", err)
		return
	}
	t.saved = body
}

func encodeState(s state) string {
	if len(s.Stops) == 0 && len(s.Screens) == 0 {
		return ""
	}
	body, err := json.Marshal(s)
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
		body = []byte("{}")
	}
	padded := bytes.Repeat([]byte{' '}, stateBytes)
	copy(padded, body)
	if _, err := file.WriteAt(padded, 0); err != nil {
		return errors.WithStack(err)
	}
	return errors.WithStack(file.Sync())
}

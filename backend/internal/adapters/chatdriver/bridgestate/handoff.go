package bridgestate

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
)

type handoffState struct {
	ID       string `json:"id"`
	Cwd      string `json:"cwd"`
	NativeID string `json:"nativeId,omitempty"`
}

// SessionDir maps a valid session UUID to a fixed-size directory key.
func SessionDir(stateDir, id string) (string, bool) {
	if _, err := uuid.Parse(id); err != nil {
		return "", false
	}
	digest := sha256.Sum256([]byte(id))
	return filepath.Join(stateDir, "sessions", hex.EncodeToString(digest[:])), true
}

// NativeSessionID returns the provider identity stored for a bridge session.
func NativeSessionID(stateDir, bridgeID string) (string, bool, error) {
	if _, err := uuid.Parse(bridgeID); err != nil {
		return "", false, nil
	}
	state, err := readHandoffState(stateDir, bridgeID)
	if os.IsNotExist(err) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	id := strings.TrimSpace(state.NativeID)
	return id, id != "", nil
}

// PrepareNativeSession creates bridge state whose ID and provider identity are the native session ID.
func PrepareNativeSession(stateDir, nativeID, cwd string) error {
	if _, err := uuid.Parse(nativeID); err != nil || strings.TrimSpace(cwd) == "" {
		return os.ErrInvalid
	}
	state := handoffState{ID: nativeID, Cwd: cwd, NativeID: nativeID}
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	dir, _ := SessionDir(stateDir, nativeID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(dir, "session.json")
	if existing, err := os.ReadFile(path); err == nil {
		var current handoffState
		if json.Unmarshal(existing, &current) != nil || current.ID != nativeID || current.NativeID != nativeID {
			return os.ErrExist
		}
		return nil
	} else if !os.IsNotExist(err) {
		return err
	}
	temp := path + ".tmp"
	if err := os.WriteFile(temp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(temp, path); err != nil {
		_ = os.Remove(temp)
		return err
	}
	return nil
}

func readHandoffState(stateDir, id string) (handoffState, error) {
	if _, err := uuid.Parse(id); err != nil {
		return handoffState{}, os.ErrNotExist
	}
	dir, _ := SessionDir(stateDir, id)
	data, err := os.ReadFile(filepath.Join(dir, "session.json"))
	if err != nil {
		return handoffState{}, err
	}
	var state handoffState
	if err := json.Unmarshal(data, &state); err != nil {
		return handoffState{}, err
	}
	if state.ID != id {
		return handoffState{}, os.ErrNotExist
	}
	return state, nil
}

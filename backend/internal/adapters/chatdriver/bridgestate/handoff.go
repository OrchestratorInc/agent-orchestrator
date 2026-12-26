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

type NativeSessionState struct {
	ID           string          `json:"id"`
	Cwd          string          `json:"cwd"`
	NativeID     string          `json:"nativeId,omitempty"`
	NativeModel  string          `json:"nativeModel,omitempty"`
	NativeEffort string          `json:"nativeEffort,omitempty"`
	Transcript   []TranscriptRow `json:"transcript,omitempty"`
}

type TranscriptRow struct {
	Role string `json:"role"`
	Text string `json:"text"`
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
	return PrepareNativeSessionState(stateDir, NativeSessionState{ID: nativeID, Cwd: cwd, NativeID: nativeID})
}

// PrepareNativeSessionState writes resumable bridge state for a native session.
func PrepareNativeSessionState(stateDir string, state NativeSessionState) error {
	nativeID := state.NativeID
	if _, err := uuid.Parse(nativeID); err != nil {
		return os.ErrInvalid
	}
	state.ID = nativeID
	return PrepareSessionState(stateDir, state)
}

func PrepareSessionState(stateDir string, state NativeSessionState) error {
	if _, err := uuid.Parse(state.ID); err != nil || strings.TrimSpace(state.Cwd) == "" {
		return os.ErrInvalid
	}
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	dir, _ := SessionDir(stateDir, state.ID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(dir, "session.json")
	if existing, err := os.ReadFile(path); err == nil {
		var current NativeSessionState
		if json.Unmarshal(existing, &current) != nil || current.ID != state.ID || current.NativeID != state.NativeID {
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

// CloneNativeSession preserves a Chat checkpoint under the native ID for rollback.
func CloneNativeSession(stateDir, bridgeID, nativeID, cwd string) error {
	state, err := readHandoffState(stateDir, bridgeID)
	if err != nil {
		return err
	}
	state.ID = nativeID
	state.NativeID = nativeID
	state.Cwd = cwd
	return PrepareNativeSessionState(stateDir, state)
}

func readHandoffState(stateDir, id string) (NativeSessionState, error) {
	if _, err := uuid.Parse(id); err != nil {
		return NativeSessionState{}, os.ErrNotExist
	}
	dir, _ := SessionDir(stateDir, id)
	data, err := os.ReadFile(filepath.Join(dir, "session.json"))
	if err != nil {
		return NativeSessionState{}, err
	}
	var state NativeSessionState
	if err := json.Unmarshal(data, &state); err != nil {
		return NativeSessionState{}, err
	}
	if state.ID != id {
		return NativeSessionState{}, os.ErrNotExist
	}
	return state, nil
}

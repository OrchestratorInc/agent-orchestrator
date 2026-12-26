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

// NativeSessionState is the durable bridge state for one provider session.
type NativeSessionState struct {
	ID           string          `json:"id"`
	Cwd          string          `json:"cwd"`
	NativeID     string          `json:"nativeId,omitempty"`
	NativeModel  string          `json:"nativeModel,omitempty"`
	NativeEffort string          `json:"nativeEffort,omitempty"`
	Transcript   []TranscriptRow `json:"transcript,omitempty"`
}

// TranscriptRow is one stored conversation row.
type TranscriptRow struct {
	Role string `json:"role"`
	Text string `json:"text"`
}

func validSessionID(id string) bool {
	_, err := uuid.Parse(id)
	return err == nil
}

// SessionDir maps a valid session UUID to a fixed-size directory key.
func SessionDir(stateDir, id string) (string, bool) {
	if !validSessionID(id) {
		return "", false
	}
	digest := sha256.Sum256([]byte(id))
	root := filepath.Join(stateDir, "sessions")
	dir := filepath.Join(root, hex.EncodeToString(digest[:]))
	if !strings.HasPrefix(dir, root+string(filepath.Separator)) {
		return "", false
	}
	return dir, true
}

// NativeSessionID returns the provider identity stored for a bridge session.
func NativeSessionID(stateDir, bridgeID string) (string, bool, error) {
	if !validSessionID(bridgeID) {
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
	if !validSessionID(nativeID) {
		return os.ErrInvalid
	}
	state.ID = nativeID
	return PrepareSessionState(stateDir, state)
}

// PrepareSessionState writes resumable bridge state for one session id.
func PrepareSessionState(stateDir string, state NativeSessionState) error {
	if !validSessionID(state.ID) || strings.TrimSpace(state.Cwd) == "" {
		return os.ErrInvalid
	}
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	dir, ok := SessionDir(stateDir, state.ID)
	root := filepath.Join(stateDir, "sessions")
	if !ok {
		return os.ErrInvalid
	}
	if !strings.HasPrefix(dir, root+string(filepath.Separator)) {
		return os.ErrInvalid
	}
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
	if !validSessionID(id) {
		return NativeSessionState{}, os.ErrNotExist
	}
	root := filepath.Join(stateDir, "sessions")
	dir, ok := SessionDir(stateDir, id)
	if !ok {
		return NativeSessionState{}, os.ErrNotExist
	}
	if !strings.HasPrefix(dir, root+string(filepath.Separator)) {
		return NativeSessionState{}, os.ErrNotExist
	}
	data, err := os.ReadFile(filepath.Join(dir, "session.json"))
	if os.IsNotExist(err) {
		legacyDir := filepath.Join(root, id)
		if strings.HasPrefix(legacyDir, root+string(filepath.Separator)) {
			info, statErr := os.Lstat(legacyDir)
			if statErr == nil && info.IsDir() {
				dir = legacyDir
				data, err = os.ReadFile(filepath.Join(dir, "session.json"))
			} else if statErr != nil && !os.IsNotExist(statErr) {
				return NativeSessionState{}, statErr
			}
		}
	}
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

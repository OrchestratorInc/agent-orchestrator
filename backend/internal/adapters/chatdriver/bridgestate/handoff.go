package bridgestate

import (
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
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

// TranscriptRow is one stored conversation row. ID is the provider's stable
// identity for the turn, so a retry with the same text is a different row.
type TranscriptRow struct {
	Role string `json:"role"`
	Text string `json:"text"`
	ID   string `json:"id,omitempty"`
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

// SavedNativeSessionState returns the saved native checkpoint in the expected workspace.
func SavedNativeSessionState(stateDir, nativeID, cwd string) (NativeSessionState, bool, error) {
	state, err := readHandoffState(stateDir, nativeID)
	if os.IsNotExist(err) {
		return NativeSessionState{}, false, nil
	}
	if err != nil {
		return NativeSessionState{}, false, err
	}
	if strings.TrimSpace(state.NativeID) != strings.TrimSpace(nativeID) || state.Cwd != cwd || len(state.Transcript) == 0 {
		return NativeSessionState{}, false, nil
	}
	return state, true, nil
}

// PrepareNativeSessionState writes resumable bridge state for a native session.
func PrepareNativeSessionState(stateDir string, state NativeSessionState) error {
	return prepareNativeSessionState(stateDir, state, false)
}

// ReplaceNativeSessionTranscript writes bridge state whose supplied transcript
// is the whole conversation, so stored rows it does not contain are gone.
func ReplaceNativeSessionTranscript(stateDir string, state NativeSessionState) error {
	return prepareNativeSessionState(stateDir, state, true)
}

func prepareNativeSessionState(stateDir string, state NativeSessionState, replaceTranscript bool) error {
	nativeID := state.NativeID
	if !validSessionID(nativeID) {
		return os.ErrInvalid
	}
	state.ID = nativeID
	return prepareSessionState(stateDir, state, replaceTranscript)
}

// PrepareSessionState writes resumable bridge state for one session id.
func PrepareSessionState(stateDir string, state NativeSessionState) error {
	return prepareSessionState(stateDir, state, false)
}

func prepareSessionState(stateDir string, state NativeSessionState, replaceTranscript bool) error {
	if !validSessionID(state.ID) || strings.TrimSpace(state.Cwd) == "" {
		return os.ErrInvalid
	}
	root := filepath.Join(stateDir, "sessions")
	path, existing, err := handoffStateFile(stateDir, state.ID)
	merged := state
	switch {
	case err == nil:
		var current NativeSessionState
		if json.Unmarshal(existing, &current) != nil || current.ID != state.ID || current.NativeID != state.NativeID {
			return os.ErrExist
		}
		merged = refreshSessionState(current, state, replaceTranscript)

	case os.IsNotExist(err):
		dir, ok := SessionDir(stateDir, state.ID)
		if !ok || !strings.HasPrefix(dir, root+string(filepath.Separator)) {
			return os.ErrInvalid
		}
		path = filepath.Join(dir, "session.json")
	default:
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(merged, "", "  ")
	if err != nil {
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

func refreshSessionState(current, supplied NativeSessionState, replaceTranscript bool) NativeSessionState {
	refreshed := current
	refreshed.Cwd = supplied.Cwd
	refreshed.NativeModel = cmp.Or(supplied.NativeModel, current.NativeModel)
	refreshed.NativeEffort = cmp.Or(supplied.NativeEffort, current.NativeEffort)
	if replaceTranscript && len(supplied.Transcript) > 0 {
		refreshed.Transcript = slices.Clone(supplied.Transcript)
	} else {
		refreshed.Transcript = mergeTranscript(current.Transcript, supplied.Transcript)
	}
	return refreshed
}

func mergeTranscript(existing, supplied []TranscriptRow) []TranscriptRow {
	if len(supplied) == 0 {
		return existing
	}
	if everyRowHasID(supplied) {
		recorded := make(map[string]bool, len(existing))
		for _, row := range existing {
			if row.ID != "" {
				recorded[row.ID] = true
			}
		}
		fresh := make([]TranscriptRow, 0, len(supplied))
		for _, row := range supplied {
			if !recorded[row.ID] {
				fresh = append(fresh, row)
			}
		}
		if len(fresh) == 0 {
			return existing
		}
		return append(slices.Clone(existing), fresh...)
	}
	if len(existing) >= len(supplied) && slices.Equal(existing[:len(supplied)], supplied) {
		return existing
	}
	overlap := min(len(existing), len(supplied))
	for ; overlap > 0; overlap-- {
		if slices.Equal(existing[len(existing)-overlap:], supplied[:overlap]) {
			break
		}
	}
	if overlap == len(supplied) {
		return existing
	}
	return append(slices.Clone(existing), supplied[overlap:]...)
}

func everyRowHasID(rows []TranscriptRow) bool {
	for _, row := range rows {
		if row.ID == "" {
			return false
		}
	}
	return true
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
	_, data, err := handoffStateFile(stateDir, id)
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

func handoffStateFile(stateDir, id string) (string, []byte, error) {
	if !validSessionID(id) {
		return "", nil, os.ErrNotExist
	}
	root := filepath.Join(stateDir, "sessions")
	dir, ok := SessionDir(stateDir, id)
	if !ok || !strings.HasPrefix(dir, root+string(filepath.Separator)) {
		return "", nil, os.ErrNotExist
	}
	path := filepath.Join(dir, "session.json")
	data, err := os.ReadFile(path)
	if err == nil || !os.IsNotExist(err) {
		return path, data, err
	}
	legacyDir := filepath.Join(root, id)
	if !strings.HasPrefix(legacyDir, root+string(filepath.Separator)) {
		return "", nil, err
	}
	info, statErr := os.Lstat(legacyDir)
	if statErr != nil {
		if os.IsNotExist(statErr) {
			return "", nil, err
		}
		return "", nil, statErr
	}
	if !info.IsDir() {
		return "", nil, err
	}
	legacyPath := filepath.Join(legacyDir, "session.json")
	legacyData, legacyErr := os.ReadFile(legacyPath)
	if legacyErr != nil {
		return "", nil, legacyErr
	}
	return legacyPath, legacyData, nil
}

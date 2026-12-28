package bridgestate

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

// LaunchSettings are the model and effort a provider terminal was started with; a resumed one keeps them.
type LaunchSettings struct {
	Model  string `json:"model,omitempty"`
	Effort string `json:"effort,omitempty"`
}

func launchFile(stateDir, sessionID string) (string, bool) {
	digest := sha256.Sum256([]byte(sessionID))
	root := filepath.Join(stateDir, "launches")
	path := filepath.Join(root, hex.EncodeToString(digest[:])+".json")
	return path, strings.HasPrefix(path, root+string(filepath.Separator))
}

// SaveLaunchSettings records a fresh terminal launch of an AO session.
func SaveLaunchSettings(stateDir, sessionID string, settings LaunchSettings) error {
	path, ok := launchFile(stateDir, sessionID)
	if !ok {
		return os.ErrInvalid
	}
	data, err := json.Marshal(settings)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o600)
}

// SavedLaunchSettings returns the latest fresh launch; false means none was recorded.
func SavedLaunchSettings(stateDir, sessionID string) (LaunchSettings, bool, error) {
	path, ok := launchFile(stateDir, sessionID)
	if !ok {
		return LaunchSettings{}, false, os.ErrInvalid
	}
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return LaunchSettings{}, false, nil
	}
	if err != nil {
		return LaunchSettings{}, false, err
	}
	var settings LaunchSettings
	if err := json.Unmarshal(data, &settings); err != nil {
		return LaunchSettings{}, false, err
	}
	return settings, true, nil
}

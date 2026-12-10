package gateway

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// settingsEntry holds one file's gateway keys. A nil pointer means the key is
// absent from that file; a pointer to "" is a present-but-empty value, which
// the launch resolver treats as an explicit shadow of earlier layers.
type settingsEntry struct {
	baseURL *string
	token   *string
	model   *string
}

// readSettingsEntry reads just the gateway keys from one Claude settings file.
// A missing, malformed, or keyless file is an all-absent entry, not an error.
// Keys decode independently, so an unrelated boolean or number under "env"
// never discards the string gateway keys the launch reader still accepts.
func readSettingsEntry(path string) settingsEntry {
	raw, err := os.ReadFile(path) //nolint:gosec // documented Claude settings location
	if err != nil {
		return settingsEntry{}
	}
	var payload struct {
		Env map[string]json.RawMessage `json:"env"`
	}
	if json.Unmarshal(raw, &payload) != nil {
		return settingsEntry{}
	}
	value := func(key string) *string {
		rawValue, ok := payload.Env[key]
		if !ok {
			return nil
		}
		var text string
		if json.Unmarshal(rawValue, &text) != nil {
			return nil
		}
		trimmed := strings.TrimSpace(text)
		return &trimmed
	}
	return settingsEntry{baseURL: value(keyBaseURL), token: value(keyToken), model: value(keyModel)}
}

// applyToSettingsFile applies every non-nil update in one read-modify-write:
// the document is read once, all keys are mutated, and the file is replaced
// once, so a failed write never stores half an update. A nil update leaves the
// key untouched; a pointer to "" deletes it; a pointer to a value writes it.
// Every other key in the document — mcpServers, permissions, hooks, whatever
// the user keeps there — is carried through untouched: the file is parsed as a
// generic map and re-encoded, only doc["env"] is mutated.
func applyToSettingsFile(path string, updates map[string]*string) error {
	raw, err := os.ReadFile(path) //nolint:gosec // documented Claude settings location
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return errors.Errorf("gateway: read %s: %w", path, err)
		}
		raw = nil
	}
	var doc map[string]any
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &doc); err != nil {
			return errors.Errorf("gateway: %s is not valid JSON: %w", path, err)
		}
	}
	if doc == nil {
		doc = map[string]any{}
	}
	env, _ := doc["env"].(map[string]any)
	// Line above: env is nil exactly when the file has no env block yet; a
	// deletion into a nil map is a no-op, so only writes need it created.
	needsEnv := false
	for _, update := range updates {
		if update != nil && *update != "" {
			needsEnv = true
			break
		}
	}
	if env == nil && needsEnv {
		env = map[string]any{}
	}
	for key, update := range updates {
		if update == nil {
			continue
		}
		switch *update {
		case "":
			delete(env, key)
		default:
			env[key] = *update
		}
	}
	if len(env) == 0 {
		delete(doc, "env")
	} else {
		doc["env"] = env
	}
	if len(raw) == 0 && len(doc) == 0 {
		// The file does not exist and nothing would be stored: a deletion-only
		// update must not create an empty settings file.
		return nil
	}
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return writeSettingsFile(path, encoded)
}

// writeSettingsFile replaces the file atomically: encode into a temp file in
// the same directory (mode 0600 — these files may hold an auth token), then
// rename over the target. The original file is never removed first: if the
// rename fails, the previous settings stay on disk untouched.
func writeSettingsFile(path string, content []byte) error {
	dir := filepath.Dir(path)
	// A fresh machine may not have the settings directory yet; the reader
	// treats a missing file as unconfigured, so the writer creates it.
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return errors.Errorf("gateway: create %s: %w", dir, err)
	}
	temp, err := os.CreateTemp(dir, ".settings-*.json")
	if err != nil {
		return errors.Errorf("gateway: create temp next to %s: %w", path, err)
	}
	tempName := temp.Name()
	defer func() {
		if tempName != "" {
			_ = os.Remove(tempName)
		}
	}()
	if _, err := temp.Write(content); err != nil {
		_ = temp.Close()
		return errors.Errorf("gateway: write %s: %w", tempName, err)
	}
	if err := temp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tempName, 0o600); err != nil {
		return errors.Errorf("gateway: chmod %s: %w", tempName, err)
	}
	if err := os.Rename(tempName, path); err != nil {
		return errors.Errorf("gateway: replace %s: %w", path, err)
	}
	tempName = ""
	// The renamed file keeps the temp file's 0600 mode; chmod the target in
	// case the rename landed on a filesystem that preserved a stale mode.
	if err := os.Chmod(path, 0o600); err != nil {
		return errors.Errorf("gateway: chmod %s: %w", path, err)
	}
	return nil
}

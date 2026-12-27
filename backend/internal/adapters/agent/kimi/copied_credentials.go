package kimi

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/pelletier/go-toml/v2"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const kimiCopiedRecordName = "ao-copied-credentials.json" //nolint:gosec // A file name.

// kimiConfigMu keeps launches from interleaving their updates of the one Kimi
// home they share: its config and the record of the credentials copied into it.
var kimiConfigMu sync.Mutex

// kimiCredentialSections are the config tables whose entries can hold a key.
var kimiCredentialSections = []string{"providers", "services"}

// kimiSourceConfig reads the user's own Kimi config, empty when there is none.
// It is nil when AO runs Kimi in that same home, so there is no copy to update.
func kimiSourceConfig(targetPath string) ([]byte, error) {
	sourceHome, ok := kimiCodeHome()
	if !ok {
		return nil, nil
	}
	sourcePath := filepath.Join(sourceHome, "config.toml")
	if sameKimiConfigPath(sourcePath, targetPath) {
		return nil, nil
	}
	source, err := os.ReadFile(sourcePath) //nolint:gosec // the user's own Kimi config.
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, errors.Errorf("read source Kimi config %s: %w", sourcePath, err)
	}
	return append([]byte{}, source...), nil
}

// followKimiCredentials applies the providers and services in the user's own
// Kimi config to AO's copy: one whose credential AO copied is replaced or
// removed with the original, and a new or newly filled in one is taken over.
// Entries whose credential was entered only in AO's Kimi home, and all other
// settings, stay. An empty copy is left to seeding.
func followKimiCredentials(existing, source []byte, copied map[string]bool) ([]byte, error) {
	var target, user map[string]any
	if source == nil || kimiConfigCanSeed(existing) {
		return existing, nil
	}
	if err := toml.Unmarshal(source, &user); err != nil {
		return nil, err
	}
	if toml.Unmarshal([]byte(removeKimiManagedHooks(string(existing))), &target) != nil {
		return existing, nil //nolint:nilerr // The install refuses a broken copy itself.
	}
	changed := false
	for _, section := range kimiCredentialSections {
		entries, originals := kimiTable(target, section), kimiTable(user, section)
		stale := map[string]bool{}
		for name, entry := range entries {
			id := kimiCredentialID(section, name, entry)
			if id != kimiCredentialID(section, name, originals[name]) && (id == "" || copied[id]) {
				stale[name] = true
			}
		}
		for name, original := range originals {
			if entries[name] == nil && kimiEntryHasCredential(original) {
				stale[name] = true
			}
		}
		for name := range stale {
			changed = true
			entries[name] = originals[name]
			if originals[name] == nil {
				delete(entries, name)
			}
			if section == "providers" {
				followKimiModels(target, user, name, originals[name] != nil)
			}
		}
		setKimiTable(target, section, entries)
	}
	if !changed {
		return existing, nil
	}
	for setting, section := range map[string]string{"default_model": "models", "default_provider": "providers"} {
		if name, _ := user[setting].(string); target[setting] == nil && kimiTable(target, section)[name] != nil {
			target[setting] = name
		}
	}
	return toml.Marshal(target)
}

// followKimiModels gives a provider the models it has in the user's config,
// none once the provider is gone, and drops a default that went with them.
func followKimiModels(target, user map[string]any, provider string, exists bool) {
	models := kimiTable(target, "models")
	belongs := func(_ string, model any) bool {
		fields, _ := model.(map[string]any)
		return fields["provider"] == provider
	}
	maps.DeleteFunc(models, belongs)
	if exists {
		for name, model := range kimiTable(user, "models") {
			if belongs(name, model) {
				models[name] = model
			}
		}
	} else if target["default_provider"] == provider {
		delete(target, "default_provider")
	}
	if name, ok := target["default_model"].(string); ok && models[name] == nil {
		delete(target, "default_model")
	}
	setKimiTable(target, "models", models)
}

func setKimiTable(config map[string]any, name string, table map[string]any) {
	if len(table) == 0 {
		delete(config, name)
		return
	}
	config[name] = table
}

func kimiTable(config map[string]any, name string) map[string]any {
	if table, ok := config[name].(map[string]any); ok {
		return table
	}
	return map[string]any{}
}

func kimiEntryHasCredential(entry any) bool {
	fields, _ := entry.(map[string]any)
	return fields["oauth"] != nil || fields["api_key_env"] != nil || kimiCredentialID("", "", entry) != ""
}

// kimiCredentialID identifies an entry together with the keys written in it,
// without revealing them. It is empty for an entry that holds none.
func kimiCredentialID(section, name string, entry any) string {
	fields, _ := entry.(map[string]any)
	held := map[string]any{}
	if key, _ := fields["api_key"].(string); strings.TrimSpace(key) != "" {
		held["api_key"] = key
	}
	for _, field := range []string{"env", "custom_headers"} {
		if values, _ := fields[field].(map[string]any); len(values) > 0 {
			held[field] = values
		}
	}
	if len(held) == 0 {
		return ""
	}
	data, err := json.Marshal([]any{section, name, held})
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func kimiCredentialIDs(config []byte) map[string]bool {
	var parsed map[string]any
	_ = toml.Unmarshal(config, &parsed) // Both configs were already read as valid TOML.
	ids := map[string]bool{}
	for _, section := range kimiCredentialSections {
		for name, entry := range kimiTable(parsed, section) {
			if id := kimiCredentialID(section, name, entry); id != "" {
				ids[id] = true
			}
		}
	}
	return ids
}

// writeKimiConfig writes AO's Kimi config and records which of its credentials
// are the user's own. The record is widened before the config changes and
// narrowed after, so an interrupted launch never leaves a copied credential
// that later looks like one entered in AO's Kimi home.
func writeKimiConfig(path string, config, source []byte, copied map[string]bool) error {
	written, current := kimiCredentialIDs(config), kimiCredentialIDs(source)
	maps.DeleteFunc(current, func(id string, _ bool) bool { return !written[id] })
	before := maps.Clone(copied)
	maps.Copy(before, current)
	home := filepath.Dir(path)
	if !maps.Equal(before, copied) {
		if err := saveKimiCopiedCredentials(home, before); err != nil {
			return err
		}
	}
	if err := hookutil.AtomicWriteFile(path, config, 0o600); err != nil {
		return errors.Errorf("write %s: %w", path, err)
	}
	if !maps.Equal(before, current) {
		return saveKimiCopiedCredentials(home, current)
	}
	return nil
}

func saveKimiCopiedCredentials(home string, ids map[string]bool) error {
	data, err := json.Marshal(slices.Sorted(maps.Keys(ids)))
	if err != nil {
		return errors.Errorf("encode copied Kimi credentials: %w", err)
	}
	path := filepath.Join(home, kimiCopiedRecordName)
	if err := hookutil.AtomicWriteFile(path, data, 0o600); err != nil {
		return errors.Errorf("write %s: %w", path, err)
	}
	return nil
}

func loadKimiCopiedCredentials(home string) (map[string]bool, error) {
	path := filepath.Join(home, kimiCopiedRecordName)
	data, err := os.ReadFile(path) //nolint:gosec // AO's own record in its Kimi home.
	if errors.Is(err, os.ErrNotExist) {
		return map[string]bool{}, nil
	}
	if err != nil {
		return nil, errors.Errorf("read %s: %w", path, err)
	}
	var list []string
	if err := json.Unmarshal(data, &list); err != nil {
		return nil, errors.Errorf("%s is not valid JSON; remove it: %w", path, err)
	}
	ids := make(map[string]bool, len(list))
	for _, id := range list {
		ids[id] = true
	}
	return ids, nil
}

package harnessendpoint

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/google/uuid"
	"github.com/zalando/go-keyring"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Protected and Memory are the available storage choices for endpoint keys.
const (
	Protected             = "protected"
	Memory                = "memory"
	legacy                = "legacy"
	service               = "Orchestrator custom endpoint"
	ProtectedStoreMessage = "Protected storage is unavailable. Unlock it and retry. New and legacy keys can also be kept in memory only."
	legacyMessage         = "Choose how to store the existing API key and save the custom endpoint."
)

var (
	memoryKeys sync.Map
	// ErrProtectedStore hides platform-specific failures from callers.
	ErrProtectedStore = errors.New("protected credential store unavailable")
	errMemoryKey      = errors.New("memory-only key unavailable")
	errLegacy         = errors.New("credential migration required")
	errInvalidConfig  = errors.New("invalid custom endpoint settings")
)

func readConfig(path string) (Config, bool, error) {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return Config{}, false, recoverChange(path, Config{})
	}
	if err != nil {
		return Config{}, false, errors.New("could not read custom endpoint settings")
	}
	var saved struct {
		Config
		LegacyKey string `json:"apiKey"`
	}
	if json.Unmarshal(data, &saved) != nil || strings.TrimSpace(saved.BaseURL) == "" {
		return Config{}, false, errInvalidConfig
	}
	cfg := saved.Config
	switch cfg.KeyStorage {
	case "":
		if cfg.KeyID != "" || strings.TrimSpace(saved.LegacyKey) == "" {
			return Config{}, false, errInvalidConfig
		}
		cfg.KeyStorage, cfg.APIKey = legacy, saved.LegacyKey
	case Protected, Memory:
		if uuid.Validate(cfg.KeyID) != nil || saved.LegacyKey != "" {
			return Config{}, false, errInvalidConfig
		}
	default:
		return Config{}, false, errInvalidConfig
	}
	if err := recoverChange(path, cfg); err != nil {
		cfg.APIKey = ""
		return cfg, true, err
	}
	return cfg, true, nil
}

func readForUpdate(path string, next Config) (Config, bool, error) {
	old, found, err := readConfig(path)
	if err != nil {
		if next.APIKey != "" && errors.Is(err, errInvalidConfig) {
			return Config{}, false, nil
		}
		return Config{}, false, err
	}
	if old.KeyStorage == legacy && next.KeyStorage == "" {
		return Config{}, false, &ValidationError{Message: legacyMessage}
	}
	if !found || next.APIKey != "" {
		return old, found, nil
	}
	if !sameOrigin(old.BaseURL, next.BaseURL) {
		return Config{}, false, errKeyForNewOrigin()
	}
	if old.KeyStorage != legacy {
		if err := old.resolve(path); err != nil {
			return Config{}, false, err
		}
	}
	return old, true, nil
}

func (cfg Config) account(path string) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(path+"\x00"+cfg.BaseURL+"\x00"+cfg.KeyID)))
}

func (cfg *Config) resolve(path string) error {
	switch cfg.KeyStorage {
	case Memory:
		value, _ := memoryKeys.Load(cfg.account(path))
		key, ok := value.(string)
		if !ok || key == "" {
			return errMemoryKey
		}
		cfg.APIKey = key
	case Protected:
		key, err := keyring.Get(service, cfg.account(path))
		if err != nil || strings.TrimSpace(key) == "" {
			return ErrProtectedStore
		}
		cfg.APIKey = key
	default:
		return errLegacy
	}
	return nil
}

func (cfg Config) forget(path string) error {
	switch cfg.KeyStorage {
	case Memory:
		memoryKeys.Delete(cfg.account(path))
	case Protected:
		if err := keyring.Delete(service, cfg.account(path)); err != nil && !errors.Is(err, keyring.ErrNotFound) {
			return ErrProtectedStore
		}
	}
	return nil
}

func (cfg Config) writeMetadata(path string) error {
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return WriteFileAtomic(path, data)
}

type protectedRef struct {
	BaseURL string
	KeyID   string
}

func beginChange(path string, old, next Config) error {
	var refs []protectedRef
	for _, cfg := range []Config{old, next} {
		if cfg.KeyStorage == Protected {
			refs = append(refs, protectedRef{BaseURL: cfg.BaseURL, KeyID: cfg.KeyID})
		}
	}
	if len(refs) == 0 {
		return nil
	}
	data, err := json.Marshal(refs)
	if err != nil {
		return err
	}
	return WriteFileAtomic(path+".pending", data)
}

func finishChange(path string) error {
	if err := os.Remove(path + ".pending"); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

// The atomic settings rename decides which key survives a daemon restart.
func recoverChange(path string, current Config) error {
	data, err := os.ReadFile(path + ".pending")
	if os.IsNotExist(err) {
		return nil
	}
	var refs []protectedRef
	if err != nil || json.Unmarshal(data, &refs) != nil || len(refs) == 0 || len(refs) > 2 {
		return errors.New("could not read pending endpoint change")
	}
	for _, ref := range refs {
		if uuid.Validate(ref.KeyID) != nil || ref.BaseURL == "" {
			return errors.New("invalid pending endpoint change")
		}
		if ref.KeyID == current.KeyID {
			continue
		}
		stale := Config{KeyStorage: Protected, BaseURL: ref.BaseURL, KeyID: ref.KeyID}
		if err := stale.forget(path); err != nil {
			return err
		}
	}
	return finishChange(path)
}

func (cfg Config) discard(path string) error {
	if err := cfg.forget(path); err != nil {
		return err
	}
	return finishChange(path)
}

func (cfg Config) commit(path string, old Config) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	if cfg.KeyStorage == old.KeyStorage && cfg.BaseURL == old.BaseURL && cfg.APIKey == old.APIKey {
		cfg.KeyID = old.KeyID
		return cfg.writeMetadata(path)
	}
	cfg.KeyID = uuid.NewString()
	if err := beginChange(path, old, cfg); err != nil {
		return err
	}
	if cfg.KeyStorage == Memory {
		memoryKeys.Store(cfg.account(path), cfg.APIKey)
	} else {
		if err := keyring.Set(service, cfg.account(path), cfg.APIKey); err != nil {
			return errors.Join(ErrProtectedStore, finishChange(path))
		}
		if key, err := keyring.Get(service, cfg.account(path)); err != nil || key != cfg.APIKey {
			return errors.Join(ErrProtectedStore, cfg.discard(path))
		}
	}
	if err := cfg.writeMetadata(path); err != nil {
		return errors.Join(err, cfg.discard(path))
	}
	if err := old.forget(path); err != nil {
		if rollback := old.writeMetadata(path); rollback != nil {
			return errors.Join(err, rollback)
		}
		return errors.Join(err, cfg.discard(path))
	}
	return finishChange(path)
}

package harnessendpoint

import (
	"context"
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
	// ErrChangeCommitted marks errors returned after the settings change took effect.
	ErrChangeCommitted = errors.New("endpoint settings changed")
	errCleanup         = errors.New("protected credential cleanup pending")
	errMemoryKey       = errors.New("memory-only key unavailable")
	errLegacy          = errors.New("credential migration required")
	errInvalidConfig   = errors.New("invalid custom endpoint settings")
)

func readConfig(ctx context.Context, path string) (Config, bool, error) {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return Config{}, false, recoverChange(ctx, path, Config{})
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
	if err := recoverChange(ctx, path, cfg); err != nil {
		cfg.APIKey = ""
		return cfg, true, err
	}
	return cfg, true, nil
}

func readForUpdate(ctx context.Context, path string, next Config) (Config, bool, error) {
	old, found, err := readConfig(ctx, path)
	if err != nil {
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
		if err := old.resolve(ctx, path); err != nil {
			return Config{}, false, err
		}
	}
	return old, true, nil
}

func (cfg Config) account(path string) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(path+"\x00"+cfg.BaseURL+"\x00"+cfg.KeyID)))
}

func (cfg *Config) resolve(ctx context.Context, path string) error {
	switch cfg.KeyStorage {
	case Memory:
		value, _ := memoryKeys.Load(cfg.account(path))
		key, ok := value.(string)
		if !ok || key == "" {
			return errMemoryKey
		}
		cfg.APIKey = key
	case Protected:
		key, err := runKeyring(ctx, "get", cfg.account(path), "")
		if err != nil || strings.TrimSpace(key) == "" {
			return errors.Join(ErrProtectedStore, ctx.Err())
		}
		cfg.APIKey = key
	default:
		return errLegacy
	}
	return nil
}

func (cfg Config) forget(ctx context.Context, path string) error {
	switch cfg.KeyStorage {
	case Memory:
		memoryKeys.Delete(cfg.account(path))
	case Protected:
		account := cfg.account(path)
		if _, err := runKeyring(ctx, "delete", account, ""); err != nil && !errors.Is(err, keyring.ErrNotFound) {
			if ctx.Err() != nil || errors.Is(err, context.DeadlineExceeded) {
				return errors.Join(ErrProtectedStore, errCleanup, ctx.Err())
			}
			return ErrProtectedStore
		}
		if _, err := runKeyring(ctx, "get", account, ""); !errors.Is(err, keyring.ErrNotFound) {
			if err != nil {
				return errors.Join(ErrProtectedStore, errCleanup, ctx.Err())
			}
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

func finishCommittedChange(path string) error {
	if err := finishChange(path); err != nil {
		return errors.Join(ErrChangeCommitted, err)
	}
	return nil
}

// The atomic settings rename decides which key survives a daemon restart.
func recoverChange(ctx context.Context, path string, current Config) error {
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
		if err := stale.forget(ctx, path); err != nil {
			return errors.Join(errCleanup, err)
		}
	}
	return finishChange(path)
}

func (cfg Config) discard(ctx context.Context, path string) error {
	if cfg.KeyStorage == Protected && ctx.Err() != nil {
		return ctx.Err()
	}
	if err := cfg.forget(ctx, path); err != nil {
		return err
	}
	return finishChange(path)
}

func (cfg Config) commit(ctx context.Context, path string, old Config) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	if cfg.KeyStorage == old.KeyStorage && cfg.BaseURL == old.BaseURL && cfg.APIKey == old.APIKey {
		cfg.KeyID = old.KeyID
		return cfg.writeMetadata(path)
	}
	cfg.KeyID = uuid.NewString()
	if cfg.KeyStorage == Protected {
		if _, err := runKeyring(ctx, "get", cfg.account(path), ""); !errors.Is(err, keyring.ErrNotFound) {
			return errors.Join(ErrProtectedStore, ctx.Err())
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := beginChange(path, old, cfg); err != nil {
		return err
	}
	if cfg.KeyStorage == Memory {
		memoryKeys.Store(cfg.account(path), cfg.APIKey)
	} else {
		if _, err := runKeyring(ctx, "set", cfg.account(path), cfg.APIKey); err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				return errors.Join(ErrProtectedStore, context.DeadlineExceeded)
			}
			return errors.Join(ErrProtectedStore, ctx.Err(), cfg.discard(ctx, path))
		}
		if key, err := runKeyring(ctx, "get", cfg.account(path), ""); err != nil || key != cfg.APIKey {
			return errors.Join(ErrProtectedStore, ctx.Err(), cfg.discard(ctx, path))
		}
	}
	if err := ctx.Err(); err != nil {
		return errors.Join(err, cfg.discard(ctx, path))
	}
	if err := cfg.writeMetadata(path); err != nil {
		return errors.Join(err, cfg.discard(ctx, path))
	}
	if err := old.forget(ctx, path); err != nil {
		if errors.Is(err, errCleanup) {
			return errors.Join(ErrChangeCommitted, err)
		}
		if rollback := old.writeMetadata(path); rollback != nil {
			return errors.Join(ErrChangeCommitted, err, rollback)
		}
		return errors.Join(err, cfg.discard(ctx, path))
	}
	return finishCommittedChange(path)
}

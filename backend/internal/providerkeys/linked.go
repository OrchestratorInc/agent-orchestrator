package providerkeys

import (
	"context"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// referenceFilename lists the variables whose key stays in 1Password, with
// each one's reference. It never holds a value.
const referenceFilename = "provider-api-keys-1password.json"

// linked holds the values read from 1Password, per data directory. They live
// in this process's memory only.
var (
	linkedMu sync.Mutex
	linked   = map[string]map[string]string{}
	reading  = map[string]chan struct{}{}
)

// References returns the 1Password reference of each linked variable.
func References(dataDir string) (map[string]domain.SecretReference, error) {
	mu.Lock()
	defer mu.Unlock()
	return loadReferences(dataDir)
}

// SaveReference links name to a 1Password reference and forgets any stored
// copy of the key. value is what was just read from it.
func SaveReference(ctx context.Context, dataDir, name string, reference domain.SecretReference, value string) error {
	if !validName(name) || !reference.Valid() || !validValue(value) || value == "" {
		return errors.New("invalid provider credential")
	}
	mu.Lock()
	defer mu.Unlock()
	references, err := loadReferences(dataDir)
	if err != nil {
		return err
	}
	references[name] = reference
	if err := writeJSON(ctx, dataDir, referenceFilename, references); err != nil {
		return err
	}
	keys, err := loadStored(dataDir)
	if err != nil {
		return err
	}
	if _, stored := keys[name]; stored {
		delete(keys, name)
		if err := writeJSON(ctx, dataDir, filename, keys); err != nil {
			return err
		}
	}
	SetLinkedValue(dataDir, name, value)
	return nil
}

// SetLinkedValue keeps the value read for a linked variable; "" forgets it.
func SetLinkedValue(dataDir, name, value string) {
	linkedMu.Lock()
	defer linkedMu.Unlock()
	if value == "" || !validValue(value) {
		delete(linked[dataDir], name)
		return
	}
	if linked[dataDir] == nil {
		linked[dataDir] = map[string]string{}
	}
	linked[dataDir][name] = value
}

func linkedValues(dataDir string) map[string]string {
	linkedMu.Lock()
	defer linkedMu.Unlock()
	return maps.Clone(linked[dataDir])
}

// BeginLinkedRead makes AwaitLinked wait until the returned func is called.
func BeginLinkedRead(dataDir string) (done func()) {
	finished := make(chan struct{})
	linkedMu.Lock()
	reading[dataDir] = finished
	linkedMu.Unlock()
	return func() { close(finished) }
}

// AwaitLinked waits while the linked keys are read for the first time, so a
// session launched right after startup still gets its key.
func AwaitLinked(dataDir string) {
	linkedMu.Lock()
	finished := reading[dataDir]
	linkedMu.Unlock()
	if finished != nil {
		<-finished
	}
}

func dropReferenceLocked(ctx context.Context, dataDir, name string) error {
	SetLinkedValue(dataDir, name, "")
	references, err := loadReferences(dataDir)
	if err != nil {
		return err
	}
	if _, ok := references[name]; !ok {
		return nil
	}
	delete(references, name)
	return writeJSON(ctx, dataDir, referenceFilename, references)
}

func loadReferences(dataDir string) (map[string]domain.SecretReference, error) {
	if dataDir == "" {
		return nil, errors.New("AO data directory is empty")
	}
	data, err := os.ReadFile(filepath.Join(dataDir, referenceFilename))
	references := map[string]domain.SecretReference{}
	if errors.Is(err, os.ErrNotExist) {
		return references, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, &references); err != nil {
		return nil, errors.New("provider key references are invalid")
	}
	for name, reference := range references {
		if !validName(name) || !reference.Valid() {
			return nil, errors.New("provider key references contain an invalid entry")
		}
	}
	return references, nil
}

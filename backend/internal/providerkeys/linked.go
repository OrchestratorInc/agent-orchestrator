package providerkeys

import (
	"context"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// referenceFilename maps variables to 1Password references, never values.
const referenceFilename = "provider-api-keys-1password.json"

// linked holds the values read from 1Password, in memory only.
var (
	linkedMu sync.Mutex
	linked   = map[string]map[string]string{}
	reading  = map[string]linkedRead{}
)

type linkedRead struct {
	done chan struct{}
	keys map[string][]string
}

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
// It reports whether it kept value; one it refuses leaves the last value.
func SetLinkedValue(dataDir, name, value string) bool {
	linkedMu.Lock()
	defer linkedMu.Unlock()
	if value == "" {
		delete(linked[dataDir], name)
		return false
	}
	if !validValue(value) {
		return false
	}
	if linked[dataDir] == nil {
		linked[dataDir] = map[string]string{}
	}
	linked[dataDir][name] = value
	return true
}

func linkedValues(dataDir string) map[string]string {
	linkedMu.Lock()
	defer linkedMu.Unlock()
	return maps.Clone(linked[dataDir])
}

// BeginLinkedRead makes AwaitLinked hold the harnesses that use keys, a list
// of harnesses by variable, until done is called.
func BeginLinkedRead(dataDir string, keys map[string][]string) (done func()) {
	read := linkedRead{done: make(chan struct{}), keys: keys}
	linkedMu.Lock()
	reading[dataDir] = read
	linkedMu.Unlock()
	return func() { close(read.done) }
}

// AwaitLinked waits for harness's linked keys to be read after startup.
func AwaitLinked(ctx context.Context, dataDir, harness string) {
	linkedMu.Lock()
	read := reading[dataDir]
	linkedMu.Unlock()
	if !read.feeds(dataDir, harness) {
		return
	}
	select {
	case <-read.done:
	case <-ctx.Done():
	}
}

func (r linkedRead) feeds(dataDir, harness string) bool {
	mu.Lock()
	claims, err := loadClaims(dataDir)
	mu.Unlock()
	for name, harnesses := range r.keys {
		if slices.Contains(harnesses, harness) && (err != nil || !yieldsToSignIn(claims, name, harness)) {
			return true
		}
	}
	return false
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

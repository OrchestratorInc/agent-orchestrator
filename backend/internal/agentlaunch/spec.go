// Package agentlaunch persists the exact argv a runtime should execute.
package agentlaunch

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

// EnvSpecPath is the environment variable that holds the path to the launch spec file.
const EnvSpecPath = "AO_LAUNCH_SPEC"

// Spec describes the agent process the launcher trampoline should exec.
type Spec struct {
	WorkspacePath string   `json:"workspacePath"`
	Argv          []string `json:"argv"`
	FallbackArgv  []string `json:"fallbackArgv,omitempty"`
}

// WriteTemp serialises spec to a temporary JSON file and returns its path.
func WriteTemp(spec Spec) (string, error) {
	if err := ValidateCommand(spec.Argv); err != nil {
		return "", err
	}
	if len(spec.FallbackArgv) > 0 {
		if err := ValidateCommand(spec.FallbackArgv); err != nil {
			return "", err
		}
	}
	file, err := os.CreateTemp(os.TempDir(), "ao-launch-*.json")
	if err != nil {
		return "", errors.Errorf("create launch spec: %w", err)
	}
	path := file.Name()
	enc := json.NewEncoder(file)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(spec); err != nil {
		_ = file.Close()
		_ = os.Remove(path)
		return "", errors.Errorf("write launch spec: %w", err)
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(path)
		return "", errors.Errorf("close launch spec: %w", err)
	}
	return path, nil
}

// ReadAndRemove reads and deletes the spec file at path, returning its contents.
func ReadAndRemove(path string) (Spec, error) {
	info, err := os.Lstat(path)
	if err != nil || runfile.Private(path, false) != nil || !info.Mode().IsRegular() || !strings.HasPrefix(filepath.Base(path), "ao-launch-") || !strings.HasSuffix(path, ".json") || info.Size() > 16<<20 {
		return Spec{}, errors.New("invalid launch descriptor")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return Spec{}, errors.Errorf("read launch spec: %w", err)
	}
	_ = os.Remove(path)

	var spec Spec
	if err := json.Unmarshal(raw, &spec); err != nil {
		return Spec{}, errors.Errorf("parse launch spec: %w", err)
	}
	if len(spec.Argv) == 0 {
		return Spec{}, errors.Errorf("launch spec: argv is required")
	}
	if err := ValidateCommand(spec.Argv); err != nil {
		return Spec{}, err
	}
	if len(spec.FallbackArgv) > 0 {
		if err := ValidateCommand(spec.FallbackArgv); err != nil {
			return Spec{}, err
		}
	}
	return spec, nil
}

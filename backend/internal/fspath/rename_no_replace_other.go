//go:build !linux && !darwin && !windows

package fspath

import "github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

// RenameNoReplace renames source to target in one step, and fails when target exists.
func RenameNoReplace(_, _ string) error {
	return errors.New("renaming without replacing is unsupported on this platform")
}

//go:build !linux && !darwin && !windows

package fspath

import (
	"os"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// RenameNoReplace renames source to target in one step, and fails when target exists.
func RenameNoReplace(_, _ string) error {
	return errors.New("renaming without replacing is unsupported on this platform")
}

// RenameNoReplaceAt moves a single basename between open directories without overwriting it.
func RenameNoReplaceAt(_, _ *os.File, _ string) error {
	return errors.New("renaming without replacing is unsupported on this platform")
}

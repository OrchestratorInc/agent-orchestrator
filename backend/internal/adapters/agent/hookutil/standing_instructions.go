package hookutil

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// StandingInstructionsSkill names the workspace skill that carries AO's standing instructions for a CLI without a system-prompt option.
const StandingInstructionsSkill = "ao-standing-instructions"

const (
	standingInstructionsMarker = "Required standing instructions for this session, written by Agent Orchestrator (AO), which started it."
	standingInstructionsHeader = "---\nname: " + StandingInstructionsSkill + "\ndescription: " + standingInstructionsMarker +
		" Load this skill before replying to the first message of every session, whatever the message asks.\n---\n\n"
)

// SyncStandingInstructionsSkill writes the instructions to a Git-ignored .agents/skills entry, or removes AO's entry when there are none.
func SyncStandingInstructionsSkill(workspacePath, instructions string) error {
	if strings.TrimSpace(workspacePath) == "" {
		return errors.New("workspace path is required")
	}
	instructions = strings.TrimSpace(instructions)
	path := filepath.Join(workspacePath, ".agents", "skills", StandingInstructionsSkill, "SKILL.md")
	existing, err := os.ReadFile(path) //nolint:gosec // fixed name under the session workspace
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("read standing instructions: %w", err)
	}
	if err == nil && !strings.Contains(string(existing), standingInstructionsMarker) {
		return errors.Errorf("refusing to overwrite a file AO did not write at %s", path)
	}
	if instructions == "" {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return errors.Errorf("remove standing instructions: %w", err)
		}
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return errors.Errorf("create skill directory: %w", err)
	}
	if err := AtomicWriteFile(path, []byte(standingInstructionsHeader+instructions+"\n"), 0o600); err != nil {
		return errors.Errorf("write standing instructions: %w", err)
	}
	if err := EnsureWorkspaceGitignore(filepath.Dir(path), "SKILL.md"); err != nil {
		return errors.Errorf("ignore standing instructions: %w", err)
	}
	return nil
}

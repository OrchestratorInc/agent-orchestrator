package acp

import (
	"os"
	"path/filepath"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// SystemPromptFile writes cfg's system prompt to a file of the session's and
// returns its absolute path. A prompt carrying a handoff note can pass
// Windows' 32,767-character command line, so agents that read the prompt from
// a file are given the file instead.
func SystemPromptFile(cfg LaunchConfig, agent string) (string, error) {
	dir, err := filepath.Abs(filepath.Join(cfg.DataDir, "prompts", string(cfg.SessionID), agent))
	if err != nil {
		return "", errors.Errorf("%s system prompt dir: %w", agent, err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", errors.Errorf("create %s system prompt dir: %w", agent, err)
	}
	path := filepath.Join(dir, "system-prompt.md")
	if err := os.WriteFile(path, []byte(cfg.SystemPrompt), 0o600); err != nil {
		return "", errors.Errorf("write %s system prompt: %w", agent, err)
	}
	return path, nil
}

package acp

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// SessionPromptDir is the session-private directory a binding writes launch
// inputs to. Standing instructions are process input rather than workspace
// content, so they live under AO's data directory keyed by session, never in
// the user's checkout.
func SessionPromptDir(cfg LaunchConfig, binding string) string {
	return filepath.Join(cfg.DataDir, "prompts", string(cfg.SessionID), binding)
}

// WriteSessionPrompt writes content to a named file in the binding's session
// prompt directory and returns the path, for providers that accept standing
// instructions as a file rather than as a flag or protocol field.
func WriteSessionPrompt(
	ctx context.Context,
	cfg LaunchConfig,
	binding, name, content string,
) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if strings.TrimSpace(cfg.DataDir) == "" {
		return "", errors.Errorf("%s standing instructions require AO data directory", binding)
	}
	dir := SessionPromptDir(cfg, binding)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", errors.Errorf("create %s prompt directory: %w", binding, err)
	}
	path := filepath.Join(dir, name)
	body := strings.TrimRight(content, "\n") + "\n"
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		return "", errors.Errorf("write %s prompt file: %w", binding, err)
	}
	return path, nil
}

// StandingPreamble leads the first prompt with AO's standing instructions.
func StandingPreamble(cfg LaunchConfig) []acpsdk.ContentBlock {
	standing := strings.TrimSpace(cfg.SystemPrompt)
	if standing == "" {
		return nil
	}
	return []acpsdk.ContentBlock{StandingInstructionsBlock(standing)}
}

package gemini

import (
	"context"
	"regexp"
	"strconv"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

var versionPattern = regexp.MustCompile(`\b(\d+)\.(\d+)\.(\d+)\b`)

const minimumVersion = "0.60.0"

func supportedVersion(output string) bool {
	match := versionPattern.FindStringSubmatch(output)
	if match == nil {
		return false
	}
	parts := [3]int{}
	for i := range parts {
		parts[i], _ = strconv.Atoi(match[i+1])
	}
	return parts[0] > 0 || parts[1] >= 60
}

func checkVersion(ctx context.Context, binary string) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := aoprocess.CommandContext(ctx, binary, "--version")
	// The npm launcher is `#!/usr/bin/env node`; a daemon PATH without the
	// user's Node manager would fail the probe though Gemini works in a shell.
	cmd.Env = agentlaunch.ProcessEnvForLaunchBinary(ctx, binary)
	output, err := cmd.Output()
	if err != nil {
		return errors.Errorf("gemini: check CLI version: %w", err)
	}
	installed := versionPattern.FindString(string(output))
	if installed == "" {
		return errors.Errorf("gemini: CLI reported no version; %s or newer is required", minimumVersion)
	}
	if !supportedVersion(installed) {
		return errors.WithStack(&ports.AgentVersionUnsupportedError{Harness: domain.HarnessGemini, Installed: installed, Minimum: minimumVersion})
	}
	return nil
}

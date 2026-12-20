package gemini

import (
	"context"
	"regexp"
	"strconv"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

var versionPattern = regexp.MustCompile(`\b(\d+)\.(\d+)\.(\d+)\b`)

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
	// Readiness builds a fresh adapter for every check; reuse the last answer
	// while this launcher is the same file, so an unchanged Gemini is not
	// started again (about 2 CPU-s each time).
	output, err := binaryutil.RememberProbe(ctx, "gemini --version", binary, func() (string, error) {
		ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		cmd := aoprocess.CommandContext(ctx, binary, "--version")
		// The npm launcher is `#!/usr/bin/env node`; a daemon PATH without the
		// user's Node manager would fail the probe though Gemini works in a shell.
		cmd.Env = agentlaunch.ProcessEnvForLaunchBinary(ctx, binary)
		out, err := cmd.Output()
		return string(out), err
	})
	if err != nil {
		return errors.Errorf("gemini: check CLI version: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return errors.Errorf("gemini: check CLI version: %w", err)
	}
	if !supportedVersion(output) {
		return errors.Errorf("gemini: CLI 0.60.0 or newer is required")
	}
	return nil
}

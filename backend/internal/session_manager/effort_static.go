package sessionmanager

import (
	"strings"

	kiroagent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/kiro"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// harnessTakesEffort reports whether a harness's launch takes an effort level
// in every mode. Grok takes one only in Chat mode, so it is not listed.
func harnessTakesEffort(harness domain.AgentHarness) bool {
	switch harness {
	case domain.HarnessCodex, domain.HarnessClaudeCode, domain.HarnessCommandCode, domain.HarnessHermes,
		domain.HarnessKiro, domain.HarnessPi, domain.HarnessPrimeAgent, domain.HarnessOMP, domain.HarnessOpenInterpreter:
		return true
	}
	return false
}

// harnessTakesEffortInMode reports whether this launch can apply an effort
// level. OpenCode's ACP Chat driver sends it after the model; its terminal
// launch has no effort flag. Perplexity's Chat bridge carries no effort.
func harnessTakesEffortInMode(harness domain.AgentHarness, mode domain.SessionMode) bool {
	if harnessTakesEffort(harness) {
		return true
	}
	if harness == domain.HarnessPerplexity {
		return mode == domain.SessionModeTUI
	}
	return mode == domain.SessionModeChat &&
		(harness == domain.HarnessOpenCode || harness == domain.HarnessOpenCodeV2)
}

func harnessEffortUnsupportedError(harness domain.AgentHarness) error {
	return errors.Errorf("%w for harness %q: effort is only supported for codex, claude-code, command-code, hermes, kiro, pi, prime-agent, omp, and open-interpreter agents, Grok Chat or OpenCode Chat, or a Perplexity terminal", ports.ErrUnsupportedEffort, harness)
}

func kiroEffortLevelError(harness domain.AgentHarness, effort string) error {
	return errors.Errorf("%w for harness %q: effort %q is not a Kiro level (%s)",
		ports.ErrUnsupportedEffort, harness, effort, strings.Join(kiroagent.EffortLevels, ", "))
}

// CheckEffortOffline refuses an explicit effort that no launch of harness can
// take, using only what is known without running the agent or reading its
// model catalog: a harness with no effort at all, a level outside Kiro's list,
// and a level no Claude model accepts. It returns an error wrapping
// ports.ErrUnsupportedEffort, the same one a spawn gives for these cases.
//
// An empty effort or harness passes, and so do Grok, OpenCode and Perplexity (whose effort
// depends on the session mode) and every catalog-backed level (Codex, Pi, ...),
// which only the selected model's catalog or the agent's CLI can confirm.
func CheckEffortOffline(harness domain.AgentHarness, effort string) error {
	effort = strings.TrimSpace(effort)
	if effort == "" || harness == "" || harness == domain.HarnessGrok ||
		harness == domain.HarnessOpenCode || harness == domain.HarnessOpenCodeV2 || harness == domain.HarnessPerplexity {
		return nil
	}
	if !harnessTakesEffort(harness) {
		return harnessEffortUnsupportedError(harness)
	}
	switch harness {
	case domain.HarnessKiro:
		if _, ok := kiroagent.NormalizeEffort(effort); !ok {
			return kiroEffortLevelError(harness, effort)
		}
	case domain.HarnessClaudeCode:
		if !containsString(claudeEffortLevels, effort) {
			return errors.Errorf("%w %q for harness %q: Claude Code levels are %s",
				ports.ErrUnsupportedEffort, effort, harness, strings.Join(claudeEffortLevels, ", "))
		}
	}
	return nil
}

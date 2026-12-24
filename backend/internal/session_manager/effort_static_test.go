package sessionmanager

import (
	"context"
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestCheckEffortOffline(t *testing.T) {
	for _, tc := range []struct {
		harness domain.AgentHarness
		effort  string
		refused bool
	}{
		{harness: domain.HarnessAider, effort: "high", refused: true},
		{harness: domain.HarnessKiro, effort: "turbo", refused: true},
		{harness: domain.HarnessClaudeCode, effort: "minimal", refused: true},
		{harness: domain.HarnessAider, effort: "  "},
		{harness: "", effort: "turbo"},
		{harness: domain.HarnessGrok, effort: "high"},
		{harness: domain.HarnessCopilot, effort: "high"},
		{harness: domain.HarnessOpenCode, effort: "high"},
		{harness: domain.HarnessOpenCodeV2, effort: "high"},
		{harness: domain.HarnessKiro, effort: " High "},
		{harness: domain.HarnessClaudeCode, effort: "xhigh"},
		{harness: domain.HarnessCodex, effort: "anything-the-catalog-decides"},
	} {
		err := CheckEffortOffline(tc.harness, tc.effort)
		if refused := errors.Is(err, ports.ErrUnsupportedEffort); refused != tc.refused || (!tc.refused && err != nil) {
			t.Errorf("CheckEffortOffline(%q, %q) = %v, want refused=%t", tc.harness, tc.effort, err, tc.refused)
		}
	}
}

// TestResolveAgentConfigCopilotEffortDependsOnMode asserts Copilot forwards a
// requested effort only to its Terminal: an inherited role level keeps the
// provider default there, and Chat, whose ACP connection takes no effort,
// refuses an explicit level and clears an inherited one.
func TestResolveAgentConfigCopilotEffortDependsOnMode(t *testing.T) {
	m := &Manager{}
	project := domain.ProjectConfig{Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{Effort: "xhigh"}}}
	resolve := func(mode domain.SessionMode, effort string, override bool) (ports.AgentConfig, error) {
		return m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCopilot, RequestedMode: mode,
			AgentConfig: ports.AgentConfig{Effort: effort}, EffortOverride: override,
		}, project)
	}

	if resolved, err := resolve(domain.SessionModeTUI, " high ", true); err != nil || resolved.Effort != "high" {
		t.Fatalf("terminal explicit effort = %#v, %v, want high", resolved, err)
	}
	if resolved, err := resolve(domain.SessionModeTUI, "", false); err != nil || resolved.Effort != "" {
		t.Fatalf("terminal inherited effort = %#v, %v, want provider default", resolved, err)
	}
	fromSettings, err := m.resolveAgentConfig(context.Background(), ports.SpawnConfig{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCopilot, RequestedMode: domain.SessionModeTUI,
		AgentConfig: ports.AgentConfig{Effort: "high"}, EffortFromSettings: true,
	}, project)
	if err != nil || fromSettings.Effort != "" {
		t.Fatalf("terminal Settings effort = %#v, %v, want provider default", fromSettings, err)
	}
	if _, err := resolve(domain.SessionModeChat, "high", true); !errors.Is(err, ports.ErrUnsupportedEffort) {
		t.Fatalf("chat explicit effort err = %v, want ErrUnsupportedEffort", err)
	}
	if resolved, err := resolve(domain.SessionModeChat, "", false); err != nil || resolved.Effort != "" {
		t.Fatalf("chat inherited effort = %#v, %v, want provider default", resolved, err)
	}
}

func TestHarnessTakesEffortInMode(t *testing.T) {
	for _, tc := range []struct {
		harness domain.AgentHarness
		mode    domain.SessionMode
		want    bool
	}{
		{harness: domain.HarnessOpenCode, mode: domain.SessionModeChat, want: true},
		{harness: domain.HarnessOpenCodeV2, mode: domain.SessionModeChat, want: true},
		{harness: domain.HarnessOpenCode, mode: domain.SessionModeTUI},
		{harness: domain.HarnessOpenCodeV2, mode: domain.SessionModeTUI},
		{harness: domain.HarnessCodex, mode: domain.SessionModeTUI, want: true},
		{harness: domain.HarnessDockerAgent, mode: domain.SessionModeChat},
	} {
		if got := harnessTakesEffortInMode(tc.harness, tc.mode); got != tc.want {
			t.Errorf("harnessTakesEffortInMode(%q, %q) = %t, want %t", tc.harness, tc.mode, got, tc.want)
		}
	}
}

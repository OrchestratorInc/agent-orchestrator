package daemon

import (
	"context"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters"
	agentregistry "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	agentsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/agent"
)

type mutablePreferredAgent struct {
	delay     time.Duration
	installed atomic.Bool
	auth      atomic.Value // ports.AgentAuthStatus
}

func (a *mutablePreferredAgent) ResolveBinary(context.Context) (string, error) {
	if !a.installed.Load() {
		return "", ports.ErrAgentBinaryNotFound
	}
	return "/usr/local/bin/aider", nil
}

func (a *mutablePreferredAgent) AuthStatus(context.Context) (ports.AgentAuthStatus, error) {
	time.Sleep(a.delay)
	if status, ok := a.auth.Load().(ports.AgentAuthStatus); ok {
		return status, nil
	}
	return ports.AgentAuthStatusAuthorized, nil
}

func (*mutablePreferredAgent) GetConfigSpec(context.Context) (ports.ConfigSpec, error) {
	return ports.ConfigSpec{}, nil
}

func (*mutablePreferredAgent) GetLaunchCommand(context.Context, ports.LaunchConfig) ([]string, error) {
	return nil, nil
}

func (*mutablePreferredAgent) GetPromptDeliveryStrategy(context.Context, ports.LaunchConfig) (ports.PromptDeliveryStrategy, error) {
	return "", nil
}

func (*mutablePreferredAgent) GetAgentHooks(context.Context, ports.WorkspaceHookConfig) error {
	return nil
}

func (*mutablePreferredAgent) GetRestoreCommand(context.Context, ports.RestoreConfig) ([]string, bool, error) {
	return nil, false, nil
}

func (*mutablePreferredAgent) SessionInfo(context.Context, ports.SessionRef) (ports.SessionInfo, bool, error) {
	return ports.SessionInfo{}, false, nil
}

func TestPreferredProjectAgentRechecksCachedNotInstalledWithinDisplayTTL(t *testing.T) {
	ctx := context.Background()
	fake := &mutablePreferredAgent{}
	fake.auth.Store(ports.AgentAuthStatusAuthorized)
	agentSvc := agentsvc.NewWithAgents([]agentregistry.HarnessAgent{{
		Harness:  domain.HarnessAider,
		Manifest: adapters.Manifest{Name: "Aider"},
		Agent:    fake,
	}})
	pick := preferredProjectAgent(agentSvc)

	// Populate the 5-minute display cache with not_installed.
	if got := pick(ctx); got != "" {
		t.Fatalf("before install: pick = %q, want empty", got)
	}

	// Installing the binary immediately after must bypass the cached not_installed entry.
	fake.installed.Store(true)
	if got := pick(ctx); got != domain.HarnessAider {
		t.Fatalf("after install within display TTL: pick = %q, want %q", got, domain.HarnessAider)
	}
}

func TestPreferredProjectAgentRechecksCachedUnauthorizedWithinDisplayTTL(t *testing.T) {
	ctx := context.Background()
	fake := &mutablePreferredAgent{}
	fake.installed.Store(true)
	fake.auth.Store(ports.AgentAuthStatusUnauthorized)
	agentSvc := agentsvc.NewWithAgents([]agentregistry.HarnessAgent{{
		Harness:  domain.HarnessCodex,
		Manifest: adapters.Manifest{Name: "Codex"},
		Agent:    fake,
	}})
	pick := preferredProjectAgent(agentSvc)

	// Populate the 5-minute display cache with installed + unauthorized.
	if got := pick(ctx); got != "" {
		t.Fatalf("while signed out: pick = %q, want empty", got)
	}

	// Signing in immediately after must bypass the cached unauthorized entry.
	fake.auth.Store(ports.AgentAuthStatusAuthorized)
	if got := pick(ctx); got != domain.HarnessCodex {
		t.Fatalf("after sign-in within display TTL: pick = %q, want %q", got, domain.HarnessCodex)
	}
}

func TestPreferredProjectAgentRechecksOpenCodePluginLogin(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	synctest.Test(t, func(t *testing.T) {
		openCode, aider := &mutablePreferredAgent{}, &mutablePreferredAgent{}
		openCode.installed.Store(true)
		openCode.auth.Store(ports.AgentAuthStatusUnknown)
		aider.installed.Store(true)
		aider.auth.Store(ports.AgentAuthStatusConfigured)
		agents := agentsvc.NewWithAgents([]agentregistry.HarnessAgent{
			{Harness: domain.HarnessOpenCodeV2, Agent: openCode},
			{Harness: domain.HarnessAider, Agent: aider},
		})
		pick := preferredProjectAgent(agents)
		if got := pick(t.Context()); got != domain.HarnessAider {
			t.Fatalf("before login: got %q, want Aider", got)
		}
		openCode.auth.Store(ports.AgentAuthStatusAuthorized)
		time.Sleep(6 * time.Minute)
		display, err := agents.EnsureReadiness(t.Context(), nil, domain.AgentReadinessPurposeDisplay)
		if err != nil || domain.PreferredInstalledProjectAgent(display.Agents) != domain.HarnessAider {
			t.Fatalf("passive display rechecked the login: %+v, %v", display, err)
		}
		if got := pick(t.Context()); got != domain.HarnessOpenCodeV2 {
			t.Fatalf("after plugin login: got %q, want OpenCode 2", got)
		}
		openCode.auth.Store(ports.AgentAuthStatusUnknown)
		time.Sleep(4 * time.Minute)
		if got := pick(t.Context()); got != domain.HarnessOpenCodeV2 {
			t.Fatalf("within display interval: got %q, want OpenCode 2", got)
		}
		time.Sleep(time.Minute)
		if got := pick(t.Context()); got != domain.HarnessAider {
			t.Fatalf("after plugin logout: got %q, want Aider", got)
		}
	})
}

func TestPreferredProjectAgentSkipsUnrelatedChecks(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	synctest.Test(t, func(t *testing.T) {
		codex, openCode, hermes := &mutablePreferredAgent{}, &mutablePreferredAgent{}, &mutablePreferredAgent{delay: 5 * time.Second}
		codex.installed.Store(true)
		openCode.installed.Store(true)
		hermes.installed.Store(true)
		agents := agentsvc.NewWithAgents([]agentregistry.HarnessAgent{
			{Harness: domain.HarnessCodex, Agent: codex},
			{Harness: domain.HarnessOpenCodeV2, Agent: openCode},
			{Harness: domain.HarnessHermes, Agent: hermes},
		})
		<-agents.WarmReadiness()
		time.Sleep(6 * time.Minute)
		if _, err := agents.EnsureAgentReadiness(t.Context(), "codex", domain.AgentReadinessPurposeDisplay); err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		if got := preferredProjectAgent(agents)(t.Context()); got != domain.HarnessCodex || time.Since(start) != 0 {
			t.Fatalf("selected %q after %v, want Codex without waiting for Hermes", got, time.Since(start))
		}
		codex.installed.Store(false)
		agents.InvalidateAgentInstallation("codex")
		if _, err := agents.EnsureAgentReadiness(t.Context(), "codex", domain.AgentReadinessPurposeDisplay); err != nil {
			t.Fatal(err)
		}
		if got := preferredProjectAgent(agents)(t.Context()); got != domain.HarnessOpenCodeV2 || time.Since(start) != 0 {
			t.Fatalf("selected %q after %v, want OpenCode 2 without waiting for Hermes", got, time.Since(start))
		}
	})
}

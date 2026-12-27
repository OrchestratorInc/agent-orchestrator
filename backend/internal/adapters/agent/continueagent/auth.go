package continueagent

import (
	"context"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/modelcatalog"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var _ ports.AgentAuthChecker = (*Plugin)(nil)

// AuthStatus returns the plugin's local authentication status. Continue has no
// status command, so this reads what its CLI reads: a key in the environment,
// or a model in config.yaml whose key it can find.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	if _, err := p.ResolveBinary(ctx); err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	providers, home := modelcatalog.ContinueCredentials(ports.AuthEnvironmentOverrides(ctx))
	if len(providers) > 0 {
		evidence := authprobe.FileSource(filepath.Join(home, "config.yaml")).WithMethod(domain.AgentAccountMethodAPIKey)
		evidence.Provider = strings.Join(providers, ", ")
		ports.RecordAuthEvidence(ctx, evidence)
		return ports.AgentAuthStatusConfigured, nil
	}
	if authprobe.CredentialEnvironment(ctx, domain.AgentAccountMethodAPIKey, "ANTHROPIC_API_KEY") != "" {
		return ports.AgentAuthStatusConfigured, nil
	}
	// A project's environment, a workspace's own .env or a local model can still
	// work, and Unauthorized would block those launches.
	return ports.AgentAuthStatusUnknown, nil
}

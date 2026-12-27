package continueagent

import (
	"context"
	"os"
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
	if authprobe.CredentialEnvironment(ctx, domain.AgentAccountMethodAPIKey, "CONTINUE_API_KEY", "ANTHROPIC_API_KEY") != "" {
		return ports.AgentAuthStatusConfigured, nil
	}
	// A config can use a local model without a key, a workspace's own .env, or
	// an earlier hub login, so its presence leaves the answer open.
	if home == "" || authprobe.Getenv(ctx, "CONTINUE_USE_BEDROCK") == "1" {
		return ports.AgentAuthStatusUnknown, nil
	}
	for _, name := range []string{"config.yaml", "config.json", "auth.json"} {
		if _, err := os.Stat(filepath.Join(home, name)); !os.IsNotExist(err) {
			return ports.AgentAuthStatusUnknown, nil
		}
	}
	return ports.AgentAuthStatusUnauthorized, nil
}

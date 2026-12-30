package commandcode

import (
	"context"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

var _ ports.AgentAuthChecker = (*Plugin)(nil)

// commandCodeAuthProbeTimeout bounds `cmd status`, which performs local
// startup work before printing the status line.
const commandCodeAuthProbeTimeout = 5 * time.Second

// AuthStatus returns the plugin's local authentication status by running
// `cmd status`.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	binary, err := p.binary(ctx)
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	return commandCodeAuthStatus(ctx, binary)
}

func commandCodeAuthStatus(ctx context.Context, binary string) (ports.AgentAuthStatus, error) {
	if err := ctx.Err(); err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	if strings.TrimSpace(binary) == "" {
		return ports.AgentAuthStatusUnknown, nil
	}
	runCtx, cancel := context.WithTimeout(ctx, commandCodeAuthProbeTimeout)
	defer cancel()
	// `cmd status` may exit non-zero when signed out, so classify whatever text
	// it printed instead of treating the exit code as a probe failure.
	out, _ := authprobe.CmdRunner(runCtx, binary, "status")
	status := commandCodeAuthStatusFromOutput(string(out))
	if status.HasCredential() {
		if envVar := commandCodeEnvVarFromOutput(string(out)); status == ports.AgentAuthStatusConfigured && envVar != "" {
			ports.RecordAuthEvidence(ctx, domain.EnvironmentSource(envVar).WithMethod(domain.AgentAccountMethodAPIKey))
		} else {
			ports.RecordAuthEvidence(ctx, domain.CommandSource(binary, "status"))
		}
	}
	return status, nil
}

func commandCodeEnvVarFromOutput(out string) string {
	for _, line := range strings.Split(out, "\n") {
		if !strings.Contains(strings.ToLower(line), "(env var)") {
			continue
		}
		_, rest, ok := strings.Cut(line, "$")
		if !ok {
			continue
		}
		end := 0
		for end < len(rest) {
			c := rest[end]
			if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' {
				end++
				continue
			}
			break
		}
		if end > 0 {
			return rest[:end]
		}
	}
	return ""
}

// commandCodeAuthStatusFromOutput classifies `cmd status` output. Command Code
// prints "Authentication verified" when signed in, which the shared authprobe
// needles do not recognize, so an explicit "verified" is treated as authorized.
func commandCodeAuthStatusFromOutput(out string) ports.AgentAuthStatus {
	text := strings.ToLower(out)
	if strings.Contains(text, "not verified") {
		return ports.AgentAuthStatusUnauthorized
	}
	if strings.Contains(text, "(env var)") {
		return ports.AgentAuthStatusConfigured
	}
	status := authprobe.StatusFromText(out)
	if status == ports.AgentAuthStatusUnknown && strings.Contains(text, "verified") {
		return ports.AgentAuthStatusAuthorized
	}
	return status
}

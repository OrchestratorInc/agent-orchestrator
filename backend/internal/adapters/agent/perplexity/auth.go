package perplexity

import (
	"context"
	"encoding/json"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

var _ ports.AgentAuthChecker = (*Plugin)(nil)

var accountStatusArgs = []string{"account", "status", "--json"}

// AuthStatus asks Perplexity's service whether this device is signed in.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	status, _, _, err := p.AuthStatusWithDiagnostics(ctx)
	return status, err
}

// AuthStatusWithDiagnostics reports the account and the check that produced the verdict.
func (p *Plugin) AuthStatusWithDiagnostics(ctx context.Context) (ports.AgentAuthStatus, domain.AgentAccountIdentity, []domain.AgentAuthDiagnostic, error) {
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return ports.AgentAuthStatusUnknown, domain.AgentAccountIdentity{}, nil, err
	}
	var identity domain.AgentAccountIdentity
	status, steps, err := authprobe.CLIStatusWithDiagnostics(ctx, binary, [][]string{accountStatusArgs}, 15*time.Second, func(output []byte) (ports.AgentAuthStatus, bool) {
		status, account := parseAccountStatus(output)
		identity = account
		return status, true
	})
	if err != nil || status != ports.AgentAuthStatusAuthorized {
		return status, domain.AgentAccountIdentity{}, steps, err
	}
	identity.SourceKind = domain.AgentCredentialSourceCommand
	identity.Source = domain.CommandSource(binary, accountStatusArgs...).Source
	ports.RecordAuthEvidence(ctx, identity)
	switch readDevice(ctx, binary).State {
	case "offline":
		steps = append(steps, domain.NewAgentAuthDiagnostic("perplexity device status", "perplexity_not_connected"))
	case "connected":
		steps = append(steps, domain.NewAgentAuthDiagnostic("perplexity device status", "perplexity_connected"))
	}
	return status, identity, steps, nil
}

// ConnectedDeviceID is the id Perplexity knows this computer by, or empty when it is not known to be connected.
// Signing out retires the id, and the next sign-in gets a new one.
func ConnectedDeviceID(ctx context.Context, binary string) string {
	device := readDevice(ctx, binary)
	if device.State != "connected" {
		return ""
	}
	return device.ID
}

type deviceStatus struct {
	State string `json:"state"`
	ID    string `json:"device_id"`
}

// readDevice is empty when the check fails, which proves neither state.
func readDevice(ctx context.Context, binary string) deviceStatus {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	output, err := process.CommandContext(ctx, binary, "device", "status", "--json").Output()
	var device deviceStatus
	if err != nil || json.Unmarshal(output, &device) != nil {
		return deviceStatus{}
	}
	return device
}

func parseAccountStatus(output []byte) (ports.AgentAuthStatus, domain.AgentAccountIdentity) {
	var account struct {
		SignedIn     *bool  `json:"signed_in"`
		Email        string `json:"email"`
		Capabilities struct {
			Plan struct {
				Tier string `json:"tier"`
			} `json:"plan"`
		} `json:"capabilities"`
	}
	if err := json.Unmarshal(output, &account); err != nil || account.SignedIn == nil {
		return ports.AgentAuthStatusUnknown, domain.AgentAccountIdentity{}
	}
	if !*account.SignedIn {
		return ports.AgentAuthStatusUnauthorized, domain.AgentAccountIdentity{}
	}
	return ports.AgentAuthStatusAuthorized, domain.AgentAccountIdentity{
		Method: domain.AgentAccountMethodAccount, Provider: "Perplexity",
		Email: account.Email, Plan: account.Capabilities.Plan.Tier,
	}
}

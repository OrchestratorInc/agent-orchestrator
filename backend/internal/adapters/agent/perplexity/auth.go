package perplexity

import (
	"context"
	"encoding/json"
	"io/fs"
	"os"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

var _ ports.AgentAuthChecker = (*Plugin)(nil)

var accountStatusArgs = []string{"account", "status", "--json"}

// AuthStatus asks Perplexity's service whether this device is signed in.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	status, _, _, err := p.authStatus(ctx, false)
	return status, err
}

// AuthStatusWithDiagnostics reports the account and the check that produced the verdict.
func (p *Plugin) AuthStatusWithDiagnostics(ctx context.Context) (ports.AgentAuthStatus, domain.AgentAccountIdentity, []domain.AgentAuthDiagnostic, error) {
	return p.authStatus(ctx, true)
}

func (p *Plugin) authStatus(ctx context.Context, readUsage bool) (ports.AgentAuthStatus, domain.AgentAccountIdentity, []domain.AgentAuthDiagnostic, error) {
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return ports.AgentAuthStatusUnknown, domain.AgentAccountIdentity{}, nil, err
	}
	usageCtx, cancelUsage := context.WithTimeout(ctx, 8*time.Second)
	defer cancelUsage()
	usage := make(chan string, 1)
	if readUsage {
		go func() { usage <- accountUsage(usageCtx, binary) }()
	} else {
		usage <- ""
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
	device := readDeviceStatus(ctx, binary)
	switch device.State {
	case "offline":
		steps = append(steps, domain.NewAgentAuthDiagnostic("perplexity device status", "perplexity_not_connected"))
		if device.folderMissing() {
			steps = append(steps, domain.NewAgentAuthDiagnostic("perplexity device status", "perplexity_folder_missing"))
		}
	case "connected":
		steps = append(steps, domain.NewAgentAuthDiagnostic("perplexity device status", "perplexity_connected"))
	}
	select {
	case identity.Usage = <-usage:
	case <-usageCtx.Done():
		select {
		case identity.Usage = <-usage:
		default:
		}
	}
	return status, identity, steps, nil
}

// accountUsage reads the text output because only it covers every kind of plan.
func accountUsage(ctx context.Context, binary string) string {
	cmd := process.CommandContext(ctx, binary, "computer", "usage", "--non-interactive")
	process.ConfigureTreeCancellation(cmd)
	cmd.WaitDelay = 100 * time.Millisecond
	output, err := cmd.Output()
	if err != nil {
		return ""
	}
	var lines []string
	for line := range strings.Lines(string(output)) {
		line = strings.TrimPrefix(strings.TrimSpace(line), "- ")
		if line != "" && !strings.Contains(line, "https://") {
			lines = append(lines, line)
		}
	}
	return strings.Join(lines, " · ")
}

// ConnectedDeviceID is the id Perplexity knows this computer by, or empty when it is not known to be connected.
// Signing out retires the id, and the next sign-in gets a new one.
func ConnectedDeviceID(ctx context.Context, binary string) string {
	device := readDeviceStatus(ctx, binary)
	if device.State != "connected" {
		return ""
	}
	return device.ID
}

const (
	deviceNoteStart = "[Agent Orchestrator] This computer is connected to Perplexity as "
	deviceNoteEnd   = "`perplexity device edit --switch-mode automatic` allows it."
)

// DeviceNote asks the agent to move its session to this computer's current device id.
func DeviceNote(device, folder string) string {
	return deviceNoteStart + device + ". " +
		"If this session runs in Cloud, or on a device that is still connected, stay there and ignore this note. " +
		"If its device is no longer connected, switch to " + device + " with the folder " + folder + " before running anything. " +
		"If that switch is not allowed, tell the user that " + deviceNoteEnd + "\n\n"
}

// withoutDeviceNote returns the message the user wrote. Perplexity logs it with the note in front.
func withoutDeviceNote(text string) string {
	if !strings.HasPrefix(text, deviceNoteStart) {
		return text
	}
	if _, message, ok := strings.Cut(text, deviceNoteEnd); ok {
		return strings.TrimSpace(message)
	}
	return text
}

type deviceStatus struct {
	State     string `json:"state"`
	ID        string `json:"device_id"`
	Workspace string `json:"workspace"`
}

// folderMissing reports a saved connection that cannot start: Perplexity
// refuses to run it once the folder it was connected from is gone.
func (d deviceStatus) folderMissing() bool {
	if d.Workspace == "" {
		return false
	}
	_, err := os.Stat(d.Workspace)
	return errors.Is(err, fs.ErrNotExist)
}

// readDeviceStatus is empty when the check fails, which proves neither state.
func readDeviceStatus(ctx context.Context, binary string) deviceStatus {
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

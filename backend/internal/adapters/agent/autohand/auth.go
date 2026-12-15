package autohand

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var _ ports.AgentAuthChecker = (*Plugin)(nil)

// durableCredentialPrefix marks Autohand credentials that do not expire.
const durableCredentialPrefix = "ahc_"

// AuthStatus returns the plugin's local authentication status.
//
// Autohand refuses to run without its own account sign-in: the CLI stops with
// "Not signed in" and the ACP adapter's session/new returns "Authentication
// required" until `autohand login` has stored an account token in its config.
// Provider API keys only choose the model and never stand in for that sign-in,
// so they are not evidence here. Only `--bare` accepts AUTOHAND_API_KEY instead,
// and AO does not launch Autohand in bare mode.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	if err := ctx.Err(); err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	if _, err := p.ResolveBinary(ctx); err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	configPath := autohandConfigPath()
	status, err := autohandConfigAuthStatus(configPath, time.Now())
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	if status == ports.AgentAuthStatusAuthorized {
		ports.RecordAuthEvidence(ctx, authprobe.FileSource(configPath).WithMethod(domain.AgentAccountMethodAccount))
	}
	return status, nil
}

// autohandConfigAuthStatus reads the account sign-in from Autohand's config.
// A missing file or token means `autohand login` has not run, and a token past
// its recorded expiry means Autohand will ask to sign in again.
func autohandConfigAuthStatus(configPath string, now time.Time) (ports.AgentAuthStatus, error) {
	data, err := os.ReadFile(configPath) //nolint:gosec // path is the user's own Autohand config
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ports.AgentAuthStatusUnauthorized, nil
		}
		return ports.AgentAuthStatusUnknown, err
	}
	if strings.TrimSpace(string(data)) == "" {
		return ports.AgentAuthStatusUnauthorized, nil
	}

	var config struct {
		Auth *struct {
			Token     string `json:"token"`
			ExpiresAt string `json:"expiresAt"`
		} `json:"auth"`
	}
	if err := json.Unmarshal(data, &config); err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	if config.Auth == nil || !usableSecret(config.Auth.Token) {
		return ports.AgentAuthStatusUnauthorized, nil
	}
	// Autohand never expires its durable "ahc_" credentials; other tokens carry
	// an ISO expiry, and one Autohand cannot parse is not treated as expired.
	if strings.HasPrefix(strings.TrimSpace(config.Auth.Token), durableCredentialPrefix) {
		return ports.AgentAuthStatusAuthorized, nil
	}
	if expiresAt := strings.TrimSpace(config.Auth.ExpiresAt); expiresAt != "" {
		expiry, err := time.Parse(time.RFC3339, expiresAt)
		if err == nil && !expiry.After(now) {
			return ports.AgentAuthStatusUnauthorized, nil
		}
	}
	return ports.AgentAuthStatusAuthorized, nil
}

func usableSecret(value string) bool {
	normalized := strings.TrimSpace(value)
	if normalized == "" {
		return false
	}
	switch strings.ToLower(normalized) {
	case "api key", "apikey", "your api key", "your-api-key", "your_api_key", "token", "your token", "your-token", "your_token", "changeme", "change-me", "replace-me", "replace_me":
		return false
	default:
		return true
	}
}

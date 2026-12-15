package kiro

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var (
	_ ports.AgentAuthChecker            = (*Plugin)(nil)
	_ ports.AgentAuthDiagnosticsChecker = (*Plugin)(nil)
)

// AuthStatus returns the plugin's local authentication status.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	status, _, _, err := p.AuthStatusWithDiagnostics(ctx)
	return status, err
}

// AuthStatusWithDiagnostics also names the account `whoami` reports and
// retains the evidence from the same auth check.
func (p *Plugin) AuthStatusWithDiagnostics(ctx context.Context) (ports.AgentAuthStatus, domain.AgentAccountIdentity, []domain.AgentAuthDiagnostic, error) {
	binary, err := p.kiroBinary(ctx)
	if err != nil {
		return ports.AgentAuthStatusUnknown, domain.AgentAccountIdentity{}, nil, err
	}
	// Native login decides first; the environment key is the fallback.
	status, account, steps, err := kiroWhoamiAuthDiagnostics(ctx, binary)
	if err != nil && ctx.Err() != nil {
		return ports.AgentAuthStatusUnknown, domain.AgentAccountIdentity{}, steps, err
	}
	if err == nil && status == ports.AgentAuthStatusAuthorized {
		return status, account, steps, nil
	}
	if name := authprobe.CredentialEnvironment(ctx, domain.AgentAccountMethodAPIKey, "KIRO_API_KEY"); name != "" {
		return ports.AgentAuthStatusAuthorized, domain.EnvironmentSource(name).WithMethod(domain.AgentAccountMethodAPIKey), steps, nil
	}
	return status, account, steps, err
}

func kiroWhoamiAuthDiagnostics(ctx context.Context, binary string) (ports.AgentAuthStatus, domain.AgentAccountIdentity, []domain.AgentAuthDiagnostic, error) {
	if binary == "" {
		return ports.AgentAuthStatusUnknown, domain.AgentAccountIdentity{}, nil, nil
	}
	// Kiro documents `whoami` as its authentication-status command. Keep the
	// probe bounded so catalog refresh cannot hang on a broken CLI install.
	var account domain.AgentAccountIdentity
	status, steps, err := authprobe.CLIStatusWithDiagnostics(
		ctx, binary, [][]string{{"whoami", "--format", "json"}}, 3*time.Second, func(out []byte) (ports.AgentAuthStatus, bool) {
			status, ok := kiroStatusFromWhoami(out)
			if ok && status == ports.AgentAuthStatusAuthorized {
				account = kiroWhoamiAccount(out)
			}
			return status, ok
		})
	if status != ports.AgentAuthStatusAuthorized {
		account = domain.AgentAccountIdentity{}
	}
	return status, account, steps, err
}

// kiroWhoamiAccount reads the email and auth method from a signed-in `whoami`,
// inline or under "account". ApiKey payloads stay distinct from native accounts
// so browser login probes do not treat API-key-only auth as a native session.
func kiroWhoamiAccount(out []byte) domain.AgentAccountIdentity {
	var payload struct {
		Email       string `json:"email"`
		AccountType string `json:"accountType"`
		Account     *struct {
			Email       string `json:"email"`
			AccountType string `json:"accountType"`
		} `json:"account"`
	}
	if json.NewDecoder(bytes.NewReader(out)).Decode(&payload) != nil {
		return domain.AgentAccountIdentity{}
	}
	email := payload.Email
	accountType := payload.AccountType
	if payload.Account != nil {
		if email == "" {
			email = payload.Account.Email
		}
		if accountType == "" {
			accountType = payload.Account.AccountType
		}
	}
	method := domain.AgentAccountMethodAccount
	if strings.EqualFold(strings.TrimSpace(accountType), "ApiKey") {
		method = domain.AgentAccountMethodAPIKey
	}
	return domain.AgentAccountIdentity{Email: email, Method: method}
}

// kiroStatusFromWhoami reads `kiro-cli whoami --format json`.
//
// Signed in, Kiro prints a JSON identity object followed by a plain-text
// "Profile:" block, so the payload as a whole is not valid JSON and the shared
// prose classifier matched nothing in it — which is why a valid login reported
// as unknown (#5048). Decoding only the leading value skips that trailer.
//
// The signed-out shape (`{"account":null}`) is handled by the shared
// classifier, so this reports only what it can positively recognize and leaves
// everything else to fall back.
func kiroStatusFromWhoami(out []byte) (ports.AgentAuthStatus, bool) {
	var payload map[string]json.RawMessage
	if err := json.NewDecoder(bytes.NewReader(out)).Decode(&payload); err != nil {
		return "", false
	}
	if raw, ok := payload["account"]; ok {
		if isJSONNull(raw) {
			return ports.AgentAuthStatusUnauthorized, true
		}
		return ports.AgentAuthStatusAuthorized, true
	}
	// Builds that report the identity inline rather than under "account".
	for _, key := range []string{"email", "accountType", "startUrl"} {
		if raw, ok := payload[key]; ok && !isJSONNull(raw) && !isBlankJSONString(raw) {
			return ports.AgentAuthStatusAuthorized, true
		}
	}
	return "", false
}

func isJSONNull(raw json.RawMessage) bool {
	return string(bytes.TrimSpace(raw)) == "null"
}

func isBlankJSONString(raw json.RawMessage) bool {
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return false
	}
	return strings.TrimSpace(s) == ""
}

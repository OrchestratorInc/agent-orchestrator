package deepseekharness

import (
	"context"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var _ ports.AgentAuthChecker = (*Plugin)(nil)

// credentialsPathEnv, when set, points AO at a DeepSeek Harness credential store
// other than the default location.
const credentialsPathEnv = "DSH_CREDENTIALS_PATH"

// deepseekCredentialKey is the credential DeepSeek Harness stores for the
// first-party "deepseek-official" model route, and the one a prompt needs. Other
// entries in the same store (an OpenCode Go key, for example) authorize a
// different provider and must not be read as DeepSeek Harness being ready.
//
// It names an environment variable and a store entry, and carries no secret of
// its own.
const deepseekCredentialKey = "DEEPSEEK_API_KEY" //nolint:gosec // a credential's name, not a credential value

// deepseekAccountRecordKey addresses the grant DeepSeek Harness stores when the
// user signs in with a DeepSeek account instead of an API key. It names a store
// entry and carries no secret.
const deepseekAccountRecordKey = "deepseek-account-platform/default"

// AuthStatus reports whether DeepSeek Harness has a DeepSeek credential. The
// Harness ACP server advertises no authentication surface (its initialize
// response carries no auth methods and authenticate always succeeds), so the
// only local evidence is the credential store, then the environment. Absent
// evidence stays unknown: Harness may be routed through a provider configured in
// its profile, which AO cannot see from here.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	if _, err := p.ResolveBinary(ctx); err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	if status, ok, err := deepseekLocalAuthStatus(ctx); err != nil {
		return ports.AgentAuthStatusUnknown, err
	} else if ok {
		return status, nil
	}
	return ports.AgentAuthStatusUnknown, nil
}

// deepseekLocalAuthStatus checks the Harness credential store first;
// DEEPSEEK_API_KEY in the environment is the fallback.
func deepseekLocalAuthStatus(ctx context.Context) (ports.AgentAuthStatus, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.AgentAuthStatusUnknown, false, err
	}
	status, ok, err := deepseekStoredAuthStatus(ctx)
	// An account grant is only Configured; a DEEPSEEK_API_KEY in the
	// environment is the stronger evidence, so it is checked before settling.
	if err == nil && ok && status == ports.AgentAuthStatusAuthorized {
		return status, true, nil
	}
	if authprobe.CredentialEnvironment(ctx, domain.AgentAccountMethodAPIKey, deepseekCredentialKey) != "" {
		return ports.AgentAuthStatusAuthorized, true, nil
	}
	if err == nil && ok && status.HasCredential() {
		return status, true, nil
	}
	return status, ok, err
}

func deepseekStoredAuthStatus(ctx context.Context) (ports.AgentAuthStatus, bool, error) {
	path, err := deepseekCredentialsPath()
	if err != nil {
		return ports.AgentAuthStatusUnknown, false, err
	}
	status, method, ok, err := deepseekCredentialsStatus(path)
	if status.HasCredential() {
		ports.RecordAuthEvidence(ctx, authprobe.FileSource(path).WithMethod(method))
	}
	return status, ok, err
}

// deepseekCredentialsPath resolves the Harness credential store. DSH_HOME moves
// the whole Harness home, so honour it the same way AO's other adapters honour
// their CLI's home overrides.
func deepseekCredentialsPath() (string, error) {
	if override := strings.TrimSpace(os.Getenv(credentialsPathEnv)); override != "" {
		return override, nil
	}
	home := strings.TrimSpace(os.Getenv("DSH_HOME"))
	if home == "" {
		resolved, err := os.UserHomeDir()
		if err != nil || resolved == "" {
			return "", err
		}
		home = filepath.Join(resolved, ".dsh")
	}
	return filepath.Join(home, ".credentials.yaml"), nil
}

// deepseekCredentialsStatus reads the store without exposing its contents. The
// file is YAML: a current Harness writes `version: 1` with credentials under
// `refs:`, mapping each addressable name straight to its secret, so a
// DEEPSEEK_API_KEY ref with a non-empty value is the evidence AO looks for. The
// walk stays shape-tolerant on purpose — it also accepts the pre-release flat
// layout and a nested secret — because AO only decides whether to show the
// setup action, and Harness owns the document's real validation.
//
// The DeepSeek account sign-in is the one scoped record AO reads: a `grant`
// at `records: deepseek-account-platform/default` whose payload holds a token.
// Any other scoped record carries no such ref, so a store holding only those
// stays unknown rather than claiming a route AO cannot attribute to DeepSeek.
// The method returned says which evidence was found.
func deepseekCredentialsStatus(path string) (ports.AgentAuthStatus, domain.AgentAccountMethod, bool, error) {
	data, err := os.ReadFile(path) //nolint:gosec // path is the Harness credential store, resolved above
	if os.IsNotExist(err) {
		return ports.AgentAuthStatusUnknown, "", false, nil
	}
	if err != nil {
		return ports.AgentAuthStatusUnknown, "", false, err
	}
	var store any
	if err := yaml.Unmarshal(data, &store); err != nil {
		return ports.AgentAuthStatusUnknown, "", false, errors.Errorf("parse DeepSeek Harness credential store: %w", err)
	}
	if !supportedStoreLayout(store) {
		return ports.AgentAuthStatusUnknown, "", false, nil
	}
	if credentialEntryHasSecret(store, deepseekCredentialKey) {
		return ports.AgentAuthStatusAuthorized, domain.AgentAccountMethodAPIKey, true, nil
	}
	if accountGrantHasToken(store) {
		// A stored grant is local evidence only; the port reserves
		// Authorized for a provider round-trip.
		return ports.AgentAuthStatusConfigured, domain.AgentAccountMethodAccount, true, nil
	}
	return ports.AgentAuthStatusUnknown, "", false, nil
}

// supportedStoreLayout reports whether the document is one a current DeepSeek
// Harness can load. Anything without `version: 1` — notably the pre-release
// flat layout of bare name/secret pairs — is refused outright by Harness
// ("uses the pre-release flat layout"), taking its whole credentials service
// down with it. Reading such a file as authorization would badge the harness
// ready for a session that cannot start, so it is not evidence.
func supportedStoreLayout(store any) bool {
	root, ok := store.(map[string]any)
	if !ok {
		return false
	}
	switch version := root["version"].(type) {
	case int:
		return version == 1
	case float64:
		return version == 1
	case string:
		return strings.TrimSpace(version) == "1"
	default:
		return false
	}
}

// accountGrantHasToken reports whether the store holds a DeepSeek account
// sign-in: a `grant` record at the account plugin's default key whose payload
// carries a non-empty token. The sibling `device` record is only an install
// identity, so it is not a sign-in.
func accountGrantHasToken(store any) bool {
	root, _ := store.(map[string]any)
	records, _ := root["records"].(map[string]any)
	record, _ := records[deepseekAccountRecordKey].(map[string]any)
	if record["kind"] != "grant" {
		return false
	}
	payload, _ := record["payload"].(map[string]any)
	// Harness decodes the grant as {version: 1, token: non-empty, issuer: URL}
	// and refuses anything else, so a grant that fails here is not a sign-in.
	// The payload version must be the number 1; a quoted "1" fails z.literal(1).
	switch version := payload["version"].(type) {
	case int:
		if version != 1 {
			return false
		}
	case float64:
		if version != 1 {
			return false
		}
	default:
		return false
	}
	issuer, _ := payload["issuer"].(string)
	if u, err := url.Parse(issuer); err != nil || u.Scheme == "" || u.Host == "" {
		return false
	}
	token, _ := payload["token"].(string)
	return strings.TrimSpace(token) != ""
}

// credentialEntryHasSecret walks the store for the entry named key and reports
// whether that entry, and only that entry, holds a non-empty secret. Scoping to
// the entry matters: a populated OpenCode Go key in the same store says nothing
// about DeepSeek credentials.
func credentialEntryHasSecret(value any, key string) bool {
	switch typed := value.(type) {
	case map[string]any:
		for entryKey, child := range typed {
			if entryKey == key && secretValuePresent(child) {
				return true
			}
			if credentialEntryHasSecret(child, key) {
				return true
			}
		}
	case []any:
		for _, child := range typed {
			if credentialEntryHasSecret(child, key) {
				return true
			}
		}
	}
	return false
}

// secretValuePresent reports whether a credential entry holds a usable secret,
// accepting the scalar form and the nested {payload: {secret: …}} form the
// Harness store uses.
func secretValuePresent(value any) bool {
	switch typed := value.(type) {
	case string:
		return strings.TrimSpace(typed) != ""
	case map[string]any:
		for entryKey, child := range typed {
			switch strings.ToLower(entryKey) {
			case "secret", "value", "key", "token", "payload":
				if secretValuePresent(child) {
					return true
				}
			}
		}
		return false
	case []any:
		for _, child := range typed {
			if secretValuePresent(child) {
				return true
			}
		}
		return false
	default:
		return false
	}
}

// CredentialsPath is the Harness credential store AO reads for sign-in and
// writes when the user saves a DeepSeek key from AO.
func CredentialsPath() (string, error) {
	path, err := deepseekCredentialsPath()
	if err == nil && path == "" {
		err = errors.New("DeepSeek Harness home is unavailable")
	}
	return path, err
}

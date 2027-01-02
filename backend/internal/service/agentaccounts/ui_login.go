package agentaccounts

import (
	"context"
	"os"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// UILogin runs a provider CLI's own sign-in in the background for an account
// folder, the way the harness's in-app sign-in does for the computer's own
// login: the app shows its link, device code and code field instead of a
// terminal. folder points the CLI at the account's folder and tells when
// its sign-in lands there.
type UILogin interface {
	StartAccountLogin(ctx context.Context, harness domain.AgentHarness, method, secret string, folder ports.AgentAccountFolder) (string, error)
	CancelAccountLogin(ctx context.Context, harness domain.AgentHarness, id string) error
}

// SetUILogin late-binds the in-app sign-in, which the daemon builds after the
// account catalog.
func (s *Service) SetUILogin(login UILogin) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.uiLogin = login
}

// methodKind is the kind of account a sign-in method makes, and whether the
// provider's accounts take that method at all. An API key method of Claude
// Code is not here: AddAPIKeyAccount saves those.
func methodKind(p domain.AgentAccountProvider, method string) (domain.AgentAccountKind, bool) {
	switch p {
	case domain.AgentAccountProviderClaude:
		switch method {
		case "browser", "sso":
			return domain.AgentAccountKindSubscription, true
		case "console":
			return domain.AgentAccountKindMetered, true
		}
	case domain.AgentAccountProviderCodex:
		switch method {
		case "browser", "device_code", "access_token":
			return domain.AgentAccountKindSubscription, true
		case "api_key":
			return domain.AgentAccountKindMetered, true
		}
	case domain.AgentAccountProviderAgy:
		// agy's own login menu: a Google account, or a Google Cloud project.
		switch method {
		case "browser", "cloud_project":
			return domain.AgentAccountKindSubscription, true
		}
	}
	return "", false
}

// accountKind is account's kind, a subscription for one saved before kinds.
func accountKind(account domain.AgentAccount) domain.AgentAccountKind {
	if account.Kind == "" {
		return domain.AgentAccountKindSubscription
	}
	return account.Kind
}

// loginKind is the kind of account a pending sign-in makes: its method's, or,
// for a terminal sign-in again, the account's own.
func loginKind(op *login) domain.AgentAccountKind {
	if op.method != "" {
		if kind, ok := methodKind(op.provider, op.method); ok {
			return kind
		}
	}
	if op.account != nil {
		return accountKind(*op.account)
	}
	return domain.AgentAccountKindSubscription
}

// harnessOf is the harness whose CLI signs in an account of p.
func harnessOf(p domain.AgentAccountProvider) domain.AgentHarness {
	if harness, ok := domain.AgentHarnessFor(p); ok {
		return harness
	}
	return domain.HarnessClaudeCode
}

// startUILogin starts the CLI's own sign-in for method in a new account folder,
// or in account's own folder, in the background. VerifyLogin saves it once the
// app sees the sign-in finish.
func (s *Service) startUILogin(ctx context.Context, p domain.AgentAccountProvider, account *domain.AgentAccount, req LoginRequest) (LoginStart, error) {
	provider := s.providers[p]
	if provider == nil {
		return LoginStart{}, ports.ErrAgentAccountProviderMismatch
	}
	if _, ok := methodKind(p, req.Method); !ok {
		return LoginStart{}, ports.ErrAgentAccountMethodInvalid
	}
	// Codex saves an API key without asking OpenAI, so a mistyped one would
	// only fail at the first turn.
	if p == domain.AgentAccountProviderCodex && req.Method == "api_key" {
		if err := s.checkKey(ctx, p, strings.TrimSpace(req.Secret)); err != nil {
			return LoginStart{}, err
		}
	}
	s.mu.Lock()
	ui := s.uiLogin
	s.mu.Unlock()
	if ui == nil {
		return LoginStart{}, ports.ErrAgentAccountSignInUnavailable
	}
	id, home := s.newAccountPath(provider)
	if account != nil {
		home = account.Home
	}
	// A saved account's folder is never removed here; only a new one is.
	discard := func() {
		if account == nil {
			s.removeFolder(home)
		}
	}
	if err := os.MkdirAll(home, 0o700); err != nil {
		return LoginStart{}, errors.Errorf("create account folder: %w", err)
	}
	// Linking first means the sign-in never creates a private copy of a shared folder.
	if err := s.prepare(provider, home); err != nil {
		discard()
		return LoginStart{}, err
	}
	folder := ports.AgentAccountFolder{
		Env:  provider.LaunchEnv(home),
		Args: homeArgs(provider, home),
		SignedIn: func(ctx context.Context) bool {
			identity, err := provider.Identity(ctx, home)
			return err == nil && identity.SignedIn
		},
	}
	authOp, err := ui.StartAccountLogin(ctx, harnessOf(p), req.Method, req.Secret, folder)
	if err != nil {
		discard()
		return LoginStart{}, err
	}
	s.mu.Lock()
	s.logins[id] = &login{id: id, provider: p, home: home, account: account, method: req.Method, authOp: authOp, name: cleanAPIKeyName(req.Name)}
	s.mu.Unlock()
	return LoginStart{OperationID: id, Provider: p, AuthOperationID: authOp}, nil
}

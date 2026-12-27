package agentauth

import (
	"context"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

const keyStoreUnreadable = "Orchestrator's provider key store could not be read."

// SecretReader reads keys the user keeps in 1Password.
type SecretReader interface {
	Read(ctx context.Context, reference domain.SecretReference) (string, error)
	ReadAll(ctx context.Context, references []domain.SecretReference) map[domain.SecretReference]string
}

// SetSecretReader lets a provider key live in 1Password.
func (s *Service) SetSecretReader(reader SecretReader) { s.secrets = reader }

// ReadLinkedKeys reads every linked key in the background, all at once so the
// user approves once. Call it once, when the daemon starts.
func (s *Service) ReadLinkedKeys(ctx context.Context) {
	references, err := providerkeys.References(s.dataDir)
	if err != nil || len(references) == 0 {
		return
	}
	wanted := make([]domain.SecretReference, 0, len(references))
	harnesses := make(map[string][]string, len(references))
	for name, reference := range references {
		wanted = append(wanted, reference)
		harnesses[name] = providerKeyCatalog[name].agents
	}
	done := providerkeys.BeginLinkedRead(s.dataDir, harnesses)
	go func() {
		defer done()
		values := s.secrets.ReadAll(ctx, wanted)
		for name, reference := range references {
			s.activateLinkedKey(name, reference, strings.TrimSpace(values[reference]), false)
		}
	}()
}

// activateLinkedKey uses value for name if name is still linked to reference.
// Without replace it leaves a value saved since the read began.
func (s *Service) activateLinkedKey(name string, reference domain.SecretReference, value string, replace bool) {
	if value == "" {
		return
	}
	s.keysMu.Lock()
	defer s.keysMu.Unlock()
	references, err := providerkeys.References(s.dataDir)
	if err != nil || references[name] != reference {
		return
	}
	if keys, err := providerkeys.Load(s.dataDir); !replace && (err != nil || keys[name] != "") {
		return
	}
	if !providerkeys.SetLinkedValue(s.dataDir, name, value) {
		return
	}
	_ = providerkeys.ExportForProbes(name, value)
	if invalidator, ok := s.agents.(authenticationInvalidator); ok {
		for _, agentID := range providerKeyCatalog[name].agents {
			invalidator.InvalidateAgentAuthentication(agentID)
		}
	}
}

func (s *Service) refreshLinkedKey(ctx context.Context, name string) error {
	references, err := providerkeys.References(s.dataDir)
	if err != nil {
		return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", keyStoreUnreadable)
	}
	reference, linked := references[name]
	if !linked {
		return nil
	}
	value, err := s.readReference(ctx, reference)
	if err != nil {
		return err
	}
	s.activateLinkedKey(name, reference, value, true)
	return nil
}

// UnlinkAccount removes every provider key read from a 1Password account.
func (s *Service) UnlinkAccount(ctx context.Context, accountID string) error {
	references, err := providerkeys.References(s.dataDir)
	if err != nil {
		return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", keyStoreUnreadable)
	}
	for name, reference := range references {
		if reference.AccountID != accountID {
			continue
		}
		if _, err := s.removeProviderKey(ctx, name, ""); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) readReference(ctx context.Context, reference domain.SecretReference) (string, error) {
	if s.secrets == nil {
		return "", apierr.Unavailable("SECRET_REFERENCE_UNREADABLE", "1Password is not available here.")
	}
	value, err := s.secrets.Read(ctx, reference)
	value = strings.TrimSpace(value)
	if err == nil && (value == "" || strings.ContainsAny(value, "\r\n\x00")) {
		return "", apierr.Invalid("AGENT_AUTH_SECRET_INVALID", "The key in 1Password must be on a single line.", nil)
	}
	return value, err
}

// Continue also writes its provider keys into its own configuration, so those cannot be linked.
func linkableMethod(agentID, method string) bool {
	name, ok := environmentMethod(agentID, method)
	return ok && (agentID != "continue" || name == "CONTINUE_API_KEY")
}

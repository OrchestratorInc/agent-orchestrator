package agentauth

import (
	"context"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

// SecretReader reads keys the user keeps in 1Password.
type SecretReader interface {
	Read(ctx context.Context, reference domain.SecretReference) (string, error)
	ReadAll(ctx context.Context, references []domain.SecretReference) map[domain.SecretReference]string
}

// SetSecretReader lets a provider key live in 1Password, and reads the linked
// ones in the background, all at once so the user approves once. With no
// linked key it reads nothing. Call it once, before the service is used.
func (s *Service) SetSecretReader(reader SecretReader) {
	s.secrets = reader
	references, err := providerkeys.References(s.dataDir)
	if err != nil || len(references) == 0 {
		return
	}
	done := providerkeys.BeginLinkedRead(s.dataDir)
	go func() {
		defer done()
		wanted := make([]domain.SecretReference, 0, len(references))
		for _, reference := range references {
			wanted = append(wanted, reference)
		}
		values := reader.ReadAll(context.Background(), wanted)
		for name, reference := range references {
			s.activateLinkedKey(name, reference, strings.TrimSpace(values[reference]))
		}
	}()
}

// activateLinkedKey uses value for name if name is still linked to reference.
func (s *Service) activateLinkedKey(name string, reference domain.SecretReference, value string) {
	s.keysMu.Lock()
	defer s.keysMu.Unlock()
	references, err := providerkeys.References(s.dataDir)
	if err != nil || references[name] != reference {
		return
	}
	providerkeys.SetLinkedValue(s.dataDir, name, value)
	if value == "" {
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
		return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "AO's provider key store could not be read.")
	}
	reference, linked := references[name]
	if !linked {
		return nil
	}
	value, err := s.readReference(ctx, reference)
	if err != nil {
		return err
	}
	s.activateLinkedKey(name, reference, value)
	return nil
}

// UnlinkAccount removes every provider key read from a 1Password account.
func (s *Service) UnlinkAccount(ctx context.Context, accountID string) error {
	references, err := providerkeys.References(s.dataDir)
	if err != nil {
		return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "AO's provider key store could not be read.")
	}
	for name, reference := range references {
		if reference.AccountID != accountID {
			continue
		}
		if _, err := s.removeProviderKey(ctx, name); err != nil {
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
	return strings.TrimSpace(value), err
}

// linkableMethod reports whether method saves its key only in AO's store, so a
// reference can take the key's place. Continue's provider methods also write
// the key into Continue's own configuration.
func linkableMethod(agentID, method string) bool {
	name, ok := environmentMethod(agentID, method)
	return ok && (agentID != "continue" || name == "CONTINUE_API_KEY")
}

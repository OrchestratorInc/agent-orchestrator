package agentaccounts

import (
	codexagent "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/codex"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// SetCustomEndpoint late-binds whether a provider's harness runs on a custom
// API endpoint the user set. Such sessions send the endpoint's key, not the
// account's sign-in, so a signed-out default account must not move them to
// another account or block their launch.
func (s *Service) SetCustomEndpoint(configured func(domain.AgentAccountProvider) bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.customEndpoint = configured
	s.endpointPolicy = nil
	s.bumpDefaultRevision()
}

// NotifyCustomEndpointChanged invalidates cached default-account matches after an endpoint update.
func (s *Service) NotifyCustomEndpointChanged() {
	s.mu.Lock()
	s.endpointPolicy = nil
	s.bumpDefaultRevision()
	s.mu.Unlock()
}

func (s *Service) usesCustomEndpoint(p domain.AgentAccountProvider) bool {
	s.mu.Lock()
	configured := s.customEndpoint
	s.mu.Unlock()
	return configured != nil && configured(p)
}

func (s *Service) observeEndpointPolicy(p domain.AgentAccountProvider) (bool, uint64) {
	active := (p == domain.AgentAccountProviderCodex && codexagent.UsesCustomModelProvider()) || s.usesCustomEndpoint(p)
	s.mu.Lock()
	if prev, seen := s.endpointPolicy[p]; seen && prev != active {
		s.bumpDefaultRevision()
	}
	if s.endpointPolicy == nil {
		s.endpointPolicy = map[domain.AgentAccountProvider]bool{}
	}
	s.endpointPolicy[p] = active
	rev := s.defaultRevision.Load() + 1
	s.mu.Unlock()
	return active, rev
}

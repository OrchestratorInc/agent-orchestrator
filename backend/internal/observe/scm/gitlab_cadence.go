package scm

import (
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const gitlabIdlePRMaxAge = 20 * time.Minute

func (o *Observer) maxPRSnapshotAge(s *subject) time.Duration {
	if s == nil || s.repo.Provider != "gitlab" {
		return DefaultPRMaxAge
	}
	if s.session.Activity.State == domain.ActivityActive {
		return DefaultPRMaxAge
	}
	if s.known.CI == "" || s.known.CI == domain.CIPending {
		return DefaultPRMaxAge
	}
	return gitlabIdlePRMaxAge
}

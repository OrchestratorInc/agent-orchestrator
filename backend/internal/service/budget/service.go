// Package budget reads, for `ao budget`, what the daemon knows about the
// person's agent logins, their Cloud plan and the sessions that use them. What
// the numbers mean and how they are shown is backend/pkg/orchestratorbudget.
package budget

import (
	"cmp"
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentaccounts"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/cloudsuggest"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorbudget"
)

const (
	// loginsWithin bounds the wait for a provider that does not answer; the
	// last readings are shown then.
	loginsWithin = 20 * time.Second
	historyDays  = 7
	maxMachines  = 50
)

// Deps are the readers the daemon already has.
type Deps struct {
	Store interface {
		GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
		GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
		ListSessions(ctx context.Context, project domain.ProjectID) ([]domain.SessionRecord, error)
		ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error)
		ListTurnSpans(ctx context.Context, ids []domain.SessionID, since time.Time) ([]domain.TurnSpan, error)
		GetLatestReportBySession(ctx context.Context, id domain.SessionID) (domain.ReportRecord, bool, error)
	}
	Logins interface {
		List(ctx context.Context, refresh bool) ([]agentaccounts.AccountView, error)
	}
	LimitHistory interface {
		History(ctx context.Context, days int) (domain.UsageLimitHistory, error)
	}
	Usage interface {
		Report(ctx context.Context, days, offset int, timeZone string, projectID domain.ProjectID) (domain.UsageReport, error)
	}
	Processes interface {
		ListMemory(ctx context.Context, projectID domain.ProjectID) ([]domain.SessionMemory, error)
	}
	App interface {
		LastReport() (cloudsuggest.Report, time.Time, bool)
	}
	Mode func(ctx context.Context) domain.OrchestratorMode
	Now  func() time.Time
}

// Service reads the budget.
type Service struct{ deps Deps }

// New constructs a Service.
func New(deps Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{deps: deps}
}

// Budget is what is left, what uses it and what could be done.
func (s *Service) Budget(ctx context.Context, req domain.BudgetRequest) (orchestratorbudget.Budget, error) {
	if req.Caller != "" {
		own, err := s.orchestrator(ctx, req.Caller)
		if err != nil {
			return orchestratorbudget.Budget{}, err
		}
		req.ProjectID = cmp.Or(req.ProjectID, own)
	}
	if req.ProjectID != "" {
		project, ok, err := s.deps.Store.GetProject(ctx, string(req.ProjectID))
		if err != nil {
			return orchestratorbudget.Budget{}, errors.Errorf("read project %s: %w", req.ProjectID, err)
		}
		if !ok || !project.ArchivedAt.IsZero() {
			return orchestratorbudget.Budget{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
		}
	}
	in := orchestratorbudget.Readings{ProjectID: string(req.ProjectID)}
	var known bool
	if in.Logins, known = s.logins(ctx); !known {
		in.Unknown = append(in.Unknown, orchestratorbudget.UnknownLogins)
	}
	in.At = s.deps.Now()
	if err := s.sessions(ctx, req.ProjectID, &in); err != nil {
		return orchestratorbudget.Budget{}, err
	}
	s.cloud(req, &in)
	return orchestratorbudget.Build(in), nil
}

// orchestrator is the project of the V2 orchestrator that asks. A V1
// orchestrator or a worker is refused: neither plans work by what is left.
func (s *Service) orchestrator(ctx context.Context, id domain.SessionID) (domain.ProjectID, error) {
	rec, ok, err := s.deps.Store.GetSession(ctx, id)
	if err != nil {
		return "", errors.Errorf("read session %s: %w", id, err)
	}
	if !ok {
		return "", apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if rec.Kind != domain.KindOrchestrator || rec.ProjectID == "" {
		return "", apierr.Invalid("BUDGET_ORCHESTRATOR_REQUIRED", "Only an orchestrator can read the budget; report to yours if a limit holds you back", nil)
	}
	if s.deps.Mode(ctx).WithDefault() != domain.OrchestratorModeV2 {
		return "", apierr.Invalid("BUDGET_V2_ONLY", "The budget is available to Orchestrator V2 orchestrators only", nil)
	}
	return rec.ProjectID, nil
}

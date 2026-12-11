package report

import (
	"context"
	"sort"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// Store is the report service's persistence and ownership boundary.
type Store interface {
	GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	CreateReport(context.Context, domain.ReportRecord) (domain.ReportRecord, error)
}

// CreateInput is the validated caller payload before AO-derived ownership and deadlines.
type CreateInput struct {
	SessionID domain.SessionID
	State     domain.ReportState
	Note      string
	Message   string
	Outputs   []domain.ReportOutput
}

// ArtifactRecorder shows a reported artifact in the worker's chat thread. It
// is best effort: it skips what it cannot show and never fails the report.
type ArtifactRecorder interface {
	RecordReportedArtifact(ctx context.Context, id domain.SessionID, reference string)
}

// Service validates and creates durable worker reports.
type Service struct {
	store     Store
	now       func() time.Time
	newID     func() string
	onCreated func(domain.ReportRecord)
	artifacts ArtifactRecorder
}

// Deps configures a Service. Artifacts is optional.
type Deps struct {
	Store     Store
	Now       func() time.Time
	NewID     func() string
	OnCreated func(domain.ReportRecord)
	Artifacts ArtifactRecorder
}

// New constructs a report Service.
func New(d Deps) *Service {
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.NewID == nil {
		d.NewID = func() string { return "rpt_" + uuid.NewString() }
	}
	return &Service{store: d.Store, now: d.Now, newID: d.NewID, onCreated: d.OnCreated, artifacts: d.Artifacts}
}

// ListProject returns persisted report facts ordered by created_at then id,
// with each report's outputs in persisted position order. It never claims,
// acknowledges, schedules, or otherwise mutates report delivery state.
func (s *Service) ListProject(ctx context.Context, projectID domain.ProjectID) ([]domain.ReportRecord, error) {
	return s.ListProjectFiltered(ctx, projectID, ListFilter{})
}

// ListFilter narrows a project's report list. The zero value lists everything.
type ListFilter struct {
	// Sessions keeps only reports filed by these sessions when non-empty.
	Sessions []domain.SessionID
	// Since keeps only reports created at or after it when non-zero.
	Since time.Time
}

// ListProjectFiltered is ListProject narrowed by filter, so a caller watching a
// few workers reads only their recent reports instead of the whole project.
func (s *Service) ListProjectFiltered(ctx context.Context, projectID domain.ProjectID, filter ListFilter) ([]domain.ReportRecord, error) {
	if s == nil || s.store == nil {
		return nil, errors.New("report: store is required")
	}
	if projectID == "" {
		return nil, apierr.Invalid("REPORT_PROJECT_REQUIRED", "Project id is required", nil)
	}
	var reports []domain.ReportRecord
	var err error
	if !filter.Since.IsZero() {
		reader, ok := s.store.(interface {
			ListReportsByProjectSince(context.Context, domain.ProjectID, time.Time) ([]domain.ReportRecord, error)
		})
		if !ok {
			return nil, errors.New("report: project reader is required")
		}
		reports, err = reader.ListReportsByProjectSince(ctx, projectID, filter.Since)
	} else {
		reader, ok := s.store.(interface {
			ListReportsByProject(context.Context, domain.ProjectID) ([]domain.ReportRecord, error)
		})
		if !ok {
			return nil, errors.New("report: project reader is required")
		}
		reports, err = reader.ListReportsByProject(ctx, projectID)
	}
	if err != nil {
		return nil, err
	}
	if len(filter.Sessions) > 0 {
		keep := make(map[domain.SessionID]bool, len(filter.Sessions))
		for _, id := range filter.Sessions {
			keep[id] = true
		}
		kept := reports[:0]
		for _, r := range reports {
			if keep[r.SessionID] {
				kept = append(kept, r)
			}
		}
		reports = kept
	}
	sort.SliceStable(reports, func(i, j int) bool {
		if reports[i].CreatedAt.Equal(reports[j].CreatedAt) {
			return reports[i].ID < reports[j].ID
		}
		return reports[i].CreatedAt.Before(reports[j].CreatedAt)
	})
	return reports, nil
}

// Create validates ownership and persists one pending report. Reports are
// coordination claims and never mutate authoritative worker lifecycle state.
func (s *Service) Create(ctx context.Context, input CreateInput) (domain.ReportRecord, error) {
	if s == nil || s.store == nil {
		return domain.ReportRecord{}, errors.New("report: store is required")
	}
	if input.SessionID == "" {
		return domain.ReportRecord{}, apierr.Invalid("INVALID_REPORT_SESSION", "Worker session id is required", nil)
	}
	if err := domain.ValidateReportContent(input.State, input.Note, input.Message, input.Outputs); err != nil {
		return domain.ReportRecord{}, apierr.Invalid("INVALID_REPORT", "Report state, note, message, or outputs are invalid", nil)
	}
	session, ok, err := s.store.GetSession(ctx, input.SessionID)
	if err != nil {
		return domain.ReportRecord{}, err
	}
	if !ok {
		return domain.ReportRecord{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if session.Kind != domain.KindWorker {
		return domain.ReportRecord{}, apierr.Invalid("REPORT_WORKER_REQUIRED", "Reports can only be created by worker sessions", nil)
	}
	// A bot's workers have no project orchestrator to report to, and bot
	// report delivery is not built yet. Refuse rather than store a report no
	// one would receive.
	if session.ProjectID == "" && session.BotID != "" {
		return domain.ReportRecord{}, apierr.Invalid("REPORT_BOT_WORKER_UNSUPPORTED", "Bot workers can't send reports yet", nil)
	}

	now := s.now().UTC()
	var availableAt time.Time
	var settlementDeadline time.Time
	switch input.State {
	case domain.ReportDone:
		settlementDeadline = now.Add(domain.ReportSettlementWindow)
		availableAt = settlementDeadline
	case domain.ReportNeedsInput, domain.ReportStuck:
		availableAt = now
	default:
		availableAt = now.Add(domain.ReportBatchFallback)
	}
	target, err := s.reportTarget(ctx, session)
	if err != nil {
		return domain.ReportRecord{}, err
	}
	rec := domain.ReportRecord{
		ID: s.newID(), SessionID: session.ID, ProjectID: session.ProjectID, TargetSessionID: target,
		State: input.State, Note: input.Note, Message: input.Message, Outputs: input.Outputs,
		CreatedAt: now, DeliveryState: domain.ReportPending, AvailableAt: availableAt,
		SettlementDeadline: settlementDeadline, RepeatCount: 1,
	}
	created, err := s.store.CreateReport(ctx, rec)
	if err != nil {
		return created, err
	}
	if s.onCreated != nil {
		s.onCreated(created)
	}
	// Synchronous on purpose: ao report --done is often the agent's last tool
	// call, so a goroutine would race the turn's completion and could drop the
	// artifact or put it on the next turn.
	if s.artifacts != nil {
		for _, output := range created.Outputs {
			if output.Kind == domain.ReportOutputArtifact {
				s.artifacts.RecordReportedArtifact(ctx, created.SessionID, output.Reference)
			}
		}
	}
	return created, nil
}

func (s *Service) reportTarget(ctx context.Context, worker domain.SessionRecord) (domain.SessionID, error) {
	if worker.ParentSessionID == "" {
		return "", nil
	}
	parent, found, err := s.store.GetSession(ctx, worker.ParentSessionID)
	if err != nil || !found || parent.Kind == domain.KindOrchestrator {
		return "", err
	}
	return parent.ID, nil
}

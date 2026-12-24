// Package finding hosts the findings inbox and the scans of pkg/orchestratorfindings for the projects of this computer.
package finding

import (
	"context"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorfindings"
)

// Store is what the service reads and writes.
type Store interface {
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	ListWorkspaceRepos(ctx context.Context, projectID string) ([]domain.WorkspaceRepoRecord, error)
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	UpdateFindingInbox(ctx context.Context, projectID domain.ProjectID, update func(*orchestratorfindings.Inbox) error) error
}

// Deps are what a Service needs.
type Deps struct {
	Store  Store
	Mode   func(context.Context) domain.OrchestratorMode
	GitHub orchestratorfindings.GitHub
	// ParseGitHub reads a git remote URL and reports whether it is on GitHub.
	ParseGitHub func(remote string) (ports.SCMRepo, bool)
	// Now defaults to time.Now. Its time zone is the person's.
	Now    func() time.Time
	Logger *slog.Logger
}

// Service is the findings inbox and its scans.
type Service struct {
	Deps
}

// New constructs a Service.
func New(deps Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{Deps: deps}
}

func (s *Service) project(ctx context.Context, id domain.ProjectID) (domain.ProjectRecord, error) {
	if s.Mode == nil || s.Mode(ctx).WithDefault() != domain.OrchestratorModeV2 {
		return domain.ProjectRecord{}, refusal(orchestratorfindings.ErrV2Only)
	}
	project, ok, err := s.Store.GetProject(ctx, string(id))
	if err != nil {
		return domain.ProjectRecord{}, errors.Errorf("read project %s: %w", id, err)
	}
	if !ok || !project.ArchivedAt.IsZero() {
		return domain.ProjectRecord{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	return project, nil
}

func (s *Service) update(ctx context.Context, id domain.ProjectID, change func(b *orchestratorfindings.Inbox, now time.Time) error) error {
	if _, err := s.project(ctx, id); err != nil {
		return err
	}
	return refusal(s.Store.UpdateFindingInbox(ctx, id, func(b *orchestratorfindings.Inbox) error { return change(b, s.Now()) }))
}

// decide is update for what only the person decides. by is "user", or the project's orchestrator, which passes on the
// person's answer. Any other session is refused: a worker reads repositories and must not close what it finds there.
func (s *Service) decide(ctx context.Context, projectID domain.ProjectID, change func(b *orchestratorfindings.Inbox, now time.Time, by string) error) error {
	by := "user"
	if who := access.CallerFrom(ctx); who.Name != "" {
		by = who.Kind + " " + who.Name
	}
	if id := caller.From(ctx); id != "" {
		rec, ok, err := s.Store.GetSession(ctx, domain.SessionID(id))
		if err != nil {
			return errors.Errorf("read session %s: %w", id, err)
		}
		if !ok || rec.Kind != domain.KindOrchestrator || rec.ProjectID != projectID {
			return refusal(orchestratorfindings.ErrNotOrchestrator)
		}
		by = id
	}
	return s.update(ctx, projectID, func(b *orchestratorfindings.Inbox, now time.Time) error { return change(b, now, by) })
}

// refusal gives the API the package's own refusals.
func refusal(err error) error {
	var refused *orchestratorfindings.Error
	if !errors.As(err, &refused) {
		return err
	}
	kinds := map[int]apierr.Kind{
		http.StatusBadRequest: apierr.KindInvalid, http.StatusForbidden: apierr.KindForbidden, http.StatusNotFound: apierr.KindNotFound,
		http.StatusConflict: apierr.KindConflict, http.StatusTooManyRequests: apierr.KindTooManyRequests, http.StatusServiceUnavailable: apierr.KindUnavailable,
	}
	return apierr.New(kinds[refused.Status], refused.Code, refused.Message, refused.Details)
}

// Add records something the orchestrator found by itself.
func (s *Service) Add(ctx context.Context, projectID domain.ProjectID, req orchestratorfindings.AddRequest) (out orchestratorfindings.Finding, err error) {
	err = s.update(ctx, projectID, func(b *orchestratorfindings.Inbox, now time.Time) error {
		out, err = b.Add(now, req)
		return err
	})
	return out, err
}

// Accept records that the person said yes and that a worker started on the finding.
func (s *Service) Accept(ctx context.Context, projectID domain.ProjectID, id string, req orchestratorfindings.AcceptRequest) (out orchestratorfindings.Finding, err error) {
	if !req.Elsewhere() {
		rec, ok, err := s.Store.GetSession(ctx, domain.SessionID(req.WorkerID))
		if err != nil {
			return out, errors.Errorf("read session %s: %w", req.WorkerID, err)
		}
		if !ok || rec.ProjectID != projectID || rec.Kind == domain.KindOrchestrator {
			return out, refusal(orchestratorfindings.ErrUnknownWorker)
		}
	}
	err = s.decide(ctx, projectID, func(b *orchestratorfindings.Inbox, now time.Time, _ string) error {
		out, err = b.Accept(now, id, req)
		return err
	})
	return out, err
}

// Dismiss records that the person turned the finding down, and why.
func (s *Service) Dismiss(ctx context.Context, projectID domain.ProjectID, id, reason string) (out orchestratorfindings.Dismissal, err error) {
	err = s.decide(ctx, projectID, func(b *orchestratorfindings.Inbox, now time.Time, by string) error {
		out, err = b.Dismiss(now, id, by, reason)
		return err
	})
	return out, err
}

// Done closes a finding that was fixed.
func (s *Service) Done(ctx context.Context, projectID domain.ProjectID, id, reason string) (out orchestratorfindings.Finding, err error) {
	err = s.decide(ctx, projectID, func(b *orchestratorfindings.Inbox, now time.Time, by string) error {
		out, err = b.Done(now, id, by, reason)
		return err
	})
	return out, err
}

// Get returns one finding.
func (s *Service) Get(ctx context.Context, projectID domain.ProjectID, id string) (out orchestratorfindings.Finding, err error) {
	err = s.update(ctx, projectID, func(b *orchestratorfindings.Inbox, now time.Time) error {
		out, err = b.Get(now, id)
		return err
	})
	return out, err
}

// List returns the findings with a status, or "all", and how the rest stand.
func (s *Service) List(ctx context.Context, projectID domain.ProjectID, status string) (out orchestratorfindings.List, err error) {
	err = s.update(ctx, projectID, func(b *orchestratorfindings.Inbox, now time.Time) error {
		out, err = b.List(now, status)
		return err
	})
	return out, err
}

// Kinds lists the kinds of findings the project has seen.
func (s *Service) Kinds(ctx context.Context, projectID domain.ProjectID) (out orchestratorfindings.KindList, err error) {
	err = s.update(ctx, projectID, func(b *orchestratorfindings.Inbox, now time.Time) error {
		out = b.KindList(now)
		return nil
	})
	return out, err
}

// SetKind records whether the person wants findings of a kind proposed.
func (s *Service) SetKind(ctx context.Context, projectID domain.ProjectID, kind string, mode orchestratorfindings.Mode) (out orchestratorfindings.KindStatus, err error) {
	err = s.decide(ctx, projectID, func(b *orchestratorfindings.Inbox, now time.Time, _ string) error {
		out, err = b.SetKind(now, kind, mode)
		return err
	})
	return out, err
}

// Scan runs a scan of the project and, with record, puts what it found in the inbox.
func (s *Service) Scan(ctx context.Context, projectID domain.ProjectID, name string, record bool) (orchestratorfindings.ScanReport, error) {
	project, err := s.project(ctx, projectID)
	if err != nil {
		return orchestratorfindings.ScanReport{}, err
	}
	repos, err := s.repos(ctx, project)
	if err != nil {
		return orchestratorfindings.ScanReport{}, err
	}
	report, err := orchestratorfindings.RunScan(ctx, name, orchestratorfindings.Env{
		Repos: repos, GitHub: s.GitHub, SignIn: "Ask the user to run gh auth login on this computer", Now: s.Now(),
	})
	if err != nil {
		if s.Logger != nil {
			s.Logger.Warn("scan failed", "scan", name, "project", projectID, "err", err, "cause", errors.Unwrap(err))
		}
		return orchestratorfindings.ScanReport{}, refusal(err)
	}
	if !record {
		return report, nil
	}
	err = s.update(ctx, projectID, func(b *orchestratorfindings.Inbox, now time.Time) error {
		report.SetRecorded(b.Record(now, report.Look()))
		return nil
	})
	return report, err
}

func (s *Service) repos(ctx context.Context, project domain.ProjectRecord) ([]orchestratorfindings.Repo, error) {
	var repos []orchestratorfindings.Repo
	add := func(name, path, origin string) {
		if origin == "" && path != "" {
			origin = gitOrigin(ctx, path)
		}
		repo := orchestratorfindings.Repo{Name: name, Path: path}
		if gitHub, ok := s.ParseGitHub(origin); ok {
			repo.GitHub = gitHub.Repo
			if slices.ContainsFunc(repos, func(r orchestratorfindings.Repo) bool { return strings.EqualFold(r.GitHub, repo.GitHub) }) {
				return
			}
		}
		repos = append(repos, repo)
	}
	workspace := project.Kind.WithDefault() == domain.ProjectKindWorkspace
	if project.RepoOriginURL != "" || (!workspace && project.Kind.WithDefault() != domain.ProjectKindScratch) {
		add(project.ID, project.Path, project.RepoOriginURL)
	}
	if !workspace {
		return repos, nil
	}
	children, err := s.Store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return nil, errors.Errorf("read repositories of project %s: %w", project.ID, err)
	}
	for _, child := range children {
		if child.GitStatus.WithDefault() == domain.GitStatusReady {
			add(child.Name, child.SourcePathUnder(project.Path), child.RepoOriginURL)
		}
	}
	return repos, nil
}

func gitOrigin(ctx context.Context, path string) string {
	out, err := aoprocess.CommandContext(ctx, "git", "-C", path, "remote", "get-url", "origin").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

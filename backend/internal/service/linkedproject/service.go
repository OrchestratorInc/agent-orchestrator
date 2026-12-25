// Package linkedproject keeps a project that runs in several places in step:
// it tells AO Cloud about this computer's sessions of the project and keeps the
// session cards and messages the other places have for it. AO Cloud holds the
// links; this package only follows its answers.
package linkedproject

import (
	"context"
	"log/slog"
	"math/rand/v2"
	"slices"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
)

// Store is what the service reads and records.
type Store interface {
	GetProject(context.Context, string) (domain.ProjectRecord, bool, error)
	GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	SessionMovedTo(context.Context, domain.SessionID) (domain.SessionMovedTo, bool, error)
	LatestWorkerReport(context.Context, domain.SessionID) (domain.ReportRecord, bool, error)
	GetLatestReportBySession(context.Context, domain.SessionID) (domain.ReportRecord, bool, error)
	SetSessionParentElsewhere(context.Context, domain.SessionID, domain.SessionRef) error
	SessionParentElsewhere(context.Context, domain.SessionID) (*domain.SessionRef, error)
	RecordSessionInteraction(ctx context.Context, id domain.SessionID, sender string, at time.Time) error
	ListSessions(context.Context, domain.ProjectID) ([]domain.SessionRecord, error)
	ListMovedSessionIDs(context.Context) (map[domain.SessionID]bool, error)

	ProjectLinks(context.Context) ([]domain.ProjectLink, error)
	SaveProjectLink(context.Context, domain.ProjectLink, []domain.SessionCard) error
	SetProjectLinkRevision(context.Context, domain.ProjectID, int64) error
	DeleteProjectLink(context.Context, domain.ProjectID) error
	RemoteSessionCards(context.Context, domain.ProjectID) ([]domain.SessionCard, error)
	HandledRemoteReports(context.Context, domain.ProjectID) (map[domain.SessionRef]domain.HandledRemoteReport, error)
	SetHandledRemoteReport(context.Context, domain.ProjectID, domain.SessionCard, time.Time) error
	LatestOrchestrator(context.Context, domain.ProjectID) (domain.SessionRecord, bool, error)
	AddWorkerElsewhere(context.Context, domain.ProjectID, domain.SessionRef, time.Time) error
	WorkersElsewhere(context.Context, domain.ProjectID) (map[domain.SessionRef]bool, error)

	TakeProjectMessage(context.Context, string, time.Time) (bool, domain.ProjectMessageResult, string, error)
	SettleProjectMessage(context.Context, string, domain.ProjectMessageResult, string) error
	ReleaseProjectMessage(context.Context, string) error
	PruneProjectMessages(context.Context, time.Time) error
}

// Sessions reads this computer's sessions as the app shows them.
type Sessions interface {
	List(context.Context, sessionsvc.ListFilter) ([]domain.Session, error)
}

// Deps configures a Service.
type Deps struct {
	Store    Store
	Sessions Sessions
	Cloud    ControlPlane
	// HostID is this computer's place.
	HostID string
	// Deliver gives a session a message from an agent. Its error says whether
	// the session got it: see ErrNotYet.
	Deliver func(ctx context.Context, id domain.SessionID, sender, text, messageID string) error
	// AppStartsWorkers says that the desktop app starts workers in Cloud now. It
	// also connects this computer, so the first one needs no connection yet.
	AppStartsWorkers func() bool
	Now              func() time.Time
	Logger           *slog.Logger
}

// Service follows the links of this computer's projects.
type Service struct {
	d      Deps
	linked atomic.Pointer[map[domain.ProjectID]bool]
	sent   atomic.Pointer[map[domain.ProjectID]sentReports]
	// offered is whether AO Cloud took the last sync, nil before its first answer.
	offered atomic.Pointer[bool]
	nudged  chan struct{}
	changed chan struct{}
	// refused is when AO Cloud began to say ErrNotListed with no good answer since. Only the sync loop uses it.
	refused time.Time
	// handled holds the messages to acknowledge. Only the sync loop uses it.
	handled []HandledMessage
	// waits holds the messages no session could take yet. Only the sync loop uses it.
	waits   map[string]messageWait
	onCards func()
}

// New constructs a Service.
func New(d Deps) *Service {
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.Logger == nil {
		d.Logger = slog.Default()
	}
	return &Service{d: d, nudged: make(chan struct{}, 1), changed: make(chan struct{}, 1)}
}

const (
	debounce  = 2 * time.Second
	nudgeGap  = 2 * time.Second
	changeGap = 10 * time.Second
	// accountCheck spaces looks at the saved account link. It makes no request.
	accountCheck    = 30 * time.Second
	messageRetry    = time.Minute
	maxMessageRetry = 15 * time.Minute
	firstRetry      = 30 * time.Second
	maxRetry        = 30 * time.Minute
	// unsupportedRetry spaces the questions of a computer with a link while AO
	// Cloud does not offer them.
	unsupportedRetry = time.Hour
	defaultSyncAfter = 5 * time.Minute
	keepMessageIDs   = 7 * 24 * time.Hour
)

// OnCards calls fn after each new list of sessions in other places. Set it
// before Start.
func (s *Service) OnCards(fn func()) { s.onCards = fn }

// Nudge asks for a sync now: something changed in another place.
func (s *Service) Nudge() { signal(s.nudged) }

// Offered says that projects of this computer can run in other places too: it is
// connected to AO Cloud, which keeps their places in step, or the app is signed
// in there and connects it with the first worker.
func (s *Service) Offered(ctx context.Context) bool {
	if s.d.AppStartsWorkers != nil && s.d.AppStartsWorkers() {
		return true
	}
	if s.readyAccount() == "" {
		return false
	}
	if offered := s.offered.Load(); offered != nil {
		return *offered
	}
	if s.d.Cloud.Connected() {
		return true
	}
	links, err := s.d.Store.ProjectLinks(ctx)
	return err == nil && len(links) > 0
}

// NewWorkers names where new workers of a project run under its orchestrator's
// setting (domain.OrchestratorIdentity.WorkersRunOn), or is empty while its
// sessions can run on this computer only.
func (s *Service) NewWorkers(ctx context.Context, project domain.ProjectID, runOn string) string {
	if !s.Offered(ctx) {
		return ""
	}
	switch runOn {
	case domain.WorkersRunOnAuto:
		return "on this computer, or in Cloud while this computer is busy and Cloud can take them"
	case domain.WorkersRunOnComputer, s.d.HostID:
		return "on this computer"
	case domain.WorkersRunOnCloud:
		return "in " + cloudName
	}
	links, err := s.d.Store.ProjectLinks(ctx)
	if err != nil {
		return "on " + runOn
	}
	i := slices.IndexFunc(links, func(link domain.ProjectLink) bool { return link.ProjectID == project })
	if i < 0 {
		return "on " + runOn
	}
	return "on " + placeName(runOn, links[i].Computers)
}

// Observe is a change-log subscriber.
func (s *Service) Observe(e cdc.Event) { s.ProjectChanged(domain.ProjectID(e.ProjectID)) }

// ProjectChanged notes that something the cards show may have changed here.
func (s *Service) ProjectChanged(id domain.ProjectID) {
	if linked := s.linked.Load(); linked != nil && (*linked)[id] {
		signal(s.changed)
	}
}

func signal(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

// Start runs the sync loop until ctx ends. It waits for ready: until the
// sessions of the last run are back, none can take a message.
func (s *Service) Start(ctx context.Context, ready <-chan struct{}) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		select {
		case <-ready:
			s.run(ctx)
		case <-ctx.Done():
		}
	}()
	return done
}

func (s *Service) run(ctx context.Context) {
	if err := s.d.Store.PruneProjectMessages(ctx, s.d.Now().Add(-keepMessageIDs)); err != nil {
		s.d.Logger.Warn("linked projects: forget old messages", "err", err)
	}
	plan := schedule{full: s.d.Now()}
	account := s.readyAccount()
	accounts := time.NewTicker(accountCheck)
	defer accounts.Stop()
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.nudged:
			plan.nudge(s.d.Now())
		case <-s.changed:
			plan.change(s.d.Now())
		case <-accounts.C:
			if now := s.readyAccount(); now != account {
				account = now
				plan.nudge(s.d.Now())
			}
		case <-timer.C:
			asked, after, err := s.sync(ctx, plan.changesOnly(s.d.Now()))
			if ctx.Err() != nil {
				return
			}
			if err != nil && !errors.Is(err, ErrUnsupported) && plan.failures == 0 {
				s.d.Logger.Warn("linked projects: sync", "err", err)
			}
			plan.done(s.d.Now(), asked, after, err)
		}
		if next := plan.next(); !next.IsZero() {
			timer.Reset(max(0, next.Sub(s.d.Now())))
		} else {
			timer.Stop()
		}
	}
}

// schedule decides when the next sync runs. A zero time means not planned.
type schedule struct {
	last     time.Time
	full     time.Time
	changed  time.Time
	failures int
}

func (p *schedule) nudge(now time.Time) {
	if at := later(now, p.last.Add(nudgeGap)); p.full.IsZero() || at.Before(p.full) {
		p.full = at
	}
}

func (p *schedule) change(now time.Time) {
	if p.changed.IsZero() {
		p.changed = later(now.Add(debounce), p.last.Add(changeGap))
	}
}

func (p *schedule) next() time.Time {
	if p.full.IsZero() || (!p.changed.IsZero() && p.changed.Before(p.full)) {
		return p.changed
	}
	return p.full
}

func (p *schedule) changesOnly(now time.Time) bool { return p.full.IsZero() || now.Before(p.full) }

// done plans the next sync: after the given time, not at all when that is zero,
// or later and later while AO Cloud cannot be reached. A sync that had nothing
// to ask leaves the next full one as planned.
func (p *schedule) done(now time.Time, asked bool, after time.Duration, err error) {
	p.last, p.changed = now, time.Time{}
	if !asked && err == nil {
		return
	}
	p.full = time.Time{}
	switch {
	case err != nil && !errors.Is(err, ErrUnsupported):
		p.full = now.Add(jitter(min(firstRetry<<min(p.failures, 10), maxRetry)))
		p.failures++
	default:
		p.failures = 0
		if after > 0 {
			p.full = now.Add(jitter(after))
		}
	}
}

func jitter(d time.Duration) time.Duration {
	return d + rand.N(d/5+1) //nolint:gosec // Spreading syncs is not security-sensitive.
}

func later(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

func (s *Service) readyAccount() string {
	account, ready := s.d.Cloud.Account()
	if !ready {
		return ""
	}
	return account
}

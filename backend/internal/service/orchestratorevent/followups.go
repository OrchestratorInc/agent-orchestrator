package orchestratorevent

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// MaxFollowUpDelay is the longest a timer follow-up can wait.
const MaxFollowUpDelay = 30 * 24 * time.Hour

// FollowUpStore is what follow-up management reads and writes.
type FollowUpStore interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	CreateOrchestratorFollowUp(ctx context.Context, f domain.OrchestratorFollowUp) (domain.OrchestratorFollowUp, error)
	GetOrchestratorFollowUp(ctx context.Context, id string) (domain.OrchestratorFollowUp, bool, error)
	ListOrchestratorFollowUps(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorFollowUp, error)
	CloseOrchestratorFollowUp(ctx context.Context, id string, status domain.FollowUpStatus, at time.Time) (bool, error)
}

// WorkerMessenger sends a message into a worker's conversation.
type WorkerMessenger func(ctx context.Context, id domain.SessionID, message string) error

// FollowUps lets a V2 orchestrator set, list and cancel its follow-ups.
type FollowUps struct {
	store   FollowUpStore
	mode    func(context.Context) domain.OrchestratorMode
	tell    WorkerMessenger
	now     func() time.Time
	created func()
	// connectors checks the subjects and kinds of external watches.
	connectors WatchConnectors
}

// WatchConnectors checks what an external watch names; the connector registry is one.
type WatchConnectors interface {
	ValidSubject(subject string) bool
	ParseKinds(ctx context.Context, connector, text string) ([]string, error)
}

// SetConnectors lets the orchestrator set external watches on the connectors' subjects.
func (s *FollowUps) SetConnectors(c WatchConnectors) {
	s.connectors = c
}

// OnCreated calls fn after each follow-up is set, so its time is watched from then on.
func (s *FollowUps) OnCreated(fn func()) {
	s.created = fn
}

// NewFollowUps constructs FollowUps. now defaults to time.Now.
func NewFollowUps(store FollowUpStore, mode func(context.Context) domain.OrchestratorMode, tell WorkerMessenger, now func() time.Time) *FollowUps {
	if now == nil {
		now = time.Now
	}
	return &FollowUps{store: store, mode: mode, tell: tell, now: now}
}

// CreateFollowUpInput sets a timer (Delay) or an event watch (WorkerID and State).
type CreateFollowUpInput struct {
	SessionID   domain.SessionID
	Delay       time.Duration
	WorkerID    domain.SessionID
	State       string
	Instruction string
	Timeout     time.Duration
	// User makes a follow-up with the user: State then names a user event, and Unless makes a timer a nudge that fires only if it has not happened.
	User        bool
	Unless      string
	MaxAttempts int
	RelatedRef  string
	// External makes an external watch: the change kinds to wait for, comma-separated, or any; Subject is the item.
	External string
	Subject  string
}

// Create sets a follow-up for the calling orchestrator's project.
func (s *FollowUps) Create(ctx context.Context, in CreateFollowUpInput) (domain.OrchestratorFollowUp, error) {
	caller, err := s.orchestrator(ctx, in.SessionID)
	if err != nil {
		return domain.OrchestratorFollowUp{}, err
	}
	if in.Timeout < 0 || in.Timeout > MaxFollowUpDelay || (in.Timeout > 0 && in.External == "" && (in.State == "" || in.User)) {
		return domain.OrchestratorFollowUp{}, apierr.Invalid("INVALID_FOLLOW_UP", "A timeout of up to 30 days can only be set on a watch", nil)
	}
	instruction := strings.TrimSpace(in.Instruction)
	if instruction == "" || utf8.RuneCountInString(instruction) > domain.MaxReportTextCharacters {
		return domain.OrchestratorFollowUp{}, apierr.Invalid("INVALID_FOLLOW_UP", "An instruction of 1 to 1000 characters is required", nil)
	}
	if in.MaxAttempts < 0 || in.MaxAttempts > domain.MaxFollowUpAttempts {
		return domain.OrchestratorFollowUp{}, apierr.Invalid("INVALID_FOLLOW_UP", "Max attempts must be from 1 to 10", nil)
	}
	now := s.now().UTC()
	f := domain.OrchestratorFollowUp{
		ID: "fu_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12], ProjectID: caller.ProjectID, TargetSessionID: in.WorkerID,
		Instruction: instruction, Status: domain.FollowUpOpen, CreatedBySessionID: caller.ID, CreatedAt: now,
		MaxAttempts: in.MaxAttempts, RelatedRef: strings.TrimSpace(in.RelatedRef),
	}
	switch {
	case in.External != "" || in.Subject != "":
		if err := s.externalWatch(ctx, &f, in, now); err != nil {
			return domain.OrchestratorFollowUp{}, err
		}
	case in.User:
		if err := userFollowUp(&f, in, now); err != nil {
			return domain.OrchestratorFollowUp{}, err
		}
	default:
		if in.Unless != "" || in.MaxAttempts > 1 {
			return domain.OrchestratorFollowUp{}, apierr.Invalid("INVALID_FOLLOW_UP", "--unless and --max-attempts are for follow-ups with the user (--user)", nil)
		}
		switch {
		case in.State != "" && in.Delay == 0:
			if !domain.ValidFollowUpMatch(in.State) {
				return domain.OrchestratorFollowUp{}, apierr.Invalid("INVALID_FOLLOW_UP", "State must be checkpoint, needs_input, stuck, done, silent or any", nil)
			}
			f.Kind, f.MatchState = domain.FollowUpEventWatch, in.State
			if timeout := in.Timeout; timeout > 0 || f.Conditional() {
				if timeout == 0 {
					timeout = domain.DefaultWatchTimeout
				}
				f.DueAt = now.Add(timeout)
			}
		case in.Delay > 0 && in.Delay <= MaxFollowUpDelay && in.Timeout == 0:
			f.Kind, f.DueAt, f.MatchState = domain.FollowUpTimer, now.Add(in.Delay), in.State
			if in.State != "" && (in.WorkerID == "" || !domain.ValidFollowUpMatch(in.State) || in.State == string(domain.ReportCheckpoint) || in.State == domain.FollowUpMatchAny) {
				return domain.OrchestratorFollowUp{}, apierr.Invalid("INVALID_FOLLOW_UP", "A timer's state needs --worker and must be done, needs_input, stuck or silent", nil)
			}
		default:
			return domain.OrchestratorFollowUp{}, apierr.Invalid("INVALID_FOLLOW_UP", "Set either a delay of up to 30 days or a worker state to watch for", nil)
		}
		if f.Kind == domain.FollowUpEventWatch || in.WorkerID != "" {
			if err := s.requireWorker(ctx, caller.ProjectID, in.WorkerID, f.Kind == domain.FollowUpEventWatch); err != nil {
				return domain.OrchestratorFollowUp{}, err
			}
		}
	}
	created, err := s.store.CreateOrchestratorFollowUp(ctx, f)
	if err == nil && s.created != nil {
		defer s.created()
	}
	if err != nil || !created.Conditional() {
		return created, err
	}
	if err := s.tellWorker(ctx, created); err != nil {
		_, closeErr := s.store.CloseOrchestratorFollowUp(ctx, created.ID, domain.FollowUpCanceled, s.now().UTC())
		return domain.OrchestratorFollowUp{}, errors.Join(apierr.Conflict("FOLLOW_UP_WORKER_UNREACHABLE",
			"Could not ask the worker to confirm the condition, so the watch was not set: "+err.Error(), nil), closeErr)
	}
	return created, nil
}

// userFollowUp makes f a follow-up with the user: a timer (--unless makes it a nudge) or a watch on a user event.
// externalWatch makes f a watch on an outside item, such as a pull request.
func (s *FollowUps) externalWatch(ctx context.Context, f *domain.OrchestratorFollowUp, in CreateFollowUpInput, now time.Time) error {
	if in.WorkerID != "" || in.User || in.State != "" || in.Delay != 0 || in.Unless != "" || in.MaxAttempts > 1 {
		return apierr.Invalid("INVALID_FOLLOW_UP", "An external watch takes only --external, --subject and --timeout", nil)
	}
	if s.connectors == nil {
		return apierr.Invalid("INVALID_FOLLOW_UP", "External watches are not available", nil)
	}
	subject := strings.TrimSpace(in.Subject)
	connector, _, _ := domain.SplitExternalSubject(subject)
	if !s.connectors.ValidSubject(subject) {
		return apierr.Invalid("INVALID_FOLLOW_UP", "--subject must name an item of a connector, like github:owner/repo#123; run ao subscribe connectors to see their subject formats", nil)
	}
	kinds, err := s.connectors.ParseKinds(ctx, connector, in.External)
	if err != nil {
		return apierr.Invalid("INVALID_FOLLOW_UP", err.Error(), nil)
	}
	match := domain.ExternalMatchAny
	if kinds != nil {
		match = strings.Join(kinds, ",")
	}
	f.Kind, f.FireMode, f.MatchSource, f.MatchKind, f.MatchSubject = domain.FollowUpEventWatch, domain.FollowUpOnEvent, domain.FollowUpMatchExternal, match, subject
	if in.Timeout > 0 {
		f.DueAt = now.Add(in.Timeout)
	}
	return nil
}

func userFollowUp(f *domain.OrchestratorFollowUp, in CreateFollowUpInput, now time.Time) error {
	if in.WorkerID != "" {
		return apierr.Invalid("INVALID_FOLLOW_UP", "A follow-up with the user has no worker", nil)
	}
	f.TargetKind, f.TargetSessionID = domain.FollowUpTargetUser, ""
	switch {
	case in.Delay > 0 && in.Delay <= MaxFollowUpDelay && in.State == "":
		f.Kind, f.DueAt, f.FireMode = domain.FollowUpTimer, now.Add(in.Delay), domain.FollowUpAtTime
		if in.Unless != "" {
			if !domain.ValidFollowUpEvent(domain.FollowUpEvent(in.Unless)) {
				return apierr.Invalid("INVALID_FOLLOW_UP", "--unless must be user_replied, question_answered or user_returned", nil)
			}
			f.FireMode, f.MatchEvent = domain.FollowUpUnlessEventBy, domain.FollowUpEvent(in.Unless)
		} else if in.MaxAttempts > 1 {
			return apierr.Invalid("INVALID_FOLLOW_UP", "--max-attempts needs --unless", nil)
		}
	case in.Delay == 0 && in.Unless == "" && domain.ValidFollowUpEvent(domain.FollowUpEvent(in.State)):
		f.Kind, f.FireMode, f.MatchEvent = domain.FollowUpEventWatch, domain.FollowUpOnEvent, domain.FollowUpEvent(in.State)
	default:
		return apierr.Invalid("INVALID_FOLLOW_UP", "With --user, set a delay (optionally --unless <event>) or watch for user_replied, question_answered or user_returned", nil)
	}
	return nil
}

func (s *FollowUps) tellWorker(ctx context.Context, f domain.OrchestratorFollowUp) error {
	if s.tell == nil {
		return errors.New("no way to message workers")
	}
	return s.tell(ctx, f.TargetSessionID, WatchRequest(f))
}

// WatchRequest is the message a worker gets when the orchestrator watches it for a condition.
func WatchRequest(f domain.OrchestratorFollowUp) string {
	return fmt.Sprintf("The orchestrator asked to be told when: %s\n\n"+
		"When that is true, run:\nao report --checkpoint --follow-up %s --note \"<what happened>\"\n\n"+
		"Use --follow-up only for this. The request expires in %s.",
		f.Instruction, f.ID, shortDuration(f.DueAt.Sub(f.CreatedAt)))
}

func shortDuration(d time.Duration) string {
	text := d.Round(time.Minute).String()
	text = strings.TrimSuffix(text, "0s")
	if strings.HasSuffix(text, "h0m") {
		text = strings.TrimSuffix(text, "0m")
	}
	return text
}

// List returns the caller's project follow-ups, only open ones unless all.
func (s *FollowUps) List(ctx context.Context, sessionID domain.SessionID, all bool) ([]domain.OrchestratorFollowUp, error) {
	caller, err := s.orchestrator(ctx, sessionID)
	if err != nil {
		return nil, err
	}
	followUps, err := s.store.ListOrchestratorFollowUps(ctx, caller.ProjectID)
	if err != nil || all {
		return followUps, err
	}
	open := followUps[:0]
	for _, f := range followUps {
		if f.Status == domain.FollowUpOpen {
			open = append(open, f)
		}
	}
	return open, nil
}

// Cancel cancels one of the caller's project's open follow-ups.
func (s *FollowUps) Cancel(ctx context.Context, sessionID domain.SessionID, id string) (domain.OrchestratorFollowUp, error) {
	caller, err := s.orchestrator(ctx, sessionID)
	if err != nil {
		return domain.OrchestratorFollowUp{}, err
	}
	f, ok, err := s.store.GetOrchestratorFollowUp(ctx, id)
	if err != nil {
		return domain.OrchestratorFollowUp{}, err
	}
	if !ok || f.ProjectID != caller.ProjectID {
		return domain.OrchestratorFollowUp{}, apierr.NotFound("FOLLOW_UP_NOT_FOUND", "Unknown follow-up")
	}
	closed, err := s.store.CloseOrchestratorFollowUp(ctx, id, domain.FollowUpCanceled, s.now().UTC())
	if err != nil {
		return domain.OrchestratorFollowUp{}, err
	}
	if !closed {
		return domain.OrchestratorFollowUp{}, apierr.Conflict("FOLLOW_UP_NOT_OPEN", "The follow-up already fired or was canceled", nil)
	}
	f, _, err = s.store.GetOrchestratorFollowUp(ctx, id)
	return f, err
}

func (s *FollowUps) orchestrator(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	if s.mode == nil || s.mode(ctx).WithDefault() != domain.OrchestratorModeV2 {
		return domain.SessionRecord{}, apierr.Invalid("FOLLOW_UPS_V2_ONLY", "Follow-ups are available in Orchestrator V2 only", nil)
	}
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return domain.SessionRecord{}, err
	}
	if !ok {
		return domain.SessionRecord{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if rec.Kind != domain.KindOrchestrator || rec.ProjectID == "" {
		return domain.SessionRecord{}, apierr.Invalid("FOLLOW_UP_ORCHESTRATOR_REQUIRED", "Only a project's orchestrator can set follow-ups", nil)
	}
	return rec, nil
}

func (s *FollowUps) requireWorker(ctx context.Context, projectID domain.ProjectID, id domain.SessionID, watch bool) error {
	if id == "" {
		return apierr.Invalid("INVALID_FOLLOW_UP", "A worker session id is required", nil)
	}
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	if !ok || rec.ProjectID != projectID || rec.Kind != domain.KindWorker {
		return apierr.NotFound("FOLLOW_UP_WORKER_NOT_FOUND", "No worker with that id in this project")
	}
	if !watch || rec.ParentSessionID == "" {
		return nil
	}
	// A watch fires on the worker's reports, and these go to a parent worker, never to the orchestrator.
	parent, found, err := s.store.GetSession(ctx, rec.ParentSessionID)
	if err != nil {
		return err
	}
	if found && parent.Kind != domain.KindOrchestrator {
		return apierr.Invalid("FOLLOW_UP_WORKER_REPORTS_TO_PARENT",
			"That worker reports to worker "+string(parent.ID)+", not to you; watch "+string(parent.ID)+" or set a timer instead", nil)
	}
	return nil
}

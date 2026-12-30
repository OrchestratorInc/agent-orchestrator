package orchestratorevent

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/prwatch"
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
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	ListTrackedPRs(ctx context.Context) (map[string]ports.TrackedPR, error)
	AttachNeedsUserWatch(ctx context.Context, f domain.OrchestratorFollowUp) (domain.OrchestratorFollowUp, error)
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
	// serialize runs fn while no wake is being delivered, so a cancel cannot slip in after a wake took the follow-up.
	serialize func(context.Context, func()) error
	// prWatching is set while something looks at watched PRs; without it a PR watch would never fire, so none is set.
	prWatching atomic.Pointer[func(context.Context, domain.PRWatchRef, domain.FollowUpEvent) (string, error)]
}

// SetSerialize makes Cancel wait for a wake being delivered.
func (s *FollowUps) SetSerialize(serialize func(context.Context, func()) error) {
	s.serialize = serialize
}

// SetPRWatching says whether watched PRs are looked at.
func (s *FollowUps) SetPRWatching(baseline func(context.Context, domain.PRWatchRef, domain.FollowUpEvent) (string, error)) {
	s.prWatching.Store(&baseline)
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
	// PR makes a watch on a pull request, as owner/repo#12 or its link: State then names a PR event.
	PR          string
	RequestedBy domain.FollowUpRequester
}

// Create sets a follow-up for the calling orchestrator's project.
func (s *FollowUps) Create(ctx context.Context, in CreateFollowUpInput) (domain.OrchestratorFollowUp, error) {
	caller, err := s.orchestrator(ctx, in.SessionID)
	if err != nil {
		return domain.OrchestratorFollowUp{}, err
	}
	if in.Timeout < 0 || in.Timeout > MaxFollowUpDelay || (in.Timeout > 0 && (in.State == "" || in.User || in.PR != "")) {
		return domain.OrchestratorFollowUp{}, apierr.Invalid("INVALID_FOLLOW_UP", "A timeout of up to 30 days can only be set on a watch", nil)
	}
	instruction := strings.TrimSpace(in.Instruction)
	if instruction == "" || utf8.RuneCountInString(instruction) > domain.MaxReportTextCharacters {
		return domain.OrchestratorFollowUp{}, apierr.Invalid("INVALID_FOLLOW_UP", "An instruction of 1 to 1000 characters is required", nil)
	}
	if in.MaxAttempts < 0 || in.MaxAttempts > domain.MaxFollowUpAttempts {
		return domain.OrchestratorFollowUp{}, apierr.Invalid("INVALID_FOLLOW_UP", "Max attempts must be from 1 to 10", nil)
	}
	if !in.RequestedBy.Valid() {
		return domain.OrchestratorFollowUp{}, apierr.Invalid("INVALID_FOLLOW_UP", "requestedBy must be user or orchestrator", nil)
	}
	now := s.now().UTC()
	f := domain.OrchestratorFollowUp{
		ID: domain.NewFollowUpID(), ProjectID: caller.ProjectID, TargetSessionID: in.WorkerID,
		Instruction: instruction, Status: domain.FollowUpOpen, CreatedBySessionID: caller.ID, CreatedAt: now,
		MaxAttempts: in.MaxAttempts, RelatedRef: strings.TrimSpace(in.RelatedRef), RequestedBy: in.RequestedBy,
	}
	if in.PR != "" {
		if err := s.prFollowUp(ctx, &f, in); err != nil {
			return domain.OrchestratorFollowUp{}, err
		}
	} else if in.User {
		if err := userFollowUp(&f, in, now); err != nil {
			return domain.OrchestratorFollowUp{}, err
		}
	} else {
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
	create := s.store.CreateOrchestratorFollowUp
	if f.MatchEvent == domain.PRWatchNeedsUser {
		create = s.store.AttachNeedsUserWatch
	}
	created, err := create(ctx, f)
	if errors.Is(err, domain.ErrDuplicatePRWatch) {
		return domain.OrchestratorFollowUp{}, apierr.Conflict("PR_ALREADY_WATCHED", "Already watching this PR for that event. Cancel the existing watch first to change its instruction or who asked for it", nil)
	}
	if errors.Is(err, domain.ErrOrchestratorPRWatchLimit) {
		limit := domain.DefaultPRWatchLimit
		if project, ok, _ := s.store.GetProject(ctx, string(f.ProjectID)); ok && project.Config.Identity != nil {
			limit = project.Config.Identity.PRWatchMax()
		}
		return domain.OrchestratorFollowUp{}, apierr.Conflict("PR_WATCH_LIMIT_REACHED", fmt.Sprintf("You already watch %d PRs, your limit. "+
			"Tell the user you watch up to %d PRs at a time and which ones, and ask whether to swap one or watch more. "+
			"Only if the user asks you to watch more or all of their PRs, raise it with: ao orchestrator set-objective-rules %s --pr-watch-limit <number up to %d, or all>",
			limit, limit, f.ProjectID, domain.MaxWatchedPRs), nil)
	}
	if errors.Is(err, domain.ErrPRWatchInstructionLimit) {
		return domain.OrchestratorFollowUp{}, apierr.Conflict("PR_WATCH_INSTRUCTION_LIMIT", fmt.Sprintf("This PR's watch already has an instruction, and with this one it would be over %d characters, so nothing was changed. Shorten this one, or cancel that watch first to replace its instruction", domain.MaxReportTextCharacters), nil)
	}
	if errors.Is(err, domain.ErrPRWatchLimit) {
		return domain.OrchestratorFollowUp{}, apierr.Conflict("TOO_MANY_PR_WATCHES", fmt.Sprintf("%d PRs are already being watched. Cancel a watch you no longer need", domain.MaxWatchedPRs), nil)
	}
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

var errPRWatchUnavailable = apierr.Conflict("PR_WATCH_UNAVAILABLE", "PRs can't be watched now: Orchestrator is not connected to GitHub on this computer, or PR watching is off. Use a timer instead", nil)

// prFollowUp makes f a watch on a pull request.
func (s *FollowUps) prFollowUp(ctx context.Context, f *domain.OrchestratorFollowUp, in CreateFollowUpInput) error {
	ref, ok := domain.ParsePRWatchRef(in.PR)
	if !ok {
		return apierr.Invalid("INVALID_FOLLOW_UP", "The PR must look like owner/repo#12 or be its github.com link", nil)
	}
	event := domain.FollowUpEvent(in.State)
	if !domain.ValidPRWatchEvent(event) || in.User || in.WorkerID != "" || in.Delay != 0 || in.Unless != "" || in.MaxAttempts > 1 || in.RelatedRef != "" {
		return apierr.Invalid("INVALID_FOLLOW_UP", "With --pr, only set --state to addressed, review_requested, new_commits, ci_finished, closed or needs_user", nil)
	}
	f.TargetKind, f.Kind, f.FireMode, f.MatchEvent, f.RelatedRef = domain.FollowUpTargetPR, domain.FollowUpEventWatch, domain.FollowUpOnEvent, event, ref.String()
	baseline := s.prWatching.Load()
	unavailable := baseline == nil || *baseline == nil
	tracked, err := s.store.ListTrackedPRs(ctx)
	if err != nil {
		return err
	}
	if tracked[ref.Key()].Handled && (event == domain.PRWatchNeedsUser ||
		prwatch.FoldNeedsUser(string(event), f.RequestedBy == domain.FollowUpRequestedByOrchestrator, true, false)) {
		if unavailable {
			return errPRWatchUnavailable
		}
		// Its worker's own tracking already follows this PR, so the orchestrator's watch joins that one.
		f.MatchEvent = domain.PRWatchNeedsUser
		return nil
	}
	project, ok, err := s.store.GetProject(ctx, string(f.ProjectID))
	if err != nil {
		return err
	}
	if !ok || project.Config.Identity == nil || !project.Config.Identity.PRWatch {
		return apierr.Conflict("PR_WATCH_NOT_ATTACHED", "You don't have PR watch. If your objective needs it, or the user asked you to watch a PR, attach it with: ao orchestrator set-objective-rules "+string(f.ProjectID)+" --pr-watch on", nil)
	}
	if unavailable {
		return errPRWatchUnavailable
	}
	// What the PR looks like now is what the watch compares with, so a change made before the first look still counts.
	if event == domain.PRWatchNewCommits || event == domain.PRWatchAddressed || event == domain.PRWatchReviewRequested {
		f.PRSeen, err = (*baseline)(ctx, ref, event)
		if err != nil {
			return apierr.Conflict("PR_WATCH_UNAVAILABLE", "Could not read the initial PR state. Try again later. "+err.Error(), nil)
		}
	}
	if event == domain.PRWatchCIFinished {
		if f.PRSeen, err = s.lastReportedCI(ctx, f.ProjectID, ref); err != nil {
			return err
		}
	}
	return nil
}

// lastReportedCI is what this orchestrator's last fired CI watch on the PR saw, so a new one does not report it again.
func (s *FollowUps) lastReportedCI(ctx context.Context, projectID domain.ProjectID, ref domain.PRWatchRef) (string, error) {
	all, err := s.store.ListOrchestratorFollowUps(ctx, projectID)
	if err != nil {
		return "", err
	}
	for _, old := range slices.Backward(all) {
		if old.Status != domain.FollowUpFired || old.MatchEvent != domain.PRWatchCIFinished {
			continue
		}
		if watched, ok := domain.ParsePRWatchRef(old.RelatedRef); ok && watched.Key() == ref.Key() {
			var seen struct {
				Looked     bool   `json:"looked,omitempty"`
				ReportedCI string `json:"reportedCI,omitempty"`
			}
			if old.PRSeen == "" {
				return "", nil
			}
			if err := json.Unmarshal([]byte(old.PRSeen), &seen); err != nil {
				return "", errors.Errorf("read PR watch %s: %w", old.ID, err)
			}
			carried, err := json.Marshal(seen)
			return string(carried), err
		}
	}
	return "", nil
}

// userFollowUp makes f a follow-up with the user: a timer (--unless makes it a nudge) or a watch on a user event.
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
		"When that is true, run:\nao report --done --follow-up %s --note \"<what happened>\"\n\n"+
		"Use --follow-up only for this: it answers this request and nothing else, so when your assigned work is complete, "+
		"also send your usual ao report --done without it. The request expires in %s.",
		f.Instruction, f.ID, shortDuration(f.DueAt.Sub(f.CreatedAt)))
}

func shortDuration(d time.Duration) string {
	if d.Round(time.Minute) <= 0 {
		// Rounds to nothing; "0s" trimmed would leave "last report done  ago".
		return "under 1m"
	}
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
	return s.cancel(ctx, id)
}

func (s *FollowUps) cancel(ctx context.Context, id string) (domain.OrchestratorFollowUp, error) {
	var closed bool
	var err error
	closeIt := func() {
		closed, err = s.store.CloseOrchestratorFollowUp(ctx, id, domain.FollowUpCanceled, s.now().UTC())
	}
	if s.serialize == nil {
		closeIt()
	} else if serr := s.serialize(ctx, closeIt); serr != nil {
		return domain.OrchestratorFollowUp{}, serr
	}
	if err != nil {
		return domain.OrchestratorFollowUp{}, err
	}
	if !closed {
		return domain.OrchestratorFollowUp{}, apierr.Conflict("FOLLOW_UP_NOT_OPEN", "The follow-up already fired or was canceled", nil)
	}
	f, _, err := s.store.GetOrchestratorFollowUp(ctx, id)
	return f, err
}

// FiredFollowUpShown is how long a follow-up that fired into the orchestrator's chat stays listed for the user.
const FiredFollowUpShown = 30 * 24 * time.Hour

// ListProject returns a project's open follow-ups and those that fired into its chat lately, oldest first, for the user to see.
// The orchestrator's own ones are left out; one whose requester was not recorded is kept.
func (s *FollowUps) ListProject(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorFollowUp, error) {
	if _, ok, err := s.store.GetProject(ctx, string(projectID)); err != nil || !ok {
		if err == nil {
			err = apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
		}
		return nil, err
	}
	followUps, err := s.store.ListOrchestratorFollowUps(ctx, projectID)
	if err != nil {
		return nil, err
	}
	since := s.now().Add(-FiredFollowUpShown)
	open := followUps[:0]
	for _, f := range followUps {
		if f.RequestedBy == domain.FollowUpRequestedByOrchestrator {
			continue
		}
		if f.Status == domain.FollowUpOpen || (f.FiredTurnID != "" && f.ClosedAt.After(since)) {
			open = append(open, f)
		}
	}
	return open, nil
}

// CancelProject cancels one of a project's open follow-ups for the user.
func (s *FollowUps) CancelProject(ctx context.Context, projectID domain.ProjectID, id string) (domain.OrchestratorFollowUp, error) {
	f, ok, err := s.store.GetOrchestratorFollowUp(ctx, id)
	if err != nil {
		return domain.OrchestratorFollowUp{}, err
	}
	if !ok || f.ProjectID != projectID {
		return domain.OrchestratorFollowUp{}, apierr.NotFound("FOLLOW_UP_NOT_FOUND", "Unknown follow-up")
	}
	return s.cancel(ctx, id)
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

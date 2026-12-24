package orchestratorevent

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// StateRefusedCode is the code of a state that breaks a rule or a limit.
// Nothing of it was stored.
const StateRefusedCode = "INVALID_ORCHESTRATOR_STATE"

// StateStore is what an orchestrator's state is read from and written to.
type StateStore interface {
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	ListOrchestratorRoutineRuns(ctx context.Context) ([]domain.OrchestratorRoutineRun, error)
	ListOrchestratorFollowUps(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorFollowUp, error)
	ListSessions(ctx context.Context, project domain.ProjectID) ([]domain.SessionRecord, error)
	EditOrchestratorState(ctx context.Context, project domain.ProjectID, edit func(*domain.StoredOrchestratorState) error) (bool, error)
}

// StateDeps configures States.
type StateDeps struct {
	Store StateStore
	Mode  func(context.Context) domain.OrchestratorMode
	// ZoneName names the time zone of routines that name none. It can answer "".
	ZoneName func(context.Context) string
	// WatchesPRs says whether watched PRs are looked at on this computer.
	WatchesPRs func() bool
	// Changed is told of a project whose state was replaced.
	Changed func(context.Context, domain.ProjectID)
	// Now defaults to time.Now, and Zone to the machine's time zone.
	Now  func() time.Time
	Zone *time.Location
}

// States reads and replaces what moves with an orchestrator to another place:
// its routines, open follow-ups and settings.
type States struct{ d StateDeps }

// NewStates constructs States.
func NewStates(d StateDeps) *States {
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.Zone == nil {
		d.Zone = time.Local
	}
	return &States{d: d}
}

// State is a project's orchestrator state, and the instructions of its open
// follow-ups about a worker: these mean nothing in another place.
func (s *States) State(ctx context.Context, project domain.ProjectID) (domain.OrchestratorState, []string, error) {
	row, found, err := s.d.Store.GetProject(ctx, string(project))
	if err != nil {
		return domain.OrchestratorState{}, nil, errors.Errorf("read project %s: %w", project, err)
	}
	if !found || !row.ArchivedAt.IsZero() {
		return domain.OrchestratorState{}, nil, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	allRuns, err := s.d.Store.ListOrchestratorRoutineRuns(ctx)
	if err != nil {
		return domain.OrchestratorState{}, nil, err
	}
	runs := map[string]domain.OrchestratorRoutineRun{}
	for _, run := range allRuns {
		runs[run.RoutineID] = run
	}
	followUps, err := s.d.Store.ListOrchestratorFollowUps(ctx, project)
	if err != nil {
		return domain.OrchestratorState{}, nil, err
	}
	out := domain.OrchestratorState{Routines: []domain.CarriedRoutine{}, FollowUps: []domain.CarriedFollowUp{}, Settings: carriedSettings(row.Config)}
	zone := s.zoneName(ctx)
	for _, r := range row.Config.Routines {
		out.Routines = append(out.Routines, s.carriedRoutine(r, runs[r.ID], zone))
	}
	leftOut := []string{}
	for _, f := range followUps {
		switch {
		case f.Status != domain.FollowUpOpen:
		case f.TargetSessionID != "":
			leftOut = append(leftOut, f.Instruction)
		default:
			out.FollowUps = append(out.FollowUps, carriedFollowUp(f))
		}
	}
	return out, leftOut, nil
}

func (s *States) zoneName(ctx context.Context) string {
	if s.d.ZoneName == nil {
		return ""
	}
	return s.d.ZoneName(ctx)
}

func carriedSettings(c domain.ProjectConfig) domain.CarriedSettings {
	identity := domain.OrchestratorIdentity{}
	if c.Identity != nil {
		identity = *c.Identity
	}
	return domain.CarriedSettings{
		Objective: &identity.Objective, ObjectiveTemplate: &identity.ObjectiveTemplate, ObjectiveRules: &identity.ObjectiveRules,
		PRWatch: &identity.PRWatch, PRWatchLimit: &identity.PRWatchLimit, WorkersRunOn: &identity.WorkersRunOn,
		OrchestratorRules: &c.OrchestratorRules, DoneReports: new(string(c.DoneReports.WithDefault())),
		SilentWorkers: new(string(c.SilentWorkers.WithDefault())), Digest: &domain.CarriedDigest{Enabled: c.Digest.Enabled}, Paused: &c.Paused,
	}
}

func (s *States) carriedRoutine(r domain.OrchestratorRoutine, run domain.OrchestratorRoutineRun, zone string) domain.CarriedRoutine {
	out := routineContent(r, zone)
	out.Paused = r.Paused
	if !run.LastRunAt.IsZero() {
		out.LastRunAt = new(run.LastRunAt.UTC())
	}
	schedule, err := r.Cron()
	if err != nil || r.Paused {
		return out
	}
	since := run.LastRunAt
	if since.IsZero() {
		since = r.CreatedAt
	}
	if r.ResumedAt.After(since) {
		since = r.ResumedAt
	}
	if since.IsZero() {
		since = s.d.Now()
	}
	if next := schedule.Next(since.In(r.Location(s.d.Zone))); !next.IsZero() {
		out.NextRunAt = new(next.UTC())
	}
	return out
}

// routineContent is what makes two routines the same one.
func routineContent(r domain.OrchestratorRoutine, zone string) domain.CarriedRoutine {
	return domain.CarriedRoutine{
		Name: r.Name, Schedule: r.Schedule, Timezone: cmp.Or(r.Timezone, zone), Instruction: r.Instruction, OnlyIfChanged: r.ChangesOnly(),
		RunAs: r.RunAs.WithDefault(), DeliversDigest: r.DeliversDigest, ObjectiveManaged: r.ObjectiveManaged,
	}
}

func carriedFollowUp(f domain.OrchestratorFollowUp) domain.CarriedFollowUp {
	out := domain.CarriedFollowUp{
		Kind: f.Kind, User: f.ForUser(), Match: string(f.MatchEvent), Instruction: f.Instruction,
		Attempts: f.Attempts, MaxAttempts: f.MaxAttempts, CreatedAt: f.CreatedAt.UTC(),
	}
	if !f.DueAt.IsZero() {
		out.DueAt = new(f.DueAt.UTC())
	}
	if !f.ForPR() {
		return out
	}
	if f.DueAt.IsZero() {
		out.PR = f.RelatedRef
		return out
	}
	// It matched and was not delivered yet: the other place delivers what happened.
	out.Kind, out.Match = domain.FollowUpTimer, ""
	out.Instruction = capRunes(f.Instruction+"\n\nWhat you waited for happened on "+f.RelatedRef+": "+f.Outcome, domain.MaxReportTextCharacters)
	return out
}

func capRunes(text string, limit int) string {
	if utf8.RuneCountInString(text) <= limit {
		return text
	}
	return string([]rune(text)[:limit])
}

// Replace makes a project's routines and open follow-ups the given ones, and
// changes the settings that are given. A part that is nil keeps what is here,
// and so does an open follow-up about a worker of this computer. The same
// state twice gives the same result. It returns the state as it is then, and
// the instructions of the follow-ups that cannot be kept here.
func (s *States) Replace(ctx context.Context, project domain.ProjectID, in domain.OrchestratorState) (domain.OrchestratorState, []string, error) {
	row, found, err := s.d.Store.GetProject(ctx, string(project))
	if err != nil {
		return domain.OrchestratorState{}, nil, errors.Errorf("read project %s: %w", project, err)
	}
	if !found || !row.ArchivedAt.IsZero() {
		return domain.OrchestratorState{}, nil, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	if s.d.Mode != nil && s.d.Mode(ctx).WithDefault() != domain.OrchestratorModeV2 {
		return domain.OrchestratorState{}, nil, apierr.Conflict("ORCHESTRATOR_V2_REQUIRED", "Turn on Orchestrator V2 on this computer first", nil)
	}
	sessions, err := s.d.Store.ListSessions(ctx, project)
	if err != nil {
		return domain.OrchestratorState{}, nil, err
	}
	for _, rec := range sessions {
		if rec.Kind == domain.KindOrchestrator && !rec.IsTerminated && rec.MoveStarted != "" {
			return domain.OrchestratorState{}, nil, apierr.Conflict("SESSION_MOVING", "This project's orchestrator is moving to another place", nil)
		}
	}
	leftOut := []string{}
	zone := s.zoneName(ctx)
	found, err = s.d.Store.EditOrchestratorState(ctx, project, func(stored *domain.StoredOrchestratorState) error {
		now := s.d.Now().UTC()
		replaceSettings(&stored.Config, in.Settings)
		if in.Routines != nil {
			s.replaceRoutines(stored, project, in.Routines, zone, now)
		}
		if err := domain.ValidateRoutines(stored.Config.Routines); err != nil {
			return stateRefused(err.Error())
		}
		if err := stored.Config.Validate(); err != nil {
			return stateRefused(err.Error())
		}
		identity := stored.Config.Identity
		if identity != nil && identity.Objective == "" && (identity.ObjectiveRules != "" || identity.PRWatch) {
			return stateRefused("Objective rules and PR watch need an objective")
		}
		leftOut, err = s.replaceFollowUps(stored, project, in.FollowUps, now)
		return err
	})
	switch {
	case errors.Is(err, domain.ErrPRWatchLimit), errors.Is(err, domain.ErrOrchestratorPRWatchLimit), errors.Is(err, domain.ErrDuplicatePRWatch):
		return domain.OrchestratorState{}, nil, stateRefused(err.Error())
	case errors.Is(err, domain.ErrProjectConfigUnreadable):
		return domain.OrchestratorState{}, nil, apierr.Conflict("PROJECT_CONFIG_UNREADABLE",
			"The saved settings can't be read, so nothing was saved. They were left as they are.", nil)
	case err != nil:
		return domain.OrchestratorState{}, nil, err
	case !found:
		return domain.OrchestratorState{}, nil, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	if s.d.Changed != nil {
		s.d.Changed(ctx, project)
	}
	state, _, err := s.State(ctx, project)
	return state, leftOut, err
}

func stateRefused(message string) error {
	return apierr.Invalid(StateRefusedCode, message, nil)
}

func replaceSettings(c *domain.ProjectConfig, in domain.CarriedSettings) {
	identity := domain.OrchestratorIdentity{}
	if c.Identity != nil {
		identity = *c.Identity
	}
	if in.Objective != nil {
		identity.SetObjective(strings.TrimSpace(*in.Objective))
		// Its setup was done, or skipped, where it came from.
		identity.SetUp = true
	}
	setIf(&identity.ObjectiveTemplate, in.ObjectiveTemplate)
	setIf(&identity.ObjectiveRules, in.ObjectiveRules)
	setIf(&identity.PRWatch, in.PRWatch)
	setIf(&identity.PRWatchLimit, in.PRWatchLimit)
	setIf(&identity.WorkersRunOn, in.WorkersRunOn)
	if c.Identity != nil || identity != (domain.OrchestratorIdentity{}) {
		c.Identity = &identity
	}
	setIf(&c.OrchestratorRules, in.OrchestratorRules)
	if in.DoneReports != nil && domain.DoneReportsMode(*in.DoneReports).WithDefault() != c.DoneReports.WithDefault() {
		c.DoneReports = domain.DoneReportsMode(*in.DoneReports)
	}
	if in.SilentWorkers != nil && domain.SilentWorkersMode(*in.SilentWorkers).WithDefault() != c.SilentWorkers.WithDefault() {
		c.SilentWorkers = domain.SilentWorkersMode(*in.SilentWorkers)
	}
	if in.Digest != nil {
		c.Digest.Enabled = in.Digest.Enabled
	}
	setIf(&c.Paused, in.Paused)
}

func setIf[T any](to, from *T) {
	if from != nil {
		*to = *from
	}
}

// replaceRoutines keeps a routine that is already here with its id and last
// run, so that a repeated replace runs nothing twice.
func (s *States) replaceRoutines(stored *domain.StoredOrchestratorState, project domain.ProjectID, in []domain.CarriedRoutine, zone string, now time.Time) {
	here := stored.Config.Routines
	next := make([]domain.OrchestratorRoutine, 0, len(in))
	for _, carried := range in {
		content := carried
		content.RunAs = content.RunAs.WithDefault()
		content.Timezone = cmp.Or(content.Timezone, zone)
		content.Paused, content.LastRunAt, content.NextRunAt = false, nil, nil
		var r domain.OrchestratorRoutine
		if i := slices.IndexFunc(here, func(r domain.OrchestratorRoutine) bool { return routineContent(r, zone) == content }); i >= 0 {
			r = here[i]
			here = slices.Delete(slices.Clone(here), i, i+1)
			r.SetPaused(carried.Paused, now)
		} else {
			r = domain.OrchestratorRoutine{
				ID: "rt_" + strings.ReplaceAll(uuid.NewString(), "-", ""), Name: content.Name, Schedule: content.Schedule, Timezone: carried.Timezone,
				Instruction: content.Instruction, OnlyIfChanged: &content.OnlyIfChanged, RunAs: content.RunAs, DeliversDigest: content.DeliversDigest,
				ObjectiveManaged: content.ObjectiveManaged, CreatedAt: now, Paused: carried.Paused,
			}
			// Its next run can be one that the other place missed.
			if carried.NextRunAt != nil && !carried.Paused {
				r.ResumedAt = carried.NextRunAt.Add(-time.Second).UTC()
				if r.ResumedAt.Before(r.CreatedAt) {
					r.CreatedAt = r.ResumedAt
				}
			}
		}
		if run := stored.Runs[r.ID]; carried.LastRunAt != nil && carried.LastRunAt.After(run.LastRunAt) {
			run.RoutineID, run.ProjectID, run.LastRunAt, run.UpdatedAt = r.ID, project, carried.LastRunAt.UTC(), now
			run.LastResult = domain.RoutineRunWoke
			stored.Runs[r.ID] = run
		}
		next = append(next, r)
	}
	stored.Config.Routines = next
}

func (s *States) replaceFollowUps(stored *domain.StoredOrchestratorState, project domain.ProjectID, in []domain.CarriedFollowUp, now time.Time) ([]string, error) {
	leftOut := []string{}
	watches := stored.Config.Identity != nil && stored.Config.Identity.PRWatch
	if in == nil {
		stored.FollowUps = slices.DeleteFunc(stored.FollowUps, func(f domain.OrchestratorFollowUp) bool {
			return f.Status == domain.FollowUpOpen && f.ForPR() && !watches
		})
		return leftOut, nil
	}
	var kept, open []domain.OrchestratorFollowUp
	for _, f := range stored.FollowUps {
		if f.Status == domain.FollowUpOpen && f.TargetSessionID == "" {
			open = append(open, f)
		} else {
			kept = append(kept, f)
		}
	}
	closed := slices.Clone(kept)
	for _, carried := range in {
		f, err := followUpFrom(carried, project, now)
		if err != nil {
			return nil, err
		}
		if f.ForPR() && (!watches || s.d.WatchesPRs == nil || !s.d.WatchesPRs()) {
			leftOut = append(leftOut, f.Instruction)
			continue
		}
		same := func(other domain.OrchestratorFollowUp) bool { return sameFollowUp(f, other) }
		if i := slices.IndexFunc(open, same); i >= 0 {
			kept = append(kept, open[i])
			open = slices.Delete(open, i, i+1)
			continue
		}
		if slices.ContainsFunc(closed, same) {
			continue
		}
		kept = append(kept, f)
	}
	stored.FollowUps = kept
	return leftOut, nil
}

func followUpFrom(in domain.CarriedFollowUp, project domain.ProjectID, now time.Time) (domain.OrchestratorFollowUp, error) {
	f := domain.OrchestratorFollowUp{
		ID: "fu_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12], ProjectID: project, Kind: in.Kind, Instruction: strings.TrimSpace(in.Instruction),
		Status: domain.FollowUpOpen, CreatedAt: in.CreatedAt.UTC(), MatchEvent: domain.FollowUpEvent(in.Match), Attempts: in.Attempts, MaxAttempts: in.MaxAttempts,
	}
	if in.DueAt != nil {
		f.DueAt = in.DueAt.UTC()
	}
	switch {
	case in.User:
		f.TargetKind = domain.FollowUpTargetUser
		if in.Kind == domain.FollowUpTimer && in.Match != "" {
			f.FireMode = domain.FollowUpUnlessEventBy
		}
	case in.PR != "":
		f.TargetKind = domain.FollowUpTargetPR
		if ref, ok := domain.ParsePRWatchRef(in.PR); ok {
			f.RelatedRef = ref.String()
		}
	}
	f = f.WithDefaults()
	if err := f.Validate(); err != nil || (in.User && in.PR != "") || f.Attempts < 0 || f.DueAt.After(now.Add(MaxFollowUpDelay)) {
		return f, stateRefused(fmt.Sprintf("The follow-up %q breaks a rule of follow-ups", capRunes(f.Instruction, 80)))
	}
	return f, nil
}

// sameFollowUp compares what a follow-up says and when it was set. Other places
// keep a time to the microsecond.
func sameFollowUp(a, b domain.OrchestratorFollowUp) bool {
	return a.Kind == b.Kind && a.TargetKind == b.TargetKind && a.TargetSessionID == b.TargetSessionID && a.MatchEvent == b.MatchEvent &&
		(!a.ForPR() || strings.EqualFold(a.RelatedRef, b.RelatedRef)) && a.Instruction == b.Instruction &&
		a.CreatedAt.Truncate(time.Microsecond).Equal(b.CreatedAt.Truncate(time.Microsecond))
}

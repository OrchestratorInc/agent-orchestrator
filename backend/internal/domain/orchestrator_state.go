package domain

import (
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Refusals of a state another place sent.
var (
	ErrOrchestratorRunning      = errors.New("the project has a running orchestrator")
	ErrInvalidOrchestratorState = errors.New("the orchestrator's state breaks a rule")
)

// OrchestratorState is what an orchestrator takes along when it moves to another place.
type OrchestratorState struct {
	Routines  []CarriedRoutine  `json:"routines"`
	FollowUps []CarriedFollowUp `json:"followUps"`
	Settings  CarriedSettings   `json:"settings"`
	// LeftOut holds the instructions of the open follow-ups that cannot be carried.
	LeftOut []string `json:"leftOut"`
}

// CarriedRoutine is a routine without what belongs to one place.
type CarriedRoutine struct {
	Name             string       `json:"name"`
	Schedule         string       `json:"schedule"`
	Timezone         string       `json:"timezone"`
	Instruction      string       `json:"instruction"`
	OnlyIfChanged    bool         `json:"onlyIfChanged,omitempty"`
	RunAs            RoutineRunAs `json:"runAs"`
	DeliversDigest   bool         `json:"deliversDigest,omitempty"`
	Paused           bool         `json:"paused,omitempty"`
	ObjectiveManaged bool         `json:"objectiveManaged,omitempty"`
	LastRunAt        *time.Time   `json:"lastRunAt,omitempty"`
	NextRunAt        *time.Time   `json:"nextRunAt,omitempty"`
}

// CarriedFollowUp is an open follow-up about the user, a PR or a time.
type CarriedFollowUp struct {
	Kind        FollowUpKind      `json:"kind"`
	User        bool              `json:"user,omitempty"`
	RequestedBy FollowUpRequester `json:"requestedBy,omitempty"`
	PR          string            `json:"pr,omitempty"`
	Match       FollowUpEvent     `json:"match,omitempty"`
	Instruction string            `json:"instruction"`
	DueAt       *time.Time        `json:"dueAt,omitempty"`
	Attempts    int               `json:"attempts,omitempty"`
	MaxAttempts int               `json:"maxAttempts,omitempty"`
	CreatedAt   time.Time         `json:"createdAt"`
}

// CarriedSettings are the settings that are the orchestrator's own.
type CarriedSettings struct {
	Objective         string            `json:"objective"`
	ObjectiveTemplate string            `json:"objectiveTemplate"`
	ObjectiveRules    string            `json:"objectiveRules"`
	PRWatch           bool              `json:"prWatch"`
	PRWatchLimit      int               `json:"prWatchLimit"`
	OrchestratorRules string            `json:"orchestratorRules"`
	DoneReports       DoneReportsMode   `json:"doneReports"`
	SilentWorkers     SilentWorkersMode `json:"silentWorkers"`
	Digest            CarriedDigest     `json:"digest"`
	Paused            bool              `json:"paused"`
}

// CarriedDigest is the digest setting of CarriedSettings.
type CarriedDigest struct {
	Enabled bool `json:"enabled"`
}

// Carried is the routine as it moves, with the first run it still owes. zone is this machine's, for a routine that
// names none.
func (r OrchestratorRoutine) Carried(run OrchestratorRoutineRun, zone string, local *time.Location, now time.Time) CarriedRoutine {
	out := CarriedRoutine{
		Name: r.Name, Schedule: r.Schedule, Timezone: r.Timezone, Instruction: r.Instruction, OnlyIfChanged: r.ChangesOnly(),
		RunAs: r.RunAs.WithDefault(), DeliversDigest: r.DeliversDigest, Paused: r.Paused, ObjectiveManaged: r.ObjectiveManaged,
	}
	if out.Timezone == "" {
		out.Timezone = zone
	}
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
		since = now
	}
	if next := schedule.Next(since.In(r.Location(local))); !next.IsZero() {
		out.NextRunAt = new(next.UTC())
	}
	return out
}

// Routine is a carried routine as this machine keeps it, with its last run when it had one. A run it still owes
// happens here once.
func (c CarriedRoutine) Routine(id string, project ProjectID, now time.Time) (OrchestratorRoutine, *OrchestratorRoutineRun) {
	r := OrchestratorRoutine{
		ID: id, Name: c.Name, Schedule: c.Schedule, Timezone: c.Timezone, Instruction: c.Instruction, OnlyIfChanged: &c.OnlyIfChanged,
		RunAs: c.RunAs, DeliversDigest: c.DeliversDigest, ObjectiveManaged: c.ObjectiveManaged, Paused: c.Paused, CreatedAt: now,
	}
	if c.NextRunAt != nil && !c.Paused {
		r.CreatedAt = c.NextRunAt.Add(-time.Second).UTC()
		r.ResumedAt = r.CreatedAt
	}
	if c.LastRunAt == nil || (c.NextRunAt != nil && !c.NextRunAt.After(*c.LastRunAt)) {
		return r, nil
	}
	return r, &OrchestratorRoutineRun{RoutineID: id, ProjectID: project, LastRunAt: c.LastRunAt.UTC(), LastResult: RoutineRunWoke, UpdatedAt: now}
}

// Carried is the follow-up as it moves. A PR watch that already matched becomes a reminder of what happened.
func (f OrchestratorFollowUp) Carried() CarriedFollowUp {
	out := CarriedFollowUp{
		Kind: f.Kind, User: f.ForUser(), RequestedBy: f.RequestedBy, Match: f.MatchEvent, Instruction: f.Instruction,
		Attempts: f.Attempts, MaxAttempts: f.MaxAttempts, CreatedAt: f.CreatedAt.UTC(),
	}
	if !f.DueAt.IsZero() {
		out.DueAt = new(f.DueAt.UTC())
	}
	switch {
	case !f.ForPR():
	case f.DueAt.IsZero():
		out.PR = f.RelatedRef
	default:
		out.Kind, out.Match = FollowUpTimer, ""
		text := []rune("PR watch on " + f.RelatedRef + " fired: " + f.Outcome + "\n" + f.Instruction)
		out.Instruction = string(text[:min(len(text), MaxReportTextCharacters)])
	}
	return out
}

// FollowUp is a carried follow-up as this machine keeps it.
func (c CarriedFollowUp) FollowUp(project ProjectID) (OrchestratorFollowUp, error) {
	f := OrchestratorFollowUp{
		ID: NewFollowUpID(), ProjectID: project, Kind: c.Kind, MatchEvent: c.Match, Instruction: c.Instruction, RequestedBy: c.RequestedBy,
		Status: FollowUpOpen, CreatedAt: c.CreatedAt.UTC(), Attempts: c.Attempts, MaxAttempts: c.MaxAttempts,
	}
	if c.DueAt != nil {
		f.DueAt = c.DueAt.UTC()
	}
	switch {
	case c.User:
		f.TargetKind = FollowUpTargetUser
		if c.Kind == FollowUpTimer && c.Match != "" {
			f.FireMode = FollowUpUnlessEventBy
		}
	case c.PR != "":
		f.TargetKind = FollowUpTargetPR
		if ref, ok := ParsePRWatchRef(c.PR); ok {
			f.RelatedRef = ref.String()
		}
	}
	f = f.WithDefaults()
	return f, f.Validate()
}

// CarriedSettings are the config's settings that move with its orchestrator.
func (c ProjectConfig) CarriedSettings() CarriedSettings {
	identity := OrchestratorIdentity{}
	if c.Identity != nil {
		identity = *c.Identity
	}
	return CarriedSettings{
		Objective: identity.Objective, ObjectiveTemplate: identity.ObjectiveTemplate, ObjectiveRules: identity.ObjectiveRules,
		PRWatch: identity.PRWatch, PRWatchLimit: identity.PRWatchLimit, OrchestratorRules: c.OrchestratorRules,
		DoneReports: c.DoneReports.WithDefault(), SilentWorkers: c.SilentWorkers.WithDefault(),
		Digest: CarriedDigest{Enabled: c.Digest.Enabled}, Paused: c.Paused,
	}
}

// ApplyCarriedSettings makes the settings that move with an orchestrator the given ones.
func (c *ProjectConfig) ApplyCarriedSettings(in CarriedSettings) {
	identity := OrchestratorIdentity{}
	if c.Identity != nil {
		identity = *c.Identity
	}
	identity.Objective, identity.ObjectiveTemplate, identity.ObjectiveRules = in.Objective, in.ObjectiveTemplate, in.ObjectiveRules
	identity.PRWatch, identity.PRWatchLimit, identity.SetUp, identity.FirstFocus = in.PRWatch, in.PRWatchLimit, true, ""
	c.Identity = &identity
	c.OrchestratorRules, c.DoneReports, c.SilentWorkers = in.OrchestratorRules, in.DoneReports, in.SilentWorkers
	c.Digest.Enabled, c.Paused = in.Digest.Enabled, in.Paused
}

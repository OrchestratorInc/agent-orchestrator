package domain

import "time"

// OrchestratorState is what moves with an orchestrator to another place, next
// to its conversation. AO Cloud answers and takes the same JSON.
type OrchestratorState struct {
	Routines  []CarriedRoutine  `json:"routines"`
	FollowUps []CarriedFollowUp `json:"followUps" description:"The open follow-ups that mean something in another place. One about a worker never does."`
	Settings  CarriedSettings   `json:"settings"`
}

// StoredOrchestratorState is where one place keeps what an OrchestratorState holds.
type StoredOrchestratorState struct {
	Config ProjectConfig
	// Runs holds the last run of each routine that has run, by routine id.
	Runs      map[string]OrchestratorRoutineRun
	FollowUps []OrchestratorFollowUp
}

// CarriedRoutine is a routine without what belongs to one place, such as its id.
type CarriedRoutine struct {
	Name             string       `json:"name"`
	Schedule         string       `json:"schedule"`
	Timezone         string       `json:"timezone" description:"The IANA zone the schedule is read in."`
	Instruction      string       `json:"instruction"`
	OnlyIfChanged    bool         `json:"onlyIfChanged,omitempty"`
	RunAs            RoutineRunAs `json:"runAs" enum:"worker,orchestrator"`
	DeliversDigest   bool         `json:"deliversDigest,omitempty"`
	Paused           bool         `json:"paused,omitempty"`
	ObjectiveManaged bool         `json:"objectiveManaged,omitempty"`
	LastRunAt        *time.Time   `json:"lastRunAt,omitempty" description:"A time up to this one never runs again."`
	NextRunAt        *time.Time   `json:"nextRunAt,omitempty" description:"Absent while it is paused. One in the past runs once on arrival."`
}

// CarriedFollowUp is an open follow-up without its id.
type CarriedFollowUp struct {
	Kind        FollowUpKind `json:"kind" enum:"timer,event_watch"`
	User        bool         `json:"user,omitempty"`
	PR          string       `json:"pr,omitempty" description:"The pull request of a PR watch, as owner/repo#12."`
	Match       string       `json:"match,omitempty" description:"The user event, or the PR event of a PR watch, that it waits for."`
	Instruction string       `json:"instruction"`
	DueAt       *time.Time   `json:"dueAt,omitempty"`
	Attempts    int          `json:"attempts,omitempty"`
	MaxAttempts int          `json:"maxAttempts,omitempty"`
	CreatedAt   time.Time    `json:"createdAt"`
}

// CarriedSettings are an orchestrator's settings. One left out keeps its value.
type CarriedSettings struct {
	Objective         *string        `json:"objective,omitempty"`
	ObjectiveTemplate *string        `json:"objectiveTemplate,omitempty"`
	ObjectiveRules    *string        `json:"objectiveRules,omitempty"`
	PRWatch           *bool          `json:"prWatch,omitempty"`
	PRWatchLimit      *int           `json:"prWatchLimit,omitempty"`
	OrchestratorRules *string        `json:"orchestratorRules,omitempty"`
	DoneReports       *string        `json:"doneReports,omitempty" enum:"wake,log"`
	SilentWorkers     *string        `json:"silentWorkers,omitempty" enum:"log,wake,off"`
	Digest            *CarriedDigest `json:"digest,omitempty"`
	Paused            *bool          `json:"paused,omitempty"`
	WorkersRunOn      *string        `json:"workersRunOn,omitempty"`
}

// CarriedDigest says whether reports wait for a digest.
type CarriedDigest struct {
	Enabled bool `json:"enabled"`
}

package domain

import (
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/cron"
)

// OrchestratorRoutine wakes a V2 orchestrator on a cron schedule in its time zone, or the machine's when it names none.
type OrchestratorRoutine struct {
	ObjectiveManaged bool   `json:"objectiveManaged,omitempty"`
	ID               string `json:"id"`
	Name             string `json:"name"`
	Schedule         string `json:"schedule"`
	// Timezone is the IANA zone the schedule is read in, such as Asia/Kolkata; empty is the machine's zone.
	Timezone    string `json:"timezone,omitempty"`
	Instruction string `json:"instruction"`
	// OnlyIfChanged skips a run when the project has not changed since the last one; nil means false, so a routine runs every time.
	OnlyIfChanged *bool `json:"onlyIfChanged,omitempty"`
	// RunAs says who does the work: a hidden worker the daemon starts (the default) or the orchestrator itself.
	RunAs RoutineRunAs `json:"runAs,omitempty"`
	// CatchUp is deprecated and ignored: a missed run always runs once when Orchestrator is back.
	// It is still read so older configs that set it, such as "2h" or "next", load without error.
	CatchUp string `json:"catchUp,omitempty" deprecated:"true" description:"Deprecated and ignored. A routine whose scheduled time was missed always runs once when Orchestrator is back."`
	// DeliversDigest makes each run of this routine (a brief) first deliver the waiting digest to the user.
	DeliversDigest bool      `json:"deliversDigest,omitempty"`
	CreatedAt      time.Time `json:"createdAt,omitzero"`
	// Paused stops the routine from running until it is resumed.
	Paused bool `json:"paused,omitempty"`
	// ResumedAt is when it was last resumed: runs it missed while paused are not caught up.
	ResumedAt time.Time `json:"resumedAt,omitzero"`
}

// SetRoutineTimezones fills omitted zones only. An existing ID keeps its zone, including an empty one.
func (cfg *ProjectConfig) SetRoutineTimezones(before ProjectConfig, zone string) {
	if len(cfg.Routines) == 0 {
		return
	}
	known := make(map[string]string, len(before.Routines))
	if before.Identity != nil && before.Identity.PreviousSetup != nil {
		for _, r := range before.Identity.PreviousSetup.Routines {
			known[r.ID] = r.Timezone
		}
	}
	for _, r := range before.Routines {
		known[r.ID] = r.Timezone
	}
	cfg.Routines = slices.Clone(cfg.Routines)
	for i, r := range cfg.Routines {
		if r.Timezone != "" {
			continue
		}
		name, exists := known[r.ID]
		if !exists {
			name = zone
		}
		cfg.Routines[i].Timezone = name
	}
}

// SetPaused pauses or resumes the routine; resuming marks the time so the runs it missed are skipped.
func (r *OrchestratorRoutine) SetPaused(paused bool, now time.Time) {
	if r.Paused == paused {
		return
	}
	r.Paused = paused
	if !paused {
		r.ResumedAt = now.UTC()
	}
}

// RoutineLateAfter is how far past its time a run is said to be late.
const RoutineLateAfter = 5 * time.Minute

// RoutineRunAs is who runs a routine's instruction.
type RoutineRunAs string

// Routine runners.
const (
	// RoutineRunAsWorker starts a hidden worker in a fresh checkout; its result wakes the orchestrator.
	RoutineRunAsWorker RoutineRunAs = "worker"
	// RoutineRunAsOrchestrator wakes the orchestrator with the instruction.
	RoutineRunAsOrchestrator RoutineRunAs = "orchestrator"
)

// WithDefault resolves an empty runner to RoutineRunAsWorker.
func (r RoutineRunAs) WithDefault() RoutineRunAs {
	if r == "" {
		return RoutineRunAsWorker
	}
	return r
}

// MinRoutineInterval is the shortest time allowed between two runs of a routine.
const MinRoutineInterval = 15 * time.Minute

// RoutineWorkerNamePrefix starts the display name of a routine's hidden worker.
const RoutineWorkerNamePrefix = "Routine: "

// MaxRoutineNameCharacters bounds a routine's name.
const MaxRoutineNameCharacters = 80

var routineIDPattern = regexp.MustCompile(`^rt_[a-z0-9]{1,32}$`)

// ChangesOnly reports whether a run is skipped when nothing changed.
func (r OrchestratorRoutine) ChangesOnly() bool {
	return r.OnlyIfChanged != nil && *r.OnlyIfChanged
}

// Location is the routine's time zone, or fallback when it names none.
func (r OrchestratorRoutine) Location(fallback *time.Location) *time.Location {
	if loc, err := time.LoadLocation(r.Timezone); r.Timezone != "" && err == nil {
		return loc
	}
	return fallback
}

// Cron parses the routine's schedule.
func (r OrchestratorRoutine) Cron() (cron.Schedule, error) {
	return cron.Parse(r.Schedule)
}

// ValidateRoutineTimezone checks that name is an IANA time zone.
func ValidateRoutineTimezone(name string) error {
	if _, err := time.LoadLocation(name); err != nil || name == "Local" {
		return errors.Errorf("%q is not a time zone name, such as Asia/Kolkata", name)
	}
	return nil
}

// ValidateRoutineSchedule checks a cron expression and that it runs at most once every MinRoutineInterval.
func ValidateRoutineSchedule(expr string) error {
	schedule, err := cron.Parse(expr)
	if err != nil {
		return err
	}
	gap, ok := schedule.MinGap(time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC))
	if !ok {
		return errors.Errorf("cron %q never runs", expr)
	}
	if gap > 0 && gap < MinRoutineInterval {
		return errors.Errorf("cron %q runs every %s; routines run at most once every %s", expr, gap, MinRoutineInterval)
	}
	return nil
}

// ValidateRoutines checks a project's routines.
func ValidateRoutines(routines []OrchestratorRoutine) error {
	seen := map[string]bool{}
	for i, r := range routines {
		if !routineIDPattern.MatchString(r.ID) {
			return errors.Errorf("routines[%d].id: %q must look like rt_ followed by lowercase letters or digits", i, r.ID)
		}
		if seen[r.ID] {
			return errors.Errorf("routines[%d].id: %q is used twice", i, r.ID)
		}
		seen[r.ID] = true
		if name := strings.TrimSpace(r.Name); name == "" || utf8.RuneCountInString(name) > MaxRoutineNameCharacters || strings.ContainsAny(name, "\n\r") {
			return errors.Errorf("routines[%d].name: must be one line of 1 to %d characters", i, MaxRoutineNameCharacters)
		}
		if strings.TrimSpace(r.Instruction) == "" || utf8.RuneCountInString(r.Instruction) > MaxReportTextCharacters {
			return errors.Errorf("routines[%d].instruction: must be 1 to %d characters", i, MaxReportTextCharacters)
		}
		if runAs := r.RunAs; runAs != "" && runAs != RoutineRunAsWorker && runAs != RoutineRunAsOrchestrator {
			return errors.Errorf("routines[%d].runAs: must be %q or %q, not %q", i, RoutineRunAsWorker, RoutineRunAsOrchestrator, runAs)
		}
		if err := ValidateRoutineTimezone(r.Timezone); err != nil {
			return errors.Errorf("routines[%d].timezone: %w", i, err)
		}
		if err := ValidateRoutineSchedule(r.Schedule); err != nil {
			return errors.Errorf("routines[%d].schedule: %w", i, err)
		}
	}
	return nil
}

// RoutineRunResult is what the last due run of a routine did.
type RoutineRunResult string

// Routine run results.
const (
	RoutineRunWoke             RoutineRunResult = "woke"
	RoutineRunSkippedUnchanged RoutineRunResult = "skipped_unchanged"
	RoutineRunHeldPaused       RoutineRunResult = "held_paused"
	RoutineRunFailed           RoutineRunResult = "failed"
	// RoutineRunMissed is a legacy result: older versions skipped a run past its catch-up window.
	// Nothing records it now, but a stored run may still carry it.
	RoutineRunMissed RoutineRunResult = "missed"
)

// OrchestratorRoutineRun is the runtime state of one routine.
type OrchestratorRoutineRun struct {
	RoutineID       string
	ProjectID       ProjectID
	LastRunAt       time.Time
	LastFingerprint string
	LastResult      RoutineRunResult
	// WorkerSessionID is the hidden worker of the latest worker run, until it is removed.
	WorkerSessionID SessionID
	// MissedCount counts the scheduled times that never ran on their own because they collapsed into one catch-up run.
	MissedCount int64
	UpdatedAt   time.Time
}

package domain

import (
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// OrchestratorRoutine wakes a V2 orchestrator on a cron schedule in the machine's local time zone.
type OrchestratorRoutine struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Schedule    string `json:"schedule"`
	Instruction string `json:"instruction"`
	// OnlyIfChanged skips a run when the project has not changed since the last one; nil means true.
	OnlyIfChanged *bool     `json:"onlyIfChanged,omitempty"`
	CreatedAt     time.Time `json:"createdAt,omitzero"`
}

// MinRoutineInterval is the shortest time allowed between two runs of a routine.
const MinRoutineInterval = 15 * time.Minute

// MaxRoutineNameCharacters bounds a routine's name.
const MaxRoutineNameCharacters = 80

var routineIDPattern = regexp.MustCompile(`^rt_[a-z0-9]{1,32}$`)

// ChangesOnly reports whether a run is skipped when nothing changed.
func (r OrchestratorRoutine) ChangesOnly() bool {
	return r.OnlyIfChanged == nil || *r.OnlyIfChanged
}

// Cron parses the routine's schedule.
func (r OrchestratorRoutine) Cron() (CronSchedule, error) {
	return ParseCron(r.Schedule)
}

// ValidateRoutineSchedule checks a cron expression and that it runs at most once every MinRoutineInterval.
func ValidateRoutineSchedule(expr string) error {
	schedule, err := ParseCron(expr)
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
)

// OrchestratorRoutineRun is the runtime state of one routine.
type OrchestratorRoutineRun struct {
	RoutineID       string
	ProjectID       ProjectID
	LastRunAt       time.Time
	LastFingerprint string
	LastResult      RoutineRunResult
	UpdatedAt       time.Time
}

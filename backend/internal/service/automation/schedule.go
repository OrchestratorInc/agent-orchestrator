package automation

import (
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/automationschedule"
)

// ScheduleInput is the user-facing schedule choice. Exactly one source is set.
// AnchorTimezone is set only when RRule is a persisted rule being moved to a
// new Timezone, and names the zone its DTSTART anchor was stored in.
type ScheduleInput = automationschedule.Input

// Schedule is the canonical durable rule and its first future occurrence.
type Schedule = automationschedule.Schedule

// CanonicalizeSchedule validates a schedule and stores its recurrence anchor.
func CanonicalizeSchedule(input ScheduleInput, now time.Time) (Schedule, error) {
	schedule, err := automationschedule.Canonicalize(input, now, automationschedule.Options{})
	return schedule, errors.WithStack(err)
}

// NextOccurrence finds the next scheduled time after the given instant.
func NextOccurrence(rruleText, timezone string, after time.Time) (time.Time, error) {
	next, err := automationschedule.NextOccurrence(rruleText, timezone, after)
	return next, errors.WithStack(err)
}

func latestOccurrence(rruleText, timezone string, at time.Time) (time.Time, error) {
	latest, err := automationschedule.LatestOccurrence(rruleText, timezone, at)
	return latest, errors.WithStack(err)
}

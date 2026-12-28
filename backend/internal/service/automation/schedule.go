package automation

import (
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/automationschedule"
)

type ScheduleInput = automationschedule.Input

type Schedule = automationschedule.Schedule

func CanonicalizeSchedule(input ScheduleInput, now time.Time) (Schedule, error) {
	schedule, err := automationschedule.Canonicalize(input, now, automationschedule.Options{})
	return schedule, errors.WithStack(err)
}

func NextOccurrence(rruleText, timezone string, after time.Time) (time.Time, error) {
	next, err := automationschedule.NextOccurrence(rruleText, timezone, after)
	return next, errors.WithStack(err)
}

func latestOccurrence(rruleText, timezone string, at time.Time) (time.Time, error) {
	latest, err := automationschedule.LatestOccurrence(rruleText, timezone, at)
	return latest, errors.WithStack(err)
}

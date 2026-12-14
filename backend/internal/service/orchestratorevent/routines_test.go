package orchestratorevent

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const brief = "Summarize what each worker did overnight and what needs me"

func (f *flow) addRoutine(id, name, schedule string, onlyIfChanged bool) {
	f.editConfig(func(c *domain.ProjectConfig) {
		c.Routines = append(c.Routines, domain.OrchestratorRoutine{
			ID: id, Name: name, Schedule: schedule, Instruction: brief, OnlyIfChanged: &onlyIfChanged, CreatedAt: f.now,
		})
	})
}

func (f *flow) routineLoop() *HealthLoop {
	h := f.healthLoop(domain.OrchestratorModeV2)
	h.SetLocation(time.UTC)
	return h
}

func (f *flow) at(h *HealthLoop, day, hour, minute int) {
	f.t.Helper()
	f.now = time.Date(2026, 12, day, hour, minute, 0, 0, time.UTC)
	f.tick(h)
}

func (f *flow) routineRun(id string) domain.OrchestratorRoutineRun {
	f.t.Helper()
	runs, err := f.store.ListOrchestratorRoutineRuns(f.ctx)
	if err != nil {
		f.t.Fatal(err)
	}
	for _, run := range runs {
		if run.RoutineID == id {
			return run
		}
	}
	return domain.OrchestratorRoutineRun{}
}

func (f *flow) routineWakes() []submission {
	var out []submission
	for _, s := range f.delivery.sent {
		if strings.Contains(s.message, "Routine '") {
			out = append(out, s)
		}
	}
	return out
}

func TestRoutineWakesAtItsTimeWhenTheProjectChanged(t *testing.T) {
	f := newFlow(t)
	f.addRoutine("rt_brief", "Morning brief", "0 9 * * *", true)
	h := f.routineLoop()
	f.at(h, 14, 9, 0)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("first run wakes = %+v, want 1", f.delivery.sent)
	}
	f.now = time.Date(2026, 12, 14, 18, 0, 0, 0, time.UTC)
	f.report(f.session(domain.KindWorker), domain.ReportNeedsInput, "which region?")

	f.at(h, 15, 8, 59)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("woke before 9:00: %+v", f.delivery.sent[1:])
	}
	f.at(h, 15, 9, 0)
	f.at(h, 15, 9, 1)
	if len(f.delivery.sent) != 2 {
		t.Fatalf("wakes = %d, want 1 more at 9:00: %+v", len(f.delivery.sent), f.delivery.sent)
	}
	msg := f.delivery.sent[1].message
	if !strings.HasPrefix(msg, "Routine 'Morning brief' is due: "+brief) || !strings.Contains(msg, "which region?") {
		t.Fatalf("routine wake = %q", msg)
	}
	if got := f.routineRun("rt_brief"); got.LastResult != domain.RoutineRunWoke {
		t.Fatalf("run = %+v, want woke", got)
	}
}

func TestRoutineSkipsAnUnchangedProject(t *testing.T) {
	f := newFlow(t)
	f.addRoutine("rt_brief", "Morning brief", "0 9 * * *", true)
	h := f.routineLoop()
	f.at(h, 14, 9, 0)
	first := f.routineRun("rt_brief")
	f.at(h, 15, 9, 0)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("wakes = %+v, want only the first run", f.delivery.sent)
	}
	got := f.routineRun("rt_brief")
	if got.LastResult != domain.RoutineRunSkippedUnchanged || got.LastFingerprint != first.LastFingerprint || !got.LastRunAt.After(first.LastRunAt) {
		t.Fatalf("run = %+v, want skipped_unchanged on the same fingerprint", got)
	}
}

func TestRoutineWithoutOnlyIfChangedAlwaysWakes(t *testing.T) {
	f := newFlow(t)
	f.addRoutine("rt_brief", "Morning brief", "0 9 * * *", false)
	h := f.routineLoop()
	f.at(h, 14, 9, 0)
	f.at(h, 15, 9, 0)
	if len(f.routineWakes()) != 2 {
		t.Fatalf("wakes = %+v, want 2", f.delivery.sent)
	}
}

func TestRoutineMissedWhileDownRunsOnceOnStart(t *testing.T) {
	f := newFlow(t)
	f.addRoutine("rt_hourly", "Hourly check", "0 * * * *", false)
	f.at(f.routineLoop(), 14, 7, 0)
	if len(f.routineWakes()) != 1 {
		t.Fatalf("7:00 wakes = %+v", f.delivery.sent)
	}
	restarted := f.routineLoop()
	f.at(restarted, 14, 11, 0)
	f.at(restarted, 14, 11, 1)
	if len(f.routineWakes()) != 2 {
		t.Fatalf("wakes after restart = %d, want 1 more: %+v", len(f.routineWakes())-1, f.delivery.sent)
	}
}

func TestRoutinesDueTogetherShareOneWake(t *testing.T) {
	f := newFlow(t)
	f.addRoutine("rt_brief", "Morning brief", "0 9 * * *", false)
	f.addRoutine("rt_prs", "PR sweep", "0 9 * * *", false)
	f.at(f.routineLoop(), 14, 9, 0)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("wakes = %+v, want 1", f.delivery.sent)
	}
	msg := f.delivery.sent[0].message
	if !strings.Contains(msg, "Routine 'Morning brief' is due") || !strings.Contains(msg, "Routine 'PR sweep' is due") {
		t.Fatalf("wake = %q, want both routines", msg)
	}
}

func TestPausedRoutineComesOnceInTheUnpauseWake(t *testing.T) {
	f := newFlow(t)
	f.addRoutine("rt_brief", "Morning brief", "0 9 * * *", false)
	h := f.routineLoop()
	f.setPaused(true)
	f.at(h, 14, 9, 0)
	f.at(h, 15, 9, 0)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("paused routine woke: %+v", f.delivery.sent)
	}
	if got := f.routineRun("rt_brief"); got.LastResult != domain.RoutineRunHeldPaused || !got.LastRunAt.IsZero() {
		t.Fatalf("run = %+v, want held_paused without a run time", got)
	}
	f.setPaused(false)
	f.at(h, 15, 10, 0)
	f.at(h, 15, 10, 1)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("unpause wakes = %+v, want 1", f.delivery.sent)
	}
	msg := f.delivery.sent[0].message
	if strings.Count(msg, "routine 'Morning brief' came due") != 1 || strings.Count(msg, "Routine 'Morning brief' is due") != 1 {
		t.Fatalf("unpause wake = %q, want the routine once", msg)
	}
	if got := f.routineRun("rt_brief"); got.LastResult != domain.RoutineRunWoke {
		t.Fatalf("run = %+v, want woke", got)
	}
}

func TestRoutineRetriesAFailedWakeAndKeepsItsFingerprint(t *testing.T) {
	f := newFlow(t)
	f.addRoutine("rt_brief", "Morning brief", "0 9 * * *", true)
	h := f.routineLoop()
	f.at(h, 14, 9, 0)
	before := f.routineRun("rt_brief")
	f.now = time.Date(2026, 12, 14, 18, 0, 0, 0, time.UTC)
	f.report(f.session(domain.KindWorker), domain.ReportNeedsInput, "which region?")

	f.delivery.err = errors.New("orchestrator unreachable")
	f.now = time.Date(2026, 12, 15, 9, 0, 0, 0, time.UTC)
	if err := h.Tick(f.ctx); err == nil || !strings.Contains(err.Error(), "orchestrator unreachable") {
		t.Fatalf("tick error = %v, want the failed delivery", err)
	}
	if got := f.routineRun("rt_brief"); got.LastResult != domain.RoutineRunFailed || got.LastFingerprint != before.LastFingerprint || !got.LastRunAt.Equal(before.LastRunAt) {
		t.Fatalf("failed run = %+v, want the last good run kept (%+v)", got, before)
	}
	f.delivery.err = nil
	f.at(h, 15, 9, 1)
	if len(f.routineWakes()) != 2 {
		t.Fatalf("wakes = %+v, want the retry", f.delivery.sent)
	}
	if got := f.routineRun("rt_brief"); got.LastResult != domain.RoutineRunWoke || got.LastFingerprint == before.LastFingerprint {
		t.Fatalf("run after retry = %+v, want woke with a new fingerprint", got)
	}
}

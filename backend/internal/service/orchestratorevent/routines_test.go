package orchestratorevent

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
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
	f.now = time.Date(2026, 12, day, hour, minute, 30, 0, time.UTC)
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

func TestRoutineWhoseWakeIsUnclearDoesNotRunAgain(t *testing.T) {
	f := newFlow(t)
	f.addRoutine("rt_brief", "Morning brief", "0 9 * * *", false)
	h := f.routineLoop()
	f.delivery.failNext = reportsvc.ErrDeliveryUnclear
	for minute := range 3 {
		f.at(h, 14, 9, minute)
	}
	if got := f.routineRun("rt_brief"); len(f.routineWakes()) != 1 || got.LastResult != domain.RoutineRunWoke || got.LastRunAt.IsZero() {
		t.Fatalf("run = %+v after %+v, want one closed run", got, f.delivery.sent)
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

func TestRoutineRunsEveryTimeByDefault(t *testing.T) {
	f := newFlow(t)
	f.addRoutine("rt_brief", "Morning brief", "0 9 * * *", false)
	f.editConfig(func(c *domain.ProjectConfig) { c.Routines[0].OnlyIfChanged = nil })
	h := f.routineLoop()
	f.at(h, 14, 9, 0)
	f.at(h, 15, 9, 0)
	if len(f.routineWakes()) != 2 {
		t.Fatalf("wakes = %+v, want a run at each scheduled time", f.delivery.sent)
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
	f.now = time.Date(2026, 12, 15, 9, 0, 30, 0, time.UTC)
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

func (f *flow) addCatchUpRoutine(id, name, schedule, catchUp string) {
	f.editConfig(func(c *domain.ProjectConfig) {
		changesOnly := false
		c.Routines = append(c.Routines, domain.OrchestratorRoutine{
			ID: id, Name: name, Schedule: schedule, Instruction: "Tell the user it's time to dance", OnlyIfChanged: &changesOnly,
			RunAs: domain.RoutineRunAsOrchestrator, CatchUp: catchUp, CreatedAt: f.now,
		})
	})
}

func TestRoutineMissedForDaysCatchesUpOnceAndSaysItIsLate(t *testing.T) {
	f := newFlow(t)
	f.addCatchUpRoutine("rt_brief", "Morning brief", "0 9 * * *", "")
	f.at(f.routineLoop(), 14, 9, 0)
	restarted := f.routineLoop()
	f.at(restarted, 17, 9, 40)
	f.at(restarted, 17, 9, 41)
	wakes := f.routineWakes()
	if len(wakes) != 2 {
		t.Fatalf("wakes = %+v, want the first run and one catch-up", f.delivery.sent)
	}
	if msg := wakes[1].message; !strings.Contains(msg, "is due late: it was due at 9:00 am and runs late because Orchestrator wasn't running then") {
		t.Fatalf("catch-up wake = %q, want it marked late", msg)
	}
	if got := f.routineRun("rt_brief"); got.LastResult != domain.RoutineRunWoke || got.MissedCount != 2 {
		t.Fatalf("run = %+v, want woke with the 2 earlier times missed", got)
	}
}

// catchUp is deprecated and ignored: a run far past the old 2h window still runs, once, marked late.
func TestRoutineFarPastTheOldCatchUpWindowStillRunsOnce(t *testing.T) {
	f := newFlow(t)
	f.addCatchUpRoutine("rt_dance", "Dance", "30 18 * * *", "2h")
	h := f.routineLoop()
	f.at(h, 14, 23, 0)
	f.at(h, 14, 23, 1)
	wakes := f.routineWakes()
	if len(wakes) != 1 || !strings.Contains(wakes[0].message, "it was due at 6:30 pm and runs late because Orchestrator wasn't running then") {
		t.Fatalf("wakes = %+v, want one late catch-up run", f.delivery.sent)
	}
	if got := f.routineRun("rt_dance"); got.LastResult != domain.RoutineRunWoke || got.MissedCount != 1 {
		t.Fatalf("run = %+v, want woke, with the 13th collapsed into it", got)
	}

	// Off for five days: the five missed times collapse into exactly one run, a whole day past the old window.
	restarted := f.routineLoop()
	f.at(restarted, 20, 18, 0)
	f.at(restarted, 20, 18, 1)
	f.at(restarted, 20, 18, 2)
	wakes = f.routineWakes()
	if len(wakes) != 2 || !strings.Contains(wakes[1].message, "it was due at Sat 19 Dec, 6:30 pm and runs late") {
		t.Fatalf("wakes = %+v, want exactly one more late run", f.delivery.sent)
	}
	if got := f.routineRun("rt_dance"); got.LastResult != domain.RoutineRunWoke || got.MissedCount != 5 {
		t.Fatalf("run = %+v, want woke with 4 more times collapsed into it", got)
	}
	f.at(restarted, 20, 18, 30)
	if wakes := f.routineWakes(); len(wakes) != 3 || strings.Contains(wakes[2].message, "late") {
		t.Fatalf("wakes = %+v, want the next scheduled run on time", f.delivery.sent)
	}
}

func TestRoutineWithAnOldCatchUpWindowStillSkipsAnUnchangedProject(t *testing.T) {
	f := newFlow(t)
	f.addCatchUpRoutine("rt_dance", "Dance", "30 18 * * *", "2h")
	f.editConfig(func(c *domain.ProjectConfig) {
		changesOnly := true
		c.Routines[0].OnlyIfChanged = &changesOnly
	})
	f.at(f.routineLoop(), 14, 18, 30)
	if len(f.routineWakes()) != 1 {
		t.Fatalf("first run wakes = %+v", f.delivery.sent)
	}
	f.at(f.routineLoop(), 17, 23, 0)
	if len(f.routineWakes()) != 1 {
		t.Fatalf("an unchanged project woke late: %+v", f.delivery.sent)
	}
	if got := f.routineRun("rt_dance"); got.LastResult != domain.RoutineRunSkippedUnchanged || got.MissedCount != 3 {
		t.Fatalf("run = %+v, want skipped_unchanged", got)
	}
}

func TestRoutineDueWhileTheProjectWasPausedComesPastTheOldCatchUpWindow(t *testing.T) {
	f := newFlow(t)
	f.addCatchUpRoutine("rt_dance", "Dance", "30 18 * * *", "2h")
	h := f.routineLoop()
	f.setPaused(true)
	f.at(h, 14, 18, 30)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("paused project woke: %+v", f.delivery.sent)
	}
	f.setPaused(false)
	f.at(h, 15, 10, 0)
	f.at(h, 15, 10, 1)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("unpause wakes = %+v, want 1", f.delivery.sent)
	}
	if msg := f.delivery.sent[0].message; strings.Count(msg, "Routine 'Dance' is due") != 1 || !strings.Contains(msg, "runs late because you were paused") {
		t.Fatalf("unpause wake = %q, want the routine once, marked late", msg)
	}
	if got := f.routineRun("rt_dance"); got.LastResult != domain.RoutineRunWoke {
		t.Fatalf("run = %+v, want woke", got)
	}
}

func TestReminderInsideItsCatchUpWindowRunsLate(t *testing.T) {
	f := newFlow(t)
	f.addCatchUpRoutine("rt_dance", "Dance", "30 18 * * *", "2h")
	f.at(f.routineLoop(), 14, 19, 30)
	wakes := f.routineWakes()
	if len(wakes) != 1 || !strings.Contains(wakes[0].message, "due at 6:30 pm and runs late") || !strings.Contains(wakes[0].message, "Say it is late") {
		t.Fatalf("wakes = %+v, want one late reminder", f.delivery.sent)
	}
}

func TestRoutineWaitsForTheQuietWindowUnlessTheOrchestratorIsWorking(t *testing.T) {
	f := newFlow(t)
	f.addCatchUpRoutine("rt_dance", "Dance", "30 18 * * *", "2h")
	h := f.routineLoop()
	f.now = time.Date(2026, 12, 14, 18, 30, 5, 0, time.UTC)
	f.tick(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("woke inside the quiet window: %+v", f.delivery.sent)
	}
	f.setActivity(f.orchestratorID(), domain.ActivityActive)
	f.tick(h)
	if len(f.routineWakes()) != 1 {
		t.Fatalf("wakes = %+v, want the routine at once while the orchestrator works", f.delivery.sent)
	}
}

func TestRoutineStatusesShowScheduleNextRunAndLastResult(t *testing.T) {
	f := newFlow(t)
	f.addCatchUpRoutine("rt_dance", "Dance", "30 18 * * *", "2h")
	f.at(f.routineLoop(), 14, 23, 0)
	statuses, err := NewRoutineStatuses(f.store, func() time.Time { return f.now }, time.UTC).List(f.ctx, "proj")
	if err != nil {
		t.Fatal(err)
	}
	if len(statuses) != 1 {
		t.Fatalf("statuses = %+v", statuses)
	}
	got := statuses[0]
	if got.ScheduleText != "Every day at 6:30 pm" || got.Timezone != "UTC" || !got.NextRunAt.Equal(time.Date(2026, 12, 15, 18, 30, 0, 0, time.UTC)) ||
		got.Run.LastResult != domain.RoutineRunWoke || got.Run.MissedCount != 1 {
		t.Fatalf("status = %+v", got)
	}
	if _, err := NewRoutineStatuses(f.store, nil, time.UTC).List(f.ctx, "nope"); err == nil {
		t.Fatal("an unknown project listed routines")
	}
}

func (f *flow) pauseRoutine(id string, paused bool) {
	f.editConfig(func(c *domain.ProjectConfig) {
		for i := range c.Routines {
			if c.Routines[i].ID == id {
				c.Routines[i].SetPaused(paused, f.now)
			}
		}
	})
}

func TestPausedRoutineSkipsRunsAndResumesWithoutCatchingUp(t *testing.T) {
	f := newFlow(t)
	f.addRoutine("rt_brief", "Morning brief", "0 9 * * *", false)
	h := f.routineLoop()
	f.at(h, 14, 9, 0)
	if run := f.routineRun("rt_brief"); run.LastRunAt.Day() != 14 {
		t.Fatalf("first run = %+v, want day 14", run)
	}
	f.pauseRoutine("rt_brief", true)
	f.at(h, 15, 9, 0)
	f.at(h, 16, 9, 0)
	if run := f.routineRun("rt_brief"); run.LastRunAt.Day() != 14 {
		t.Fatalf("ran while paused: %+v", run)
	}
	statuses, err := NewRoutineStatuses(f.store, func() time.Time { return f.now }, time.UTC).List(f.ctx, "proj")
	if err != nil || len(statuses) != 1 || !statuses[0].Routine.Paused || !statuses[0].NextRunAt.IsZero() {
		t.Fatalf("status while paused = %+v, %v; want paused with no next run", statuses, err)
	}
	f.now = time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	f.pauseRoutine("rt_brief", false)
	f.at(h, 16, 10, 1)
	if run := f.routineRun("rt_brief"); run.LastRunAt.Day() != 14 {
		t.Fatalf("caught up a run missed while paused: %+v", run)
	}
	f.at(h, 17, 9, 0)
	if run := f.routineRun("rt_brief"); run.LastRunAt.Day() != 17 {
		t.Fatalf("after resuming = %+v, want the next scheduled run on day 17", run)
	}
}

func TestAHeldRoutinePausedBeforeUnpauseDoesNotKeepTheProjectUnpausing(t *testing.T) {
	f := newFlow(t)
	f.addRoutine("rt_brief", "Morning brief", "0 9 * * *", false)
	h := f.routineLoop()
	f.setPaused(true)
	f.at(h, 14, 9, 0)
	if run := f.routineRun("rt_brief"); run.LastResult != domain.RoutineRunHeldPaused {
		t.Fatalf("run = %+v, want held for the pause", run)
	}
	f.pauseRoutine("rt_brief", true)
	f.setPaused(false)
	f.at(h, 14, 9, 5)
	f.at(h, 14, 9, 6)
	worker := f.session(domain.KindWorker)
	f.report(worker, domain.ReportDone, "docs updated")
	f.at(h, 14, 9, 10)
	f.runDue()
	if len(f.delivery.sent) == 0 {
		t.Fatal("the idle wake never came: the project still counts as unpausing")
	}
}

func TestABriefDueWhileTheProjectWasPausedDeliversTheDigestBeforeTheUnpauseWake(t *testing.T) {
	f := newFlow(t)
	f.addCatchUpRoutine("rt_brief", "Morning brief", "0 9 * * *", "2h")
	f.editConfig(func(c *domain.ProjectConfig) { c.Routines[0].DeliversDigest = true })
	h := f.routineLoop()
	var sentBeforeDigest []int
	h.SetDigestDelivery(func(_ context.Context, projectID domain.ProjectID, why string) error {
		if projectID != "proj" || why != "brief routine" {
			t.Errorf("digest for %s (%s)", projectID, why)
		}
		sentBeforeDigest = append(sentBeforeDigest, len(f.delivery.sent))
		return nil
	})
	f.setPaused(true)
	f.at(h, 14, 9, 0)
	if len(sentBeforeDigest) != 0 {
		t.Fatalf("digest sent while paused: %v", sentBeforeDigest)
	}
	f.setPaused(false)
	f.at(h, 14, 15, 0)
	f.at(h, 14, 15, 1)
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "Routine 'Morning brief' is due") {
		t.Fatalf("unpause wakes = %+v, want the brief once", f.delivery.sent)
	}
	if len(sentBeforeDigest) != 1 || sentBeforeDigest[0] != 0 {
		t.Fatalf("digest deliveries = %v, want one, before the unpause wake", sentBeforeDigest)
	}
}

func TestABriefWhoseDigestFailedWaitsForItWhileOtherRoutinesRun(t *testing.T) {
	f := newFlow(t)
	f.addCatchUpRoutine("rt_brief", "Morning brief", "0 9 * * *", "")
	f.addCatchUpRoutine("rt_other", "Inbox", "0 9 * * *", "")
	f.editConfig(func(c *domain.ProjectConfig) { c.Routines[0].DeliversDigest = true })
	h := f.routineLoop()
	failing := true
	var sentBeforeDigest []int
	h.SetDigestDelivery(func(context.Context, domain.ProjectID, string) error {
		if failing {
			return errors.New("digest write failed")
		}
		sentBeforeDigest = append(sentBeforeDigest, len(f.delivery.sent))
		return nil
	})
	for _, minute := range []int{0, 1} {
		f.now = time.Date(2026, 12, 14, 9, minute, 30, 0, time.UTC)
		_ = h.Tick(f.ctx)
	}
	if len(f.delivery.sent) != 1 || strings.Contains(f.delivery.sent[0].message, "Morning brief") ||
		!strings.Contains(f.delivery.sent[0].message, "Routine 'Inbox' is due") {
		t.Fatalf("wakes = %+v, want only the other routine", f.delivery.sent)
	}
	if got := f.routineRun("rt_brief"); got.LastResult != "" {
		t.Fatalf("the brief was recorded without its digest: %+v", got)
	}
	failing = false
	f.at(h, 14, 9, 2)
	if len(f.delivery.sent) != 2 || !strings.Contains(f.delivery.sent[1].message, "Routine 'Morning brief' is due") {
		t.Fatalf("wakes = %+v, want the brief next", f.delivery.sent)
	}
	if len(sentBeforeDigest) != 1 || sentBeforeDigest[0] != 1 {
		t.Fatalf("digest deliveries = %v, want one, before the brief", sentBeforeDigest)
	}
}

func TestRoutineRunsInItsOwnTimeZoneAcrossADaylightSavingChange(t *testing.T) {
	f := newFlow(t)
	f.now = time.Date(2026, 3, 7, 12, 0, 0, 0, time.UTC)
	f.addRoutine("rt_brief", "Morning brief", "0 9 * * *", false)
	f.editConfig(func(c *domain.ProjectConfig) { c.Routines[0].Timezone = "America/New_York" })
	h := f.routineLoop()
	tickAt := func(day, hour, minute int) int {
		f.now = time.Date(2026, 3, day, hour, minute, 30, 0, time.UTC)
		f.tick(h)
		return len(f.routineWakes())
	}
	if n := tickAt(7, 13, 59); n != 0 {
		t.Fatalf("woke at 8:59 am in New York: %+v", f.delivery.sent)
	}
	if n := tickAt(7, 14, 0); n != 1 {
		t.Fatalf("wakes at 9:00 am EST = %d, want 1", n)
	}
	statuses, err := NewRoutineStatuses(f.store, func() time.Time { return f.now }, time.UTC).List(f.ctx, "proj")
	if err != nil || len(statuses) != 1 || !statuses[0].NextRunAt.Equal(time.Date(2026, 3, 8, 13, 0, 0, 0, time.UTC)) ||
		statuses[0].ScheduleText != "Every day at 9:00 am (America/New_York)" || statuses[0].Timezone != "America/New_York" {
		t.Fatalf("statuses = %+v, %v; want the next run at 9:00 am EDT", statuses, err)
	}
	if n := tickAt(8, 13, 0); n != 2 {
		t.Fatalf("wakes after the clocks moved = %d, want 2", n)
	}
	if n := tickAt(9, 13, 40); n != 3 || !strings.Contains(f.routineWakes()[2].message, "it was due at 9:00 am") {
		t.Fatalf("late wake = %+v, want it due at 9:00 am New York time", f.routineWakes())
	}
}

package orchestratorevent

import (
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func (r *outcomeRig) setDigest(on bool) {
	r.editConfig(func(c *domain.ProjectConfig) { c.Digest.Enabled = on })
}

func TestDigestOffKeepsNothingForTheUser(t *testing.T) {
	t.Run("a digest outcome is not kept", func(t *testing.T) {
		r := newOutcomeRig(t)
		r.setDigest(false)
		res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeDigest, Reason: "progress", Message: "A merged the schema"})
		if res.DigestItemID != "" || len(r.pendingDigestTexts()) != 0 {
			t.Fatalf("digest while off = %+v, pending %v", res, r.pendingDigestTexts())
		}
	})
	t.Run("a tell downgraded by a pause is dropped", func(t *testing.T) {
		r := newOutcomeRig(t)
		r.setDigest(false)
		r.setPaused(true)
		res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "x", Message: "done"})
		if res.DowngradedBy != string(domain.WakeDowngradePaused) || len(r.notes) != 0 || len(r.pendingDigestTexts()) != 0 {
			t.Fatalf("paused tell while off = %+v, notes %+v, pending %v", res, r.notes, r.pendingDigestTexts())
		}
	})
	t.Run("lines kept while on are dropped, not shown, once it is off", func(t *testing.T) {
		r := newOutcomeRig(t)
		r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeDigest, Reason: "x", Message: "docs merged"})
		r.setDigest(false)
		if err := r.o.DeliverDigest(r.ctx, "proj", "user message"); err != nil {
			t.Fatal(err)
		}
		if len(r.digests()) != 0 || len(r.pendingDigestTexts()) != 0 {
			t.Fatalf("off delivery: chat %+v, pending %v", r.shown, r.pendingDigestTexts())
		}
		// Turning it back on shows no backlog.
		r.setDigest(true)
		if err := r.o.DeliverDigest(r.ctx, "proj", "user message"); err != nil {
			t.Fatal(err)
		}
		if len(r.digests()) != 0 {
			t.Fatalf("backlog after turning on = %+v", r.shown)
		}
	})
}

func TestDigestOffWakeResultSaysUndelivered(t *testing.T) {
	r := newOutcomeRig(t)
	r.setDigest(false)
	r.setPaused(true)
	if res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "x", Message: "PR #42 is ready to merge, shall I?"}); !res.Undelivered {
		t.Fatalf("paused tell with the digest off = %+v, want undelivered", res)
	}
	r.setPaused(false)
	if res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "x", Message: "Release is ready."}); res.Undelivered || res.NotificationID == "" {
		t.Fatalf("sent tell = %+v", res)
	}
	r.setDigest(true)
	r.setPaused(true)
	if res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "x", Message: "done"}); res.Undelivered || res.DigestItemID == "" {
		t.Fatalf("paused tell with the digest on = %+v", res)
	}
}

func TestDigestOffHeldTellSurvivesARestart(t *testing.T) {
	r := newOutcomeRig(t)
	r.setDigest(false)
	r.userWrites()
	if res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "x", Message: "B needs you."}); !res.Held {
		t.Fatalf("tell while the user writes = %+v", res)
	}
	// A restart forgets what the daemon held in memory; its stand-in row is all that is left.
	r.o.mu.Lock()
	r.o.held = nil
	r.o.mu.Unlock()
	r.tick(r.h)
	if len(r.notes) != 0 {
		t.Fatal("sent inside the quiet window")
	}
	r.now = r.now.Add(domain.TellQuietWindow + time.Second)
	r.tick(r.h)
	r.tick(r.h)
	if len(r.notes) != 1 || r.notes[0].Title != "B needs you." || len(r.pendingDigestTexts()) != 0 {
		t.Fatalf("after restart: notes %+v, pending %v", r.notes, r.pendingDigestTexts())
	}
}

func TestDigestOffHeldTellReleasedNormallyIsSentOnce(t *testing.T) {
	r := newOutcomeRig(t)
	r.setDigest(false)
	r.userWrites()
	r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "x", Message: "B needs you."})
	r.now = r.now.Add(domain.TellQuietWindow + time.Second)
	r.tick(r.h)
	r.tick(r.h)
	if len(r.notes) != 1 || len(r.pendingDigestTexts()) != 0 {
		t.Fatalf("released: notes %+v, pending %v", r.notes, r.pendingDigestTexts())
	}
}

func TestDigestOffHeldTellPausedIsDroppedNotSentLater(t *testing.T) {
	r := newOutcomeRig(t)
	r.setDigest(false)
	r.userWrites()
	r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "x", Message: "B needs you."})
	r.setPaused(true)
	r.now = r.now.Add(domain.TellQuietWindow + time.Second)
	r.tick(r.h)
	r.setPaused(false)
	r.now = r.now.Add(time.Minute)
	r.tick(r.h)
	if len(r.notes) != 0 || len(r.pendingDigestTexts()) != 0 {
		t.Fatalf("paused release: notes %+v, pending %v", r.notes, r.pendingDigestTexts())
	}
}

func TestHeldRoutineTellKeepsItsResultAcrossARestart(t *testing.T) {
	r := newOutcomeRig(t)
	r.setDigest(false)
	r.addWorkerRoutine("rt_brief", "Morning brief")
	workers := &fakeRoutineWorkers{f: r.flow}
	r.h.SetRoutineWorkers(workers)
	r.at(r.h, 14, 9, 0)
	r.reportAs(workers.started[0], domain.ReportDone, "PR #9107 for #3687 is failing CI.")
	r.runDue()
	r.userWrites()
	if res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "asked for every run", Message: "Brief is in."}); !res.Held {
		t.Fatalf("tell while the user writes = %+v", res)
	}
	r.o.mu.Lock()
	r.o.held = nil
	r.o.mu.Unlock()
	r.now = r.now.Add(domain.TellQuietWindow + time.Second)
	r.tick(r.h)
	r.tick(r.h)
	if len(r.notes) != 1 || r.notes[0].Title != "Brief is in." || r.notes[0].Body != "PR #9107 for #3687 is failing CI." {
		t.Fatalf("after restart: notes %+v, want the headline with the routine's result under it once", r.notes)
	}
}

func TestHeldRoutineTellIsNotSwallowedByTheDigest(t *testing.T) {
	for _, restart := range []bool{false, true} {
		r := newOutcomeRig(t)
		r.addWorkerRoutine("rt_brief", "Morning brief")
		workers := &fakeRoutineWorkers{f: r.flow}
		r.h.SetRoutineWorkers(workers)
		r.at(r.h, 14, 9, 0)
		r.reportAs(workers.started[0], domain.ReportDone, "PR #9107 for #3687 is failing CI.")
		r.runDue()
		r.userWrites()
		if res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "asked for every run", Message: "Brief is in."}); !res.Held {
			t.Fatalf("tell while the user writes = %+v", res)
		}
		if err := r.o.DeliverDigest(r.ctx, "proj", "user message"); err != nil {
			t.Fatal(err)
		}
		if restart {
			r.o.mu.Lock()
			r.o.held = nil
			r.o.mu.Unlock()
		}
		r.now = r.now.Add(domain.TellQuietWindow + time.Second)
		r.tick(r.h)
		r.tick(r.h)
		if len(r.notes) != 1 || r.notes[0].Title != "Brief is in." || r.notes[0].Body != "PR #9107 for #3687 is failing CI." {
			t.Fatalf("restart %v: notes %+v, want the headline with the routine's result under it once", restart, r.notes)
		}
		for _, d := range r.digests() {
			if strings.Contains(strings.Join(d.Items, "\n"), "Brief is in.") {
				t.Fatalf("restart %v: the held tell also went into the digest: %+v", restart, d)
			}
		}
	}
}

func TestHeldTellTurnsIntoOneDigestLineOnRetry(t *testing.T) {
	r := newOutcomeRig(t)
	for range 2 {
		if err := r.o.toDigestLine(r.ctx, "proj", "wk_1", "Brief is in.", heldDigestPrefix+"abc", r.now); err != nil {
			t.Fatal(err)
		}
	}
	if got := r.pendingDigestTexts(); len(got) != 1 || got[0] != "Brief is in." {
		t.Fatalf("pending digest = %v, want one line", got)
	}
}

func TestOrphanedHeldTellWaitsWhileTheUserWrites(t *testing.T) {
	r := newOutcomeRig(t)
	r.setDigest(false)
	r.userWrites()
	r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "x", Message: "B needs you."})
	r.o.mu.Lock()
	r.o.held = nil
	r.o.mu.Unlock()
	r.now = r.now.Add(domain.TellQuietWindow + time.Second)
	r.userWrites()
	r.tick(r.h)
	if len(r.notes) != 0 {
		t.Fatalf("sent while the user writes: %+v", r.notes)
	}
	r.now = r.now.Add(domain.TellQuietWindow + time.Second)
	r.tick(r.h)
	if len(r.notes) != 1 {
		t.Fatalf("after the user stopped: notes %+v, want the tell", r.notes)
	}
}

func TestOrphanedRoutineTellsKeepThePingCap(t *testing.T) {
	r := newOutcomeRig(t)
	r.editConfig(func(c *domain.ProjectConfig) { c.Tell.MaxPerHour = 1 })
	for _, key := range []string{"one", "two"} {
		if _, err := r.o.createDigestItem(r.ctx, heldDigestPrefix+key, "proj", "wk_"+key, "Brief "+key+".", "Result "+key+"."); err != nil {
			t.Fatal(err)
		}
	}
	r.now = r.now.Add(domain.TellQuietWindow + time.Second)
	r.tick(r.h)
	if len(r.notes) != 1 || r.notes[0].Body != "Result one." {
		t.Fatalf("notes = %+v, want one tell with its result under the cap", r.notes)
	}
	if got := r.pendingDigestTexts(); len(got) != 1 || got[0] != "Brief two." {
		t.Fatalf("pending digest = %v, want the second as a line", got)
	}
}

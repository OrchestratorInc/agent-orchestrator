package chat_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func staleNudgeHarness(t *testing.T, tasks ...ports.ChatBackgroundTask) (*harness, *outputConversation) {
	t.Helper()
	conv := &outputConversation{
		backgroundConversation: &backgroundConversation{fakeConversation: newFakeConversation(), tasks: tasks},
		output:                 ports.ChatBackgroundTaskOutput{Text: "tick"},
	}
	return newHarnessWithConversation(t, conv), conv
}

func sentNudges(conv *outputConversation) []ports.ChatUserMessage {
	conv.mu.Lock()
	defer conv.mu.Unlock()
	return append([]ports.ChatUserMessage(nil), conv.sent...)
}

// sweepAcross runs the sweep every minute for the span, as the daemon does.
func sweepAcross(h *harness, span time.Duration) {
	for elapsed := time.Duration(0); elapsed <= span; elapsed += time.Minute {
		h.svc.NudgeStaleBackgroundTasks(context.Background())
		h.advance(time.Minute)
	}
}

func TestStaleBackgroundTaskIsNudgedOnceAfterThirtyQuietMinutes(t *testing.T) {
	h, conv := staleNudgeHarness(t, ports.ChatBackgroundTask{ID: "shell-1", RunID: "r1", Kind: "shell", Description: "watch build", State: "running"})
	sweepAcross(h, 29*time.Minute)
	if got := sentNudges(conv); len(got) != 0 {
		t.Fatalf("nudged before 30 quiet minutes: %+v", got)
	}
	sweepAcross(h, 40*time.Minute)
	got := sentNudges(conv)
	if len(got) != 1 {
		t.Fatalf("nudges=%d, want exactly one: %+v", len(got), got)
	}
	if got[0].Origin != domain.MessageOriginAutomation || !strings.Contains(got[0].Text, "shell-1") || !strings.Contains(got[0].Text, "watch build") {
		t.Fatalf("message=%+v", got[0])
	}
	if len(conv.read) == 0 {
		t.Fatal("never read the job's output to judge quiet")
	}
}

func TestStaleBackgroundTaskOutputActivityResetsTheClock(t *testing.T) {
	h, conv := staleNudgeHarness(t, ports.ChatBackgroundTask{ID: "shell-1", State: "running"})
	sweepAcross(h, 25*time.Minute)
	conv.output = ports.ChatBackgroundTaskOutput{Text: "new output"}
	h.advance(time.Second) // past the readings cache
	sweepAcross(h, 25*time.Minute)
	if got := sentNudges(conv); len(got) != 0 {
		t.Fatalf("a job that printed 25 minutes ago was nudged: %+v", got)
	}
}

func TestStaleBackgroundTaskNudgeSurvivesARestartWithoutRepeating(t *testing.T) {
	h, conv := staleNudgeHarness(t, ports.ChatBackgroundTask{ID: "shell-1", RunID: "r1", State: "running"})
	sweepAcross(h, 35*time.Minute)
	if len(sentNudges(conv)) != 1 {
		t.Fatalf("setup: nudges=%d", len(sentNudges(conv)))
	}
	// A restart forgets the in-memory quiet clock; the durable claim remains.
	claimed, err := h.st.ClaimBackgroundTaskNudge(context.Background(), testSession, "shell-1", "r1", time.Now())
	if err != nil || claimed {
		t.Fatalf("claim after nudge: claimed=%v err=%v", claimed, err)
	}
	// A new run under the same ID is a different job.
	claimed, err = h.st.ClaimBackgroundTaskNudge(context.Background(), testSession, "shell-1", "r2", time.Now())
	if err != nil || !claimed {
		t.Fatalf("claim for a new run: claimed=%v err=%v", claimed, err)
	}
}

func TestStaleBackgroundTaskNeverNudgedWhenNotProviderReportedRunningOrReachable(t *testing.T) {
	t.Run("partial reading", func(t *testing.T) {
		h, conv := staleNudgeHarness(t, ports.ChatBackgroundTask{ID: "inferred", State: "running"})
		conv.err = ports.ErrBackgroundTasksPartial
		sweepAcross(h, 40*time.Minute)
		if got := sentNudges(conv); len(got) != 0 {
			t.Fatalf("nudged an inferred job: %+v", got)
		}
	})
	t.Run("paused and finished jobs", func(t *testing.T) {
		now := time.Now()
		h, conv := staleNudgeHarness(t,
			ports.ChatBackgroundTask{ID: "paused", State: "paused"},
			ports.ChatBackgroundTask{ID: "done", State: "completed", EndedAt: &now})
		sweepAcross(h, 40*time.Minute)
		if got := sentNudges(conv); len(got) != 0 {
			t.Fatalf("nudged: %+v", got)
		}
	})
}

func TestStaleBackgroundTaskDoesNotWakeHibernatedOrDisturbBlockedSessions(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*domain.SessionRecord)
	}{
		{"hibernated", nil},
		{"blocked", func(r *domain.SessionRecord) { r.Activity.State = domain.ActivityBlocked }},
		{"terminated", func(r *domain.SessionRecord) { r.IsTerminated = true }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, conv := staleNudgeHarness(t, ports.ChatBackgroundTask{ID: "shell-1", State: "running"})
			rec, found, err := h.st.GetSession(context.Background(), testSession)
			if err != nil || !found {
				t.Fatalf("read session: %v %v", found, err)
			}
			if tc.mutate == nil {
				at := time.Now()
				if ok, err := h.st.SetSessionHibernated(context.Background(), testSession, rec.Revision, &at); err != nil || !ok {
					t.Fatalf("hibernate: ok=%v err=%v", ok, err)
				}
			} else {
				tc.mutate(&rec)
				if err := h.st.UpdateSession(context.Background(), rec); err != nil {
					t.Fatal(err)
				}
			}
			sweepAcross(h, 40*time.Minute)
			if got := sentNudges(conv); len(got) != 0 {
				t.Fatalf("nudged a %s session: %+v", tc.name, got)
			}
		})
	}
}

func TestStaleBackgroundTaskFailedDeliveryIsNotRetried(t *testing.T) {
	h, conv := staleNudgeHarness(t, ports.ChatBackgroundTask{ID: "shell-1", RunID: "r1", State: "running"})
	conv.mu.Lock()
	conv.sendErr = context.DeadlineExceeded
	conv.mu.Unlock()
	sweepAcross(h, 35*time.Minute)
	conv.mu.Lock()
	conv.sendErr = nil
	calls := conv.sendCalls
	conv.mu.Unlock()
	sweepAcross(h, 5*time.Minute)
	conv.mu.Lock()
	defer conv.mu.Unlock()
	if calls != 1 || conv.sendCalls != 1 || len(conv.sent) != 0 {
		t.Fatalf("send attempts before=%d after=%d delivered=%d; want a single attempt", calls, conv.sendCalls, len(conv.sent))
	}
}

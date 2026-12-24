package chat_test

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

func TestUsageLimitPromptIsScheduledToResumeAsItFails(t *testing.T) {
	h := newHarness(t)
	source := failUsageLimitedTurn(t, h, timedUsageLimit)
	if source.UsageLimit == nil || !source.UsageLimit.AutoResume || source.UsageLimit.ResetsAt == nil {
		t.Fatalf("limited prompt = %+v, want scheduled at its reset", source.UsageLimit)
	}
	latest, err := h.st.ListFailedLatestTurns(context.Background(), []domain.SessionID{testSession})
	if err != nil || !latest[testSession].UsageLimitResumesAt.Equal(*source.UsageLimit.ResetsAt) {
		t.Fatalf("card's latest turn = %+v, %v, want its resume at %s", latest, err, source.UsageLimit.ResetsAt)
	}
	other := failUsageLimitedTurn(t, h, "Usage limit reached. Resets tomorrow.")
	if other.UsageLimit == nil || other.UsageLimit.AutoResume {
		t.Fatalf("prompt without a known reset = %+v, want unscheduled", other.UsageLimit)
	}
}

// The resume survives a daemon restart and starts an agent that exited meanwhile.
func TestUsageLimitResumeAfterRestartStartsTheExitedAgent(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, h, timedUsageLimit)
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	project, _, err := h.st.GetProject(ctx, string(testProject))
	if err != nil {
		t.Fatal(err)
	}
	reopened, err := sqlite.OpenPreMigrated(project.Path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = reopened.Close() })
	provider := newFakeConversation()
	provider.turnSeq = 1
	restarted := chatsvc.New(chatsvc.Options{
		Store: reopened, Reader: fullSnapshotReader(reopened), Sessions: reopened,
		Drivers: fakeRegistry{driver: fakeDriver{conv: provider}}, NewID: uuid.NewString, Now: h.now,
	})
	t.Cleanup(func() { _ = restarted.Stop(ctx, testSession) })
	starts := 0
	restarted.SetAutoResumeAgentCallback(func(ctx context.Context, id domain.SessionID) error {
		starts++
		_, err := restarted.Start(ctx, chatsvc.StartConfig{SessionID: id, ProjectID: testProject,
			Harness: domain.HarnessCodex, WorkspacePath: t.TempDir(), ProviderConversationID: "thread-1"})
		return err
	})
	if err := restarted.ResumeUsageLimitedTurns(ctx); err != nil {
		t.Fatal(err)
	}
	if starts != 0 || len(provider.sentMessages()) != 0 {
		t.Fatal("resumed before the reset")
	}
	h.advance(time.Minute)
	if err := restarted.ResumeUsageLimitedTurns(ctx); err != nil {
		t.Fatal(err)
	}
	if starts != 1 || len(provider.sentMessages()) != 1 || provider.sentMessages()[0].Text != "finish this task" {
		t.Fatalf("starts = %d, sends = %+v", starts, provider.sentMessages())
	}
	after, err := reopened.TurnByID(ctx, source.ID)
	if err != nil || after.UsageLimit.AutoResume || after.UsageLimit.ResumeError != "" {
		t.Fatalf("source = %+v, %v", after.UsageLimit, err)
	}
}

func TestUsageLimitRefusedAgainIsRescheduledThenLeftForAPerson(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	turn := failUsageLimitedTurnAt(t, h, unknownResetLimit, h.now().Add(time.Minute))
	for resume := 1; resume <= 3; resume++ {
		if !turn.UsageLimit.AutoResume {
			t.Fatalf("refusal %d was not rescheduled: %+v", resume, turn.UsageLimit)
		}
		h.advance(2 * time.Minute)
		if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil {
			t.Fatal(err)
		}
		retryID, found, err := h.st.RetryTurnIDForSource(ctx, turn.ConversationID, turn.ID)
		if err != nil || !found {
			t.Fatalf("resume %d: retry = %v, %v", resume, found, err)
		}
		retry, err := h.st.TurnByID(ctx, retryID)
		if err != nil {
			t.Fatal(err)
		}
		h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: retry.ProviderTurnID,
			TurnState: domain.TurnStateFailed, Err: errors.New(unknownResetLimit), UsageLimitResetsAt: h.now().Add(time.Minute)})
		turn = settledFailedTurn(t, h, retryID)
	}
	if turn.UsageLimit == nil || turn.UsageLimit.AutoResume {
		t.Fatalf("fourth refusal = %+v, want it left for a person", turn.UsageLimit)
	}
	if got := len(h.conv.sentMessages()); got != 4 {
		t.Fatalf("sends = %d, want the prompt and three resumes", got)
	}
	// Armed anyway, as a crash between the failure and its check leaves it, the
	// resume still stops at the cap when it comes due.
	if err := h.st.SetTurnAutoResume(ctx, turn.ConversationID, turn.ID, nil, true, ""); err != nil {
		t.Fatal(err)
	}
	h.advance(2 * time.Minute)
	if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil {
		t.Fatal(err)
	}
	after, err := h.st.TurnByID(ctx, turn.ID)
	if err != nil || after.UsageLimit.AutoResume || !strings.Contains(after.UsageLimit.ResumeError, "resumes in a row") {
		t.Fatalf("over-cap source = %+v, %v, want it stopped with a note", after.UsageLimit, err)
	}
	if got := len(h.conv.sentMessages()); got != 4 {
		t.Fatalf("sends = %d, want no fourth resume", got)
	}
}

func TestUsageLimitResumeSkipsTerminatedAndStoppedSessions(t *testing.T) {
	for _, tc := range []struct {
		name string
		stop func(*testing.T, *harness)
	}{
		{"terminated", func(t *testing.T, h *harness) {
			record, _, err := h.st.GetSession(context.Background(), testSession)
			if err != nil {
				t.Fatal(err)
			}
			record.IsTerminated = true
			if err := h.st.UpdateSession(context.Background(), record); err != nil {
				t.Fatal(err)
			}
		}},
		{"stopped by a person", func(t *testing.T, h *harness) {
			if err := h.st.DisarmSessionAutoResume(context.Background(), testSession); err != nil {
				t.Fatal(err)
			}
		}},
		{"moving to AO Cloud", func(t *testing.T, h *harness) {
			if set, err := h.st.SetSessionMoveStarted(context.Background(), testSession, "move-1", h.now()); err != nil || !set {
				t.Fatalf("start a move = %v, %v", set, err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			ctx := context.Background()
			failUsageLimitedTurn(t, h, timedUsageLimit)
			tc.stop(t, h)
			starts := 0
			h.svc.SetAutoResumeAgentCallback(func(context.Context, domain.SessionID) error {
				starts++
				return nil
			})
			h.advance(time.Minute)
			if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil {
				t.Fatal(err)
			}
			if starts != 0 || len(h.conv.sentMessages()) != 1 {
				t.Fatalf("starts = %d, sends = %d: resumed a session it must leave alone", starts, len(h.conv.sentMessages()))
			}
		})
	}
}

// Prompts limited before they were scheduled as they failed are scheduled once.
func TestUsageLimitArmsPromptsLimitedEarlier(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, h, timedUsageLimit)
	if err := h.st.DisarmSessionAutoResume(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	if latest, err := h.st.ListFailedLatestTurns(ctx, []domain.SessionID{testSession}); err != nil || !latest[testSession].UsageLimitResumesAt.IsZero() {
		t.Fatalf("card's latest turn after a stop = %+v, %v, want no resume", latest, err)
	}
	if err := h.svc.ArmUsageLimitedTurns(ctx); err != nil {
		t.Fatal(err)
	}
	after, err := h.st.TurnByID(ctx, source.ID)
	if err != nil || !after.UsageLimit.AutoResume {
		t.Fatalf("earlier limited prompt = %+v, %v", after.UsageLimit, err)
	}
}

// Resuming the refused request on another agent is a person taking it over.
func TestUsageLimitResumeOnAnotherAgentTakesBackTheScheduledResume(t *testing.T) {
	h, _, _ := newEditHarness(t, false, ports.ChatCapabilityImages)
	ctx := context.Background()
	limited := failUsageLimitedTurn(t, h, timedUsageLimit)
	if !limited.UsageLimit.AutoResume {
		t.Fatalf("limited prompt = %+v, want scheduled", limited.UsageLimit)
	}
	request := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, ResumeTurnID: limited.ID, IdempotencyKey: "switch"}
	message := ports.ChatUserMessage{Text: "Carry on.", Origin: domain.MessageOriginHuman, ClientMessageID: "resume"}
	if _, switched, err := switchAndSend(ctx, h, testSession, request, message); err != nil || !switched {
		t.Fatalf("resume on another agent = switched %v, %v", switched, err)
	}
	if after, err := h.st.TurnByID(ctx, limited.ID); err != nil || after.UsageLimit.AutoResume || after.UsageLimit.ResumeError != "" {
		t.Fatalf("source = %+v, %v, want its scheduled resume off without an error", after.UsageLimit, err)
	}
}

// A resume the limit still refuses is tried again later, and after a few tries
// is left for a person with a note saying why.
func TestUsageLimitStillLimitedResumeIsPostponedThenLeft(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, h, timedUsageLimit)
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	starts := 0
	h.svc.SetAutoResumeAgentCallback(func(context.Context, domain.SessionID) error {
		starts++
		return ports.ErrChatUsageLimited
	})
	for try := 1; try <= 3; try++ {
		h.advance(31 * time.Minute)
		_ = h.svc.ResumeUsageLimitedTurns(ctx)
		after, err := h.st.TurnByID(ctx, source.ID)
		if err != nil {
			t.Fatal(err)
		}
		if try < 3 && (!after.UsageLimit.AutoResume || !after.UsageLimit.ResetsAt.After(h.now())) {
			t.Fatalf("try %d: source = %+v, want it postponed past now", try, after.UsageLimit)
		}
		if try == 3 && (after.UsageLimit.AutoResume || !strings.Contains(after.UsageLimit.ResumeError, "still at its usage limit")) {
			t.Fatalf("source after the last try = %+v, want it left for a person", after.UsageLimit)
		}
	}
	if starts != 3 {
		t.Fatalf("agent starts = %d, want 3", starts)
	}
}

// An agent that cannot start yet (another resume holds it, its harness is
// being installed) keeps its scheduled resume and is started on a later try.
func TestUsageLimitDeferredStartKeepsTheScheduledResume(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, h, timedUsageLimit)
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	starts := 0
	h.svc.SetAutoResumeAgentCallback(func(context.Context, domain.SessionID) error {
		starts++
		return errors.Join(chatsvc.ErrAgentStartDeferred, errors.New("session: harness install active"))
	})
	for range 2 {
		h.advance(time.Minute)
		_ = h.svc.ResumeUsageLimitedTurns(ctx)
		after, err := h.st.TurnByID(ctx, source.ID)
		if err != nil || !after.UsageLimit.AutoResume || after.UsageLimit.ResumeError != "" {
			t.Fatalf("source = %+v, %v, want its resume still scheduled", after.UsageLimit, err)
		}
	}
	if starts != 2 {
		t.Fatalf("start attempts = %d, want one per try", starts)
	}
}

// A switch that fails before it takes over the refused request leaves the
// request's scheduled resume in place.
func TestUsageLimitFailedSwitchKeepsTheScheduledResume(t *testing.T) {
	h, _, _ := newEditHarness(t, false, ports.ChatCapabilityImages)
	ctx := context.Background()
	limited := failUsageLimitedTurn(t, h, timedUsageLimit)
	request := domain.ProviderSwitchRequest{TargetHarness: domain.AgentHarness("not-an-agent"), ResumeTurnID: limited.ID, IdempotencyKey: "switch"}
	message := ports.ChatUserMessage{Text: "Carry on.", Origin: domain.MessageOriginHuman, ClientMessageID: "resume"}
	if _, switched, err := switchAndSend(ctx, h, testSession, request, message); err == nil || switched {
		t.Fatalf("switch to an unknown agent = switched %v, %v; want a refusal", switched, err)
	}
	if after, err := h.st.TurnByID(ctx, limited.ID); err != nil || !after.UsageLimit.AutoResume {
		t.Fatalf("source = %+v, %v, want its resume still scheduled", after.UsageLimit, err)
	}
}

// The one-time pass reports a failed read instead of reading it as a prompt
// that cannot resume.
func TestUsageLimitArmingPassReportsAFailedRead(t *testing.T) {
	h, wrapped := newUsageLimitReadHarness(t)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, h, timedUsageLimit)
	if err := h.st.DisarmSessionAutoResume(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	wrapped.failPrompt.Store(true)
	if err := h.svc.ArmUsageLimitedTurns(ctx); !errors.Is(err, errUsageLimitTemporaryRead) {
		t.Fatalf("pass = %v, want the failed read", err)
	}
	if after, err := h.st.TurnByID(ctx, source.ID); err != nil || after.UsageLimit.AutoResume {
		t.Fatalf("source = %+v, %v, want it unscheduled", after.UsageLimit, err)
	}
}

// A person's Stop that lands while the resume checks the prompt keeps the
// exited agent down.
func TestUsageLimitStopDuringTheResumeKeepsTheAgentDown(t *testing.T) {
	h, wrapped := newUsageLimitReadHarness(t)
	ctx := context.Background()
	failUsageLimitedTurn(t, h, timedUsageLimit)
	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatal(err)
	}
	starts := 0
	h.svc.SetAutoResumeAgentCallback(func(context.Context, domain.SessionID) error {
		starts++
		return nil
	})
	wrapped.afterLatest = func() {
		if err := h.st.DisarmSessionAutoResume(ctx, testSession); err != nil {
			t.Error(err)
		}
	}
	h.advance(time.Minute)
	if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil {
		t.Fatal(err)
	}
	if starts != 0 {
		t.Fatalf("agent starts = %d, want none after a person's Stop", starts)
	}
}

// Importing a provider's history replays a long-past limit: it schedules nothing.
func TestUsageLimitImportedHistoryIsNotScheduled(t *testing.T) {
	st := openStore(t)
	now := time.Date(2026, 8, 5, 10, 0, 0, 0, time.UTC)
	conv := &nativeHistoryConversation{fakeConversation: newFakeConversation(), events: []ports.ChatEvent{
		{Kind: ports.ChatEventTurnStarted, ProviderEventID: "history-start", ProviderTurnID: "native-turn-1"},
		{Kind: ports.ChatEventUserMessageCompleted, ProviderEventID: "history-user", ProviderTurnID: "native-turn-1",
			ProviderItemID: "history-item-1", Text: "finish this task"},
		{Kind: ports.ChatEventTurnCompleted, ProviderEventID: "history-complete", ProviderTurnID: "native-turn-1",
			TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit), UsageLimitResetsAt: now.Add(time.Hour)},
	}}
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st, Reader: fullSnapshotReader(st),
		Drivers: fakeRegistry{driver: fakeDriver{conv: conv}}, NewID: uuid.NewString, Now: func() time.Time { return now },
	})
	t.Cleanup(func() { _ = svc.Stop(context.Background(), testSession) })
	ctrl, err := svc.Start(context.Background(), chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
		WorkspacePath: t.TempDir(), ProviderConversationID: "thread-1", HistoryMode: ports.ChatHistoryRequired,
	})
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := st.LoadConversationSnapshot(context.Background(), ctrl.ConversationID())
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Turns) != 1 || snapshot.Turns[0].UsageLimit == nil || snapshot.Turns[0].UsageLimit.AutoResume {
		t.Fatalf("imported turns = %+v, want one limited turn, unscheduled", snapshot.Turns)
	}
}

// A message queued behind the limited prompt waits for its resume, so the card
// still reads the scheduled resume.
func TestUsageLimitResumeTimeSurvivesAQueuedMessage(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	running, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "finish this task", ClientMessageID: uuid.NewString(), Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatal(err)
	}
	queued, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "and then this", ClientMessageID: uuid.NewString(), Origin: domain.MessageOriginHuman,
	})
	if err != nil || queued.State != domain.TurnStateQueued {
		t.Fatalf("message behind the running turn = %+v, %v, want queued", queued, err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: running.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit)})
	source := settledFailedTurn(t, h, running.ID)
	if !source.UsageLimit.AutoResume {
		t.Fatalf("limited prompt = %+v, want scheduled", source.UsageLimit)
	}
	facts, err := h.st.ListFailedLatestTurns(ctx, []domain.SessionID{testSession})
	if err != nil {
		t.Fatal(err)
	}
	if got := facts[testSession]; got.Failed || !got.UsageLimitResumesAt.Equal(*source.UsageLimit.ResetsAt) {
		t.Fatalf("card facts = %+v, want the scheduled resume behind the queued message", got)
	}
}

// A resume that comes due while a switch holds the session waits for it, so the
// two never send the same request; it goes ahead once the switch is done.
func TestUsageLimitResumeWaitsForASwitchInProgress(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	failUsageLimitedTurn(t, h, timedUsageLimit)
	release, err := h.svc.HoldProviderSwitch(testSession)
	if err != nil {
		t.Fatalf("hold the provider switch: %v", err)
	}
	h.advance(time.Minute)
	_ = h.svc.ResumeUsageLimitedTurns(ctx)
	if got := len(h.conv.sentMessages()); got != 1 {
		t.Fatalf("sends during the switch = %d, want the resume to wait", got)
	}
	release()
	h.advance(time.Minute)
	if err := h.svc.ResumeUsageLimitedTurns(ctx); err != nil {
		t.Fatal(err)
	}
	if got := len(h.conv.sentMessages()); got != 2 {
		t.Fatalf("sends after the switch = %d, want the resume", got)
	}
}

// An undone prompt's schedule does not reach the card.
func TestUsageLimitUndonePromptShowsNoResume(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	source := failUsageLimitedTurn(t, h, timedUsageLimit)
	if _, err := h.st.RollbackTurns(ctx, source.ConversationID, source.ID, h.now()); err != nil {
		t.Fatal(err)
	}
	facts, err := h.st.ListFailedLatestTurns(ctx, []domain.SessionID{testSession})
	if err != nil || !facts[testSession].UsageLimitResumesAt.IsZero() {
		t.Fatalf("card facts = %+v, %v, want no resume for an undone prompt", facts, err)
	}
}

// immybot-462: Codex refused a remote compaction with its reset only in the
// text, in this machine's time, and no usable reset of its own. A provider
// reset already past at the refusal is no deadline either.
func TestUsageLimitCodexTextResetSchedulesTheResume(t *testing.T) {
	const refusal = "Usage limit exceeded\n\nError running remote compact task: You\u2019ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 10th, 2026 6:06 AM."
	want := time.Date(2026, 12, 10, 6, 6, 0, 0, time.Local).UTC()
	for _, tc := range []struct {
		name     string
		provider func(*harness) time.Time
	}{
		{"no provider reset", func(*harness) time.Time { return time.Time{} }},
		{"a provider reset already past", func(h *harness) time.Time { return h.now().Add(-time.Hour) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarnessForHarness(t, domain.HarnessCodex)
			source := failUsageLimitedTurnAt(t, h, refusal, tc.provider(h))
			if source.UsageLimit == nil || !source.UsageLimit.AutoResume || source.UsageLimit.ResetsAt == nil || !source.UsageLimit.ResetsAt.Equal(want) {
				t.Fatalf("limited prompt = %+v, want it scheduled at %s", source.UsageLimit, want)
			}
		})
	}
}

// The second one-time pass arms only prompts whose reset Codex's text gives.
func TestUsageLimitCodexTextPassArmsOnlyCodexTextPrompts(t *testing.T) {
	for _, tc := range []struct {
		name, refusal string
		want          bool
	}{
		{"codex text", "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 10th, 2026 6:06 AM.", true},
		{"claude text", timedUsageLimit, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			ctx := context.Background()
			source := failUsageLimitedTurn(t, h, tc.refusal)
			if err := h.st.DisarmSessionAutoResume(ctx, testSession); err != nil {
				t.Fatal(err)
			}
			if err := h.svc.ArmCodexTextLimitedTurns(ctx); err != nil {
				t.Fatal(err)
			}
			if after, err := h.st.TurnByID(ctx, source.ID); err != nil || after.UsageLimit.AutoResume != tc.want {
				t.Fatalf("source = %+v, %v, want armed %v", after.UsageLimit, err, tc.want)
			}
		})
	}
}

// failingTurnReadStore fails its next provider-turn read.
type failingTurnReadStore struct {
	*sqlite.Store
	fail atomic.Bool
}

func (s *failingTurnReadStore) TurnByProviderID(ctx context.Context, conversationID, providerTurnID string) (domain.ConversationTurn, error) {
	if s.fail.Swap(false) {
		return domain.ConversationTurn{}, errors.New("database is locked")
	}
	return s.Store.TurnByProviderID(ctx, conversationID, providerTurnID)
}

// A refusal whose turn could not be read is not recorded without its schedule:
// the event is projected again, failure and schedule together.
func TestUsageLimitFailureAndScheduleAreRecordedTogether(t *testing.T) {
	wrapped := &failingTurnReadStore{}
	h := newHarnessWithConversationAndStore(t, nil, func(st *sqlite.Store) chatsvc.Store {
		wrapped.Store = st
		return wrapped
	})
	ctx := context.Background()
	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "finish this task", ClientMessageID: uuid.NewString(), Origin: domain.MessageOriginHuman})
	if err != nil {
		t.Fatal(err)
	}
	refusal := ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID,
		TurnState: domain.TurnStateFailed, Err: errors.New(timedUsageLimit)}
	wrapped.fail.Store(true)
	h.conv.emit(refusal)
	if controller, err := h.svc.Controller(testSession); err == nil {
		controller.SettleEvents(ctx)
	}
	if stored, err := h.st.TurnByID(ctx, turn.ID); err != nil || stored.State == domain.TurnStateFailed {
		t.Fatalf("turn after a failed read = %s, %v, want the failure not recorded yet", stored.State, err)
	}
	h.conv.emit(refusal)
	if failed := settledFailedTurn(t, h, turn.ID); failed.UsageLimit == nil || !failed.UsageLimit.AutoResume {
		t.Fatalf("replayed refusal = %+v, want it failed and scheduled", failed.UsageLimit)
	}
}

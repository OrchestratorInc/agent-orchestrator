package chat_test

import (
	"context"
	"fmt"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

func weeklyRateLimits(percent float64) *ports.ChatRateLimits {
	return &ports.ChatRateLimits{
		PrimaryUsedPercent: percent, SecondaryUsedPercent: -1,
		PrimaryResetsInSeconds: 48 * 3600, PlanLabel: "seven day",
	}
}

func servedRateLimits(t *testing.T, svc *chatsvc.Service, id domain.SessionID) (*domain.ConversationRateLimits, *domain.ConversationRateLimits) {
	t.Helper()
	ctx := context.Background()
	full, err := svc.Snapshot(ctx, id)
	if err != nil {
		t.Fatalf("Snapshot(%s): %v", id, err)
	}
	page, err := svc.SnapshotPage(ctx, id, 0, 0, 50)
	if err != nil {
		t.Fatalf("SnapshotPage(%s): %v", id, err)
	}
	return full.RateLimits, page.RateLimits
}

func awaitServedRateLimits(t *testing.T, svc *chatsvc.Service, id domain.SessionID, what string, pred func(*domain.ConversationRateLimits) bool) {
	t.Helper()
	var full, page *domain.ConversationRateLimits
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if full, page = servedRateLimits(t, svc, id); pred(full) && pred(page) {
			return
		}
	}
	t.Fatalf("%s: served rate limits of %s = %#v / %#v", what, id, full, page)
}

func usedPercent(want float64) func(*domain.ConversationRateLimits) bool {
	return func(l *domain.ConversationRateLimits) bool { return l != nil && l.PrimaryUsedPercent == want }
}

func isNil(l *domain.ConversationRateLimits) bool { return l == nil }

func setSeededHarness(t *testing.T, st interface {
	GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	UpdateSession(context.Context, domain.SessionRecord) error
}) {
	t.Helper()
	record, found, err := st.GetSession(context.Background(), testSession)
	if err != nil || !found {
		t.Fatalf("read seeded session: found=%v, err=%v", found, err)
	}
	record.Harness = domain.HarnessClaudeCode
	if err := st.UpdateSession(context.Background(), record); err != nil {
		t.Fatalf("set seeded harness: %v", err)
	}
}

// A quota reading describes the account its provider process was signed in to.
// A restarted agent (daemon restart, account switch) must not present the
// previous process's reading as current before reporting its own.
func TestRestartedControllerDoesNotServePreviousProcessRateLimits(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	setSeededHarness(t, st)
	first, second := newFakeConversation(), newFakeConversation()
	var sequence atomic.Int64
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st, Reader: fullSnapshotReader(st), PageReader: boundedSnapshotReader(st),
		Drivers: fakeRegistry{driver: &sequenceDriver{conversations: []ports.ChatConversation{first, second}}},
		Log:     slog.New(slog.DiscardHandler),
		NewID:   func() string { return fmt.Sprintf("rate-limit-restart-%d", sequence.Add(1)) },
	})
	t.Cleanup(func() { svc.StopAll(ctx) })
	cfg := chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(),
	}
	if _, err := svc.Start(ctx, cfg); err != nil {
		t.Fatalf("Start: %v", err)
	}
	first.emit(ports.ChatEvent{Kind: ports.ChatEventRateLimits, RateLimits: weeklyRateLimits(85)})
	awaitServedRateLimits(t, svc, testSession, "first process", usedPercent(85))

	if err := svc.Stop(ctx, testSession); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	cfg.ProviderConversationID = "thread-1"
	if _, err := svc.Start(ctx, cfg); err != nil {
		t.Fatalf("restart: %v", err)
	}
	if full, page := servedRateLimits(t, svc, testSession); full != nil || page != nil {
		t.Fatalf("restarted controller serves the previous process's reading: %#v / %#v", full, page)
	}

	second.emit(ports.ChatEvent{Kind: ports.ChatEventRateLimits, RateLimits: weeklyRateLimits(29)})
	awaitServedRateLimits(t, svc, testSession, "second process", usedPercent(29))
}

// A session whose agent is not running serves no quota, even with a reading
// left in its row; a running session keeps serving its own.
func TestSnapshotServesNoRateLimitsWithoutARunningController(t *testing.T) {
	h := newHarnessForHarness(t, domain.HarnessClaudeCode)
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventRateLimits, RateLimits: weeklyRateLimits(85)})
	awaitServedRateLimits(t, h.svc, testSession, "live session", usedPercent(85))

	ctx := context.Background()
	now := h.now()
	stopped, err := h.st.CreateSession(ctx, domain.SessionRecord{ProjectID: testProject,
		Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat, CreatedAt: now, UpdatedAt: now})
	if err != nil {
		t.Fatal(err)
	}
	conversation, err := h.st.CreateConversation(ctx, uuid.NewString(), domain.ConversationScopeSession, testProject, stopped.ID, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := h.st.RecordRateLimits(ctx, conversation.ID, domain.ConversationRateLimits{
		PrimaryUsedPercent: 94, SecondaryUsedPercent: -1, PrimaryResetsInSeconds: 48 * 3600, PlanLabel: "seven day",
	}); err != nil {
		t.Fatal(err)
	}
	if full, page := servedRateLimits(t, h.svc, stopped.ID); full != nil || page != nil {
		t.Fatalf("stopped session serves its stale reading: %#v / %#v", full, page)
	}
	if full, _ := servedRateLimits(t, h.svc, testSession); full == nil || full.PrimaryUsedPercent != 85 {
		t.Fatalf("live session lost its own reading: %#v", full)
	}

	if err := h.svc.Stop(ctx, testSession); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	awaitServedRateLimits(t, h.svc, testSession, "after stop", isNil)
}

// Native history replayed on resume describes the earlier process. A quota
// reading it carries is stored but not served until the live process reports.
func TestReplayedHistoryRateLimitsAreNotServedAsCurrent(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	setSeededHarness(t, st)
	conv := &nativeHistoryConversation{
		fakeConversation: newFakeConversation(),
		events: []ports.ChatEvent{{
			Kind: ports.ChatEventRateLimits, ProviderEventID: "history-rate-limits", RateLimits: weeklyRateLimits(94),
		}},
	}
	conv.providerConversationID = "native-thread"
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st, Reader: fullSnapshotReader(st), PageReader: boundedSnapshotReader(st),
		Drivers: fakeRegistry{driver: fakeDriver{conv: conv}},
		Log:     slog.New(slog.DiscardHandler),
		NewID:   func() string { return uuid.NewString() },
	})
	t.Cleanup(func() { svc.StopAll(ctx) })
	controller, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(), ProviderConversationID: "native-thread", HistoryMode: ports.ChatHistoryRequired,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	rows, err := st.LoadConversationSnapshot(ctx, controller.ConversationID())
	if err != nil {
		t.Fatal(err)
	}
	if rows.Conversation.RateLimits != nil {
		t.Fatalf("replayed reading stored for a later reattachment to adopt: %#v", rows.Conversation.RateLimits)
	}
	if full, page := servedRateLimits(t, svc, testSession); full != nil || page != nil {
		t.Fatalf("replayed reading served as current: %#v / %#v", full, page)
	}
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventRateLimits, RateLimits: weeklyRateLimits(29)})
	awaitServedRateLimits(t, svc, testSession, "live reading", usedPercent(29))
}

// A snapshot that loaded the conversation row before the new process's first
// reading committed must not serve that row's earlier reading afterwards.
func TestSnapshotLoadedBeforeTheFirstReadingDoesNotServeTheRowsEarlierReading(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	setSeededHarness(t, st)
	first, second := newFakeConversation(), newFakeConversation()
	type gate struct{ loaded, resume chan struct{} }
	var pending atomic.Pointer[gate]
	full := fullSnapshotReader(st)
	reader := chatsvc.SnapshotReaderFunc(func(ctx context.Context, id string) (chatsvc.ConversationRows, error) {
		rows, err := full.LoadConversationSnapshot(ctx, id)
		if g := pending.Swap(nil); g != nil {
			close(g.loaded)
			<-g.resume
		}
		return rows, err
	})
	var sequence atomic.Int64
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st, Reader: reader, PageReader: boundedSnapshotReader(st),
		Drivers: fakeRegistry{driver: &sequenceDriver{conversations: []ports.ChatConversation{first, second}}},
		Log:     slog.New(slog.DiscardHandler),
		NewID:   func() string { return fmt.Sprintf("rate-limit-gate-%d", sequence.Add(1)) },
	})
	t.Cleanup(func() { svc.StopAll(ctx) })
	cfg := chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(),
	}
	if _, err := svc.Start(ctx, cfg); err != nil {
		t.Fatalf("Start: %v", err)
	}
	first.emit(ports.ChatEvent{Kind: ports.ChatEventRateLimits, RateLimits: weeklyRateLimits(85)})
	awaitServedRateLimits(t, svc, testSession, "first process", usedPercent(85))
	if err := svc.Stop(ctx, testSession); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	cfg.ProviderConversationID = "thread-1"
	if _, err := svc.Start(ctx, cfg); err != nil {
		t.Fatalf("restart: %v", err)
	}

	g := &gate{loaded: make(chan struct{}), resume: make(chan struct{})}
	pending.Store(g)
	served := make(chan *domain.ConversationRateLimits, 1)
	go func() {
		snapshot, err := svc.Snapshot(ctx, testSession)
		if err != nil {
			t.Errorf("Snapshot: %v", err)
		}
		served <- snapshot.RateLimits
	}()
	<-g.loaded // holds the row with the first process's 85
	second.emit(ports.ChatEvent{Kind: ports.ChatEventRateLimits, RateLimits: weeklyRateLimits(29)})
	awaitServedRateLimits(t, svc, testSession, "second process", usedPercent(29))
	close(g.resume)
	if got := <-served; got == nil || got.PrimaryUsedPercent != 29 {
		t.Fatalf("snapshot served %#v, want the new process's 29", got)
	}
}

func claudeWindows(fiveHour, weekly float64, resetsIn int64) *ports.ChatRateLimits {
	return &ports.ChatRateLimits{
		PrimaryUsedPercent: fiveHour, PrimaryResetsInSeconds: resetsIn,
		SecondaryUsedPercent: weekly, SecondaryResetsInSeconds: 72 * 3600,
		PlanLabel: "five hour",
	}
}

// A reading that reports one window says nothing about the other, so the other
// keeps its last level.
func TestRateLimitReadingThatOmitsAWindowKeepsItsLastLevel(t *testing.T) {
	h := newHarnessForHarness(t, domain.HarnessClaudeCode)
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventRateLimits, RateLimits: claudeWindows(90, -1, 3600)})
	awaitServedRateLimits(t, h.svc, testSession, "five-hour reading", usedPercent(90))

	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventRateLimits, RateLimits: claudeWindows(-1, 29, 0)})
	awaitServedRateLimits(t, h.svc, testSession, "weekly-only reading", func(l *domain.ConversationRateLimits) bool {
		return l != nil && l.PrimaryUsedPercent == 90 && l.SecondaryUsedPercent == 29
	})
}

// A served reading counts down from when it was taken, and a window whose
// reset has passed is no longer reported.
func TestServedRateLimitsCountDownAndExpireAtTheirReset(t *testing.T) {
	h := newHarnessForHarness(t, domain.HarnessClaudeCode)
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventRateLimits, RateLimits: claudeWindows(95, 40, 2*3600)})
	awaitServedRateLimits(t, h.svc, testSession, "fresh reading", usedPercent(95))

	h.advance(30 * time.Minute)
	full, page := servedRateLimits(t, h.svc, testSession)
	for _, got := range []*domain.ConversationRateLimits{full, page} {
		if got == nil || got.PrimaryResetsInSeconds != 90*60 || got.SecondaryResetsInSeconds != 72*3600-30*60 {
			t.Fatalf("after 30m the reading = %#v, want five hour resetting in 90m", got)
		}
	}

	h.advance(2 * time.Hour)
	full, page = servedRateLimits(t, h.svc, testSession)
	for _, got := range []*domain.ConversationRateLimits{full, page} {
		if got == nil || got.PrimaryUsedPercent != -1 || got.SecondaryUsedPercent != 40 {
			t.Fatalf("after the five-hour reset the reading = %#v, want only the weekly 40%%", got)
		}
	}
}

// A new daemon that reattaches to the same running provider process serves
// that process's reading straight away, aged by the time in between.
func TestLiveReconnectServesTheSameProcessesStoredReading(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	setSeededHarness(t, st)
	taken := time.Now().Add(-10 * time.Minute)
	clock := taken
	first := newFakeConversation()
	cfg := chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(),
	}
	before := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st, Reader: fullSnapshotReader(st), PageReader: boundedSnapshotReader(st),
		Drivers: fakeRegistry{driver: fakeDriver{conv: first}}, Log: slog.New(slog.DiscardHandler),
		NewID: func() string { return uuid.NewString() }, Now: func() time.Time { return clock },
	})
	if _, err := before.Start(ctx, cfg); err != nil {
		t.Fatalf("Start: %v", err)
	}
	first.emit(ports.ChatEvent{Kind: ports.ChatEventRateLimits, RateLimits: claudeWindows(95, -1, 3600)})
	awaitServedRateLimits(t, before, testSession, "before the daemon restart", usedPercent(95))
	before.StopAll(ctx)

	reattached := &liveReconnectedConversation{&nativeHistoryConversation{fakeConversation: newFakeConversation()}}
	after := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st, Reader: fullSnapshotReader(st), PageReader: boundedSnapshotReader(st),
		Drivers: fakeRegistry{driver: fakeDriver{conv: reattached}}, Log: slog.New(slog.DiscardHandler),
		NewID: func() string { return uuid.NewString() },
	})
	t.Cleanup(func() { after.StopAll(ctx) })
	cfg.ProviderConversationID = "thread-1"
	if _, err := after.Start(ctx, cfg); err != nil {
		t.Fatalf("reattach: %v", err)
	}
	full, page := servedRateLimits(t, after, testSession)
	for _, got := range []*domain.ConversationRateLimits{full, page} {
		if got == nil || got.PrimaryUsedPercent != 95 || got.PrimaryResetsInSeconds > 50*60 || got.PrimaryResetsInSeconds < 49*60 {
			t.Fatalf("reattached controller serves %#v, want 95%% resetting in about 50m", got)
		}
	}
}

// A reading belongs to the process that took it. When a new process replaces
// it and reports nothing, a daemon that later reattaches to the new process
// must not adopt the old process's reading.
func TestLiveReconnectDoesNotAdoptAReplacedProcessesReading(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	setSeededHarness(t, st)
	first, second := newFakeConversation(), newFakeConversation()
	var sequence atomic.Int64
	before := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st, Reader: fullSnapshotReader(st), PageReader: boundedSnapshotReader(st),
		Drivers: fakeRegistry{driver: &sequenceDriver{conversations: []ports.ChatConversation{first, second}}},
		Log:     slog.New(slog.DiscardHandler),
		NewID:   func() string { return fmt.Sprintf("replaced-process-%d", sequence.Add(1)) },
	})
	cfg := chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(),
	}
	if _, err := before.Start(ctx, cfg); err != nil {
		t.Fatalf("Start: %v", err)
	}
	first.emit(ports.ChatEvent{Kind: ports.ChatEventRateLimits, RateLimits: weeklyRateLimits(85)})
	awaitServedRateLimits(t, before, testSession, "first process", usedPercent(85))
	if err := before.Stop(ctx, testSession); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	cfg.ProviderConversationID = "thread-1"
	if _, err := before.Start(ctx, cfg); err != nil {
		t.Fatalf("restart: %v", err)
	}
	before.StopAll(ctx)

	reattached := &liveReconnectedConversation{&nativeHistoryConversation{fakeConversation: newFakeConversation()}}
	after := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st, Reader: fullSnapshotReader(st), PageReader: boundedSnapshotReader(st),
		Drivers: fakeRegistry{driver: fakeDriver{conv: reattached}}, Log: slog.New(slog.DiscardHandler),
		NewID: func() string { return uuid.NewString() },
	})
	t.Cleanup(func() { after.StopAll(ctx) })
	if _, err := after.Start(ctx, cfg); err != nil {
		t.Fatalf("reattach: %v", err)
	}
	if full, page := servedRateLimits(t, after, testSession); full != nil || page != nil {
		t.Fatalf("reattached controller adopted the replaced process's reading: %#v / %#v", full, page)
	}
}

// An edit puts a new provider process on the conversation. The reading the
// source process stored after it started must not outlive it, or a later
// reattachment to the new process would adopt it.
func TestBranchReplacementClearsTheSourceProcessesStoredReading(t *testing.T) {
	h, source, _ := newEditHarnessWithOptions(t, false,
		func(st *store.Store) chatsvc.Store { return st },
		func(reader chatsvc.SnapshotReader) chatsvc.SnapshotReader { return reader },
		nil, domain.HarnessClaudeCode)
	ctx := context.Background()
	completeTurn(t, h, "A", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	second := completeTurn(t, h, "B", "provider-turn-2")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 4 })
	source.emit(ports.ChatEvent{Kind: ports.ChatEventRateLimits, RateLimits: weeklyRateLimits(85)})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return s.Conversation.RateLimits != nil })

	if _, err := h.svc.EditMessage(ctx, testSession, second, ports.ChatUserMessage{
		Text: "B edited", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("EditMessage: %v", err)
	}
	rows, err := h.st.LoadConversationSnapshot(ctx, h.ctrl.ConversationID())
	if err != nil {
		t.Fatal(err)
	}
	if got := rows.Conversation.RateLimits; got != nil && got.WorstUsedPercent() >= 0 {
		t.Fatalf("replacement kept the source process's stored reading: %#v", got)
	}
}

type gatedRateLimitStore struct {
	*store.Store
	armed            atomic.Bool
	writing, release chan struct{}
}

func (s *gatedRateLimitStore) RecordRateLimits(ctx context.Context, id string, limits domain.ConversationRateLimits) error {
	if s.armed.CompareAndSwap(true, false) {
		close(s.writing)
		<-s.release
	}
	return s.Store.RecordRateLimits(ctx, id, limits)
}

// The service lock guards every session's controller lookup, so a slow quota
// write while one chat starts must not hold it.
func TestStartingAChatDoesNotHoldTheServiceLockWhileClearingQuota(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	setSeededHarness(t, st)
	gated := &gatedRateLimitStore{Store: st, writing: make(chan struct{}), release: make(chan struct{})}
	first := newFakeConversation()
	var sequence atomic.Int64
	svc := chatsvc.New(chatsvc.Options{
		Store: gated, Sessions: st, Reader: fullSnapshotReader(st), PageReader: boundedSnapshotReader(st),
		Drivers: fakeRegistry{driver: &sequenceDriver{conversations: []ports.ChatConversation{first, newFakeConversation()}}},
		Log:     slog.New(slog.DiscardHandler),
		NewID:   func() string { return fmt.Sprintf("quota-lock-%d", sequence.Add(1)) },
	})
	t.Cleanup(func() { svc.StopAll(ctx) })
	cfg := chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(),
	}
	if _, err := svc.Start(ctx, cfg); err != nil {
		t.Fatalf("Start: %v", err)
	}
	first.emit(ports.ChatEvent{Kind: ports.ChatEventRateLimits, RateLimits: weeklyRateLimits(85)})
	awaitServedRateLimits(t, svc, testSession, "first process", usedPercent(85))
	if err := svc.Stop(ctx, testSession); err != nil {
		t.Fatalf("Stop: %v", err)
	}

	gated.armed.Store(true)
	cfg.ProviderConversationID = "thread-1"
	started := make(chan error, 1)
	go func() {
		_, err := svc.Start(ctx, cfg)
		started <- err
	}()
	select {
	case <-gated.writing:
	case <-time.After(5 * time.Second):
		t.Fatal("restart never cleared the stored quota")
	}
	looked := make(chan struct{})
	go func() {
		_, _ = svc.Controller("another-session")
		close(looked)
	}()
	var blocked bool
	select {
	case <-looked:
	case <-time.After(2 * time.Second):
		blocked = true
	}
	close(gated.release)
	if err := <-started; err != nil {
		t.Fatalf("restart: %v", err)
	}
	if blocked {
		t.Fatal("looking up another session's controller waited for the quota write")
	}
}

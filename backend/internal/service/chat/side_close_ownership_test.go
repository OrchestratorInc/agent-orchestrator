package chat

import (
	"context"
	"errors"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type closeOwnershipParentStore struct{ Store }

func (closeOwnershipParentStore) ConversationForSession(context.Context, domain.SessionID) (domain.ConversationRecord, error) {
	return domain.ConversationRecord{ID: "main"}, nil
}

func TestSideCloseCancellationRetainsAcceptedIntent(t *testing.T) {
	svc, side, conv := closeOwnershipFixture(t)
	ctx, cancel := context.WithCancel(t.Context())
	svc.stopProviderHost = func(context.Context, domain.SessionID) error { cancel(); return ctx.Err() }
	if err := svc.CloseIndependentSideChat(ctx, side.SessionID, side.ID); err != nil {
		t.Fatalf("close result: %v", err)
	}
	if len(svc.sides.store.CleanupPending()) != 1 || len(conv.deleted) != 0 {
		t.Fatalf("cancelled stop lost its cleanup: deleted=%v", conv.deleted)
	}
	if _, err := svc.sides.store.SideConversation(t.Context(), side.ID); !errors.Is(err, ErrSideClosed) {
		t.Fatalf("cancelled request restored conversation: %v", err)
	}
	svc.stopProviderHost = func(context.Context, domain.SessionID) error { return nil }
	svc.sides.retryCleanup()
	if len(conv.deleted) != 1 {
		t.Fatalf("existing cleanup owner did not finish: %v", conv.deleted)
	}
}

func closeOwnershipFixture(t *testing.T) (*Service, domain.SideConversation, *sideCleanupTestConversation) {
	t.Helper()
	svc := New(Options{Store: closeOwnershipParentStore{}, Sessions: sideSessionReader{}})
	svc.sides.store, _ = savedSideStore(t)
	side := domain.SideConversation{PolicyVersion: sidePolicyVersion, ID: "side", SessionID: "session-1", MainConversationID: "main", ProviderHostID: "btw-side", Harness: domain.HarnessCodex, Generation: "generation", State: "opening"}
	if _, _, err := svc.sides.store.CreateSideConversation(t.Context(), side); err != nil {
		t.Fatal(err)
	}
	if err := svc.sides.store.RegisterSideFork(t.Context(), side, "child", time.Now()); err != nil {
		t.Fatal(err)
	}
	side.ProviderForkID = "child"
	conv := &sideCleanupTestConversation{}
	svc.controllers[side.SessionID] = &Controller{conv: conv, harness: domain.HarnessCodex}
	return svc, side, conv
}

func TestSideCloseIsSavedBeforeEffects(t *testing.T) {
	svc, side, conv := closeOwnershipFixture(t)
	stopped := false
	svc.stopProviderHost = func(context.Context, domain.SessionID) error {
		if rec, found, err := svc.sides.store.archive.GetSideChat(t.Context(), side.ID); err != nil || !found || !rec.Closed {
			t.Errorf("host stopped before the close was saved: %#v %v %v", rec, found, err)
		}
		stopped = true
		return nil
	}
	conv.onDelete = func() {
		if !stopped {
			t.Error("native child deleted before host shutdown")
		}
	}
	if err := svc.CloseIndependentSideChat(t.Context(), side.SessionID, side.ID); err != nil {
		t.Fatal(err)
	}
	if !stopped || len(conv.deleted) != 1 {
		t.Fatalf("cleanup effects: stopped=%v deleted=%v", stopped, conv.deleted)
	}
	svc.sides.deleteRegisteredFork(t.Context(), side, "child")
	if len(conv.deleted) != 1 {
		t.Fatal("queued duplicate cleanup repeated a completed native deletion")
	}
	if err := svc.sides.store.RegisterSideFork(t.Context(), side, "child", time.Now()); !errors.Is(err, ErrSideClosed) {
		t.Fatalf("late same-child callback: %v", err)
	}
	if len(svc.sides.store.CleanupPending()) != 0 {
		t.Fatal("late callback resurrected drained cleanup")
	}
}

type failingSideArchive struct{ SideArchive }

func (failingSideArchive) SaveSideChat(context.Context, domain.SideChatRecord, []domain.SideChatItem) error {
	return errors.New("disk is full")
}

func TestSideCloseThatCannotBeSavedHasNoEffects(t *testing.T) {
	svc, side, conv := closeOwnershipFixture(t)
	archive := svc.sides.store.archive
	svc.sides.store.archive = failingSideArchive{archive}
	svc.stopProviderHost = func(context.Context, domain.SessionID) error { t.Error("stopped without a saved close"); return nil }
	if err := svc.CloseIndependentSideChat(t.Context(), side.SessionID, side.ID); err == nil {
		t.Fatal("accepted a close that was not saved")
	}
	svc.sides.store.archive = archive
	if _, err := svc.sides.store.SideConversation(t.Context(), side.ID); err != nil || len(conv.deleted) != 0 {
		t.Fatalf("write failure changed chat: %v deleted=%v", err, conv.deleted)
	}
}

type recoveringSideArchive struct {
	SideArchive
	failures atomic.Int32
}

func (a *recoveringSideArchive) SaveSideChatItems(ctx context.Context, id string, items []domain.SideChatItem) error {
	if a.failures.Add(-1) >= 0 {
		return errors.New("disk is full")
	}
	return a.SideArchive.SaveSideChatItems(ctx, id, items)
}

func TestSideWritesAreRetriedAfterAFailure(t *testing.T) {
	svc, side, _ := closeOwnershipFixture(t)
	store := svc.sides.store
	now := time.Now()
	if err := store.SetSideReady(t.Context(), side.ID, side.Generation, "child", now); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.ReserveSideTurn(t.Context(), domain.SideTurn{ID: "turn", SideID: side.ID, ClientMessageID: "turn", Text: "Question", CreatedAt: now}); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := store.ClaimNextSideTurn(t.Context(), map[string]bool{side.ID: true}, now); err != nil {
		t.Fatal(err)
	}
	archive := &recoveringSideArchive{SideArchive: store.archive}
	store.archive = archive

	archive.failures.Store(1)
	if err := store.UpsertSideMessage(t.Context(), domain.SideMessage{ID: "answer", SideID: side.ID, TurnID: "turn", Role: "assistant", Text: "Streamed", CreatedAt: now}, side.Generation); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		items, err := archive.ListSideChatItems(t.Context(), side.ID)
		if err != nil {
			t.Fatal(err)
		}
		if slices.ContainsFunc(items, func(item domain.SideChatItem) bool { return item.ID == "answer" }) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("streamed text was not saved after the storage recovered")
		}
	}

	archive.failures.Store(1)
	if err := svc.sides.settleTurn(side, domain.SideTurn{ID: "turn"}, "completed", "provider-turn", ""); err != nil {
		t.Fatal(err)
	}
	if turn, err := store.SideTurn(t.Context(), side.ID, "turn"); err != nil || turn.State != "completed" {
		t.Fatalf("answer after the storage recovered: %+v %v", turn, err)
	}
}

func TestSideReleaseStopsTheProviderWhenItCannotBeSaved(t *testing.T) {
	svc, side, _ := closeOwnershipFixture(t)
	conv := &sideCleanupTestConversation{}
	ctx, cancel := context.WithCancel(t.Context())
	svc.sides.runtimes[side.ID] = &sideRuntime{side: side, conv: conv, ctx: ctx, cancel: cancel}
	var stopped []domain.SessionID
	svc.stopProviderHost = func(_ context.Context, host domain.SessionID) error { stopped = append(stopped, host); return nil }
	svc.sides.store.archive = failingSideArchive{svc.sides.store.archive}
	if err := svc.sides.release(t.Context(), side); err == nil {
		t.Fatal("hid the failed write")
	}
	if ctx.Err() == nil || len(stopped) != 1 {
		t.Fatalf("provider kept running: cancelled=%v stopped=%v", ctx.Err(), stopped)
	}
}

type staleSideOpenDriver struct {
	ports.ChatDriver
	starts atomic.Int32
}

func (d *staleSideOpenDriver) Start(context.Context, ports.ChatStartConfig) (ports.ChatConversation, error) {
	d.starts.Add(1)
	return nil, errors.New("unexpected fresh fork")
}

func TestSideCloseStaleOpeningCannotReplaceKnownFork(t *testing.T) {
	svc, side, _ := closeOwnershipFixture(t)
	side.ProviderForkID = "" // Snapshot queued before the first open registered its child.
	driver := &staleSideOpenDriver{}
	svc.sides.open(side, StartConfig{}, driver)
	if driver.starts.Load() != 0 {
		t.Fatal("stale opening started another provider conversation")
	}
	current, err := svc.sides.store.SideConversation(t.Context(), side.ID)
	if err != nil || current.ProviderForkID != "child" {
		t.Fatalf("stale opening replaced ownership: %#v %v", current, err)
	}
}

func TestSideCloseLateForkRequiresFreshHostStop(t *testing.T) {
	svc := New(Options{})
	side := domain.SideConversation{PolicyVersion: sidePolicyVersion, ID: "side", SessionID: "parent", MainConversationID: "main", ProviderHostID: "btw-launch-side", Harness: domain.HarnessCodex, Generation: "generation"}
	_, _, _ = svc.sides.store.CreateSideConversation(t.Context(), side)
	_, _ = svc.sides.store.CloseSideConversation(t.Context(), side.ID, time.Now())
	conv := &sideCleanupTestConversation{}
	svc.controllers["parent"] = &Controller{conv: conv, harness: domain.HarnessCodex}
	entered, release := make(chan struct{}), make(chan struct{})
	var stops atomic.Int32
	svc.stopProviderHost = func(context.Context, domain.SessionID) error {
		if stops.Add(1) == 1 {
			close(entered)
			<-release
		}
		return nil
	}
	result := make(chan error, 1)
	go func() { result <- svc.sides.stopSideHost(t.Context(), side) }()
	<-entered
	// A native child becomes known while the previous, fork-less stop is in flight.
	if err := svc.sides.store.RegisterSideFork(t.Context(), side, "child", time.Now()); !errors.Is(err, ErrSideClosed) {
		t.Fatalf("late fork result: %v", err)
	}
	close(release)
	if err := <-result; !errors.Is(err, ErrSideNotReady) {
		t.Fatalf("old stop confirmed newly reported ownership: %v", err)
	}
	if fork, stopped := svc.sides.store.HostCleanup(side.ID); stopped || fork != "child" {
		t.Fatalf("late ownership was lost or falsely stopped: %q %v", fork, stopped)
	}
	svc.sides.retryCleanup()
	if stops.Load() != 2 || len(conv.deleted) != 1 {
		t.Fatalf("new ownership cleanup: stops=%d deleted=%v", stops.Load(), conv.deleted)
	}
}

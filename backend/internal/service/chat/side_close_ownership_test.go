package chat

import (
	"context"
	"errors"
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

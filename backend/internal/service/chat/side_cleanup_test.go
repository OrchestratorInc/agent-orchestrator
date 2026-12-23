package chat

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type sideCleanupTestConversation struct {
	deferredSideTestConversation
	deleted   []string
	deleteErr error
	onDelete  func()
}

func (c *sideCleanupTestConversation) DeleteFork(_ context.Context, id string) error {
	if c.onDelete != nil {
		c.onDelete()
	}
	c.deleted = append(c.deleted, id)
	return c.deleteErr
}

func TestSideCleanupRetiresUnsupportedDeletion(t *testing.T) {
	svc := New(Options{})
	conv := &sideCleanupTestConversation{deleteErr: ports.ErrChatCapabilityUnavailable}
	svc.controllers["session-1"] = &Controller{conv: conv}
	store := svc.sides.store
	store.cleanup["side"] = domain.SideConversation{ID: "side", SessionID: "session-1", ProviderForkID: "fork"}
	svc.sides.retryCleanup()
	svc.sides.retryCleanup()
	if len(conv.deleted) != 1 || len(store.cleanup) != 0 {
		t.Fatalf("unsupported deletion repeated: %v %v", conv.deleted, store.cleanup)
	}
}

type sideOpenFailureDriver struct {
	ports.ChatDriver
	conv    ports.ChatConversation
	onStart func()
}

func (d sideOpenFailureDriver) Start(context.Context, ports.ChatStartConfig) (ports.ChatConversation, error) {
	d.onStart()
	return d.conv, nil
}

func TestSideOpenFailureStopsHostBeforeDeletingFork(t *testing.T) {
	stopped := false
	svc := New(Options{StopProviderHost: func(context.Context, domain.SessionID) error { stopped = true; return nil }})
	conv := &sideCleanupTestConversation{onDelete: func() {
		if !stopped {
			t.Error("deleted fork before terminating its host")
		}
	}}
	svc.controllers["session-1"] = &Controller{conv: conv}
	side := domain.SideConversation{PolicyVersion: sidePolicyVersion, ID: "side", SessionID: "session-1", ProviderHostID: "host", Generation: "g", ContextMode: "fresh"}
	_, _, err := svc.sides.store.CreateSideConversation(t.Context(), side)
	if err != nil {
		t.Fatal(err)
	}
	closeWhileStarting := func() {
		if _, err := svc.sides.store.CloseSideConversation(t.Context(), side.ID, time.Now()); err != nil {
			t.Error(err)
		}
	}
	svc.sides.open(side, StartConfig{}, sideOpenFailureDriver{conv: &deferredSideTestConversation{}, onStart: closeWhileStarting})
	if !stopped || len(conv.deleted) != 1 {
		t.Fatalf("failed-open cleanup: stopped=%v deleted=%v", stopped, conv.deleted)
	}
}

func TestSideCleanupPreservesOpenForkUntilClosed(t *testing.T) {
	for _, recovered := range []bool{false, true} {
		t.Run(map[bool]string{false: "created", true: "recovered"}[recovered], func(t *testing.T) {
			ctx := context.Background()
			svc := New(Options{Sessions: sideSessionReader{}})
			store, reopen := savedSideStore(t)
			svc.sides.store = store
			now := time.Now().UTC()
			side := domain.SideConversation{PolicyVersion: 1, ID: "side", SessionID: "session-1", MainConversationID: "main",
				ProviderHostID: "btw-run-side", Generation: "g", State: "opening", Harness: domain.HarnessClaudeCode}
			if _, _, err := store.CreateSideConversation(ctx, side); err != nil {
				t.Fatal(err)
			}
			if err := store.RegisterSideFork(ctx, side, "fork", now); err != nil {
				t.Fatal(err)
			}
			if err := store.SetSideReady(ctx, side.ID, side.Generation, "fork", now); err != nil {
				t.Fatal(err)
			}
			if recovered {
				svc.sides.store = reopen()
			}
			conv := &sideCleanupTestConversation{}
			svc.controllers[side.SessionID] = &Controller{conv: conv, harness: domain.HarnessClaudeCode}
			svc.sides.retryCleanup()
			if len(conv.deleted) != 0 {
				t.Fatalf("cleanup deleted an open fork: %v", conv.deleted)
			}
			svc.controllers[side.SessionID].harness = domain.HarnessCodex
			if err := svc.CloseIndependentSideChat(ctx, side.SessionID, side.ID); err != nil {
				t.Fatal(err)
			}
			svc.sides.retryCleanup()
			if len(conv.deleted) != 0 {
				t.Fatal("deleted a registered fork through a different harness")
			}
			svc.controllers[side.SessionID].harness = domain.HarnessClaudeCode
			svc.sides.retryCleanup()
			if len(conv.deleted) != 1 || conv.deleted[0] != "fork" {
				t.Fatalf("closed fork deletions = %v, want [fork]", conv.deleted)
			}
		})
	}
}

func TestSideClosedCleanupSurvivesRecovery(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UTC()
	svc := New(Options{Sessions: sideSessionReader{}})
	store, reopen := savedSideStore(t)
	svc.sides.store = store
	side := domain.SideConversation{PolicyVersion: 1, ID: "side", SessionID: "session-1", MainConversationID: "main", ProviderHostID: "btw-run-side", Generation: "g", State: "opening"}
	_, _, _ = store.CreateSideConversation(ctx, side)
	_ = store.RegisterSideFork(ctx, side, "fork", now)
	_ = store.SetSideReady(ctx, "side", "g", "fork", now)
	svc.stopProviderHost = func(context.Context, domain.SessionID) error { return errors.New("cancelled") }
	if err := svc.CloseIndependentSideChat(ctx, "session-1", "side"); err != nil {
		t.Fatalf("a host that did not stop kept the side open: %v", err)
	}
	fresh := reopen()
	if sides, err := fresh.Unfinished(ctx); err != nil || len(sides) != 0 {
		t.Fatalf("reopened closed tab: %+v %v", sides, err)
	}
	if _, err := fresh.SideConversation(ctx, "side"); !errors.Is(err, ErrSideClosed) {
		t.Fatalf("closed side readable: %v", err)
	}
	svc.sides.store = fresh
	conv := &sideCleanupTestConversation{}
	svc.controllers["session-1"] = &Controller{conv: conv}
	svc.sides.retryCleanup()
	if len(conv.deleted) != 0 || len(fresh.CleanupPending()) != 1 {
		t.Fatal("deleted fork before host stopped")
	}
	svc.stopProviderHost = func(context.Context, domain.SessionID) error { return nil }
	svc.sides.retryCleanup()
	if len(conv.deleted) != 1 || len(fresh.CleanupPending()) != 0 {
		t.Fatal("cleanup did not finish")
	}
	again := reopen()
	if _, err := again.Unfinished(ctx); err != nil || len(again.CleanupPending()) != 0 {
		t.Fatalf("finished cleanup came back: %v", err)
	}
}

type sideHostSessions struct {
	sideSessionReader
	record domain.SessionRecord
	found  bool
	err    error
}

func (s *sideHostSessions) GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error) {
	return s.record, s.found, s.err
}

func TestSideHostWithoutAnOpenSessionIsStopped(t *testing.T) {
	open := domain.SessionRecord{ID: "session-1", Mode: domain.SessionModeChat}
	ended := open
	ended.IsTerminated = true
	for name, test := range map[string]struct {
		sessions          sideHostSessions
		closed, connected bool
		stopped           bool
	}{
		"open session":      {sessions: sideHostSessions{record: open, found: true}},
		"unreadable":        {sessions: sideHostSessions{err: errors.New("database is locked")}},
		"still connected":   {sessions: sideHostSessions{}, connected: true},
		"session ended":     {sessions: sideHostSessions{record: ended, found: true}, stopped: true},
		"session deleted":   {sessions: sideHostSessions{}, stopped: true},
		"side chat deleted": {sessions: sideHostSessions{record: open, found: true}, closed: true, stopped: true},
	} {
		t.Run(name, func(t *testing.T) {
			svc := New(Options{Sessions: &test.sessions, LiveSideHosts: func() []string { return []string{SideHostPrefix + "side"} }})
			side := domain.SideConversation{PolicyVersion: sidePolicyVersion, ID: "side", SessionID: "session-1", MainConversationID: "main", ProviderHostID: SideHostPrefix + "side", Generation: "g", State: "ready"}
			if _, _, err := svc.sides.store.CreateSideConversation(t.Context(), side); err != nil {
				t.Fatal(err)
			}
			if test.closed {
				if _, err := svc.sides.store.CloseSideConversation(t.Context(), side.ID, time.Now()); err != nil {
					t.Fatal(err)
				}
			}
			if test.connected {
				svc.sides.runtimes[side.ID] = &sideRuntime{side: side}
			}
			var stopped []domain.SessionID
			svc.stopProviderHost = func(_ context.Context, host domain.SessionID) error { stopped = append(stopped, host); return nil }
			svc.sides.stopUnusedHosts(t.Context())
			if (len(stopped) == 1) != test.stopped {
				t.Fatalf("stopped %v", stopped)
			}
		})
	}
}

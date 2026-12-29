package chat

import (
	"context"
	"errors"
	"slices"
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
	svc := New(Options{AppRunID: "run"})
	conv := &sideCleanupTestConversation{deleteErr: ports.ErrChatCapabilityUnavailable}
	svc.controllers["session"] = &Controller{conv: conv}
	store := svc.sides.store.(*memorySideStore)
	store.cleanup["fork"] = domain.SideProviderCleanup{ForkID: "fork", SessionID: "session"}
	svc.sides.retryCleanup()
	svc.sides.retryCleanup()
	if len(conv.deleted) != 1 || len(store.cleanup) != 0 {
		t.Fatalf("unsupported deletion repeated: %v %v", conv.deleted, store.cleanup)
	}
}

type failedSideRegistration struct{ SideStore }

func (*failedSideRegistration) RegisterSideFork(context.Context, string, string, string, time.Time) error {
	return errors.New("registration failed")
}

type sideOpenFailureDriver struct {
	ports.ChatDriver
	conv ports.ChatConversation
}

func (d sideOpenFailureDriver) Start(context.Context, ports.ChatStartConfig) (ports.ChatConversation, error) {
	return d.conv, nil
}

func TestSideOpenFailureStopsHostBeforeDeletingFork(t *testing.T) {
	stopped := false
	svc := New(Options{AppRunID: "run", StopProviderHost: func(context.Context, domain.SessionID) error { stopped = true; return nil }})
	conv := &sideCleanupTestConversation{onDelete: func() {
		if !stopped {
			t.Error("deleted fork before terminating its host")
		}
	}}
	svc.controllers["session"] = &Controller{conv: conv}
	side := domain.SideConversation{PolicyVersion: sidePolicyVersion, ID: "side", SessionID: "session", AppRunID: "run", ProviderHostID: "host", Generation: "g", ContextMode: "fresh"}
	_, _ = svc.sides.store.ClaimSideLaunch(t.Context(), "run", time.Now())
	_, _, err := svc.sides.store.CreateSideConversation(t.Context(), side)
	if err != nil {
		t.Fatal(err)
	}
	svc.sides.store = &failedSideRegistration{SideStore: svc.sides.store}
	svc.sides.open(side, StartConfig{}, sideOpenFailureDriver{conv: &deferredSideTestConversation{}})
	if !stopped || len(conv.deleted) != 1 {
		t.Fatalf("failed-open cleanup: stopped=%v deleted=%v", stopped, conv.deleted)
	}
}

func TestSideCleanupPreservesOpenForkUntilClosed(t *testing.T) {
	for _, recovered := range []bool{false, true} {
		t.Run(map[bool]string{false: "created", true: "recovered"}[recovered], func(t *testing.T) {
			ctx := context.Background()
			svc := New(Options{AppRunID: "run", Sessions: sideSessionReader{}})
			store := svc.sides.store
			now := time.Now().UTC()
			if _, err := store.ClaimSideLaunch(ctx, "run", now); err != nil {
				t.Fatal(err)
			}
			side := domain.SideConversation{PolicyVersion: 1, ID: "side", SessionID: "session", MainConversationID: "main",
				AppRunID: "run", ProviderHostID: "btw-run-side", Generation: "g", State: "opening", Harness: domain.HarnessClaudeCode}
			if _, _, err := store.CreateSideConversation(ctx, side); err != nil {
				t.Fatal(err)
			}
			if err := store.RegisterSideFork(ctx, side.ID, side.Generation, "fork", now); err != nil {
				t.Fatal(err)
			}
			if err := store.SetSideReady(ctx, side.ID, side.Generation, "fork", now); err != nil {
				t.Fatal(err)
			}
			if recovered {
				records, err := svc.ExportSideChatLaunch(ctx, "run")
				if err != nil {
					t.Fatal(err)
				}
				fresh := newMemorySideStore()
				if _, err := fresh.ClaimSideLaunch(ctx, "run", now); err != nil {
					t.Fatal(err)
				}
				if _, err := fresh.recover("run", records, now); err != nil {
					t.Fatal(err)
				}
				svc.sides.store = fresh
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
	svc := New(Options{AppRunID: "run", Sessions: sideSessionReader{}})
	store := svc.sides.store
	_, _ = store.ClaimSideLaunch(ctx, "run", now)
	side := domain.SideConversation{PolicyVersion: 1, ID: "side", SessionID: "session", MainConversationID: "main", AppRunID: "run", ProviderHostID: "btw-run-side", Generation: "g", State: "opening"}
	_, _, _ = store.CreateSideConversation(ctx, side)
	_ = store.RegisterSideFork(ctx, "side", "g", "fork", now)
	_ = store.SetSideReady(ctx, "side", "g", "fork", now)
	svc.stopProviderHost = func(context.Context, domain.SessionID) error { return errors.New("cancelled") }
	if err := svc.CloseIndependentSideChat(ctx, "session", "side"); err == nil {
		t.Fatal("expected stop failure")
	}
	records, err := svc.ExportSideChatLaunch(ctx, "run")
	if err != nil || len(records) != 1 || !records[0].CleanupOnly {
		t.Fatalf("cleanup export: %+v %v", records, err)
	}
	fresh := newMemorySideStore()
	_, _ = fresh.ClaimSideLaunch(ctx, "run", now)
	if sides, err := fresh.recover("run", records, now); err != nil || len(sides) != 0 {
		t.Fatalf("reopened closed tab: %+v %v", sides, err)
	}
	svc.sides.store = fresh
	conv := &sideCleanupTestConversation{}
	svc.controllers["session"] = &Controller{conv: conv}
	svc.sides.retryCleanup()
	if len(conv.deleted) != 0 || len(fresh.SideHostCleanupPending(ctx)) != 1 {
		t.Fatal("deleted fork before host stopped")
	}
	svc.stopProviderHost = func(context.Context, domain.SessionID) error { return nil }
	svc.sides.retryCleanup()
	if len(conv.deleted) != 1 || len(fresh.export("run")) != 0 {
		t.Fatal("cleanup did not finish")
	}
}

type restoredHistoryConversation struct {
	deferredSideTestConversation
	history []ports.ChatEvent
}

func (c *restoredHistoryConversation) ReadHistory(context.Context) ([]ports.ChatEvent, error) {
	return c.history, nil
}
func TestSideRestoredRunningTurnReconcilesTerminalHistory(t *testing.T) {
	for _, verified := range []bool{false, true} {
		t.Run(map[bool]string{false: "unknown", true: "completed"}[verified], func(t *testing.T) {
			ctx := context.Background()
			now := time.Now().UTC()
			svc := New(Options{AppRunID: "run"})
			store := svc.sides.store
			_, _ = store.ClaimSideLaunch(ctx, "run", now)
			side := domain.SideConversation{ID: "side", SessionID: "session", MainConversationID: "main", AppRunID: "run", ProviderHostID: "btw-run-side", Harness: domain.HarnessCodex, Generation: "g", State: "ready"}
			_, _, _ = store.CreateSideConversation(ctx, side)
			_, _, _ = store.ReserveSideTurn(ctx, domain.SideTurn{ID: "turn", SideID: "side", ClientMessageID: "client", State: "running", ProviderTurnID: "native", CreatedAt: now}, "run")
			_, _, _, _ = store.ClaimNextSideTurn(ctx, "run", nil, now)
			_ = store.SetSideTurnProviderID(ctx, "side", "turn", "g", "native")
			conv := &restoredHistoryConversation{}
			if verified {
				conv.history = []ports.ChatEvent{{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "native", TurnState: domain.TurnStateCompleted}}
			}
			err := svc.sides.reconcileRestoredTurns(ctx, side, conv)
			turns, _, _ := store.SideTurns(ctx, "side", time.Time{}, 0)
			if verified {
				if err != nil || turns[0].State != "completed" {
					t.Fatalf("not reconciled: %+v %v", turns, err)
				}
			} else {
				if err == nil || turns[0].State != "running" {
					t.Fatal("unknown outcome was silently replayed")
				}
			}
		})
	}
}

type stoppedSideConversation struct {
	recoveredSideTestConversation
	unfinished  string
	workEnded   bool
	replaced    bool
	activateErr error
	activated   []string
}

func (c *stoppedSideConversation) ReconnectedLive() bool          { return !c.replaced }
func (c *stoppedSideConversation) UnfinishedStop() (string, bool) { return c.unfinished, c.workEnded }
func (c *stoppedSideConversation) ActivateLiveReconnect(_ context.Context, turn string) error {
	if c.replaced {
		return nil
	}
	c.activated = append(c.activated, turn)
	if c.activateErr == nil {
		c.events <- ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn, ProviderEventID: "acp-host:9", TurnState: domain.TurnStateInterrupted}
	}
	return c.activateErr
}

type stoppedSideDriver struct {
	ports.ChatDriver
	conv      ports.ChatConversation
	resumeErr error
}

func (d stoppedSideDriver) Driver(domain.AgentHarness) (ports.ChatDriver, error) { return d, nil }
func (stoppedSideDriver) SupportsChat(domain.AgentHarness) bool                  { return true }
func (d stoppedSideDriver) Resume(context.Context, ports.ChatResumeConfig) (ports.ChatConversation, error) {
	return d.conv, d.resumeErr
}

func TestSideRestoreFinishesAnUnfinishedStop(t *testing.T) {
	for _, tc := range []struct {
		name        string
		unfinished  string
		workEnded   bool
		replaced    bool
		activateErr error
		resumeErr   error
		wantTurn    string
		wantStopped bool
	}{
		{name: "a kept Stop is finished", unfinished: "native", wantTurn: "failed"},
		{name: "a kept Stop that cannot be finished ends the host", unfinished: "native", activateErr: errors.New("host is idle"), wantTurn: "failed", wantStopped: true},
		{name: "a kept Stop of a turn missing from the snapshot ends the host", unfinished: "newer", wantTurn: "running", wantStopped: true},
		{name: "a kept Stop of a replaced host settles its turn", unfinished: "native", workEnded: true, replaced: true, wantTurn: "failed"},
		{name: "a kept Stop settles its turn when the host's replacement fails", resumeErr: &ports.ChatStoppedTurnError{ProviderTurnID: "native", Err: errors.New("launch failed")}, wantTurn: "failed"},
		{name: "a kept Stop that ended its work leaves the host running", unfinished: "newer", workEnded: true, wantTurn: "running"},
		{name: "a turn nobody stopped is left alone", wantTurn: "running"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			now := time.Now().UTC()
			conv := &stoppedSideConversation{unfinished: tc.unfinished, workEnded: tc.workEnded, replaced: tc.replaced, activateErr: tc.activateErr}
			conv.events = make(chan ports.ChatEvent, 1)
			conv.acknowledged = make(chan string, 1)
			svc := New(Options{AppRunID: "run", Sessions: sideSessionReader{}, Drivers: stoppedSideDriver{conv: conv, resumeErr: tc.resumeErr}})
			t.Cleanup(svc.sides.stopAll)
			svc.controllers["session"] = &Controller{}
			hostStopped := false
			svc.stopProviderHost = func(context.Context, domain.SessionID) error { hostStopped = true; return nil }
			store := svc.sides.store
			_, _ = store.ClaimSideLaunch(ctx, "run", now)
			svc.sides.runID = "run"
			side := domain.SideConversation{
				PolicyVersion: sidePolicyVersion, ID: "side", SessionID: "session", MainConversationID: "main", AppRunID: "run",
				ProviderHostID: "btw-run-side", ProviderForkID: "fork", Harness: domain.HarnessFX, Generation: "g", State: "ready",
				LaunchConfig: []byte(`{}`),
			}
			_, _, _ = store.CreateSideConversation(ctx, side)
			for _, id := range []string{"earlier", "turn"} {
				_, _, _ = store.ReserveSideTurn(ctx, domain.SideTurn{ID: id, SideID: "side", ClientMessageID: id, CreatedAt: now}, "run")
				_, _, _, _ = store.ClaimNextSideTurn(ctx, "run", nil, now)
				_ = store.UpsertSideActivity("side", "g", domain.SideActivity{ID: "ask-" + id, SideID: "side", TurnID: id, RequestID: "ask-" + id, Kind: "approval", Status: "pending"})
				if id == "earlier" {
					_ = store.SettleSideTurn(ctx, "side", id, "g", "completed", "earlier-native", "", now)
				}
			}
			_ = store.SetSideTurnProviderID(ctx, "side", "turn", "g", "native")

			svc.sides.restore(ctx, side)

			if tc.unfinished == "native" && !tc.replaced && tc.activateErr == nil {
				select {
				case <-conv.acknowledged:
				case <-time.After(5 * time.Second):
					t.Fatal("the stopped turn never settled")
				}
			}
			for _, request := range []string{"ask-earlier", "ask-turn"} {
				if _, err := store.SideApproval("side", request); (err != nil) != (tc.wantTurn == "failed") {
					t.Fatalf("%s still answerable = %v after the turn ended %q", request, err == nil, tc.wantTurn)
				}
			}
			turns, _, _ := store.SideTurns(ctx, "side", time.Time{}, 0)
			turns = slices.DeleteFunc(turns, func(turn domain.SideTurn) bool { return turn.ID != "turn" })
			if len(turns) != 1 || turns[0].State != tc.wantTurn || hostStopped != tc.wantStopped {
				t.Fatalf("turns = %+v, host stopped = %v", turns, hostStopped)
			}
			if tc.wantTurn == "failed" && turns[0].ErrorMessage != "Stopped." {
				t.Fatalf("turn error = %q, want the user's Stop", turns[0].ErrorMessage)
			}
			if (tc.unfinished == "native" && !tc.replaced) != (len(conv.activated) == 1 && conv.activated[0] == "native") {
				t.Fatalf("activated %q with unfinished Stop = %q", conv.activated, tc.unfinished)
			}
		})
	}
}

type endedSideConversation struct{ recoveredSideTestConversation }

func (*endedSideConversation) ProviderEnded() bool { return true }

func TestSideStopThatEndedItsProviderClosesLeftoverApprovals(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	now := time.Now().UTC()
	svc := New(Options{AppRunID: "run", Sessions: sideSessionReader{}, NewID: func() string { return "new" }})
	store := svc.sides.store
	_, _ = store.ClaimSideLaunch(ctx, "run", now)
	side := domain.SideConversation{PolicyVersion: sidePolicyVersion, ID: "side", SessionID: "session", AppRunID: "run", Generation: "g", State: "ready"}
	_, _, _ = store.CreateSideConversation(ctx, side)
	_, _, _ = store.ReserveSideTurn(ctx, domain.SideTurn{ID: "turn", SideID: "side", ClientMessageID: "turn", CreatedAt: now}, "run")
	_, _, _, _ = store.ClaimNextSideTurn(ctx, "run", nil, now)
	if err := store.UpsertSideActivity("side", "g", domain.SideActivity{ID: "left", SideID: "side", TurnID: "turn", RequestID: "left", Kind: "approval", Status: "pending"}); err != nil {
		t.Fatal(err)
	}
	conv := &endedSideConversation{}
	conv.events = make(chan ports.ChatEvent, 2)
	conv.events <- ports.ChatEvent{Kind: ports.ChatEventApprovalResolved, RequestID: "never-shown"}
	conv.events <- ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "native", TurnState: domain.TurnStateInterrupted}
	runtime := &sideRuntime{side: side, conv: conv, cancel: cancel, activeTurnID: "turn", completed: make(chan ports.ChatEvent, 1),
		messageIDs: map[string]string{}, messageText: map[string]string{}, activityIDs: map[string]string{}, activityText: map[string]string{}}
	go svc.sides.consumeEvents(ctx, runtime)
	select {
	case <-runtime.completed:
	case <-time.After(5 * time.Second):
		t.Fatal("the stopped turn never completed")
	}
	if rows := store.SideActivities("side", []string{"turn"}); len(rows) != 1 || rows[0].ID != "left" || rows[0].Status != "completed" {
		t.Fatalf("requests after Stop ended the provider = %+v, want only the leftover approval, closed", rows)
	}
}

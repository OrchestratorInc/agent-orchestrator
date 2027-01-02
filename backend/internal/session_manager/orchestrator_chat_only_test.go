package sessionmanager

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func setOrchestratorMode(m *Manager, mode domain.OrchestratorMode) {
	m.SetOrchestratorMode(func(context.Context) (domain.OrchestratorMode, error) { return mode, nil })
}

func asOrchestrator(store *transitionStore) {
	rec := store.sessions["session-1"]
	rec.Kind = domain.KindOrchestrator
	store.sessions["session-1"] = rec
}

func TestV2OrchestratorRefusesTheTerminal(t *testing.T) {
	manager, store, _, _, _ := newTransitionManager(t, domain.SessionModeChat)
	asOrchestrator(store)
	ctx := context.Background()

	status, err := manager.InterfaceTransitionStatus(ctx, "session-1")
	if err != nil || status.ReasonCode == "ORCHESTRATOR_CHAT_ONLY" {
		t.Fatalf("V1 status = %+v %v, want the switch left to V1", status, err)
	}

	setOrchestratorMode(manager, domain.OrchestratorModeV2)
	status, err = manager.InterfaceTransitionStatus(ctx, "session-1")
	if err != nil || status.Supported || status.ReasonCode != "ORCHESTRATOR_CHAT_ONLY" {
		t.Fatalf("V2 status = %+v %v, want ORCHESTRATOR_CHAT_ONLY", status, err)
	}
	if _, err := manager.StartInterfaceTransition(ctx, "session-1", domain.SessionModeTUI,
		domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict); !errors.Is(err, ErrOrchestratorChatOnly) {
		t.Fatalf("V2 switch to a terminal = %v, want ErrOrchestratorChatOnly", err)
	}
}

func TestV2MovesATerminalOrchestratorToChat(t *testing.T) {
	ctx := context.Background()
	for name, move := range map[string]func(*Manager) error{
		"on boot":            func(m *Manager) error { return m.MoveTerminalOrchestratorsToChat(ctx) },
		"on switching to V2": func(m *Manager) error { return m.RefreshOrchestratorPrompts(ctx, "") },
	} {
		t.Run(name, func(t *testing.T) {
			manager, store, _, _, _ := newTransitionManager(t, domain.SessionModeTUI)
			asOrchestrator(store)
			if err := move(manager); err != nil {
				t.Fatal(err)
			}
			if _, found, _ := store.GetLatestSessionInterfaceTransition(ctx, "session-1"); found {
				t.Fatal("a V1 orchestrator was moved out of its terminal")
			}
			setOrchestratorMode(manager, domain.OrchestratorModeV2)
			if err := move(manager); err != nil {
				t.Fatal(err)
			}
			latest, found, err := store.GetLatestSessionInterfaceTransition(ctx, "session-1")
			if err != nil || !found || latest.TargetMode != domain.SessionModeChat {
				t.Fatalf("transition = %+v found=%v err=%v, want a move to chat", latest, found, err)
			}
			manager.transitionMu.Lock()
			run := manager.transitions["session-1"]
			manager.transitionMu.Unlock()
			if run != nil {
				<-run.done
			}
			rec, _, _ := store.GetSession(ctx, "session-1")
			if rec.Mode != domain.SessionModeChat {
				latest, _, _ = store.GetLatestSessionInterfaceTransition(ctx, "session-1")
				t.Fatalf("mode = %q after %+v, want chat", rec.Mode, latest)
			}
		})
	}
}

func TestV2LeavesATerminalWithUnsentTextAlone(t *testing.T) {
	ctx := context.Background()
	manager, store, runtime, _, _ := newTransitionManager(t, domain.SessionModeTUI)
	asOrchestrator(store)
	useFastInterfaceTransitionTimings(manager)
	manager.agents = singleAgent{agent: transitionSurfaceAgent{}}
	runtime.outputs = []string{draftTerminalOutput}
	setOrchestratorMode(manager, domain.OrchestratorModeV2)
	if err := manager.RefreshOrchestratorPrompts(ctx, ""); err != nil {
		t.Fatal(err)
	}
	if _, found, _ := store.GetLatestSessionInterfaceTransition(ctx, "session-1"); found {
		t.Fatal("a terminal holding unsent text was moved to chat")
	}
}

func TestV2LeavesAnEarlierTerminalOrchestratorAlone(t *testing.T) {
	ctx := context.Background()
	for name, tc := range map[string]struct {
		newer   domain.ActivityState
		restore bool
	}{
		"newer one awake":            {newer: domain.ActivityIdle},
		"newer one asleep":           {newer: domain.ActivityExited},
		"earlier one restored in V2": {newer: domain.ActivityExited, restore: true},
	} {
		t.Run(name, func(t *testing.T) {
			manager, store, _, _, _ := newTransitionManager(t, domain.SessionModeTUI)
			asOrchestrator(store)
			earlier := store.sessions["session-1"]
			newer := earlier
			newer.ID, newer.Mode, newer.CreatedAt = "session-2", domain.SessionModeChat, newer.CreatedAt.Add(time.Hour)
			newer.Activity.State = tc.newer
			store.sessions["session-2"] = newer
			setOrchestratorMode(manager, domain.OrchestratorModeV2)
			if tc.restore {
				earlier.IsTerminated, earlier.Activity.State = true, domain.ActivityExited
				store.sessions["session-1"] = earlier
				if _, err := manager.RestoreWithMode(ctx, "session-1"); err != nil {
					t.Fatal(err)
				}
			} else if err := manager.MoveTerminalOrchestratorsToChat(ctx); err != nil {
				t.Fatal(err)
			}
			if _, found, _ := store.GetLatestSessionInterfaceTransition(ctx, "session-1"); found {
				t.Fatal("the project's earlier terminal orchestrator was moved to chat beside its newer one")
			}
		})
	}
}

func TestV2LeavesTerminalWorkersAlone(t *testing.T) {
	manager, store, _, _, _ := newTransitionManager(t, domain.SessionModeTUI)
	setOrchestratorMode(manager, domain.OrchestratorModeV2)
	if err := manager.MoveTerminalOrchestratorsToChat(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, found, _ := store.GetLatestSessionInterfaceTransition(context.Background(), "session-1"); found {
		t.Fatal("a terminal worker was moved to chat")
	}
}

func TestV2RestoreMovesATerminalOrchestratorToChat(t *testing.T) {
	ctx := context.Background()
	manager, store, _, _, _ := newTransitionManager(t, domain.SessionModeTUI)
	asOrchestrator(store)
	setOrchestratorMode(manager, domain.OrchestratorModeV2)
	rec := store.sessions["session-1"]
	rec.IsTerminated = true
	rec.Activity.State = domain.ActivityExited
	store.sessions["session-1"] = rec
	if _, err := manager.RestoreWithMode(ctx, "session-1"); err != nil {
		t.Fatal(err)
	}
	latest, found, err := store.GetLatestSessionInterfaceTransition(ctx, "session-1")
	if err != nil || !found || latest.TargetMode != domain.SessionModeChat {
		t.Fatalf("transition = %+v found=%v err=%v, want a move to chat", latest, found, err)
	}
	manager.transitionMu.Lock()
	run := manager.transitions["session-1"]
	manager.transitionMu.Unlock()
	if run != nil {
		<-run.done
	}
}

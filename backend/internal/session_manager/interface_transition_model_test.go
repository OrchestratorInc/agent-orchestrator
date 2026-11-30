package sessionmanager

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"pgregory.net/rapid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// A state-machine model of Terminal/Chat interface switches. Random sequences
// of switches (with failures injected into the target's preflight, the target
// start and the source stop), cancellations and daemon restarts must keep:
//
//   - every switch reaching a terminal phase and its worker exiting, leaving
//     no active transition (55b2962a5f: sessions left locked by failed
//     switches; eff05a0e39: stale idle drain hangs; 9d83f1c4e3: failed restart
//     recovery);
//   - the session's mode matching the outcome: the target after a completed
//     switch, the source after any other (0ca80cfc37, c8e30a04c2);
//   - session input open again once the switch settles;
//   - exactly the mode's controller live (974a5d06b4, 6ec8ff3ab8).
func TestInterfaceTransitionStateMachine(t *testing.T) {
	rapid.Check(t, func(rt *rapid.T) {
		start := rapid.SampledFrom([]domain.SessionMode{domain.SessionModeTUI, domain.SessionModeChat}).Draw(rt, "startMode")
		h := newTransitionModel(t, start)
		rt.Repeat(map[string]func(*rapid.T){
			"switch":  h.switchInterface,
			"cancel":  h.switchAndCancel,
			"restart": h.restartDaemon,
			"":        h.checkInvariants,
		})
	})
}

type transitionModel struct {
	manager *Manager
	store   *transitionStore
	runtime *transitionRuntime
	chat    *transitionChat
	mode    domain.SessionMode // the mode the session must be in now
	chatLiv *bool
	steps   []string
}

func newTransitionModel(t *testing.T, mode domain.SessionMode) *transitionModel {
	manager, store, runtime, chat, _ := newTransitionManager(t, mode)
	useFastInterfaceTransitionTimings(manager)
	if mode == domain.SessionModeTUI {
		// The session's terminal is running: the fake reports it alive until a
		// Destroy succeeds.
		runtime.aliveByHandle = map[string]bool{store.sessions["session-1"].Metadata.RuntimeHandleID: true}
		runtime.runtimeOccupied = true
	}
	chatLive := mode == domain.SessionModeChat
	h := &transitionModel{manager: manager, store: store, runtime: runtime, chat: chat, mode: mode, chatLiv: &chatLive}
	h.install(manager)
	return h
}

// install wraps the chat fake so the model knows whether a Chat controller is
// live. A terminal is live while the fake runtime reports any handle alive.
func (h *transitionModel) install(m *Manager) {
	m.chat = liveChat{transitionChat: h.chat, live: h.chatLiv}
}

func (h *transitionModel) terminalLive() bool {
	for _, alive := range h.runtime.aliveByHandle {
		if alive {
			return true
		}
	}
	return false
}

type liveChat struct {
	*transitionChat
	live *bool
}

func (c liveChat) StartChat(ctx context.Context, cfg ChatStart) (ChatStarted, error) {
	started, err := c.transitionChat.StartChat(ctx, cfg)
	if err == nil {
		*c.live = true
	}
	return started, err
}

func (c liveChat) StopChat(ctx context.Context, id domain.SessionID) error {
	err := c.transitionChat.StopChat(ctx, id)
	if err == nil {
		*c.live = false
	}
	return err
}

var errInjected = errors.New("injected failure")

func (h *transitionModel) other() domain.SessionMode {
	if h.mode == domain.SessionModeTUI {
		return domain.SessionModeChat
	}
	return domain.SessionModeTUI
}

// injectFault arms one failure for the next switch and returns a disarm func.
func (h *transitionModel) injectFault(rt *rapid.T) (string, func()) {
	fault := rapid.SampledFrom([]string{"none", "preflight", "target-start", "source-stop"}).Draw(rt, "fault")
	switch fault {
	case "preflight":
		h.chat.preflightErr = errInjected
	case "target-start":
		if h.mode == domain.SessionModeTUI {
			h.chat.startErr = errInjected
		} else {
			h.runtime.createErr = errInjected // the terminal runtime refuses to start
		}
	case "source-stop":
		if h.mode == domain.SessionModeTUI {
			h.runtime.stopErrors = []error{errInjected}
		}
	}
	return fault, func() {
		h.chat.preflightErr, h.chat.startErr, h.runtime.stopErrors, h.runtime.createErr = nil, nil, nil, nil
	}
}

func (h *transitionModel) begin(rt *rapid.T) (domain.SessionInterfaceTransition, bool, string, func()) {
	policy := rapid.SampledFrom([]domain.SessionInterfaceTransitionPolicy{
		domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionInterrupt,
	}).Draw(rt, "policy")
	fault, disarm := h.injectFault(rt)
	target := h.other()
	transition, err := h.manager.StartInterfaceTransition(context.Background(), "session-1", target, policy, domain.SessionInterfaceTransitionHistoryStrict)
	step := fmt.Sprintf("%s->%s policy=%s fault=%s", h.mode, target, policy, fault)
	if err != nil {
		// A refused switch must not have started anything.
		h.steps = append(h.steps, step+" refused: "+err.Error())
		if _, active, getErr := h.store.GetActiveSessionInterfaceTransition(context.Background(), "session-1"); getErr != nil || active {
			rt.Fatalf("%s: refused switch left an active transition (err=%v)\nsteps:\n%s", step, getErr, strings.Join(h.steps, "\n"))
		}
		disarm()
		return domain.SessionInterfaceTransition{}, false, step, func() {}
	}
	return transition, true, step, disarm
}

func (h *transitionModel) settle(rt *rapid.T, transition domain.SessionInterfaceTransition, step string) {
	deadline := time.Now().Add(3 * time.Second)
	for {
		got, ok, err := h.store.GetSessionInterfaceTransition(context.Background(), transition.ID)
		if err != nil {
			rt.Fatal(err)
		}
		if ok && got.Phase.Terminal() {
			h.steps = append(h.steps, fmt.Sprintf("%s -> %s %s", step, got.Phase, got.ErrorCode))
			if got.Phase == domain.SessionInterfaceTransitionCompleted {
				h.mode = transition.TargetMode
			}
			// A cancelled switch reaches its terminal phase before its worker
			// notices; the worker must still exit.
			h.manager.transitionMu.Lock()
			run := h.manager.transitions["session-1"]
			h.manager.transitionMu.Unlock()
			if run != nil {
				select {
				case <-run.done:
				case <-time.After(3 * time.Second):
					rt.Fatalf("%s: the worker kept running after phase %s\nsteps:\n%s", step, got.Phase, strings.Join(h.steps, "\n"))
				}
			}
			return
		}
		if time.Now().After(deadline) {
			phase := domain.SessionInterfaceTransitionPhase("missing")
			if ok {
				phase = got.Phase
			}
			rt.Fatalf("%s: switch never settled (phase %s)\nsteps:\n%s", step, phase, strings.Join(h.steps, "\n"))
		}
		time.Sleep(2 * time.Millisecond)
	}
}

func (h *transitionModel) switchInterface(rt *rapid.T) {
	transition, ok, step, disarm := h.begin(rt)
	defer disarm()
	if ok {
		h.settle(rt, transition, step)
	}
}

func (h *transitionModel) switchAndCancel(rt *rapid.T) {
	transition, ok, step, disarm := h.begin(rt)
	defer disarm()
	if !ok {
		return
	}
	err := h.manager.CancelInterfaceTransition(context.Background(), "session-1")
	if err != nil && !errors.Is(err, ErrInterfaceTransitionNotCancellable) && !errors.Is(err, ErrInterfaceTransitionNotFound) {
		rt.Fatalf("%s: cancel: %v", step, err)
	}
	h.settle(rt, transition, step+" cancel")
}

// restartDaemon builds a new manager over the same store and controllers, as
// a daemon restart does, and runs startup recovery.
func (h *transitionModel) restartDaemon(rt *rapid.T) {
	m := New(Deps{
		Runtime: h.runtime, Agents: singleAgent{agent: transitionAgent{}}, Workspace: &fakeWorkspace{},
		Store: h.store, Messenger: h.store.messenger, Chat: h.chat,
		Lifecycle: &fakeLCM{store: h.store.fakeStore}, LookPath: func(string) (string, error) { return "/bin/true", nil },
		NewLaunchID: func() string { return fmt.Sprintf("restart-%d", len(h.steps)) },
	})
	useFastInterfaceTransitionTimings(m)
	h.install(m)
	h.manager = m
	if _, err := m.recoverInterruptedInterfaceTransitions(context.Background()); err != nil {
		rt.Fatalf("startup recovery: %v\nsteps:\n%s", err, strings.Join(h.steps, "\n"))
	}
	h.steps = append(h.steps, "restart")
}

func (h *transitionModel) checkInvariants(rt *rapid.T) {
	fail := func(format string, args ...any) {
		rt.Fatalf(format+"\nsteps:\n%s", append(args, strings.Join(h.steps, "\n"))...)
	}
	if active, found, err := h.store.GetActiveSessionInterfaceTransition(context.Background(), "session-1"); err != nil {
		fail("read active transition: %v", err)
	} else if found {
		fail("transition %s is still active in phase %s", active.ID, active.Phase)
	}
	rec := h.store.sessions["session-1"]
	if got := domain.NormalizeSessionMode(rec.Mode); got != h.mode {
		fail("session mode = %s, want %s", got, h.mode)
	}
	release, ok := h.manager.AcquireSessionInput("session-1")
	if !ok {
		fail("session input is still closed after the switch settled")
	}
	release()
	wantTUI, wantChat := h.mode == domain.SessionModeTUI, h.mode == domain.SessionModeChat
	if h.terminalLive() != wantTUI || *h.chatLiv != wantChat {
		fail("mode %s with terminal live=%v and chat live=%v", h.mode, h.terminalLive(), *h.chatLiv)
	}
}

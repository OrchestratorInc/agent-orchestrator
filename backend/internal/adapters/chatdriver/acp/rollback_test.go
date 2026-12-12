package acp

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func closeAndResume() acpsdk.InitializeResponse {
	return acpsdk.InitializeResponse{AgentCapabilities: acpsdk.AgentCapabilities{
		SessionCapabilities: acpsdk.SessionCapabilities{
			Close:  &acpsdk.SessionCloseCapabilities{},
			Resume: &acpsdk.SessionResumeCapabilities{},
		},
	}}
}

func runsRollback(supported bool) *Rollback {
	return &Rollback{
		Supported: func(acpsdk.InitializeResponse) bool { return supported },
		Run:       func(context.Context, RollbackRequest) error { return nil },
	}
}

func TestRollbackIsAdvertisedOnlyWhenTheBindingSupportsTheServer(t *testing.T) {
	init := closeAndResume()
	if (&Driver{cfg: Config{}}).sessionCapabilities(init).Has(ports.ChatCapabilityRollback) {
		t.Fatal("rollback advertised without a binding")
	}
	if (&Driver{cfg: Config{Rollback: runsRollback(false)}}).sessionCapabilities(init).Has(ports.ChatCapabilityRollback) {
		t.Fatal("rollback advertised for a server the binding does not support")
	}
	if !(&Driver{cfg: Config{Rollback: runsRollback(true)}}).sessionCapabilities(init).Has(ports.ChatCapabilityRollback) {
		t.Fatal("rollback not advertised for a supported server")
	}
	// The session must be reopened after a rollback, so a server that cannot
	// close and resume it cannot roll back.
	if (&Driver{cfg: Config{Rollback: runsRollback(true)}}).sessionCapabilities(acpsdk.InitializeResponse{}).Has(ports.ChatCapabilityRollback) {
		t.Fatal("rollback advertised for a server without session/close and session/resume")
	}
}

// rollbackTestDriver starts a conversation on a fake agent that can close and
// resume sessions, with run as the binding's rollback.
func rollbackTestDriver(t *testing.T, agent *fakeAgent, run func(context.Context, RollbackRequest) error) (ports.ChatConversation, string) {
	t.Helper()
	caps := closeAndResume().AgentCapabilities
	agent.capabilities = &caps
	driver := New(Config{
		Harness:      domain.HarnessAgy,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		Rollback:     &Rollback{Supported: func(acpsdk.InitializeResponse) bool { return true }, Run: run},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	workspace := t.TempDir()
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: workspace})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = opened.Close() })
	_ = nextEvent(t, opened.Events()) // controller.ready
	return opened, workspace
}

func TestRollbackToMessageReopensTheSessionAfterTheBindingRewinds(t *testing.T) {
	agent := &fakeAgent{}
	var mu sync.Mutex
	var got RollbackRequest
	opened, workspace := rollbackTestDriver(t, agent, func(_ context.Context, req RollbackRequest) error {
		mu.Lock()
		defer mu.Unlock()
		got = req
		return nil
	})
	if !opened.Capabilities().Has(ports.ChatCapabilityRollback) {
		t.Fatal("rollback not advertised")
	}
	rollbacker, ok := opened.(ports.ChatMessageRollbacker)
	if !ok {
		t.Fatalf("%T does not roll back", opened)
	}
	target := ports.ChatRollbackTarget{ProviderTurnID: "turn-2", UserMessages: []string{"second"}}
	if err := rollbacker.RollbackToMessage(context.Background(), target); err != nil {
		t.Fatalf("RollbackToMessage: %v", err)
	}

	mu.Lock()
	request := got
	mu.Unlock()
	if request.SessionID != opened.ProviderConversationID() || request.Target.ProviderTurnID != "turn-2" {
		t.Fatalf("binding request = %+v", request)
	}
	agent.mu.Lock()
	closes, resumes, resumed := agent.closeCalls, agent.resumeCalls, agent.resumeParams
	agent.mu.Unlock()
	if closes != 1 || resumes != 1 {
		t.Fatalf("close/resume calls = %d/%d, want the session closed and resumed once", closes, resumes)
	}
	if string(resumed.SessionId) != request.SessionID || resumed.Cwd != workspace {
		t.Fatalf("resume = %+v, want session %s in %s", resumed, request.SessionID, workspace)
	}
}

func TestRollbackToMessageLeavesTheSessionAloneWhenTheBindingRefuses(t *testing.T) {
	agent := &fakeAgent{}
	refusal := &providerRefusal{err: errors.New("no such turn")}
	opened, _ := rollbackTestDriver(t, agent, func(context.Context, RollbackRequest) error { return refusal })

	err := opened.(ports.ChatMessageRollbacker).RollbackToMessage(context.Background(), ports.ChatRollbackTarget{UserMessages: []string{"x"}})
	if !errors.Is(err, refusal) {
		t.Fatalf("err = %v, want the binding's refusal", err)
	}
	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.closeCalls != 0 || agent.resumeCalls != 0 {
		t.Fatalf("session was reopened after a refused rollback: close %d resume %d", agent.closeCalls, agent.resumeCalls)
	}
}

func TestRollbackToMessageStandsWhenTheSessionCannotBeReopened(t *testing.T) {
	agent := &fakeAgent{blockResume: true}
	opened, _ := rollbackTestDriver(t, agent, func(context.Context, RollbackRequest) error { return nil })

	ctx, cancel := context.WithCancel(context.Background())
	cancel() // the resume blocks until this context ends
	// The agent forgot the turns, so AO must hide them as well.
	if err := opened.(ports.ChatMessageRollbacker).RollbackToMessage(ctx, ports.ChatRollbackTarget{UserMessages: []string{"x"}}); err != nil {
		t.Fatalf("RollbackToMessage = %v, want the rollback to stand", err)
	}
}

func TestRollbackToMessageRefusesWhenUnsupportedOrBusy(t *testing.T) {
	ran := false
	binding := &Rollback{
		Supported: func(acpsdk.InitializeResponse) bool { return true },
		Run:       func(context.Context, RollbackRequest) error { ran = true; return nil },
	}
	unsupported := &conversation{sessionID: "s", capabilities: ports.ChatCapabilities{}, rollback: binding}
	if err := unsupported.RollbackToMessage(context.Background(), ports.ChatRollbackTarget{}); !errors.Is(err, ports.ErrChatCapabilityUnavailable) {
		t.Fatalf("unsupported err = %v", err)
	}
	busy := &conversation{
		sessionID: "s", activeTurn: "turn-1", rollback: binding,
		capabilities: ports.ChatCapabilities{ports.ChatCapabilityRollback: true},
	}
	var refusal interface{ ChatRefusal() bool }
	if err := busy.RollbackToMessage(context.Background(), ports.ChatRollbackTarget{}); !errors.As(err, &refusal) {
		t.Fatalf("busy err = %v, want a refusal", err)
	}
	if ran {
		t.Fatal("the binding ran for a refused rollback")
	}
}

package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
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
		Run:       func(context.Context, RollbackRequest) (RollbackResult, error) { return RollbackResult{}, nil },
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
func rollbackTestDriver(t *testing.T, agent *fakeAgent, run func(context.Context, RollbackRequest) (RollbackResult, error)) (ports.ChatConversation, string) {
	t.Helper()
	caps := closeAndResume().AgentCapabilities
	agent.capabilities = &caps
	driver := New(Config{
		Harness:      domain.HarnessAgy,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		Rollback:     &Rollback{Supported: func(acpsdk.InitializeResponse) bool { return true }, Run: run},
		SessionPreamble: func(cfg LaunchConfig) []acpsdk.ContentBlock {
			return []acpsdk.ContentBlock{acpsdk.TextBlock(cfg.SystemPrompt)}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	workspace := t.TempDir()
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: workspace, SystemPrompt: rollbackStanding})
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
	opened, workspace := rollbackTestDriver(t, agent, func(_ context.Context, req RollbackRequest) (RollbackResult, error) {
		mu.Lock()
		defer mu.Unlock()
		got = req
		return RollbackResult{}, nil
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
	opened, _ := rollbackTestDriver(t, agent, func(context.Context, RollbackRequest) (RollbackResult, error) { return RollbackResult{}, refusal })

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
	opened, _ := rollbackTestDriver(t, agent, func(context.Context, RollbackRequest) (RollbackResult, error) { return RollbackResult{}, nil })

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
		Run: func(context.Context, RollbackRequest) (RollbackResult, error) {
			ran = true
			return RollbackResult{}, nil
		},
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

const rollbackStanding = "STANDING INSTRUCTIONS: be brief."

// leadsWithStanding reports whether a prompt carried the standing instructions.
func leadsWithStanding(prompt []acpsdk.ContentBlock) bool {
	return len(prompt) > 1 && prompt[0].Text != nil && prompt[0].Text.Text == rollbackStanding
}

// The standing instructions ride on the first prompt, so a rollback that takes
// the first turn takes them too: the next prompt must carry them again, and
// only then.
func TestRollbackThatEmptiesTheConversationRearmsTheStandingInstructions(t *testing.T) {
	for _, emptied := range []bool{true, false} {
		t.Run(fmt.Sprintf("emptied=%v", emptied), func(t *testing.T) {
			agent := &fakeAgent{promptNoPermission: true}
			opened, _ := rollbackTestDriver(t, agent, func(context.Context, RollbackRequest) (RollbackResult, error) {
				return RollbackResult{Emptied: emptied}, nil
			})
			if !leadsWithStanding(runOneTurn(t, agent, opened, "first")) {
				t.Fatal("the first prompt did not carry the standing instructions")
			}
			if leadsWithStanding(runOneTurn(t, agent, opened, "second")) {
				t.Fatal("a later prompt carried the standing instructions again")
			}
			if err := opened.(ports.ChatMessageRollbacker).RollbackToMessage(context.Background(),
				ports.ChatRollbackTarget{UserMessages: []string{"first", "second"}}); err != nil {
				t.Fatalf("RollbackToMessage: %v", err)
			}
			if got := leadsWithStanding(runOneTurn(t, agent, opened, "after")); got != emptied {
				t.Fatalf("prompt after rollback carries the standing instructions = %v, want %v", got, emptied)
			}
		})
	}
}

func TestReattachedLiveHostRemembersSessionParametersForRollback(t *testing.T) {
	initialize, err := json.Marshal(acpsdk.InitializeResponse{
		ProtocolVersion: acpsdk.ProtocolVersionNumber,
		AgentCapabilities: acpsdk.AgentCapabilities{
			SessionCapabilities: acpsdk.SessionCapabilities{
				Resume: &acpsdk.SessionResumeCapabilities{},
				Close:  &acpsdk.SessionCloseCapabilities{},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	session, err := json.Marshal(acpsdk.NewSessionResponse{SessionId: "provider-session"})
	if err != nil {
		t.Fatal(err)
	}
	daemon, host := net.Pipe()
	t.Cleanup(func() { _ = host.Close() })
	driver := New(Config{
		Harness: domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true,
		},
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{Command: "fake"}, nil
		},
		Rollback: &Rollback{
			Supported: func(acpsdk.InitializeResponse) bool { return true },
			Run: func(context.Context, RollbackRequest) (RollbackResult, error) {
				return RollbackResult{}, nil
			},
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
		return &persistenthost.Transport{
			Stdin: daemon, Stdout: daemon, Reconnected: true,
			ACPState: &persistenthost.ACPState{
				InitializeResult: initialize, SessionResult: session, SessionID: "provider-session",
			},
		}, nil
	}

	workspace := t.TempDir()
	opened, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "ao-session", DataDir: t.TempDir(), WorkspacePath: workspace,
		ProviderConversationID: "provider-session", ProviderScopeID: "scope",
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	conv := opened.(*conversation)
	t.Cleanup(func() { _ = conv.Close() })

	if !conv.Capabilities()[ports.ChatCapabilityRollback] {
		t.Fatalf("reattached capabilities = %#v", conv.Capabilities())
	}
	conv.mu.Lock()
	params := conv.openedWith
	conv.mu.Unlock()
	if params == nil {
		t.Fatal("reattached conversation forgot how its session was opened; a rollback would stop the provider")
	}
	if params.cwd != workspace {
		t.Fatalf("remembered cwd = %q, want %q", params.cwd, workspace)
	}
}

func TestUnsettledRollbackRefusesPrompts(t *testing.T) {
	agent := &fakeAgent{}
	opened, _ := rollbackTestDriver(t, agent, func(context.Context, RollbackRequest) (RollbackResult, error) {
		return RollbackResult{}, nil
	})
	conv := opened.(*conversation)
	unsettled := errors.New("an earlier rollback is unconfirmed")
	var asked string
	conv.rollback.Unsettled = func(_ LaunchConfig, sessionID string) error {
		asked = sessionID
		return unsettled
	}

	if err := conv.SendBlocked(); !errors.Is(err, ports.ErrChatRollbackUnconfirmed) {
		t.Fatalf("SendBlocked = %v, want unconfirmed rollback", err)
	}
	_, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "next"})
	if !errors.Is(err, ports.ErrChatRollbackUnconfirmed) {
		t.Fatalf("SendTurn err = %v, want unconfirmed rollback", err)
	}
	var refusal interface{ ChatRefusal() bool }
	if !errors.As(err, &refusal) {
		t.Fatalf("SendTurn err = %v, want a refusal", err)
	}
	if asked == "" {
		t.Fatal("binding was not given the session id")
	}

	unsettled = nil
	if err := conv.SendBlocked(); err != nil {
		t.Fatalf("SendBlocked after settling: %v", err)
	}
	if _, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "next"}); err != nil {
		t.Fatalf("SendTurn after settling: %v", err)
	}
}

func TestRollbackRecordedReachesTheBinding(t *testing.T) {
	agent := &fakeAgent{}
	opened, _ := rollbackTestDriver(t, agent, func(context.Context, RollbackRequest) (RollbackResult, error) {
		return RollbackResult{}, nil
	})
	conv := opened.(*conversation)
	var gotSession string
	var gotTarget ports.ChatRollbackTarget
	conv.rollback.Recorded = func(_ LaunchConfig, sessionID string, target ports.ChatRollbackTarget) {
		gotSession, gotTarget = sessionID, target
	}
	target := ports.ChatRollbackTarget{UserMessages: []string{"second"}}
	conv.RollbackRecorded(context.Background(), target)
	if gotSession == "" || len(gotTarget.UserMessages) != 1 {
		t.Fatalf("binding told session %q target %+v", gotSession, gotTarget)
	}

	// A history left apart is refused as diverged, not as unconfirmed.
	conv.rollback.Unsettled = func(LaunchConfig, string) error {
		return fmt.Errorf("%w: roll back further", ports.ErrChatRollbackDiverged)
	}
	_, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "next"})
	if !errors.Is(err, ports.ErrChatRollbackDiverged) || errors.Is(err, ports.ErrChatRollbackUnconfirmed) {
		t.Fatalf("SendTurn err = %v, want diverged", err)
	}
}

func stoppableOptions(model, mode string) []acpsdk.SessionConfigOption {
	return []acpsdk.SessionConfigOption{
		selectConfigOption("model", "Model", "model", model, "launch", "picked", "later"),
		selectConfigOption("mode", "Mode", "mode", mode, "full-access", "ask"),
	}
}

// startStoppableTurn runs a turn that ends only once it is cancelled, with fx's
// production flags. The agent resumes with its launch model unless told otherwise.
func startStoppableTurn(t *testing.T, agent *fakeAgent, terminate ...func() error) (*conversation, string) {
	t.Helper()
	started, cancelled := make(chan struct{}), make(chan struct{})
	caps := closeAndResume().AgentCapabilities
	agent.capabilities = &caps
	agent.newConfig = stoppableOptions("picked", "ask")
	if agent.resumeConfig == nil {
		agent.resumeConfig = stoppableOptions("launch", "ask")
	}
	agent.onCancel = func() { close(cancelled) }
	agent.customPrompt = func(context.Context, acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		close(started)
		<-cancelled
		return acpsdk.PromptResponse{
			StopReason: acpsdk.StopReasonCancelled, Meta: map[string]any{persistenthost.ACPEventIDMetaKey: "acp-host:1"},
		}, nil
	}
	driver := New(Config{
		Harness:      domain.HarnessFX,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		ReopenOnStop: true, SuppressSessionModes: true, PermissionPolicy: StandardPermissionPolicy(),
	}, slog.New(slog.DiscardHandler))
	driver.useTestProcess(func(launch Launch, dir string) (*process, error) {
		proc, err := fakeSpawn(agent)(launch, dir)
		if len(terminate) > 0 {
			proc.terminate = terminate[0]
		}
		return proc, err
	})
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeAcceptEdits,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = opened.Close() })
	conv := opened.(*conversation)
	turn, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "go"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := conv.StartDeferredTurn(turn.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}
	<-started
	return conv, turn.ProviderTurnID
}

func TestStopEndsTheTurnsWorkBeforeItSettles(t *testing.T) {
	for _, tc := range []struct {
		name        string
		explicit    bool
		stale       bool
		ignores     string
		resumes     []acpsdk.SessionConfigOption
		wantResumes int
		wantStopped bool
	}{
		{name: "a daemon interrupt leaves subagents working"},
		{name: "an explicit Stop reopens the session", explicit: true, wantResumes: 1},
		{name: "unknown options stop the provider instead", explicit: true, stale: true, wantStopped: true},
		{name: "a model that does not come back stops the provider", explicit: true, ignores: "model", wantResumes: 1, wantStopped: true},
		{name: "a looser permission mode stops the provider", explicit: true, resumes: stoppableOptions("launch", "full-access"), wantResumes: 1, wantStopped: true},
		{name: "an unstated permission mode stops the provider", explicit: true, resumes: stoppableOptions("launch", "ask")[:1], wantResumes: 1, wantStopped: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			agent := &fakeAgent{ignoreOption: tc.ignores, resumeConfig: tc.resumes}
			conv, turnID := startStoppableTurn(t, agent)
			conv.mu.Lock()
			conv.optionsStale = tc.stale
			conv.mu.Unlock()
			stop := conv.Interrupt
			if tc.explicit {
				stop = conv.StopTurn
			}
			if err := stop(context.Background(), turnID); err != nil {
				t.Fatalf("stop: %v", err)
			}
			settled := collectUntil(t, conv.Events(), func(event ports.ChatEvent) bool { return event.Kind == ports.ChatEventTurnCompleted })
			if last := settled[len(settled)-1]; last.TurnState != domain.TurnStateInterrupted {
				t.Fatalf("turn settled as %q (%v), want interrupted", last.TurnState, last.Err)
			}
			agent.mu.Lock()
			closes, resumes := agent.closeCalls, agent.resumeCalls
			model := agent.options["model"]
			agent.mu.Unlock()
			if resumes != tc.wantResumes || (!tc.wantStopped && closes != tc.wantResumes) {
				t.Fatalf("close/resume calls = %d/%d before the turn settled, want %d", closes, resumes, tc.wantResumes)
			}
			if tc.wantResumes > 0 && model != "picked" {
				t.Fatalf("restored model %q, want the choice made before Stop", model)
			}
			options, err := conv.ListConfigOptions(context.Background())
			if err != nil || slices.ContainsFunc(options, func(option ports.ChatConfigOption) bool { return option.ID == "mode" }) {
				t.Fatalf("options after Stop = %+v, %v; want the mode picker hidden", options, err)
			}
			if conv.NeedsEndpointRefresh() != tc.wantStopped {
				t.Fatalf("needs a new provider = %v, want %v", !tc.wantStopped, tc.wantStopped)
			}
			if tc.wantStopped {
				if err := conv.Hibernate(); err != nil {
					t.Fatalf("Hibernate: %v", err)
				}
			}
			ready := false
			for event := range conv.Events() {
				if ready = event.ControllerState == ports.ChatControllerReady; ready {
					break
				}
			}
			if ready == tc.wantStopped {
				t.Fatalf("controller ready after Stop = %v, want the provider stopped = %v", ready, tc.wantStopped)
			}
		})
	}
}

func TestKeptStopResumesOnlyItsOwnTurn(t *testing.T) {
	conv, turnID := startStoppableTurn(t, &fakeAgent{})
	for turn, resumes := range map[string]bool{"later-turn": false, turnID: true} {
		conv.mu.Lock()
		conv.stopping, conv.stoppedTurn = true, turnID
		kept, err := json.Marshal(conv.rememberedAnnouncedLocked())
		conv.stopping, conv.stoppedTurn, conv.interrupt = false, "", nil
		conv.liveState = &persistenthost.ACPState{ClientState: kept}
		conv.mu.Unlock()
		if err != nil {
			t.Fatal(err)
		}
		conv.resumeStop(context.Background(), turn)
		conv.mu.Lock()
		if got := conv.interrupt != nil; got != resumes {
			t.Errorf("kept Stop resumed for its own turn=%v: %v", resumes, got)
		}
		conv.mu.Unlock()
	}
}

func TestStopHoldsTheTurnUntilTheProviderShutdownIsKnown(t *testing.T) {
	stopping, answer := make(chan struct{}), make(chan error)
	var once sync.Once
	var conv *conversation
	agent := &fakeAgent{resumeConfig: stoppableOptions("launch", "full-access")}
	conv, turnID := startStoppableTurn(t, agent, func() (err error) {
		once.Do(func() {
			close(stopping)
			err = <-answer
			// Like the real host: its socket closes, which withdraws every open request.
			_ = agent.wire.(io.Closer).Close()
			<-conv.conn.Done()
			for open := 1; open > 0; time.Sleep(time.Millisecond) {
				conv.mu.Lock()
				open = len(conv.pending)
				conv.mu.Unlock()
			}
		})
		return err
	})
	ask := func(id string) <-chan error {
		answered := make(chan error, 1)
		go func() {
			_, err := agent.conn.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
				SessionId: acpsdk.SessionId(conv.ProviderConversationID()),
				ToolCall:  acpsdk.ToolCallUpdate{ToolCallId: acpsdk.ToolCallId(id)},
				Options:   []acpsdk.PermissionOption{{OptionId: "allow", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce}},
			})
			answered <- err
		}()
		return answered
	}
	edit := func() bool {
		t.Helper()
		kind := acpsdk.ToolKindEdit
		answer, err := agent.conn.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
			SessionId: acpsdk.SessionId(conv.ProviderConversationID()),
			ToolCall:  acpsdk.ToolCallUpdate{ToolCallId: "edit", Kind: &kind},
			Options:   []acpsdk.PermissionOption{{OptionId: "allow", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce}},
		})
		if err != nil {
			t.Fatalf("edit permission: %v", err)
		}
		return answer.Outcome.Selected != nil
	}
	if !edit() {
		t.Fatal("Accept Edits refused an edit before Stop")
	}
	ask("before-stop")
	requested := collectUntil(t, conv.Events(), func(event ports.ChatEvent) bool { return event.Kind == ports.ChatEventApprovalRequested })
	approval := requested[len(requested)-1].RequestID
	if err := conv.StopTurn(context.Background(), turnID); err != nil {
		t.Fatalf("StopTurn: %v", err)
	}
	<-stopping
	if err := <-ask("while-stopping"); err != nil {
		t.Fatalf("approval asked while stopping: %v", err)
	}
	if edit() {
		t.Fatal("a late edit was allowed after Stop")
	}
	if _, err := conv.SetConfigOption(context.Background(), "model", ports.ChatConfigOptionValue{Select: "later"}); !errors.Is(err, errProviderEnded) {
		t.Fatalf("option change while the provider was being replaced = %v, want it refused", err)
	}
	var events []ports.ChatEvent
	quiet := time.After(50 * time.Millisecond)
	for waiting := true; waiting; {
		select {
		case event := <-conv.Events():
			if event.Kind == ports.ChatEventTurnCompleted || event.Kind == ports.ChatEventApprovalRequested {
				t.Fatalf("%s (%s) while the provider was still stopping", event.Kind, event.TurnState)
			}
			events = append(events, event)
		case <-quiet:
			waiting = false
		}
	}
	answer <- errors.New("host still running")
	settled := append(events, collectUntil(t, conv.Events(), func(event ports.ChatEvent) bool { return event.Kind == ports.ChatEventTurnCompleted })...)
	if !slices.ContainsFunc(settled, func(event ports.ChatEvent) bool {
		return event.Kind == ports.ChatEventApprovalResolved && event.RequestID == approval
	}) {
		t.Fatal("the approval stayed open after Stop, which blocks a new provider")
	}
	last := settled[len(settled)-1]
	if last.TurnState != domain.TurnStateFailed || last.Err == nil || !strings.Contains(last.Err.Error(), "may still be working") {
		t.Fatalf("turn settled as %q (%v), want an unconfirmed stop", last.TurnState, last.Err)
	}
	asking, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if reply, err := conv.RequestInput(asking, ports.ChatInputRequest{Message: "still there?"}); err != nil || reply.Action != ports.ChatInputActionCancel || asking.Err() != nil {
		t.Fatalf("question after an unconfirmed stop = %+v, %v; want it refused at once", reply, err)
	}
}

func TestStopWithdrawsOpenApprovalsBeforeItsPromptReturns(t *testing.T) {
	for name, recordErr := range map[string]error{"answers are recorded": nil, "recording answers fails": errors.New("host is gone")} {
		t.Run(name, func(t *testing.T) { testStopWithdrawsOpenRequests(t, recordErr, false) })
		t.Run(name+" after the turn settled", func(t *testing.T) { testStopWithdrawsOpenRequests(t, recordErr, true) })
	}
}

func testStopWithdrawsOpenRequests(t *testing.T, recordErr error, afterSettling bool) {
	t.Helper()
	recording, record := make(chan struct{}, 2), make(chan struct{})
	agent := &fakeAgent{extension: func(method string, _ json.RawMessage) (any, error) {
		if method == persistenthost.ACPInteractionCommandMethod {
			recording <- struct{}{}
			<-record
			if recordErr != nil {
				return nil, recordErr
			}
		}
		return map[string]string{"eventId": "acp-host:7"}, nil
	}}
	conv, turnID := startStoppableTurn(t, agent, func() error { return nil })
	endPrompt := agent.onCancel
	agent.onCancel = func() {}
	ask := func(id string) (string, <-chan bool) {
		allowed := make(chan bool, 1)
		go func() {
			answer, err := agent.conn.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
				SessionId: acpsdk.SessionId(conv.ProviderConversationID()),
				ToolCall:  acpsdk.ToolCallUpdate{ToolCallId: acpsdk.ToolCallId(id)},
				Options:   []acpsdk.PermissionOption{{OptionId: "allow", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce}},
			})
			allowed <- err != nil || answer.Outcome.Selected != nil
		}()
		events := collectUntil(t, conv.Events(), func(event ports.ChatEvent) bool { return event.Kind == ports.ChatEventApprovalRequested })
		return events[len(events)-1].RequestID, allowed
	}
	allow := func(id string) error {
		return conv.ResolveRequest(context.Background(), id, ports.ChatDecision{ID: "allow"})
	}
	open, openAllowed := ask("open")
	deciding, decidingAllowed := ask("deciding")
	answered := make(chan ports.ChatInputResponse, 1)
	go func() {
		response, _ := conv.RequestInput(context.Background(), ports.ChatInputRequest{Mode: ports.ChatInputModeURL, Message: "open this?"})
		answered <- response
	}()
	asked := collectUntil(t, conv.Events(), func(event ports.ChatEvent) bool { return event.Kind == ports.ChatEventInputRequested })
	answering := asked[len(asked)-1].RequestID
	conv.mu.Lock()
	conv.pendingInputs[answering].turnID = "" // As one asked between turns.
	conv.mu.Unlock()
	decided := make(chan error, 2)
	go func() { decided <- allow(deciding) }()
	go func() {
		decided <- conv.ResolveInput(context.Background(), answering, ports.ChatInputResponse{Action: ports.ChatInputActionAccept})
	}()
	<-recording
	<-recording

	conv.mu.Lock()
	conv.stopping = true
	conv.mu.Unlock()
	if err := allow(open); !errors.Is(err, ports.ErrChatRequestNotPending) {
		t.Fatalf("approving once Stop began = %v, want it refused", err)
	}
	if err := conv.StopTurn(context.Background(), turnID); err != nil {
		t.Fatalf("StopTurn: %v", err)
	}
	if <-openAllowed {
		t.Fatal("an approval opened before Stop still allowed its tool")
	}
	finishRecording := func() {
		t.Helper()
		close(record)
		for range 2 {
			if err := <-decided; err == nil || (recordErr == nil && !errors.Is(err, ports.ErrChatRequestNotPending)) {
				t.Fatalf("answer overtaken by Stop = %v, want it reported as not used", err)
			}
		}
		if <-decidingAllowed {
			t.Fatal("a decision still being recorded when Stop began allowed its tool")
		}
		if response := <-answered; response.Action != ports.ChatInputActionCancel {
			t.Fatalf("an answer still being recorded when Stop began reached the agent: %+v", response)
		}
	}
	if !afterSettling {
		finishRecording()
	}
	edit := func() bool {
		t.Helper()
		kind := acpsdk.ToolKindEdit
		answer, err := agent.conn.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
			SessionId: acpsdk.SessionId(conv.ProviderConversationID()),
			ToolCall:  acpsdk.ToolCallUpdate{ToolCallId: "edit", Kind: &kind},
			Options:   []acpsdk.PermissionOption{{OptionId: "allow", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce}},
		})
		if err != nil {
			t.Fatalf("edit permission: %v", err)
		}
		return answer.Outcome.Selected != nil
	}
	if !conv.endTurnWork(turnID) || edit() {
		t.Fatal("a late edit was allowed between the reopen and the end of the turn")
	}
	endPrompt()
	events := collectUntil(t, conv.Events(), func(event ports.ChatEvent) bool { return event.ControllerState == ports.ChatControllerReady })
	if !edit() {
		t.Fatal("Accept Edits still refused edits after the stopped turn settled")
	}
	round := conv.requestRound
	conv.closeOpenRequests(&interruptAttempt{turnID: turnID})
	if conv.requestRound != round {
		t.Fatal("a Stop that already ended closed requests opened after it")
	}
	if afterSettling {
		finishRecording()
		resolved := 0
		events = append(events, collectUntil(t, conv.Events(), func(event ports.ChatEvent) bool {
			if event.Kind == ports.ChatEventApprovalResolved || event.Kind == ports.ChatEventInputResolved {
				resolved++
			}
			return resolved == 2
		})...)
	}
	for _, id := range []string{open, deciding, answering} {
		if !slices.ContainsFunc(events, func(event ports.ChatEvent) bool {
			return (event.Kind == ports.ChatEventApprovalResolved || event.Kind == ports.ChatEventInputResolved) &&
				event.RequestID == id && !strings.Contains(string(event.Detail), "allow") && !strings.Contains(string(event.Detail), "accept")
		}) {
			t.Fatalf("request %s was not withdrawn by Stop", id)
		}
	}
}

func TestAReplayedAnswerOvertakenByStopIsReportedAsWithdrawn(t *testing.T) {
	conv, _ := startStoppableTurn(t, &fakeAgent{}, func() error { return nil })
	approval := &parkedPermission{ready: make(chan struct{}), result: make(chan string, 1)}
	input := &parkedInput{ready: make(chan struct{}), result: make(chan ports.ChatInputResponse, 1)}
	conv.mu.Lock()
	approval.round, input.round = conv.requestRound, conv.requestRound
	conv.pending["approval"], conv.pendingInputs["input"] = approval, input
	conv.mu.Unlock()
	replayed := make(chan struct{}, 2)
	for _, command := range []persistentInteractionCommand{
		{EventID: "acp-host:1", RequestID: "approval", Kind: persistentInteractionApproval, ProviderPending: true, Decision: &persistentDecision{ID: "allow"}},
		{EventID: "acp-host:2", RequestID: "input", Kind: persistentInteractionInput, ProviderPending: true, Input: &ports.ChatInputResponse{Action: ports.ChatInputActionAccept}},
	} {
		go func() { conv.applyPersistentInteraction(command); replayed <- struct{}{} }()
	}
	for taken := false; !taken; time.Sleep(time.Millisecond) {
		conv.mu.Lock()
		taken = len(conv.pending) == 0 && len(conv.pendingInputs) == 0
		conv.mu.Unlock()
	}
	conv.closeOpenRequests(nil)
	close(approval.ready)
	close(input.ready)
	<-replayed
	<-replayed
	if selected, response := <-approval.result, <-input.result; selected != "" || response.Action != ports.ChatInputActionCancel {
		t.Fatalf("the agent was given %q and %+v after Stop", selected, response)
	}
	resolved := 0
	for _, event := range collectUntil(t, conv.Events(), func(event ports.ChatEvent) bool {
		if event.Kind == ports.ChatEventApprovalResolved || event.Kind == ports.ChatEventInputResolved {
			resolved++
		}
		return resolved == 2
	}) {
		if strings.Contains(string(event.Detail), "allow") || strings.Contains(string(event.Detail), "accept") {
			t.Fatalf("%s reported an answer the agent never got: %s", event.RequestID, event.Detail)
		}
	}
}

func TestAStopIsKeptUntilItsResultIsAcknowledged(t *testing.T) {
	kept := make(chan rememberedClientState, 8)
	agent := &fakeAgent{extension: func(method string, raw json.RawMessage) (any, error) {
		var params struct{ State rememberedClientState }
		if method == persistenthost.ACPClientStateMethod {
			if err := json.Unmarshal(raw, &params); err != nil {
				return nil, err
			}
			kept <- params.State
		}
		return nil, nil
	}}
	conv, turnID := startStoppableTurn(t, agent, func() error { return nil })
	conv.keepsStop = true
	expect := func(when, turn string, workEnded bool) {
		t.Helper()
		select {
		case state := <-kept:
			if state.StoppingTurn != turn || state.StopEndedWork != workEnded {
				t.Fatalf("host kept %+v %s, want turn %q with its work ended = %v", state, when, turn, workEnded)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("host was told nothing %s", when)
		}
	}
	if err := conv.StopTurn(context.Background(), turnID); err != nil {
		t.Fatalf("StopTurn: %v", err)
	}
	settled := collectUntil(t, conv.Events(), func(event ports.ChatEvent) bool { return event.Kind == ports.ChatEventTurnCompleted })
	expect("when Stop began", turnID, false)
	expect("once the session reopened", turnID, true)
	if len(kept) != 0 {
		t.Fatalf("host was told %+v before the result was acknowledged", <-kept)
	}
	if err := conv.AcknowledgeProviderEvent(context.Background(), settled[len(settled)-1].ProviderEventID); err != nil {
		t.Fatalf("AcknowledgeProviderEvent: %v", err)
	}
	expect("after the result was acknowledged", "", false)
}

func TestStopHoldsTheTurnWhileItsSessionReopens(t *testing.T) {
	reopening, resume := make(chan struct{}), make(chan struct{})
	agent := &fakeAgent{onResume: func() { close(reopening); <-resume }}
	conv, turnID := startStoppableTurn(t, agent)
	if err := conv.StopTurn(context.Background(), turnID); err != nil {
		t.Fatalf("StopTurn: %v", err)
	}
	<-reopening
	// ErrChatNoActiveTurn would make the controller settle the turn at once.
	if err := conv.StopTurn(context.Background(), turnID); err != nil {
		t.Fatalf("repeated StopTurn = %v, want the first Stop's outcome", err)
	}
	picked := make(chan error, 1)
	go func() {
		_, err := conv.SetConfigOption(context.Background(), "model", ports.ChatConfigOptionValue{Select: "later"})
		picked <- err
	}()
	select {
	case err := <-picked:
		t.Fatalf("SetConfigOption returned %v while the session was reopening", err)
	case <-time.After(50 * time.Millisecond):
	}
	close(resume)
	if err := <-picked; err != nil {
		t.Fatalf("SetConfigOption: %v", err)
	}
	collectUntil(t, conv.Events(), func(event ports.ChatEvent) bool { return event.Kind == ports.ChatEventTurnCompleted })
	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.options["model"] != "later" {
		t.Fatalf("options after Stop = %v, want the newest model", agent.options)
	}
}

func TestAProviderAStopEndedIsNeverUsedAgain(t *testing.T) {
	t.Run("replaced", func(t *testing.T) { testEndedProvider(t, nil) })
	t.Run("replacement fails", func(t *testing.T) { testEndedProvider(t, errors.New("launch failed")) })
}

func testEndedProvider(t *testing.T, launchErr error) {
	t.Helper()
	kept := make(chan json.RawMessage, 8)
	agent := &fakeAgent{resumeConfig: stoppableOptions("launch", "full-access")}
	agent.extension = func(method string, raw json.RawMessage) (any, error) {
		var params struct{ State json.RawMessage }
		if err := json.Unmarshal(raw, &params); err != nil {
			return nil, err
		}
		if method == persistenthost.ACPClientStateMethod {
			kept <- params.State
		}
		return nil, nil
	}
	conv, turnID := startStoppableTurn(t, agent, func() error { return errors.New("host still running") })
	conv.keepsStop = true
	if err := conv.StopTurn(context.Background(), turnID); err != nil {
		t.Fatalf("StopTurn: %v", err)
	}
	collectUntil(t, conv.Events(), func(event ports.ChatEvent) bool { return event.Kind == ports.ChatEventTurnCompleted })
	state := <-kept
	for waiting := true; waiting; {
		select {
		case state = <-kept:
		case <-time.After(200 * time.Millisecond):
			waiting = false
		}
	}

	initialize, err := json.Marshal(closeAndResume())
	if err != nil {
		t.Fatal(err)
	}
	session, err := json.Marshal(acpsdk.NewSessionResponse{SessionId: "claude-session-1", ConfigOptions: stoppableOptions("launch", "ask")})
	if err != nil {
		t.Fatal(err)
	}
	fresh := &fakeAgent{capabilities: agent.capabilities, resumeConfig: stoppableOptions("launch", "ask")}
	stopErr := errors.New("host still running")
	reattached, replaced := 0, 0
	var received strings.Builder
	driver := New(Config{
		Harness:      domain.HarnessFX,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		ReopenOnStop: true, SuppressSessionModes: true,
	}, slog.New(slog.DiscardHandler))
	driver.useTestProcess(func(launch Launch, dir string) (*process, error) {
		if reattached > 0 && stopErr == nil && replaced == 0 {
			replaced++
			if launchErr != nil {
				return nil, launchErr
			}
			return fakeSpawn(fresh)(launch, dir)
		}
		reattached++
		daemon, host := net.Pipe()
		read := make(chan struct{})
		go func() { defer close(read); _, _ = io.Copy(&received, host) }()
		stop := func() error { _ = daemon.Close(); <-read; return nil }
		return &process{
			stdin: daemon, stdout: daemon, reconnected: true, stop: stop,
			acpState: &persistenthost.ACPState{
				InitializeResult: initialize, SessionResult: session, SessionID: "claude-session-1",
				KeepsClientState: true, ClientState: state,
			},
			terminate: func() error {
				_ = stop()
				if reattached == 3 {
					stopErr = nil
				}
				return stopErr
			},
		}, nil
	})
	resume := func(reconnectOnly bool) (ports.ChatConversation, error) {
		return driver.Resume(context.Background(), ports.ChatResumeConfig{
			SessionID: "ao-session", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
			ProviderConversationID: "claude-session-1", ReconnectOnly: reconnectOnly,
		})
	}
	for _, reconnectOnly := range []bool{false, true} {
		if _, err := resume(reconnectOnly); !errors.Is(err, ports.ErrChatRecoveryInconclusive) {
			t.Fatalf("Resume onto a host that will not stop = %v, want it refused", err)
		}
	}
	next, err := resume(false)
	if launchErr != nil {
		var stopped *ports.ChatStoppedTurnError
		if !errors.As(err, &stopped) || stopped.ProviderTurnID != turnID {
			t.Fatalf("failed replacement = %v, want it to name the stopped turn", err)
		}
		return
	}
	if err != nil {
		t.Fatalf("Resume once the host stopped: %v", err)
	}
	t.Cleanup(func() { _ = next.Close() })
	if stopped, workEnded := next.(*conversation).UnfinishedStop(); stopped != turnID || !workEnded {
		t.Fatalf("replacement remembers Stop of %q, work ended = %v; want %q ended", stopped, workEnded, turnID)
	}
	if received.Len() != 0 || replaced != 1 {
		t.Fatalf("ended host received %q, new hosts = %d; want nothing sent and one replacement", received.String(), replaced)
	}
}

func TestReattachingToAPendingStoppedResult(t *testing.T) {
	t.Run("unfinished work ends with the provider first", func(t *testing.T) {
		testReattachToStoppedResult(t, `{"stoppingTurn":"side-turn"}`, true)
	})
	t.Run("ended work only settles", func(t *testing.T) {
		testReattachToStoppedResult(t, `{"stoppingTurn":"side-turn","stopEndedWork":true}`, false)
	})
}

func testReattachToStoppedResult(t *testing.T, state string, wantEnded bool) {
	t.Helper()
	initialize, err := json.Marshal(closeAndResume())
	if err != nil {
		t.Fatal(err)
	}
	session, err := json.Marshal(acpsdk.NewSessionResponse{SessionId: "claude-session-1", ConfigOptions: stoppableOptions("launch", "ask")})
	if err != nil {
		t.Fatal(err)
	}
	driver := New(Config{
		Harness:      domain.HarnessFX,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		ReopenOnStop: true, SuppressSessionModes: true,
	}, slog.New(slog.DiscardHandler))
	daemon, host := net.Pipe()
	var ended atomic.Bool
	driver.useTestProcess(func(Launch, string) (*process, error) {
		gate := newGatedReader(daemon, false)
		return &process{
			stdin: daemon, stdout: gate, gate: gate, reconnected: true, stop: daemon.Close,
			terminate: func() error { ended.Store(true); return daemon.Close() },
			acpState: &persistenthost.ACPState{
				InitializeResult: initialize, SessionResult: session, SessionID: "claude-session-1", PendingResultEventID: "acp-host:9",
				KeepsClientState: true, ClientState: json.RawMessage(state),
			},
		}, nil
	})
	resumed, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "ao-side", DataDir: t.TempDir(), WorkspacePath: t.TempDir(), ProviderConversationID: "claude-session-1",
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	t.Cleanup(func() { _ = resumed.Close(); _ = host.Close() })
	conv := resumed.(*conversation)
	if got, _ := conv.UnfinishedStop(); got != "side-turn" {
		t.Fatalf("unfinished Stop = %q, want side-turn", got)
	}
	go func() { _, _ = io.Copy(io.Discard, host) }()
	if err := conv.ActivateLiveReconnect(context.Background(), "side-turn"); err != nil {
		t.Fatalf("ActivateLiveReconnect: %v", err)
	}
	if _, err := io.WriteString(host, `{"jsonrpc":"2.0","method":"`+persistenthost.ACPPromptResultMethod+`","params":{"eventId":"acp-host:9","result":{"stopReason":"cancelled"}}}`+"\n"); err != nil {
		t.Fatal(err)
	}
	settled := collectUntil(t, conv.Events(), func(event ports.ChatEvent) bool { return event.Kind == ports.ChatEventTurnCompleted })
	if last := settled[len(settled)-1]; ended.Load() != wantEnded || last.TurnState != domain.TurnStateInterrupted || last.ProviderTurnID != "side-turn" {
		t.Fatalf("provider ended=%v before the turn settled as %+v; want ended=%v and an interrupted turn", ended.Load(), last, wantEnded)
	}
}

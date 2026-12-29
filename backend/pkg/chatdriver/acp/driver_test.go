package acp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver"
)

func TestMain(m *testing.M) {
	if len(os.Args) >= 7 && os.Args[1] == "chat-host" {
		protocol := persistenthost.ProtocolRaw
		fingerprint := ""
		separator := 5
		if os.Args[5] == string(persistenthost.ProtocolACP) {
			protocol = persistenthost.ProtocolACP
			if len(os.Args) > 6 {
				fingerprint = os.Args[6]
			}
			separator = 7
		}
		if len(os.Args) <= separator || os.Args[separator] != "--" {
			os.Exit(2)
		}
		err := persistenthost.Run(context.Background(), persistenthost.Config{
			SessionID: os.Args[2], DataDir: os.Args[3], Workdir: os.Args[4],
			Env: os.Environ(), Argv: os.Args[separator+1:], Protocol: protocol,
			OwnershipFingerprint: fingerprint,
		})
		if err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestPersistentACPProviderHelper(t *testing.T) {
	if os.Getenv("AO_TEST_PERSISTENT_ACP_PROVIDER") != "1" {
		return
	}
	scanner := bufio.NewScanner(os.Stdin)
	var parkedPromptID json.RawMessage
	promptCount := 0
	for scanner.Scan() {
		var request struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if json.Unmarshal(scanner.Bytes(), &request) != nil {
			continue
		}
		if request.Method == "" && string(request.ID) == `"permission-1"` && len(parkedPromptID) > 0 {
			recordPersistentACPCall("permission-response")
			_, _ = fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"persistent-provider-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":" approved"}}}}`)
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}`+"\n", parkedPromptID)
			parkedPromptID = nil
			continue
		}
		recordPersistentACPCall(request.Method)
		switch request.Method {
		case "initialize":
			if os.Getenv("AO_TEST_PERSISTENT_ACP_NO_RESUME") == "1" {
				_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{},"authMethods":[]}}`+"\n", request.ID)
				continue
			}
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"resume":{}}},"authMethods":[]}}`+"\n", request.ID)
		case "session/new":
			if os.Getenv("AO_TEST_PERSISTENT_ACP_BAD_SETUP") == "1" {
				_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{}}`+"\n", request.ID)
				continue
			}
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"persistent-provider-session"}}`+"\n", request.ID)
		case "session/prompt":
			promptCount++
			if promptCount == 1 && os.Getenv("AO_TEST_PERSISTENT_ACP_ERROR") == "1" {
				_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"expired auth","data":"original provider data"}}`+"\n", request.ID)
				continue
			}
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"persistent-provider-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"provider-pid=%d survived"}}}}`+"\n", os.Getpid())
			if os.Getenv("AO_TEST_PERSISTENT_ACP_PERMISSION") == "1" {
				parkedPromptID = append(json.RawMessage(nil), request.ID...)
				recordPersistentACPCall("session/request_permission")
				_, _ = fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","id":"permission-1","method":"session/request_permission","params":{"sessionId":"persistent-provider-session","toolCall":{"toolCallId":"tool-1","title":"Approve restart","kind":"edit"},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},{"optionId":"reject","name":"Reject","kind":"reject_once"}]}}`)
				continue
			}
			time.Sleep(200 * time.Millisecond)
			frames, _ := strconv.Atoi(os.Getenv("AO_TEST_PERSISTENT_ACP_REPLAY_FRAMES"))
			for range frames {
				_, _ = fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"persistent-provider-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"x"}}}}`)
			}
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}`+"\n", request.ID)
		default:
			if len(request.ID) > 0 {
				_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{}}`+"\n", request.ID)
			}
		}
	}
	os.Exit(0)
}

func recordPersistentACPCall(method string) {
	path := os.Getenv("AO_TEST_PERSISTENT_ACP_CALLS")
	if path == "" || method == "" {
		return
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	_, _ = fmt.Fprintln(f, method)
	_ = f.Close()
}

func TestPersistentACPDriverSurvivesRealProcessDetach(t *testing.T) {
	// These are protocol contract tests, not claims of authenticated E2E for
	// every vendor. Each runs the real detached host with a fake ACP process.
	for _, harness := range []domain.AgentHarness{
		domain.HarnessClaudeCode, domain.HarnessCursor, domain.HarnessOpenCode, domain.HarnessOpenCodeV2,
		domain.HarnessDroid, domain.HarnessKimi, domain.HarnessKimchi,
		domain.HarnessPi, domain.HarnessOMP,
	} {
		t.Run(string(harness), func(t *testing.T) { testACPProcessDetach(t, harness, 0) })
	}
}

func TestPersistentACPLargeReplaySurvivesRestarts(t *testing.T) {
	testACPProcessDetach(t, domain.HarnessOpenCode, 6375)
}

func testACPProcessDetach(t *testing.T, harness domain.AgentHarness, replayFrames int) {
	dataDir := t.TempDir()
	workdir := t.TempDir()
	callsPath := filepath.Join(t.TempDir(), "calls.log")
	prepareCalls := 0
	prepareEnv := func(context.Context) (map[string]string, error) {
		prepareCalls++
		return map[string]string{"AO_BROWSER_CAPABILITY": fmt.Sprintf("token-%d", prepareCalls)}, nil
	}
	cfg := Config{
		Harness: harness,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true,
		},
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{
				Command: os.Args[0], Args: []string{"-test.run=TestPersistentACPProviderHelper"},
				Env: map[string]string{
					"AO_TEST_PERSISTENT_ACP_PROVIDER":      "1",
					"AO_TEST_PERSISTENT_ACP_NO_RESUME":     "1",
					"AO_TEST_PERSISTENT_ACP_CALLS":         callsPath,
					"AO_TEST_PERSISTENT_ACP_REPLAY_FRAMES": strconv.Itoa(replayFrames),
				},
			}, nil
		},
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	firstDriver := New(cfg, log)
	first, err := firstDriver.Start(context.Background(), ports.ChatStartConfig{
		SessionID: "persistent-acp-e2e", DataDir: dataDir, WorkspacePath: workdir,
		ProviderScopeID: "scope", PrepareEnv: prepareEnv,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	_ = nextEvent(t, first.Events()) // controller.ready
	ref, err := first.SendTurn(context.Background(), ports.ChatUserMessage{Text: "survive"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := first.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}
	var firstDelta ports.ChatEvent
	for firstDelta.Kind != ports.ChatEventMessageDelta {
		firstDelta = nextEvent(t, first.Events())
	}
	if !strings.Contains(firstDelta.Delta, "provider-pid=") {
		t.Fatalf("first provider delta = %#v", firstDelta)
	}
	if err := first.Close(); err != nil {
		t.Fatalf("detach first daemon: %v", err)
	}

	// Simulate an app update moving/removing the new launch installation and
	// changed desired model/environment. None may prevent live adoption or
	// rewrite provider files/credentials.
	cfg.Launch = func(context.Context, LaunchConfig) (Launch, error) {
		return Launch{}, errors.New("new provider installation is unavailable")
	}
	secondDriver := New(cfg, log)
	second, err := secondDriver.Reconnect(context.Background(), ports.ChatResumeConfig{
		SessionID: "persistent-acp-e2e", DataDir: dataDir, WorkspacePath: workdir,
		ProviderConversationID: "persistent-provider-session", ProviderScopeID: "scope",
		PrepareEnv: prepareEnv, Model: "changed-model", Permissions: ports.PermissionModeAuto,
		Env: map[string]string{"PROVIDER_SETTING": "changed"}, SystemPrompt: "new application instructions",
	})
	if err != nil {
		t.Fatalf("Resume live host: %v", err)
	}
	defer func() { _ = second.(ports.ChatProviderTerminator).Terminate() }()
	if !second.(ports.ChatLiveReconnector).ReconnectedLive() {
		t.Fatal("replacement did not identify the same live ACP process")
	}
	if prepareCalls != 1 {
		t.Fatalf("launch-only environment prepared %d times, want only the initial provider launch", prepareCalls)
	}
	if err := second.(ports.ChatLiveReconnectActivator).ActivateLiveReconnect(context.Background(), ref.ProviderTurnID); err != nil {
		t.Fatalf("activate replacement: %v", err)
	}

	_ = nextEvent(t, second.Events()) // controller.ready reconstructed from cached setup
	if replayFrames > 0 {
		// Hold projection during the burst, just as a restarting daemon can be
		// behind the detached host. Neither connection nor history may be lost.
		time.Sleep(300 * time.Millisecond)
	}
	var replayedDelta, completed ports.ChatEvent
	deltas := 0
	replayTimeout := 5 * time.Second
	if replayFrames > 0 {
		replayTimeout = 30 * time.Second
	}
	deadline := time.After(replayTimeout)
	for completed.Kind != ports.ChatEventTurnCompleted {
		select {
		case event := <-second.Events():
			if event.Kind == ports.ChatEventMessageDelta {
				deltas++
				if event.ProviderEventID == firstDelta.ProviderEventID {
					replayedDelta = event
				}
			}
			if event.Kind == ports.ChatEventTurnCompleted {
				completed = event
			}
		case <-deadline:
			t.Fatal("timed out waiting for detached prompt completion")
		}
	}
	if deltas != replayFrames+1 {
		t.Fatalf("replayed %d deltas, want %d", deltas, replayFrames+1)
	}
	if replayedDelta.Delta != firstDelta.Delta || completed.ProviderTurnID != ref.ProviderTurnID ||
		completed.TurnState != domain.TurnStateCompleted || completed.ProviderEventID == "" {
		t.Fatalf("reconnect events: first=%#v replay=%#v completed=%#v", firstDelta, replayedDelta, completed)
	}
	if err := second.(ports.ChatProviderEventAcknowledger).AcknowledgeProviderEvent(context.Background(), completed.ProviderEventID); err != nil {
		t.Fatalf("acknowledge completion: %v", err)
	}

	if err := second.Close(); err != nil {
		t.Fatal(err)
	}
	third, err := New(cfg, log).Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "persistent-acp-e2e", DataDir: dataDir, WorkspacePath: workdir,
		ProviderConversationID: "persistent-provider-session", ProviderScopeID: "scope",
	})
	if err != nil {
		t.Fatalf("second restart: %v", err)
	}
	defer func() { _ = third.(ports.ChatProviderTerminator).Terminate() }()
	if err := third.(ports.ChatLiveReconnectActivator).ActivateLiveReconnect(context.Background(), ""); err != nil {
		t.Fatalf("completed prompt was not acknowledged before second restart: %v", err)
	}

	calls, err := os.ReadFile(callsPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"initialize", "session/new", "session/prompt"} {
		if got := strings.Count(string(calls), method+"\n"); got != 1 {
			t.Fatalf("provider method %s called %d times; calls:\n%s", method, got, calls)
		}
	}
}

// A prompt attempted before the controller acknowledges the previous terminal
// receipt is refused by the host without a receipt of its own. That refusal must
// not erase the outstanding receipt, or the late ACK is dropped and the host
// refuses every later prompt.
func TestPersistentACPLateAckSurvivesHostLocalPromptRejection(t *testing.T) {
	for _, tc := range []struct {
		name          string
		env           map[string]string
		originalState domain.TurnState
	}{
		{name: "completed original", originalState: domain.TurnStateCompleted},
		{name: "failed original", env: map[string]string{"AO_TEST_PERSISTENT_ACP_ERROR": "1"},
			originalState: domain.TurnStateFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			callsPath := filepath.Join(t.TempDir(), "calls.log")
			env := map[string]string{
				"AO_TEST_PERSISTENT_ACP_PROVIDER": "1",
				"AO_TEST_PERSISTENT_ACP_CALLS":    callsPath,
			}
			for key, value := range tc.env {
				env[key] = value
			}
			driver := New(Config{
				Harness: domain.HarnessOMP,
				Capabilities: ports.ChatCapabilities{
					ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true,
				},
				Launch: func(context.Context, LaunchConfig) (Launch, error) {
					return Launch{
						Command: os.Args[0], Args: []string{"-test.run=TestPersistentACPProviderHelper"}, Env: env,
					}, nil
				},
			}, slog.New(slog.NewTextHandler(io.Discard, nil)))
			conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
				SessionID: "persistent-acp-late-ack", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
				ProviderScopeID: "scope",
			})
			if err != nil {
				t.Fatalf("Start: %v", err)
			}
			defer func() { _ = conv.(ports.ChatProviderTerminator).Terminate() }()
			ack := conv.(ports.ChatProviderEventAcknowledger)
			_ = nextEvent(t, conv.Events()) // controller.ready

			original := runPersistentACPTurn(t, conv)
			if original.TurnState != tc.originalState || original.ProviderEventID == "" {
				t.Fatalf("original terminal = %#v, want %s with a durable receipt", original, tc.originalState)
			}
			replacement := runPersistentACPTurn(t, conv)
			if replacement.TurnState != domain.TurnStateFailed || replacement.ProviderEventID != "" ||
				replacement.Err == nil || !strings.Contains(replacement.Err.Error(), "not acknowledged") {
				t.Fatalf("replacement terminal = %#v, want host-local unacknowledged rejection", replacement)
			}
			if err := ack.AcknowledgeProviderEvent(context.Background(), original.ProviderEventID); err != nil {
				t.Fatalf("acknowledge original: %v", err)
			}
			next := runPersistentACPTurn(t, conv)
			if next.TurnState != domain.TurnStateCompleted || next.ProviderEventID == "" {
				t.Fatalf("turn after late ACK = %#v, want completed", next)
			}
			if err := ack.AcknowledgeProviderEvent(context.Background(), next.ProviderEventID); err != nil {
				t.Fatalf("acknowledge next: %v", err)
			}
			calls, err := os.ReadFile(callsPath)
			if err != nil {
				t.Fatal(err)
			}
			if got := strings.Count(string(calls), "session/prompt\n"); got != 2 {
				t.Fatalf("provider received %d prompts, want original and post-ACK turn only; calls:\n%s", got, calls)
			}
		})
	}
}

// runPersistentACPTurn starts one turn and returns its terminal event once the
// conversation reports it can accept the next turn.
func runPersistentACPTurn(t *testing.T, conv ports.ChatConversation) ports.ChatEvent {
	t.Helper()
	ref, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "turn"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := conv.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}
	var terminal ports.ChatEvent
	for {
		event := nextEvent(t, conv.Events())
		if event.Kind == ports.ChatEventTurnCompleted && event.ProviderTurnID == ref.ProviderTurnID {
			terminal = event
		}
		if terminal.Kind != "" && event.Kind == ports.ChatEventControllerState &&
			event.ControllerState == ports.ChatControllerReady {
			return terminal
		}
	}
}

func TestPersistentACPDriverReplaysOnePermissionAndOriginalResponder(t *testing.T) {
	dataDir := t.TempDir()
	workdir := t.TempDir()
	callsPath := filepath.Join(t.TempDir(), "calls.log")
	cfg := Config{
		Harness: domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityStreaming: true, ports.ChatCapabilityApprovals: true,
			ports.ChatCapabilityResume: true,
		},
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{
				Command: os.Args[0], Args: []string{"-test.run=TestPersistentACPProviderHelper"},
				Env: map[string]string{
					"AO_TEST_PERSISTENT_ACP_PROVIDER":   "1",
					"AO_TEST_PERSISTENT_ACP_PERMISSION": "1",
					"AO_TEST_PERSISTENT_ACP_CALLS":      callsPath,
				},
			}, nil
		},
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	first, err := New(cfg, log).Start(context.Background(), ports.ChatStartConfig{
		SessionID: "persistent-acp-approval", DataDir: dataDir, WorkspacePath: workdir,
		ProviderScopeID: "scope",
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	_ = nextEvent(t, first.Events())
	ref, err := first.SendTurn(context.Background(), ports.ChatUserMessage{Text: "ask"})
	if err != nil {
		t.Fatal(err)
	}
	if err := first.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatal(err)
	}
	var firstApproval ports.ChatEvent
	for firstApproval.Kind != ports.ChatEventApprovalRequested {
		firstApproval = nextEvent(t, first.Events())
	}
	if firstApproval.RequestID == "" {
		t.Fatalf("first approval = %#v", firstApproval)
	}
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	detachSettled := time.After(50 * time.Millisecond)
detachEvents:
	for {
		select {
		case event, ok := <-first.Events():
			if !ok {
				break detachEvents
			}
			if event.Kind == ports.ChatEventApprovalResolved {
				t.Fatalf("daemon detach falsely resolved pending approval: %#v", event)
			}
		case <-detachSettled:
			break detachEvents
		}
	}

	second, err := New(cfg, log).Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "persistent-acp-approval", DataDir: dataDir, WorkspacePath: workdir,
		ProviderConversationID: "persistent-provider-session", ProviderScopeID: "scope",
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer func() { _ = second.(ports.ChatProviderTerminator).Terminate() }()
	if err := second.(ports.ChatLiveReconnectActivator).ActivateLiveReconnect(context.Background(), ref.ProviderTurnID); err != nil {
		t.Fatal(err)
	}
	_ = nextEvent(t, second.Events())
	var replayedApproval ports.ChatEvent
	for replayedApproval.Kind != ports.ChatEventApprovalRequested {
		replayedApproval = nextEvent(t, second.Events())
	}
	if replayedApproval.RequestID != firstApproval.RequestID {
		t.Fatalf("approval identity changed across daemon: %q -> %q",
			firstApproval.RequestID, replayedApproval.RequestID)
	}
	if err := second.ResolveRequest(context.Background(), replayedApproval.RequestID, ports.ChatDecision{ID: "allow"}); err != nil {
		t.Fatalf("resolve replayed approval: %v", err)
	}
	var resolved, completed ports.ChatEvent
	for completed.Kind != ports.ChatEventTurnCompleted {
		event := nextEvent(t, second.Events())
		if event.Kind == ports.ChatEventApprovalResolved {
			resolved = event
		}
		if event.Kind == ports.ChatEventTurnCompleted {
			completed = event
		}
	}
	if resolved.ProviderEventID == "" {
		t.Fatalf("accepted approval has no stable provider event id: %#v", resolved)
	}
	if completed.TurnState != domain.TurnStateCompleted || completed.ProviderTurnID != ref.ProviderTurnID {
		t.Fatalf("completion after approval = %#v", completed)
	}
	if err := second.(ports.ChatProviderEventAcknowledger).AcknowledgeProviderEvent(context.Background(), completed.ProviderEventID); err != nil {
		t.Fatal(err)
	}

	calls, err := os.ReadFile(callsPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{
		"initialize", "session/new", "session/prompt", "session/request_permission", "permission-response",
	} {
		if got := strings.Count(string(calls), method+"\n"); got != 1 {
			t.Fatalf("provider method %s called %d times; calls:\n%s", method, got, calls)
		}
	}
}

func TestPersistentACPResumeRestoresAvailableCommands(t *testing.T) {
	initialize, err := json.Marshal(acpsdk.InitializeResponse{
		ProtocolVersion: acpsdk.ProtocolVersionNumber,
		AgentCapabilities: acpsdk.AgentCapabilities{
			SessionCapabilities: acpsdk.SessionCapabilities{Resume: &acpsdk.SessionResumeCapabilities{}},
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
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
		return &persistenthost.Transport{
			Stdin: daemon, Stdout: daemon, Reconnected: true,
			ACPState: &persistenthost.ACPState{
				InitializeResult: initialize, SessionResult: session, SessionID: "provider-session",
				AvailableCommands: json.RawMessage(`[{"name":"compact","description":"Compact"},{"name":"review","description":"Review the diff","input":{"hint":"scope"}}]`),
			},
		}, nil
	}

	opened, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "ao-session", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
		ProviderConversationID: "provider-session", ProviderScopeID: "scope",
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	conv := opened.(*conversation)
	t.Cleanup(func() { _ = conv.Close() })

	skills, err := conv.ListSkills(context.Background())
	if err != nil {
		t.Fatalf("ListSkills: %v", err)
	}
	if len(skills) != 2 || skills[0].Name != "compact" || skills[1].Name != "review" || skills[1].InputHint != "scope" {
		t.Fatalf("reattached skills = %#v", skills)
	}
	capabilities := conv.Capabilities()
	if !capabilities[ports.ChatCapabilitySkills] || !capabilities[ports.ChatCapabilityCompaction] {
		t.Fatalf("reattached capabilities = %#v", capabilities)
	}
}

func TestPersistentACPResumeAdoptsLivePromptWithoutSecondSetup(t *testing.T) {
	initialize, err := json.Marshal(acpsdk.InitializeResponse{
		ProtocolVersion: acpsdk.ProtocolVersionNumber,
		AgentCapabilities: acpsdk.AgentCapabilities{
			SessionCapabilities: acpsdk.SessionCapabilities{Resume: &acpsdk.SessionResumeCapabilities{}},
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
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
		return &persistenthost.Transport{
			Stdin: daemon, Stdout: daemon, Reconnected: true,
			ACPState: &persistenthost.ACPState{
				InitializeResult: initialize, SessionResult: session,
				SessionID: "provider-session", ActivePrompt: true,
			},
		}, nil
	}

	opened, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "ao-session", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
		ProviderConversationID: "provider-session", ProviderScopeID: "scope",
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	conv := opened.(*conversation)
	t.Cleanup(func() { _ = conv.Close() })

	// The replacement SDK must not write initialize or session/resume. Its reader
	// also remains gated until the durable provider turn is installed.
	_ = host.SetReadDeadline(time.Now().Add(40 * time.Millisecond))
	probe := make([]byte, 1)
	if _, err := host.Read(probe); err == nil {
		t.Fatal("replacement ACP client wrote setup traffic before activation")
	}
	_ = host.SetReadDeadline(time.Time{})
	if err := conv.ActivateLiveReconnect(context.Background(), "durable-turn"); err != nil {
		t.Fatalf("ActivateLiveReconnect: %v", err)
	}

	go func() {
		_, _ = fmt.Fprintln(host, `{"jsonrpc":"2.0","method":"session/update","params":{"_meta":{"ao.persistentEventId":"acp-host:1"},"sessionId":"provider-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"survived"}}}}`)
		_, _ = fmt.Fprintln(host, `{"jsonrpc":"2.0","method":"_ao/persistent_prompt_result","params":{"eventId":"acp-host:2","result":{"stopReason":"end_turn","_meta":{"ao.persistentEventId":"acp-host:2"}}}}`)
	}()

	ready := nextEvent(t, conv.Events())
	if ready.Kind != ports.ChatEventControllerState {
		t.Fatalf("setup event = %#v", ready)
	}
	delta := nextEvent(t, conv.Events())
	if delta.Kind != ports.ChatEventMessageDelta || delta.Delta != "survived" ||
		delta.ProviderTurnID != "durable-turn" || delta.ProviderEventID != "acp-host:1:0" {
		t.Fatalf("replayed delta = %#v", delta)
	}
	completed := nextEvent(t, conv.Events())
	for completed.Kind != ports.ChatEventTurnCompleted {
		completed = nextEvent(t, conv.Events())
	}
	if completed.ProviderTurnID != "durable-turn" || completed.TurnState != domain.TurnStateCompleted ||
		completed.ProviderEventID != "acp-host:2" {
		t.Fatalf("replayed completion = %#v", completed)
	}
	ackResult := make(chan []byte, 1)
	go func() {
		ack, _ := bufio.NewReader(host).ReadBytes('\n')
		ackResult <- ack
	}()
	if err := conv.AcknowledgeProviderEvent(context.Background(), completed.ProviderEventID); err != nil {
		t.Fatalf("acknowledge: %v", err)
	}
	select {
	case ack := <-ackResult:
		if !strings.Contains(string(ack), "_ao/persistent_prompt_ack") {
			t.Fatalf("host ack = %q", ack)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for host ack")
	}
}

func TestPersistentACPReplayAppliesAcceptedPermissionCommand(t *testing.T) {
	initialize, err := json.Marshal(acpsdk.InitializeResponse{
		ProtocolVersion: acpsdk.ProtocolVersionNumber,
		AgentCapabilities: acpsdk.AgentCapabilities{
			SessionCapabilities: acpsdk.SessionCapabilities{Resume: &acpsdk.SessionResumeCapabilities{}},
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
			ports.ChatCapabilityStreaming: true, ports.ChatCapabilityApprovals: true,
			ports.ChatCapabilityResume: true,
		},
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{Command: "fake"}, nil
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
		return &persistenthost.Transport{
			Stdin: daemon, Stdout: daemon, Reconnected: true,
			ACPState: &persistenthost.ACPState{
				InitializeResult: initialize, SessionResult: session,
				SessionID: "provider-session", ActivePrompt: true,
			},
		}, nil
	}

	opened, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "ao-session", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
		ProviderConversationID: "provider-session", ProviderScopeID: "scope",
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	conv := opened.(*conversation)
	t.Cleanup(func() { _ = conv.Close() })
	if err := conv.ActivateLiveReconnect(context.Background(), "durable-turn"); err != nil {
		t.Fatalf("ActivateLiveReconnect: %v", err)
	}

	go func() {
		_, _ = fmt.Fprintln(host, `{"jsonrpc":"2.0","id":"permission-1","method":"session/request_permission","params":{"_meta":{"ao.persistentRequestId":"acp-request:1"},"sessionId":"provider-session","toolCall":{"toolCallId":"tool-1","title":"Approve"},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"}]}}`)
		_, _ = fmt.Fprintln(host, `{"jsonrpc":"2.0","method":"_ao/persistent_interaction_command","params":{"eventId":"acp-host:2","requestId":"acp-request:1","kind":"approval","providerPending":true,"decision":{"id":"allow"}}}`)
	}()

	_ = nextEvent(t, conv.Events()) // controller.ready
	requested := nextEvent(t, conv.Events())
	if requested.Kind != ports.ChatEventApprovalRequested || requested.RequestID != "acp-request:1" {
		t.Fatalf("requested event = %#v", requested)
	}
	resolved := nextEvent(t, conv.Events())
	if resolved.Kind != ports.ChatEventApprovalResolved || resolved.RequestID != requested.RequestID ||
		resolved.ProviderEventID != "acp-host:2" || !bytes.Contains(resolved.Detail, []byte(`"decision":"allow"`)) {
		t.Fatalf("resolved event = %#v", resolved)
	}

	if err := host.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	response, err := bufio.NewReader(host).ReadBytes('\n')
	if err != nil {
		t.Fatalf("provider permission response: %v", err)
	}
	if !bytes.Contains(response, []byte(`"id":"permission-1"`)) ||
		!bytes.Contains(response, []byte(`"optionId":"allow"`)) {
		t.Fatalf("provider permission response = %s", response)
	}
}

func TestPersistentACPReconnectAcknowledgesAlreadyCommittedPrompt(t *testing.T) {
	initialize, err := json.Marshal(acpsdk.InitializeResponse{
		ProtocolVersion: acpsdk.ProtocolVersionNumber,
		AgentCapabilities: acpsdk.AgentCapabilities{
			SessionCapabilities: acpsdk.SessionCapabilities{Resume: &acpsdk.SessionResumeCapabilities{}},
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
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityResume: true},
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{Command: "fake"}, nil
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
		return &persistenthost.Transport{
			Stdin: daemon, Stdout: daemon, Reconnected: true,
			ACPState: &persistenthost.ACPState{
				InitializeResult: initialize, SessionResult: session,
				SessionID: "provider-session", PendingResultEventID: "acp-host:9",
			},
		}, nil
	}

	opened, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "ao-session", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
		ProviderConversationID: "provider-session",
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	conv := opened.(*conversation)
	t.Cleanup(func() { _ = conv.Close() })

	replayDone := make(chan error, 1)
	go func() {
		_, writeErr := fmt.Fprintln(host, `{"jsonrpc":"2.0","method":"_ao/persistent_prompt_result","params":{"eventId":"acp-host:9","result":{"stopReason":"end_turn"}}}`)
		replayDone <- writeErr
	}()
	ackResult := make(chan []byte, 1)
	go func() {
		ack, _ := bufio.NewReader(host).ReadBytes('\n')
		ackResult <- ack
	}()

	// No durable running turn means the terminal event was already committed.
	// Reconnect must close the commit/ACK crash window without projecting it a
	// second time or becoming permanently unrecoverable.
	if err := conv.ActivateLiveReconnect(context.Background(), ""); err != nil {
		t.Fatalf("ActivateLiveReconnect: %v", err)
	}
	select {
	case ack := <-ackResult:
		if !strings.Contains(string(ack), `"eventId":"acp-host:9"`) {
			t.Fatalf("ack = %s", ack)
		}
	case <-time.After(time.Second):
		t.Fatal("committed prompt result was not acknowledged")
	}
	if err := <-replayDone; err != nil {
		t.Fatalf("write replay: %v", err)
	}
	ready := nextEvent(t, conv.Events())
	if ready.Kind != ports.ChatEventControllerState || ready.ControllerState != ports.ChatControllerReady {
		t.Fatalf("setup event = %#v", ready)
	}
	select {
	case event := <-conv.Events():
		if event.Kind == ports.ChatEventTurnCompleted {
			t.Fatalf("already committed result projected again: %#v", event)
		}
	case <-time.After(100 * time.Millisecond):
	}
}

type fakeAgent struct {
	conn *acpsdk.AgentSideConnection
	// wire is the agent's end of the connection, for a frame the SDK will not
	// send, such as a notification whose method has no "_" prefix.
	wire io.Writer

	mu                sync.Mutex
	initParams        acpsdk.InitializeRequest
	authMethods       []string
	capabilities      *acpsdk.AgentCapabilities
	initErr           error
	newParams         acpsdk.NewSessionRequest
	loadParams        acpsdk.LoadSessionRequest
	resumeParams      acpsdk.ResumeSessionRequest
	forkParams        acpsdk.UnstableForkSessionRequest
	forkID            string
	forkErr           error
	forkCalls         int
	onFork            func(context.Context) error
	deletedForks      []string
	loadUpdates       []acpsdk.SessionUpdate
	loadUpdateBatches [][]acpsdk.SessionUpdate
	blockLoadCall     int
	blockResume       bool
	blockInitialize   bool
	onInitialize      func()
	loadStarted       chan struct{}
	failLoadFrom      int   // LoadSession calls >= this number return failLoadErr
	failLoadErr       error // the SDK coerces a plain error into -32603
	// rejectReload answers a session/load of an already loaded, unclosed
	// session with Copilot's "already loaded" error.
	rejectReload        bool
	sessionOpen         bool
	closeCalls          int
	onCloseSession      func(acpsdk.SessionId) error
	loadCalls           int
	resumeCalls         int
	promptParams        acpsdk.PromptRequest
	promptNoPermission  bool
	elicitation         *acpsdk.UnstableCreateElicitationRequest
	elicitationResponse acpsdk.UnstableCreateElicitationResponse
	promptErr           error
	promptResponse      *acpsdk.PromptResponse
	promptBlock         bool
	promptStarted       chan struct{}
	cancelErr           error
	cancelCalls         int
	onCancel            func()
	customPrompt        func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error)
	// agentInfo, when set, is reported as the handshake's agentInfo.
	agentInfo          *acpsdk.Implementation
	mode               string
	modeNotFound       bool // SetSessionMode returns -32601
	autoRefusal        string
	modeRequiresOption SessionOption
	configNotFound     bool // SetSessionConfigOption returns -32601
	configErr          error
	rejectOptionID     string
	newSessionUpdates  []acpsdk.SessionUpdate
	// afterNewSession sends notifications concurrently with the session/new response.
	afterNewSession     func(conn *acpsdk.AgentSideConnection)
	options             map[string]string
	newConfig           []acpsdk.SessionConfigOption
	newModes            *acpsdk.SessionModeState
	setConfig           []acpsdk.SessionConfigOption
	setCalls            int
	steering            bool
	steerText           string
	steerPrompt         []acpsdk.ContentBlock
	steerMeta           map[string]any
	steerOut            string
	steerMethodNotFound bool // HandleExtensionMethod returns -32601 for steering
	steerExtensionErr   error
	// extension, when set, answers every agent extension method instead of
	// the default _session/steering handler.
	extension func(method string, raw json.RawMessage) (any, error)
	// initMeta, when set, replaces the initialize response's top-level _meta.
	initMeta map[string]any
}

type legacyKimiAgent struct {
	mu                 sync.Mutex
	currentModel       string
	availableModels    []legacyModelInfo
	rejectUnknownModel bool
	model              string
	modelCalls         int
	mode               string
	modeCalls          int
	configCalls        int
	// acceptConfig makes session/set_config_option succeed and record the
	// applied value in configs instead of answering method-not-found.
	acceptConfig bool
	configs      map[string]string
}

func fakeLegacyKimiSpawn(agent *legacyKimiAgent) spawnFunc {
	return func(Launch, string) (*process, error) {
		clientToAgentR, clientToAgentW := io.Pipe()
		agentToClientR, agentToClientW := io.Pipe()
		go serveLegacyKimi(agent, clientToAgentR, agentToClientW)
		var once sync.Once
		return &process{
			stdin: clientToAgentW, stdout: agentToClientR,
			stop: func() error {
				once.Do(func() {
					_ = clientToAgentW.Close()
					_ = clientToAgentR.Close()
					_ = agentToClientW.Close()
					_ = agentToClientR.Close()
				})
				return nil
			},
		}, nil
	}
}

func serveLegacyKimi(agent *legacyKimiAgent, in io.Reader, out io.Writer) {
	decoder := json.NewDecoder(in)
	encoder := json.NewEncoder(out)
	for {
		var request struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if err := decoder.Decode(&request); err != nil {
			return
		}
		result := any(map[string]any{})
		var responseError any
		switch request.Method {
		case "initialize":
			result = map[string]any{
				"protocolVersion": acpsdk.ProtocolVersionNumber,
				"agentCapabilities": map[string]any{
					"sessionCapabilities": map[string]any{"resume": map[string]any{}},
				},
			}
		case "session/new", "session/resume":
			currentModel := agent.currentModel
			availableModels := agent.availableModels
			if currentModel == "" {
				currentModel = "kimi-code/kimi-for-coding"
			}
			if len(availableModels) == 0 {
				availableModels = []legacyModelInfo{{
					ModelID: "kimi-code/kimi-for-coding", Name: "Kimi for Coding",
				}}
			}
			result = map[string]any{
				"sessionId": "kimi-session-1",
				"models": map[string]any{
					"currentModelId":  currentModel,
					"availableModels": availableModels,
				},
				"modes": map[string]any{
					"currentModeId": "default",
					"availableModes": []map[string]any{{
						"id": "default", "name": "Default", "description": "The default mode.",
					}},
				},
			}
		case "session/set_model":
			var params struct {
				ModelID string `json:"modelId"`
			}
			_ = json.Unmarshal(request.Params, &params)
			agent.mu.Lock()
			accepted := !agent.rejectUnknownModel
			for _, model := range agent.availableModels {
				accepted = accepted || model.ModelID == params.ModelID
			}
			if accepted {
				agent.model = params.ModelID
				agent.modelCalls++
			} else {
				responseError = map[string]any{
					"code": -32602, "message": "Invalid params",
					"data": map[string]any{"message": "Invalid model value: " + params.ModelID},
				}
			}
			agent.mu.Unlock()
		case "session/set_mode":
			var params struct {
				ModeID string `json:"modeId"`
			}
			_ = json.Unmarshal(request.Params, &params)
			agent.mu.Lock()
			agent.mode = params.ModeID
			agent.modeCalls++
			agent.mu.Unlock()
		case "session/set_config_option":
			var params struct {
				ConfigID string `json:"configId"`
				Value    any    `json:"value"`
			}
			_ = json.Unmarshal(request.Params, &params)
			agent.mu.Lock()
			agent.configCalls++
			if agent.acceptConfig {
				if agent.configs == nil {
					agent.configs = make(map[string]string)
				}
				agent.configs[params.ConfigID] = fmt.Sprint(params.Value)
				result = map[string]any{"configOptions": []any{}}
			} else {
				responseError = map[string]any{"code": -32601, "message": "Method not found"}
			}
			agent.mu.Unlock()
		default:
			responseError = map[string]any{"code": -32601, "message": "Method not found"}
		}
		response := map[string]any{"jsonrpc": "2.0", "id": request.ID}
		if responseError != nil {
			response["error"] = responseError
		} else {
			response["result"] = result
		}
		if err := encoder.Encode(response); err != nil {
			return
		}
	}
}

var _ acpsdk.Agent = (*fakeAgent)(nil)

func (a *fakeAgent) Authenticate(_ context.Context, params acpsdk.AuthenticateRequest) (acpsdk.AuthenticateResponse, error) {
	a.mu.Lock()
	a.authMethods = append(a.authMethods, params.MethodId)
	a.mu.Unlock()
	return acpsdk.AuthenticateResponse{}, nil
}
func (a *fakeAgent) Initialize(ctx context.Context, params acpsdk.InitializeRequest) (acpsdk.InitializeResponse, error) {
	a.mu.Lock()
	a.initParams = params
	initErr := a.initErr
	caps := a.capabilities
	agentInfo := a.agentInfo
	block := a.blockInitialize
	onInitialize := a.onInitialize
	a.mu.Unlock()
	if onInitialize != nil {
		onInitialize()
	}
	if block {
		<-ctx.Done()
		return acpsdk.InitializeResponse{}, ctx.Err()
	}
	if initErr != nil {
		return acpsdk.InitializeResponse{}, initErr
	}
	meta := map[string]any(nil)
	if a.steering {
		meta = map[string]any{"steering": map[string]any{"supported": true}}
	}
	if a.initMeta != nil {
		meta = a.initMeta
	}
	defaultCaps := acpsdk.AgentCapabilities{
		SessionCapabilities: acpsdk.SessionCapabilities{Resume: &acpsdk.SessionResumeCapabilities{}},
	}
	if caps != nil {
		defaultCaps = *caps
	}
	return acpsdk.InitializeResponse{
		ProtocolVersion:   acpsdk.ProtocolVersionNumber,
		Meta:              meta,
		AgentCapabilities: defaultCaps,
		AgentInfo:         agentInfo,
	}, nil
}

func (a *fakeAgent) HandleExtensionMethod(_ context.Context, method string, raw json.RawMessage) (any, error) {
	a.mu.Lock()
	extension := a.extension
	a.mu.Unlock()
	if extension != nil {
		return extension(method, raw)
	}
	if method != steeringMethod {
		return nil, acpsdk.NewMethodNotFound(method)
	}
	a.mu.Lock()
	methodNotFound := a.steerMethodNotFound
	extensionErr := a.steerExtensionErr
	a.mu.Unlock()
	if methodNotFound {
		return nil, acpsdk.NewMethodNotFound(method)
	}
	if extensionErr != nil {
		return nil, extensionErr
	}
	var params struct {
		Prompt []acpsdk.ContentBlock `json:"prompt"`
		Meta   map[string]any        `json:"_meta"`
	}
	if err := json.Unmarshal(raw, &params); err != nil {
		return nil, err
	}
	text := ""
	if len(params.Prompt) > 0 && params.Prompt[0].Text != nil {
		text = params.Prompt[0].Text.Text
	}
	a.mu.Lock()
	a.steerText = text
	a.steerPrompt = append([]acpsdk.ContentBlock(nil), params.Prompt...)
	a.steerMeta = params.Meta
	outcome := a.steerOut
	a.mu.Unlock()
	if outcome == "" {
		outcome = "injected"
	}
	return steeringResponse{Outcome: outcome}, nil
}
func (a *fakeAgent) Logout(context.Context, acpsdk.LogoutRequest) (acpsdk.LogoutResponse, error) {
	return acpsdk.LogoutResponse{}, nil
}
func (a *fakeAgent) Cancel(context.Context, acpsdk.CancelNotification) error {
	a.mu.Lock()
	a.cancelCalls++
	err := a.cancelErr
	onCancel := a.onCancel
	a.mu.Unlock()
	if onCancel != nil {
		onCancel()
	}
	return err
}
func (a *fakeAgent) CloseSession(_ context.Context, req acpsdk.CloseSessionRequest) (acpsdk.CloseSessionResponse, error) {
	a.mu.Lock()
	a.closeCalls++
	a.sessionOpen = false
	onClose := a.onCloseSession
	a.mu.Unlock()
	if onClose != nil {
		return acpsdk.CloseSessionResponse{}, onClose(req.SessionId)
	}
	return acpsdk.CloseSessionResponse{}, nil
}
func (a *fakeAgent) ListSessions(context.Context, acpsdk.ListSessionsRequest) (acpsdk.ListSessionsResponse, error) {
	return acpsdk.ListSessionsResponse{}, nil
}
func (a *fakeAgent) NewSession(ctx context.Context, params acpsdk.NewSessionRequest) (acpsdk.NewSessionResponse, error) {
	a.mu.Lock()
	a.newParams = params
	updates := append([]acpsdk.SessionUpdate(nil), a.newSessionUpdates...)
	a.mu.Unlock()
	for _, update := range updates {
		if err := a.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: "claude-session-1", Update: update}); err != nil {
			return acpsdk.NewSessionResponse{}, err
		}
	}
	if a.afterNewSession != nil {
		go a.afterNewSession(a.conn)
	}
	return acpsdk.NewSessionResponse{SessionId: "claude-session-1", ConfigOptions: a.newConfig, Modes: a.newModes}, nil
}
func (a *fakeAgent) ResumeSession(ctx context.Context, params acpsdk.ResumeSessionRequest) (acpsdk.ResumeSessionResponse, error) {
	a.mu.Lock()
	a.resumeParams = params
	a.resumeCalls++
	block := a.blockResume
	a.mu.Unlock()
	if block {
		<-ctx.Done()
		return acpsdk.ResumeSessionResponse{}, ctx.Err()
	}
	return acpsdk.ResumeSessionResponse{}, nil
}
func (a *fakeAgent) UnstableForkSession(ctx context.Context, params acpsdk.UnstableForkSessionRequest) (acpsdk.UnstableForkSessionResponse, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.forkParams = params
	a.forkCalls++
	if a.onFork != nil {
		if err := a.onFork(ctx); err != nil {
			return acpsdk.UnstableForkSessionResponse{}, err
		}
	}
	return acpsdk.UnstableForkSessionResponse{SessionId: acpsdk.SessionId(a.forkID)}, a.forkErr
}
func (a *fakeAgent) UnstableDeleteSession(_ context.Context, params acpsdk.UnstableDeleteSessionRequest) (acpsdk.UnstableDeleteSessionResponse, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.deletedForks = append(a.deletedForks, string(params.SessionId))
	return acpsdk.UnstableDeleteSessionResponse{}, nil
}
func (a *fakeAgent) LoadSession(ctx context.Context, params acpsdk.LoadSessionRequest) (acpsdk.LoadSessionResponse, error) {
	a.mu.Lock()
	a.loadParams = params
	a.loadCalls++
	loadCall := a.loadCalls
	updates := append([]acpsdk.SessionUpdate(nil), a.loadUpdates...)
	if batch := a.loadCalls - 1; batch < len(a.loadUpdateBatches) {
		updates = append([]acpsdk.SessionUpdate(nil), a.loadUpdateBatches[batch]...)
	}
	block := a.blockLoadCall == loadCall
	started := a.loadStarted
	failLoad := a.failLoadFrom > 0 && loadCall >= a.failLoadFrom
	failLoadErr := a.failLoadErr
	if a.rejectReload && a.sessionOpen {
		a.mu.Unlock()
		return acpsdk.LoadSessionResponse{}, acpsdk.NewInvalidParams("Session " + string(params.SessionId) + " is already loaded")
	}
	a.sessionOpen = true
	a.mu.Unlock()
	if failLoad {
		return acpsdk.LoadSessionResponse{}, failLoadErr
	}
	if block {
		if started != nil {
			close(started)
		}
		<-ctx.Done()
		return acpsdk.LoadSessionResponse{}, ctx.Err()
	}
	for _, update := range updates {
		if err := a.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update}); err != nil {
			return acpsdk.LoadSessionResponse{}, err
		}
	}
	return acpsdk.LoadSessionResponse{}, nil
}
func (a *fakeAgent) SetSessionConfigOption(_ context.Context, params acpsdk.SetSessionConfigOptionRequest) (acpsdk.SetSessionConfigOptionResponse, error) {
	a.mu.Lock()
	a.setCalls++
	if a.rejectOptionID != "" && params.ValueId != nil && string(params.ValueId.ConfigId) == a.rejectOptionID {
		a.mu.Unlock()
		return acpsdk.SetSessionConfigOptionResponse{}, acpsdk.NewInvalidParams(map[string]any{"error": "value not offered"})
	}
	if a.configErr != nil {
		err := a.configErr
		a.mu.Unlock()
		return acpsdk.SetSessionConfigOptionResponse{}, err
	}
	if a.configNotFound {
		a.mu.Unlock()
		return acpsdk.SetSessionConfigOptionResponse{}, acpsdk.NewMethodNotFound("session/set_config_option")
	}
	if params.ValueId != nil {
		if a.options == nil {
			a.options = make(map[string]string)
		}
		a.options[string(params.ValueId.ConfigId)] = string(params.ValueId.Value)
	}
	if params.Boolean != nil {
		if a.options == nil {
			a.options = make(map[string]string)
		}
		a.options[string(params.Boolean.ConfigId)] = fmt.Sprintf("%t", params.Boolean.Value)
	}
	response := append([]acpsdk.SessionConfigOption(nil), a.setConfig...)
	a.mu.Unlock()
	return acpsdk.SetSessionConfigOptionResponse{ConfigOptions: response}, nil
}
func (a *fakeAgent) SetSessionMode(_ context.Context, params acpsdk.SetSessionModeRequest) (acpsdk.SetSessionModeResponse, error) {
	a.mu.Lock()
	if required := a.modeRequiresOption; required.ID != "" && a.options[required.ID] != required.Value {
		a.mu.Unlock()
		return acpsdk.SetSessionModeResponse{}, acpsdk.NewInternalError(map[string]any{
			"details": "Mode auto is not available in this session",
		})
	}
	if a.modeNotFound {
		a.mu.Unlock()
		return acpsdk.SetSessionModeResponse{}, acpsdk.NewMethodNotFound("session/set_mode")
	}
	if a.autoRefusal != "" && params.ModeId == "auto" {
		defer a.mu.Unlock()
		return acpsdk.SetSessionModeResponse{}, acpsdk.NewInternalError(map[string]any{
			"details": "Cannot set permission mode to auto: " + a.autoRefusal,
		})
	}
	a.mode = string(params.ModeId)
	a.mu.Unlock()
	return acpsdk.SetSessionModeResponse{}, nil
}
func (a *fakeAgent) Prompt(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
	a.mu.Lock()
	a.promptParams = params
	promptNoPermission := a.promptNoPermission
	elicitation := a.elicitation
	promptErr := a.promptErr
	promptResponse := a.promptResponse
	promptBlock := a.promptBlock
	promptStarted := a.promptStarted
	customPrompt := a.customPrompt
	a.mu.Unlock()
	if customPrompt != nil {
		return customPrompt(ctx, params)
	}
	if promptErr != nil {
		return acpsdk.PromptResponse{}, promptErr
	}
	if promptResponse != nil {
		return *promptResponse, nil
	}
	if promptBlock {
		if promptStarted != nil {
			select {
			case promptStarted <- struct{}{}:
			default:
			}
		}
		<-ctx.Done()
		return acpsdk.PromptResponse{}, ctx.Err()
	}
	if elicitation != nil {
		response, err := a.conn.UnstableCreateElicitation(ctx, *elicitation)
		a.mu.Lock()
		a.elicitationResponse = response
		a.mu.Unlock()
		if err != nil {
			return acpsdk.PromptResponse{}, err
		}
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	if promptNoPermission {
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	_ = a.conn.SessionUpdate(ctx, acpsdk.SessionNotification{
		SessionId: params.SessionId,
		Update:    acpsdk.UpdateAgentMessageText("working"),
	})
	permission, err := a.conn.RequestPermission(ctx, acpsdk.RequestPermissionRequest{
		SessionId: params.SessionId,
		ToolCall: acpsdk.ToolCallUpdate{
			ToolCallId: "tool-1", Title: acpsdk.Ptr("Edit file"), Kind: acpsdk.Ptr(acpsdk.ToolKindEdit),
		},
		Options: []acpsdk.PermissionOption{
			{OptionId: "allow", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce},
			{OptionId: "reject", Name: "Reject", Kind: acpsdk.PermissionOptionKindRejectOnce},
		},
	})
	if err != nil {
		return acpsdk.PromptResponse{}, err
	}
	if permission.Outcome.Selected != nil {
		_ = a.conn.SessionUpdate(ctx, acpsdk.SessionNotification{
			SessionId: params.SessionId,
			Update:    acpsdk.UpdateAgentMessageText(" done"),
		})
	}
	return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
}

func TestACPDriverDefersPromptUntilDurableTurnBinding(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness: domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityStreaming: true, ports.ChatCapabilityApprovals: true,
			ports.ChatCapabilityInterrupt: true, ports.ChatCapabilityResume: true,
		},
		Probe: func(context.Context) error { return nil },
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{Command: "fake"}, nil
		},
		SessionMeta: func(cfg LaunchConfig) map[string]any {
			return map[string]any{"systemPrompt": map[string]any{"append": cfg.SystemPrompt}, "disableTools": cfg.DisableTools}
		},
		SessionMode: func(permission ports.PermissionMode) string {
			if permission == ports.PermissionModeAcceptEdits {
				return "acceptEdits"
			}
			return ""
		},
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			if settings.Model == "" {
				return nil
			}
			return []SessionOption{{ID: "model", Value: settings.Model}}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conversation, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), SystemPrompt: "AO instructions", DisableTools: true,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conversation.Close()
	if got := conversation.ProviderConversationID(); got != "claude-session-1" {
		t.Fatalf("provider conversation id = %q", got)
	}
	agent.mu.Lock()
	meta := agent.newParams.Meta
	agent.mu.Unlock()
	if meta["systemPrompt"] == nil {
		t.Fatal("session/new did not receive provider metadata")
	}
	if meta["disableTools"] != true {
		t.Fatal("session/new did not receive the background tool restriction")
	}

	// Consume controller.ready from session setup.
	_ = nextEvent(t, conversation.Events())
	ref, err := conversation.SendTurn(context.Background(), ports.ChatUserMessage{
		Text: "change it", Settings: ports.ChatTurnSettings{
			Model: "test-model", Approval: ports.PermissionModeAcceptEdits,
		},
	})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	select {
	case event := <-conversation.Events():
		t.Fatalf("event %q arrived before StartDeferredTurn; it could race durable binding", event.Kind)
	case <-time.After(30 * time.Millisecond):
	}
	agent.mu.Lock()
	mode, model := agent.mode, agent.options["model"]
	agent.mu.Unlock()
	if mode != "acceptEdits" || model != "test-model" {
		t.Fatalf("ACP settings = mode %q, model %q", mode, model)
	}
	deferred := conversation.(ports.ChatDeferredTurnStarter)
	if err := deferred.StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}

	var approvalID string
	for approvalID == "" {
		event := nextEvent(t, conversation.Events())
		if event.ProviderTurnID != "" && event.ProviderTurnID != ref.ProviderTurnID {
			t.Fatalf("event turn id = %q, want %q", event.ProviderTurnID, ref.ProviderTurnID)
		}
		if event.Kind == ports.ChatEventApprovalRequested {
			approvalID = event.RequestID
			if len(event.Decisions) != 2 || event.Decisions[0].ID != "allow" ||
				event.Decisions[0].Kind != ports.ChatDecisionAllowOnce ||
				event.Decisions[1].Kind != ports.ChatDecisionRejectOnce {
				t.Fatalf("approval decisions = %#v", event.Decisions)
			}
			var detail struct {
				SubjectKind string          `json:"subjectKind"`
				ToolKind    acpsdk.ToolKind `json:"toolKind"`
			}
			if err := json.Unmarshal(event.Detail, &detail); err != nil {
				t.Fatalf("approval detail: %v (%s)", err, event.Detail)
			}
			if detail.SubjectKind != string(domain.ActivityKindFileChange) || detail.ToolKind != acpsdk.ToolKindEdit {
				t.Fatalf("approval detail = %+v, want an ACP file edit", detail)
			}
		}
	}
	if err := conversation.ResolveRequest(context.Background(), approvalID, ports.ChatDecision{ID: "allow"}); err != nil {
		t.Fatalf("ResolveRequest: %v", err)
	}

	var completed bool
	for !completed {
		event := nextEvent(t, conversation.Events())
		if event.Kind == ports.ChatEventTurnCompleted {
			completed = true
			if event.TurnState != domain.TurnStateCompleted {
				t.Fatalf("turn state = %q", event.TurnState)
			}
		}
	}
}

func TestACPDriverValidatesHandshakeIdentityBeforeOpeningSession(t *testing.T) {
	agent := &fakeAgent{}
	validated := false
	driver := New(Config{
		Harness: domain.HarnessPi,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityStreaming: true,
			ports.ChatCapabilityApprovals: true,
			ports.ChatCapabilityInterrupt: true,
			ports.ChatCapabilityResume:    true,
		},
		Probe:  func(context.Context) error { return nil },
		Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		ValidateInitialize: func(acpsdk.InitializeResponse) error {
			validated = true
			return errors.New("unsupported adapter version")
		},
	}, nil)
	driver.useTestProcess(fakeSpawn(agent))

	_, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if !validated {
		t.Fatal("initialize response was not validated")
	}
	if !errors.Is(err, ports.ErrChatDriverIncompatible) || !strings.Contains(err.Error(), "unsupported adapter version") {
		t.Fatalf("Start error = %v", err)
	}
	agent.mu.Lock()
	opened := agent.newParams.Cwd != ""
	agent.mu.Unlock()
	if opened {
		t.Fatal("session/new ran before the handshake identity was admitted")
	}
}

func TestACPDriverRunsAfterInitializeBeforeOpeningSession(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:      domain.HarnessAgy,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		AfterInitialize: func(ctx context.Context, conn *acpsdk.ClientSideConnection, _ acpsdk.InitializeResponse, launchCfg LaunchConfig) error {
			if launchCfg.Env["GEMINI_HOME"] != "/session/gemini" {
				t.Errorf("AfterInitialize environment = %v", launchCfg.Env)
			}
			agent.mu.Lock()
			opened := agent.newParams.Cwd != ""
			agent.mu.Unlock()
			if opened {
				t.Error("session/new ran before AfterInitialize")
			}
			_, err := conn.Authenticate(ctx, acpsdk.AuthenticateRequest{MethodId: "oauth-personal"})
			return err
		},
	}, nil)
	driver.useTestProcess(fakeSpawn(agent))

	conversation, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Env: map[string]string{"GEMINI_HOME": "/session/gemini"},
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conversation.Close() }()
	agent.mu.Lock()
	defer agent.mu.Unlock()
	if len(agent.authMethods) != 1 || agent.authMethods[0] != "oauth-personal" {
		t.Fatalf("authenticate calls = %v, want [oauth-personal]", agent.authMethods)
	}
	if agent.newParams.Cwd == "" {
		t.Fatal("session/new did not run after AfterInitialize succeeded")
	}
}

func TestACPDriverAfterInitializeFailureStopsStart(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:      domain.HarnessAgy,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		AfterInitialize: func(context.Context, *acpsdk.ClientSideConnection, acpsdk.InitializeResponse, LaunchConfig) error {
			return &acpsdk.RequestError{Code: -32000, Message: "Authentication required"}
		},
	}, nil)
	driver.useTestProcess(fakeSpawn(agent))

	_, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if !errors.Is(err, ports.ErrChatAuthRequired) {
		t.Fatalf("Start error = %v, want ErrChatAuthRequired", err)
	}
	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.newParams.Cwd != "" {
		t.Fatal("session/new ran after AfterInitialize failed")
	}
}

func TestFXInterruptStopsSessionChildBeforeCompletingTurn(t *testing.T) {
	caps := closeAndResume().AgentCapabilities
	agent := &fakeAgent{capabilities: &caps}
	started := make(chan struct{})
	cancelled := make(chan struct{})
	child, stopChild := context.WithCancel(t.Context())
	agent.onCancel = func() { close(cancelled) }
	defer stopChild()
	closing := make(chan acpsdk.SessionId, 1)
	release := make(chan struct{})
	agent.onCloseSession = func(id acpsdk.SessionId) error {
		closing <- id
		select {
		case <-release:
			stopChild()
			return nil
		case <-t.Context().Done():
			return t.Context().Err()
		}
	}
	agent.customPrompt = func(ctx context.Context, req acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		if req.Prompt[0].Text.Text == "start child" {
			close(started)
			select {
			case <-cancelled:
				return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonCancelled}, nil
			case <-ctx.Done():
				return acpsdk.PromptResponse{}, ctx.Err()
			}
		}
		agent.mu.Lock()
		defer agent.mu.Unlock()
		if agent.resumeParams.SessionId != req.SessionId || agent.resumeParams.Cwd != agent.newParams.Cwd {
			return acpsdk.PromptResponse{}, errors.New("follow-up missing original session")
		}
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	driver := New(Config{
		Harness: domain.HarnessFX,
		Launch:  func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, nil)
	driver.useTestProcess(fakeSpawn(agent))
	conv, err := driver.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer conv.Close()
	_ = nextEvent(t, conv.Events())
	turn := startTurn(t, conv, "start child")
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("child did not start")
	}
	stopped := make(chan error, 1)
	go func() { stopped <- conv.Interrupt(t.Context(), turn) }()
	select {
	case session := <-closing:
		if string(session) != conv.ProviderConversationID() {
			t.Fatalf("closed another session: %s", session)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Stop left the native session and its child running")
	}
	select {
	case err := <-stopped:
		t.Fatalf("Stop returned before session cleanup: %v", err)
	default:
	}
	repeat, cancel := context.WithTimeout(t.Context(), 25*time.Millisecond)
	defer cancel()
	if err := conv.Interrupt(repeat, turn); err != nil {
		t.Fatalf("repeated Stop during cleanup: %v", err)
	}
	if err := conv.Interrupt(t.Context(), "other-turn"); !errors.Is(err, ports.ErrChatNoActiveTurn) {
		t.Fatalf("wrong turn: %v", err)
	}
	close(release)
	if err := <-stopped; err != nil || child.Err() == nil {
		t.Fatalf("Stop returned %v with child context %v", err, child.Err())
	}
	for {
		event := nextEvent(t, conv.Events())
		if event.Kind == ports.ChatEventTurnCompleted {
			if event.TurnState != domain.TurnStateInterrupted || child.Err() == nil {
				t.Fatalf("turn %s, child context = %v, want interrupted with child stopped", event.TurnState, child.Err())
			}
			break
		}
	}
	_ = nextEvent(t, conv.Events())
	if follow := runPersistentACPTurn(t, conv); follow.TurnState != domain.TurnStateCompleted {
		t.Fatalf("follow-up failed: %v", follow.Err)
	}
}

func reconnectFXTurn(t *testing.T, daemon net.Conn, state persistenthost.ACPState, turn string) ports.ChatConversation {
	t.Helper()
	init, err := json.Marshal(closeAndResume())
	if err != nil {
		t.Fatal(err)
	}
	session, err := json.Marshal(acpsdk.NewSessionResponse{SessionId: "fx-session"})
	if err != nil {
		t.Fatal(err)
	}
	state.InitializeResult, state.SessionResult, state.SessionID = init, session, "fx-session"
	driver := New(Config{Harness: domain.HarnessFX}, nil)
	driver.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
		return &persistenthost.Transport{
			Stdin: daemon, Stdout: daemon, Reconnected: true,
			ACPState: &state,
		}, nil
	}
	conv, err := driver.Resume(t.Context(), ports.ChatResumeConfig{
		SessionID: "ao-session", DataDir: t.TempDir(), WorkspacePath: t.TempDir(), ProviderConversationID: "fx-session",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := conv.(ports.ChatLiveReconnectActivator).ActivateLiveReconnect(t.Context(), turn); err != nil {
		t.Fatal(err)
	}
	return conv
}

func TestFXInterruptSurvivesLegacyHostReattach(t *testing.T) {
	daemon, host := net.Pipe()
	defer host.Close()
	state := persistenthost.ACPState{ActivePrompt: true, KeepsClientState: true}
	conv := reconnectFXTurn(t, daemon, state, "running-turn")
	defer conv.Close()
	result := make(chan error, 1)
	go func() { result <- conv.Interrupt(t.Context(), "running-turn") }()
	if err := host.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	reader := json.NewDecoder(host)
	for {
		var frame struct {
			Method string
			Params struct {
				SessionID string
				State     json.RawMessage
			}
		}
		if err := reader.Decode(&frame); err != nil {
			t.Fatal(err)
		}
		if frame.Method == "session/cancel" {
			break
		}
		if frame.Method == persistenthost.ACPClientStateMethod && frame.Params.SessionID == "fx-session" {
			state.ClientState = frame.Params.State
		}
	}
	if err := host.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-result:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Stop still waiting on a disconnected host")
	}
	for _, tc := range []struct {
		name, turn      string
		active, stopped bool
	}{
		{"result waiting for acknowledgement", "running-turn", false, true},
		{"restart before cancel reaches host", "running-turn", true, true},
		{"unrelated cancellation", "next-turn", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, server := net.Pipe()
			defer server.Close()
			cancel := make(chan struct{}, 1)
			agent := &fakeAgent{onCancel: func() { cancel <- struct{}{} }}
			agent.conn = acpsdk.NewAgentSideConnection(agent, server, server)
			replay := state
			replay.ActivePrompt = tc.active
			if !tc.active {
				replay.PendingResultEventID = "host:3"
			}
			after := reconnectFXTurn(t, client, replay, tc.turn)
			defer after.Close()
			if tc.active {
				select {
				case <-cancel:
				case <-time.After(2 * time.Second):
					t.Fatal("Stop was not forwarded after restart")
				}
			}
			if err := agent.conn.NotifyExtension(t.Context(), persistenthost.ACPPromptResultMethod, map[string]any{
				"eventId": "host:3", "result": acpsdk.PromptResponse{StopReason: acpsdk.StopReasonCancelled},
			}); err != nil {
				t.Fatal(err)
			}
			events := collectUntil(t, after.Events(), func(e ports.ChatEvent) bool { return e.Kind == ports.ChatEventTurnCompleted })
			last := events[len(events)-1]
			agent.mu.Lock()
			defer agent.mu.Unlock()
			if last.TurnState != domain.TurnStateInterrupted || (agent.resumeParams.SessionId == "fx-session") != tc.stopped || (!tc.stopped && agent.closeCalls != 0) {
				t.Fatalf("replayed %s, closed %d, resumed %q", last.TurnState, agent.closeCalls, agent.resumeParams.SessionId)
			}
		})
	}
}

func TestFXInterruptReattachesBetweenCloseAndResume(t *testing.T) {
	daemon, host := net.Pipe()
	defer host.Close()
	agent := &fakeAgent{onCloseSession: func(acpsdk.SessionId) error {
		return &acpsdk.RequestError{Code: -32602, Message: "Session is not active"}
	}}
	agent.conn = acpsdk.NewAgentSideConnection(agent, host, host)
	conv := reconnectFXTurn(t, daemon, persistenthost.ACPState{PendingResultEventID: "host:2", CancelRequested: true}, "durable-turn")
	defer conv.Close()
	if err := agent.conn.NotifyExtension(t.Context(), persistenthost.ACPPromptResultMethod, map[string]any{
		"eventId": "host:2", "result": acpsdk.PromptResponse{StopReason: acpsdk.StopReasonCancelled},
	}); err != nil {
		t.Fatal(err)
	}
	for {
		event := nextEvent(t, conv.Events())
		if event.Kind == ports.ChatEventTurnCompleted {
			agent.mu.Lock()
			defer agent.mu.Unlock()
			if event.TurnState != domain.TurnStateInterrupted || agent.resumeParams.SessionId != "fx-session" {
				t.Fatalf("replayed Stop = %s (%v), resumed %q", event.TurnState, event.Err, agent.resumeParams.SessionId)
			}
			return
		}
	}
}

func TestACPInterruptWaitsForProviderPromptCompletion(t *testing.T) {
	cancelReceived := make(chan struct{}, 1)
	promptReceived := make(chan struct{}, 1)
	completePrompt := make(chan struct{})
	responseSent := make(chan error, 1)
	driver := New(Config{
		Harness: domain.HarnessOpenCode,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityStreaming: true,
			ports.ChatCapabilityInterrupt: true,
		},
		Probe: func(context.Context) error { return nil },
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{Command: "fake"}, nil
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(delayedCancelSpawn(promptReceived, cancelReceived, completePrompt, responseSent))

	conversation, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conversation.Close()
	_ = nextEvent(t, conversation.Events()) // controller.ready
	ref, err := conversation.SendTurn(context.Background(), ports.ChatUserMessage{Text: "wait"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := conversation.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}
	select {
	case <-promptReceived:
	case <-time.After(time.Second):
		t.Fatal("provider did not receive ACP prompt request")
	}
	if err := conversation.Interrupt(context.Background(), ref.ProviderTurnID); err != nil {
		t.Fatalf("Interrupt: %v", err)
	}

	select {
	case <-cancelReceived:
	case <-time.After(time.Second):
		t.Fatal("provider did not receive ACP cancel notification")
	}

	// Accepting session/cancel is not a terminal result. AO must remain busy
	// until the provider resolves the original session/prompt request.
	quiet := time.After(100 * time.Millisecond)
	for {
		select {
		case event := <-conversation.Events():
			if event.Kind == ports.ChatEventTurnCompleted {
				t.Fatalf("turn completed before provider prompt returned: %#v", event)
			}
		case <-quiet:
			close(completePrompt)
			if err := <-responseSent; err != nil {
				t.Fatalf("provider prompt response: %v", err)
			}
			goto waitForCompletion
		}
	}

waitForCompletion:
	for {
		event := nextEvent(t, conversation.Events())
		if event.Kind == ports.ChatEventTurnCompleted {
			if event.TurnState != domain.TurnStateInterrupted {
				t.Fatalf("turn state = %q, want interrupted", event.TurnState)
			}
			break
		}
	}
}

// Stop pressed again while the provider is still winding the turn down is the
// same request. It used to fail with "session/cancel is already in progress",
// which reached the user as a 500 although their first Stop was working.
func TestACPRepeatedInterruptWhileCancellingIsIdempotent(t *testing.T) {
	cancelReceived := make(chan struct{}, 1)
	promptReceived := make(chan struct{}, 1)
	completePrompt := make(chan struct{})
	responseSent := make(chan error, 1)
	driver := New(Config{
		Harness: domain.HarnessOpenCode,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityStreaming: true,
			ports.ChatCapabilityInterrupt: true,
		},
		Probe: func(context.Context) error { return nil },
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{Command: "fake"}, nil
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(delayedCancelSpawn(promptReceived, cancelReceived, completePrompt, responseSent))

	conversation, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conversation.Close()
	_ = nextEvent(t, conversation.Events()) // controller.ready
	ref, err := conversation.SendTurn(context.Background(), ports.ChatUserMessage{Text: "wait"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := conversation.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}
	select {
	case <-promptReceived:
	case <-time.After(time.Second):
		t.Fatal("provider did not receive ACP prompt request")
	}
	if err := conversation.Interrupt(context.Background(), ref.ProviderTurnID); err != nil {
		t.Fatalf("Interrupt: %v", err)
	}
	select {
	case <-cancelReceived:
	case <-time.After(time.Second):
		t.Fatal("provider did not receive ACP cancel notification")
	}

	for range 3 {
		if err := conversation.Interrupt(context.Background(), ref.ProviderTurnID); err != nil {
			t.Fatalf("repeated Interrupt while cancelling = %v, want nil", err)
		}
	}
	if err := conversation.Interrupt(context.Background(), ""); err != nil {
		t.Fatalf("repeated untargeted Interrupt while cancelling = %v, want nil", err)
	}

	close(completePrompt)
	if err := <-responseSent; err != nil {
		t.Fatalf("provider prompt response: %v", err)
	}
	for {
		event := nextEvent(t, conversation.Events())
		if event.Kind == ports.ChatEventTurnCompleted {
			if event.TurnState != domain.TurnStateInterrupted {
				t.Fatalf("turn state = %q, want interrupted", event.TurnState)
			}
			break
		}
	}
	select {
	case <-cancelReceived:
		t.Fatal("repeated Stop sent the provider a second session/cancel")
	case <-time.After(100 * time.Millisecond):
	}
	// Once the turn has settled there is genuinely nothing to stop.
	if err := conversation.Interrupt(context.Background(), ref.ProviderTurnID); !errors.Is(err, ports.ErrChatNoActiveTurn) {
		t.Fatalf("Interrupt after settlement = %v, want ErrChatNoActiveTurn", err)
	}
}

func delayedCancelSpawn(
	promptReceived chan<- struct{},
	cancelReceived chan<- struct{},
	completePrompt <-chan struct{},
	responseSent chan<- error,
) spawnFunc {
	return func(Launch, string) (*process, error) {
		clientToAgentR, clientToAgentW := io.Pipe()
		agentToClientR, agentToClientW := io.Pipe()
		go func() {
			decoder := json.NewDecoder(clientToAgentR)
			encoder := json.NewEncoder(agentToClientW)
			var promptID json.RawMessage
			for {
				var request struct {
					ID     json.RawMessage `json:"id"`
					Method string          `json:"method"`
				}
				if err := decoder.Decode(&request); err != nil {
					return
				}
				switch request.Method {
				case "initialize":
					_ = encoder.Encode(map[string]any{
						"jsonrpc": "2.0", "id": request.ID,
						"result": map[string]any{
							"protocolVersion":   acpsdk.ProtocolVersionNumber,
							"agentCapabilities": map[string]any{},
							"authMethods":       []any{},
						},
					})
				case "session/new":
					_ = encoder.Encode(map[string]any{
						"jsonrpc": "2.0", "id": request.ID,
						"result": map[string]any{"sessionId": "cancel-session"},
					})
				case "session/prompt":
					promptID = append(json.RawMessage(nil), request.ID...)
					select {
					case promptReceived <- struct{}{}:
					default:
					}
				case "session/cancel":
					select {
					case cancelReceived <- struct{}{}:
					default:
					}
					<-completePrompt
					responseSent <- encoder.Encode(map[string]any{
						"jsonrpc": "2.0", "id": promptID,
						"result": map[string]any{"stopReason": "cancelled"},
					})
				case "session/close":
					_ = encoder.Encode(map[string]any{
						"jsonrpc": "2.0", "id": request.ID, "result": map[string]any{},
					})
				}
			}
		}()
		var once sync.Once
		return &process{
			stdin: clientToAgentW, stdout: agentToClientR,
			stop: func() error {
				once.Do(func() {
					_ = clientToAgentW.Close()
					_ = clientToAgentR.Close()
					_ = agentToClientW.Close()
					_ = agentToClientR.Close()
				})
				return nil
			},
		}, nil
	}
}

func TestACPDriverNegotiatesRichClientCapabilitiesAndNativePromptContent(t *testing.T) {
	agent := &fakeAgent{
		promptNoPermission: true,
		capabilities: &acpsdk.AgentCapabilities{
			PromptCapabilities: acpsdk.PromptCapabilities{Image: true, EmbeddedContext: true},
			McpCapabilities:    acpsdk.McpCapabilities{Http: true},
			SessionCapabilities: acpsdk.SessionCapabilities{
				Resume:                &acpsdk.SessionResumeCapabilities{},
				AdditionalDirectories: &acpsdk.SessionAdditionalDirectoriesCapabilities{},
			},
		},
	}
	driver := New(Config{
		Harness: domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityStreaming: true,
			ports.ChatCapabilityImages:    true,
		},
		Probe: func(context.Context) error { return nil },
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{Command: "fake"}, nil
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	root := t.TempDir()
	extra := t.TempDir()
	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath:         root,
		AdditionalDirectories: []string{extra},
		MCPServers: []ports.ChatMCPServerConfig{
			{Name: "local", Type: "stdio", Command: "mcp-local", Args: []string{"serve"}, Env: map[string]string{"TOKEN": "secret"}},
			{Name: "remote", Type: "http", URL: "https://mcp.example.test", Headers: map[string]string{"Authorization": "Bearer secret"}},
		},
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()
	_ = nextEvent(t, conv.Events())

	agent.mu.Lock()
	initParams, newParams := agent.initParams, agent.newParams
	agent.mu.Unlock()
	if initParams.ClientCapabilities.Elicitation == nil ||
		initParams.ClientCapabilities.Elicitation.Form == nil ||
		initParams.ClientCapabilities.Elicitation.Url == nil {
		t.Fatalf("elicitation capabilities = %#v", initParams.ClientCapabilities.Elicitation)
	}
	if initParams.ClientCapabilities.Meta["subagent-transcript"] != true ||
		initParams.ClientCapabilities.Meta["terminal_output"] != true {
		t.Fatalf("client extension capabilities = %#v", initParams.ClientCapabilities.Meta)
	}
	if len(newParams.AdditionalDirectories) != 1 || newParams.AdditionalDirectories[0] != extra {
		t.Fatalf("additional directories = %#v", newParams.AdditionalDirectories)
	}
	if len(newParams.McpServers) != 2 || newParams.McpServers[0].Stdio == nil || newParams.McpServers[1].Http == nil {
		t.Fatalf("MCP servers = %#v", newParams.McpServers)
	}
	if !conv.Capabilities().Has(ports.ChatCapabilityImages) ||
		!conv.Capabilities().Has(ports.ChatCapabilityEmbeddedContext) ||
		!conv.Capabilities().Has(ports.ChatCapabilityResourceLinks) ||
		!conv.Capabilities().Has(ports.ChatCapabilityElicitation) {
		t.Fatalf("conversation capabilities = %#v", conv.Capabilities())
	}

	ref, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{
		Text: "inspect these", ClientMessageID: "ao-client-message-1",
		Content: []ports.ChatContent{
			{Type: "image", Data: "aW1hZ2U=", MIMEType: "image/png"},
			{Type: "resource_link", URI: "file:///repo/README.md", Name: "README.md"},
			{Type: "resource", URI: "file:///repo/notes.txt", Name: "notes.txt", MIMEType: "text/plain", Text: "notes"},
			{Type: "resource", URI: ports.ChatInternalReplayResourceURI, Name: "replay", MIMEType: "application/json", Text: `{}`, Internal: true},
		},
	})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := conv.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}
	for {
		if event := nextEvent(t, conv.Events()); event.Kind == ports.ChatEventTurnCompleted {
			break
		}
	}
	agent.mu.Lock()
	prompt := agent.promptParams.Prompt
	promptMessageID := agent.promptParams.MessageId
	agent.mu.Unlock()
	if len(prompt) != 5 || prompt[1].Image == nil || prompt[2].ResourceLink == nil ||
		prompt[3].Resource == nil || prompt[4].Resource == nil {
		t.Fatalf("native prompt = %#v", prompt)
	}
	internalResource := prompt[4].Resource.Resource.TextResourceContents
	if internalResource == nil || internalResource.Meta[aoInternalReplayMetaKey] != true {
		t.Fatalf("internal replay ACP metadata = %#v", internalResource)
	}
	if promptMessageID == nil || *promptMessageID != "ao-client-message-1" {
		t.Fatalf("ACP prompt message id = %v, want AO's durable client id", promptMessageID)
	}
}

func TestACPDriverResumesWithoutASavedEffortTheModelRejects(t *testing.T) {
	resume := func(agent *fakeAgent) (ports.ChatConversation, error) {
		driver := New(Config{
			Harness:      domain.HarnessOpenCode,
			Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
			Probe:        func(context.Context) error { return nil },
			Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
			SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
				var options []SessionOption
				if settings.Model != "" {
					options = append(options, SessionOption{ID: "model", Value: settings.Model})
				}
				if settings.Effort != "" {
					options = append(options, SessionOption{ID: "effort", Value: settings.Effort})
				}
				return options
			},
		}, slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.useTestProcess(fakeSpawn(agent))
		return driver.Resume(context.Background(), ports.ChatResumeConfig{
			SessionID: "worker-1", ProviderConversationID: "provider-session-1", WorkspacePath: t.TempDir(),
			Model: "bifrost/reasoning", Effort: "medium",
		})
	}

	agent := &fakeAgent{rejectOptionID: "effort"}
	conv, err := resume(agent)
	if err != nil {
		t.Fatalf("Resume with a rejected effort: %v", err)
	}
	defer conv.Close()
	agent.mu.Lock()
	model, effort := agent.options["model"], agent.options["effort"]
	agent.mu.Unlock()
	if model != "bifrost/reasoning" || effort != "" {
		t.Fatalf("resumed options model=%q effort=%q, want the model and no effort", model, effort)
	}
	if _, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{
		Text: "next", Settings: ports.ChatTurnSettings{Model: "bifrost/reasoning", Effort: "medium"},
	}); err != nil {
		t.Fatalf("a turn with the rejected saved effort: %v", err)
	}
	agent.mu.Lock()
	effort = agent.options["effort"]
	agent.mu.Unlock()
	if effort != "" {
		t.Fatalf("turn set effort %q, want the agent's own left in place", effort)
	}

	effortAfterTurn := func(agent *fakeAgent, conv ports.ChatConversation, effort string) string {
		t.Helper()
		settings := ports.ChatTurnSettings{Model: "bifrost/reasoning", Effort: effort}
		if err := conv.(*conversation).applyTurnSettings(context.Background(), settings); err != nil {
			t.Fatalf("turn with effort %q: %v", effort, err)
		}
		agent.mu.Lock()
		defer agent.mu.Unlock()
		return agent.options["effort"]
	}
	agent.mu.Lock()
	agent.rejectOptionID = ""
	agent.mu.Unlock()
	c := conv.(*conversation)
	c.mu.Lock()
	c.configOptions = append(c.configOptions, ports.ChatConfigOption{
		ID: "effort", Category: "thought_level", Type: ports.ChatConfigOptionSelect,
		Current: ports.ChatConfigOptionValue{Select: "high"},
		Choices: []ports.ChatConfigOptionChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}},
	})
	c.mu.Unlock()
	if _, err := c.SetConfigOption(context.Background(), "effort", ports.ChatConfigOptionValue{Select: "low"}); err != nil {
		t.Fatalf("pick effort low: %v", err)
	}
	if got := effortAfterTurn(agent, conv, "medium"); got != "medium" {
		t.Fatalf("after an effort pick, a turn choosing medium set effort %q, want medium", got)
	}
	repicked := &fakeAgent{rejectOptionID: "effort"}
	conv2, err := resume(repicked)
	if err != nil {
		t.Fatalf("Resume with a rejected effort: %v", err)
	}
	defer conv2.Close()
	repicked.mu.Lock()
	repicked.rejectOptionID = ""
	repicked.mu.Unlock()
	for _, want := range []string{"low", "medium"} {
		if got := effortAfterTurn(repicked, conv2, want); got != want {
			t.Fatalf("a turn choosing %s set effort %q", want, got)
		}
	}

	reattached := &fakeAgent{}
	conv3, err := resume(reattached)
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer conv3.Close()
	reattached.mu.Lock()
	reattached.rejectOptionID = "effort"
	reattached.mu.Unlock()
	c3 := conv3.(*conversation)
	c3.mu.Lock()
	c3.configOptions = append(c3.configOptions, ports.ChatConfigOption{
		ID: "effort", Category: "thought_level", Type: ports.ChatConfigOptionSelect,
		Current: ports.ChatConfigOptionValue{Select: "high"},
		Choices: []ports.ChatConfigOptionChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}},
	})
	c3.mu.Unlock()
	saved := ports.ChatTurnSettings{Model: "bifrost/reasoning", Effort: "medium"}
	c3.markSettingsApplied(saved)
	ref, err := conv3.SendTurn(context.Background(), ports.ChatUserMessage{Text: "after reattach", Settings: saved})
	if err != nil {
		t.Fatalf("first turn after a reattach with a rejected saved effort: %v", err)
	}
	c3.DiscardDeferredTurn(ref.ProviderTurnID)
	c3.mu.Lock()
	rejected := c3.rejectedEffort
	c3.mu.Unlock()
	if rejected != "medium" {
		t.Fatalf("rejected effort after reattach = %q, want medium left out of later turns", rejected)
	}
	if current := c3.configOptionCurrent("effort"); current != "high" {
		t.Fatalf("effort reported after the agent refused medium = %q, want the snapshot's high", current)
	}
	c3.markSettingsApplied(saved)
	if _, err := conv3.SendTurn(context.Background(), ports.ChatUserMessage{
		Text: "low", Settings: ports.ChatTurnSettings{Model: "bifrost/reasoning", Effort: "low"},
	}); err == nil {
		t.Fatal("an effort picked after a reattach was dropped instead of being checked")
	}
	if _, err := conv3.SendTurn(context.Background(), ports.ChatUserMessage{Text: "medium again", Settings: saved}); err == nil {
		t.Fatal("choosing the restored effort again after another pick was dropped instead of being checked")
	}
	modelRejected := &fakeAgent{}
	conv4, err := resume(modelRejected)
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer conv4.Close()
	modelRejected.mu.Lock()
	modelRejected.rejectOptionID = "model"
	modelRejected.mu.Unlock()
	c4 := conv4.(*conversation)
	c4.markSettingsApplied(saved)
	if _, err := conv4.SendTurn(context.Background(), ports.ChatUserMessage{Text: "model rejected", Settings: saved}); err == nil {
		t.Fatal("first turn after a reattach with a rejected model succeeded")
	}
	c4.mu.Lock()
	rejected = c4.rejectedEffort
	c4.mu.Unlock()
	if rejected != "" {
		t.Fatalf("a rejected model recorded the saved effort %q as rejected", rejected)
	}

	for _, end := range []string{"turn refused before its settings", "accepted effort pick"} {
		agent := &fakeAgent{}
		conv, err := resume(agent)
		if err != nil {
			t.Fatalf("Resume: %v", err)
		}
		defer conv.Close()
		c := conv.(*conversation)
		c.mu.Lock()
		c.configOptions = append(c.configOptions, ports.ChatConfigOption{
			ID: "effort", Category: "thought_level", Type: ports.ChatConfigOptionSelect,
			Current: ports.ChatConfigOptionValue{Select: "high"},
			Choices: []ports.ChatConfigOptionChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}},
		})
		c.mu.Unlock()
		c.markSettingsApplied(saved)
		switch end {
		case "turn refused before its settings":
			c.mu.Lock()
			c.validateModel = func(context.Context, string) error { return errors.New("model not usable") }
			c.mu.Unlock()
			if _, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{
				Text: "low", Settings: ports.ChatTurnSettings{Model: "other-model", Effort: "low"},
			}); err == nil {
				t.Fatal("a turn on an unusable model succeeded")
			}
			c.mu.Lock()
			c.validateModel = nil
			c.mu.Unlock()
		case "accepted effort pick":
			if _, err := c.SetConfigOption(context.Background(), "effort", ports.ChatConfigOptionValue{Select: "low"}); err != nil {
				t.Fatalf("pick effort low: %v", err)
			}
		}
		agent.mu.Lock()
		agent.rejectOptionID = "effort"
		agent.mu.Unlock()
		if _, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "medium again", Settings: saved}); err == nil {
			t.Fatalf("after a %s, choosing the restored effort again was dropped instead of being checked", end)
		}
	}

	if _, err := resume(&fakeAgent{rejectOptionID: "model"}); !errors.Is(err, ports.ErrChatResumeFailed) {
		t.Fatalf("Resume with a rejected model: err = %v, want ErrChatResumeFailed", err)
	}
}

func TestACPDriverReappliesLaunchContextWhenResuming(t *testing.T) {
	agent := &fakeAgent{}
	var got LaunchConfig
	driver := New(Config{
		Harness:      domain.HarnessOpenCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch: func(_ context.Context, cfg LaunchConfig) (Launch, error) {
			got = cfg
			return Launch{Command: "fake"}, nil
		},
		SessionMeta: func(cfg LaunchConfig) map[string]any {
			return map[string]any{"systemPrompt": map[string]any{"append": cfg.SystemPrompt}}
		},
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			if settings.Model == "" {
				return nil
			}
			return []SessionOption{{ID: "model", Value: settings.Model}}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	workspace := t.TempDir()
	conv, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID:              "worker-1",
		ProviderConversationID: "provider-session-1",
		WorkspacePath:          workspace,
		Env:                    map[string]string{"KEEP": "yes"},
		Model:                  "selected-resume-model",
		SystemPrompt:           "Recomputed AO instructions",
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer conv.Close()
	if got.SessionID != "worker-1" || got.WorkspacePath != workspace || got.Model != "selected-resume-model" ||
		got.Env["KEEP"] != "yes" || got.SystemPrompt != "Recomputed AO instructions" {
		t.Fatalf("launch config = %#v", got)
	}
	agent.mu.Lock()
	resumeCalls, loadCalls := agent.resumeCalls, agent.loadCalls
	resumeMeta := agent.resumeParams.Meta
	resumeModel := agent.options["model"]
	agent.mu.Unlock()
	if resumeCalls != 1 || loadCalls != 0 {
		t.Fatalf("resume calls = %d, load calls = %d; want resume fallback", resumeCalls, loadCalls)
	}
	prompt, ok := resumeMeta["systemPrompt"].(map[string]any)
	if !ok || prompt["append"] != "Recomputed AO instructions" {
		t.Fatalf("session/resume metadata = %#v, want recomputed system prompt", resumeMeta)
	}
	if resumeModel != "selected-resume-model" {
		t.Fatalf("resumed ACP model = %q, want selected-resume-model", resumeModel)
	}
	if conv.Capabilities().Has(ports.ChatCapabilityHistory) {
		t.Fatal("resume-only ACP conversation advertised replayable history")
	}
	if _, err := conv.(ports.ChatHistoryReader).ReadHistory(context.Background()); !errors.Is(err, ports.ErrChatHistoryUnavailable) {
		t.Fatalf("ReadHistory error = %v, want ErrChatHistoryUnavailable after session/resume", err)
	}
	if _, ok := conv.(ports.ChatHistoryRefresher); ok {
		t.Fatal("resume-only ACP conversation advertised refreshable history")
	}
}

// standingInstructions is the fixed preamble text used by the preamble tests.
const standingInstructions = "AO standing instructions for this session"

// runOneTurn sends a single text turn and returns the prompt the provider saw.
// The caller must already have drained the controller.ready event emitted at
// session setup.
func runOneTurn(t *testing.T, agent *fakeAgent, conv ports.ChatConversation, text string) []acpsdk.ContentBlock {
	t.Helper()
	ref, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{
		Text: text, ClientMessageID: "ao-client-message-preamble",
	})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := conv.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}
	// The turn is released only after it completes, just before the driver
	// announces it is ready; wait for that, as a caller sending the next turn
	// must, or the next SendTurn can find the turn still in flight.
	completed := false
	for {
		event := nextEvent(t, conv.Events())
		if event.Kind == ports.ChatEventTurnCompleted {
			completed = true
		}
		if completed && event.Kind == ports.ChatEventControllerState && event.ControllerState == ports.ChatControllerReady {
			break
		}
	}
	agent.mu.Lock()
	defer agent.mu.Unlock()
	return append([]acpsdk.ContentBlock(nil), agent.promptParams.Prompt...)
}

// preambleText reads AO's standing instructions back out of a native prompt the
// way the agent does: the resource block is what reaches the model.
func preambleText(prompt []acpsdk.ContentBlock) string {
	if len(prompt) == 0 || prompt[0].Resource == nil {
		return ""
	}
	contents := prompt[0].Resource.Resource.TextResourceContents
	if contents == nil {
		return ""
	}
	return contents.Text
}

// preambleConfig is the binding shape under test: an agent with no
// system-prompt launch flag that ignores session/new _meta and receives AO's
// standing context only as an embedded resource on the first prompt.
func preambleConfig() Config {
	return Config{
		Harness:      domain.HarnessCommandCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionPreamble: func(cfg LaunchConfig) []acpsdk.ContentBlock {
			return []acpsdk.ContentBlock{acpsdk.ResourceBlock(acpsdk.EmbeddedResourceResource{
				TextResourceContents: &acpsdk.TextResourceContents{
					Uri:  "ao://agent-orchestrator/standing-instructions",
					Text: cfg.SystemPrompt,
				},
			})}
		},
	}
}

// TestACPDriverDeliversSessionPreambleOnStartAndResume covers the channel AO
// uses for agents that accept no system-prompt launch flag and ignore
// session/new _meta: an embedded resource leading the first prompt. Standing
// context is process input rather than transcript history, so a resumed session
// must receive the recomputed instructions again.
func TestACPDriverDeliversSessionPreambleOnStartAndResume(t *testing.T) {
	newDriver := func(agent *fakeAgent) *Driver {
		driver := New(preambleConfig(), slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.useTestProcess(fakeSpawn(agent))
		return driver
	}

	t.Run("start", func(t *testing.T) {
		agent := &fakeAgent{promptNoPermission: true}
		conv, err := newDriver(agent).Start(context.Background(), ports.ChatStartConfig{
			WorkspacePath: t.TempDir(), SystemPrompt: standingInstructions,
		})
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		defer conv.Close()
		_ = nextEvent(t, conv.Events()) // controller.ready
		prompt := runOneTurn(t, agent, conv, "do the task")
		if got := preambleText(prompt); got != standingInstructions {
			t.Fatalf("first prompt standing context = %q, want %q (prompt %#v)", got, standingInstructions, prompt)
		}
		if len(prompt) < 2 || prompt[1].Text == nil || prompt[1].Text.Text != "do the task" {
			t.Fatalf("standing context did not lead the user text: %#v", prompt)
		}
	})

	t.Run("resume", func(t *testing.T) {
		agent := &fakeAgent{promptNoPermission: true}
		conv, err := newDriver(agent).Resume(context.Background(), ports.ChatResumeConfig{
			SessionID:              "worker-1",
			ProviderConversationID: "provider-session-1",
			WorkspacePath:          t.TempDir(),
			SystemPrompt:           standingInstructions,
		})
		if err != nil {
			t.Fatalf("Resume: %v", err)
		}
		defer conv.Close()
		_ = nextEvent(t, conv.Events()) // controller.ready
		prompt := runOneTurn(t, agent, conv, "continue the task")
		if got := preambleText(prompt); got != standingInstructions {
			t.Fatalf("resumed first prompt standing context = %q, want %q (prompt %#v)", got, standingInstructions, prompt)
		}
	})
}

// Standing context is process input, so it is delivered once per session rather
// than repeated on every turn, which would grow the transcript and re-state the
// same rules mid-conversation.
func TestACPDriverDeliversSessionPreambleOncePerSession(t *testing.T) {
	agent := &fakeAgent{promptNoPermission: true}
	driver := New(preambleConfig(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), SystemPrompt: standingInstructions,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()
	_ = nextEvent(t, conv.Events()) // controller.ready
	if got := preambleText(runOneTurn(t, agent, conv, "first")); got != standingInstructions {
		t.Fatalf("first prompt standing context = %q", got)
	}
	agent.mu.Lock()
	agent.promptParams = acpsdk.PromptRequest{}
	agent.mu.Unlock()
	if got := preambleText(runOneTurn(t, agent, conv, "second")); got != "" {
		t.Fatalf("second prompt repeated standing context %q; want it delivered once per session", got)
	}
}

// An agent command that clears the conversation in place (Hermes' /reset)
// keeps the session id, so no relaunch re-delivers the standing context. The
// reset prompt must go out as the bare command, which is the only form the
// agent recognizes, and the prompt after a completed reset must carry the
// standing context again. A reset that failed cleared nothing, so it re-arms
// nothing.
func TestACPDriverRearmsSessionPreambleAfterConversationReset(t *testing.T) {
	start := func(t *testing.T, agent *fakeAgent) ports.ChatConversation {
		t.Helper()
		config := preambleConfig()
		config.ResetsConversation = func(prompt []acpsdk.ContentBlock) bool {
			return len(prompt) == 1 && prompt[0].Text != nil && prompt[0].Text.Text == "/reset"
		}
		driver := New(config, slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.useTestProcess(fakeSpawn(agent))
		conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
			WorkspacePath: t.TempDir(), SystemPrompt: standingInstructions,
		})
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		t.Cleanup(func() { conv.Close() })
		_ = nextEvent(t, conv.Events()) // controller.ready
		return conv
	}
	assertBareReset := func(t *testing.T, prompt []acpsdk.ContentBlock) {
		t.Helper()
		if len(prompt) != 1 || prompt[0].Text == nil || prompt[0].Text.Text != "/reset" {
			t.Fatalf("reset prompt = %#v; want the bare /reset command", prompt)
		}
	}

	t.Run("after the first turn", func(t *testing.T) {
		agent := &fakeAgent{promptNoPermission: true}
		conv := start(t, agent)
		if got := preambleText(runOneTurn(t, agent, conv, "first")); got != standingInstructions {
			t.Fatalf("first prompt standing context = %q", got)
		}
		assertBareReset(t, runOneTurn(t, agent, conv, "/reset"))
		if got := preambleText(runOneTurn(t, agent, conv, "after reset")); got != standingInstructions {
			t.Fatalf("prompt after reset standing context = %q, want %q", got, standingInstructions)
		}
		if got := preambleText(runOneTurn(t, agent, conv, "later")); got != "" {
			t.Fatalf("second prompt after reset repeated standing context %q", got)
		}
	})

	t.Run("as the first prompt", func(t *testing.T) {
		agent := &fakeAgent{promptNoPermission: true}
		conv := start(t, agent)
		assertBareReset(t, runOneTurn(t, agent, conv, "/reset"))
		if got := preambleText(runOneTurn(t, agent, conv, "first real turn")); got != standingInstructions {
			t.Fatalf("first real prompt standing context = %q; a reset must not spend it", got)
		}
	})

	t.Run("failed reset", func(t *testing.T) {
		agent := &fakeAgent{promptNoPermission: true}
		conv := start(t, agent)
		if got := preambleText(runOneTurn(t, agent, conv, "first")); got != standingInstructions {
			t.Fatalf("first prompt standing context = %q", got)
		}
		agent.mu.Lock()
		agent.promptErr = errors.New("reset refused")
		agent.mu.Unlock()
		assertBareReset(t, runOneTurn(t, agent, conv, "/reset"))
		agent.mu.Lock()
		agent.promptErr = nil
		agent.mu.Unlock()
		if got := preambleText(runOneTurn(t, agent, conv, "after failed reset")); got != "" {
			t.Fatalf("prompt after a failed reset carried standing context %q; the history it rides in was never cleared", got)
		}
	})
}

// A first turn that never reaches the provider must not spend the standing
// context. Both paths here fail in SendTurn, after the prompt is built but
// before any session/prompt is sent: spending the preamble in SendTurn would
// silently drop AO's instructions from the session's first real turn, which is
// the failure these cases exist to prevent.
func TestACPDriverPreservesSessionPreambleWhenFirstTurnNeverStarts(t *testing.T) {
	newConversation := func(t *testing.T, agent *fakeAgent) ports.ChatConversation {
		t.Helper()
		driver := New(preambleConfig(), slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.useTestProcess(fakeSpawn(agent))
		conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
			WorkspacePath: t.TempDir(), SystemPrompt: standingInstructions,
		})
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		t.Cleanup(func() { conv.Close() })
		_ = nextEvent(t, conv.Events()) // controller.ready
		return conv
	}

	t.Run("rejected first-turn settings", func(t *testing.T) {
		agent := &fakeAgent{promptNoPermission: true}
		// Reject the first turn's settings, which fails SendTurn before the
		// prompt is ever sent to the provider. Session setup is unaffected.
		reject := false
		driverConfig := preambleConfig()
		driverConfig.ValidateTurnSettings = func(_ ports.PermissionMode, settings ports.ChatTurnSettings) error {
			if reject && settings.Model == "rejected-model" {
				return errors.New("settings rejected")
			}
			return nil
		}
		driver := New(driverConfig, slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.useTestProcess(fakeSpawn(agent))
		conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
			WorkspacePath: t.TempDir(), SystemPrompt: standingInstructions,
		})
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		defer conv.Close()
		_ = nextEvent(t, conv.Events()) // controller.ready

		reject = true
		if _, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{
			Text:     "do the task",
			Settings: ports.ChatTurnSettings{Model: "rejected-model"},
		}); err == nil {
			t.Fatal("SendTurn with rejected settings succeeded; want an error")
		}
		if agent.promptParams.Prompt != nil {
			t.Fatal("a turn whose settings were rejected still reached the provider")
		}

		// The retried turn must carry the standing context AO never delivered.
		reject = false
		if got := preambleText(runOneTurn(t, agent, conv, "retry the task")); got != standingInstructions {
			t.Fatalf("retry standing context = %q, want %q; a rejected turn must not spend it", got, standingInstructions)
		}
	})

	t.Run("discarded prepared turn", func(t *testing.T) {
		agent := &fakeAgent{promptNoPermission: true}
		conv := newConversation(t, agent)

		// A prepared turn the controller drops before starting, as it does when
		// durable binding fails.
		ref, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{
			Text: "abandoned task", ClientMessageID: "ao-client-message-discarded",
		})
		if err != nil {
			t.Fatalf("SendTurn: %v", err)
		}
		conv.(ports.ChatDeferredTurnStarter).DiscardDeferredTurn(ref.ProviderTurnID)
		if agent.promptParams.Prompt != nil {
			t.Fatal("a discarded turn still reached the provider")
		}

		if got := preambleText(runOneTurn(t, agent, conv, "the real task")); got != standingInstructions {
			t.Fatalf("next prompt standing context = %q, want %q; a discarded turn must not spend it", got, standingInstructions)
		}
	})
}

func TestACPDriverRefreshesHistoryWithAnotherSessionLoad(t *testing.T) {
	userOneID := "11111111-1111-4111-8111-111111111111"
	answerOneID := "22222222-2222-4222-8222-222222222222"
	userTwoID := "33333333-3333-4333-8333-333333333333"
	answerTwoID := "44444444-4444-4444-8444-444444444444"
	userOne := acpsdk.UpdateUserMessageText("Inspect the repository")
	userOne.UserMessageChunk.MessageId = &userOneID
	replayBlock := acpsdk.ResourceBlock(acpsdk.EmbeddedResourceResource{
		TextResourceContents: &acpsdk.TextResourceContents{
			Uri: ports.ChatInternalReplayResourceURI, Text: `{"kind":"approximate_conversation_context"}`,
			Meta: map[string]any{aoInternalReplayMetaKey: true},
		},
	})
	replaySeed := acpsdk.UpdateUserMessage(replayBlock)
	replaySeed.UserMessageChunk.MessageId = &userOneID
	answerOneA := acpsdk.UpdateAgentMessageText("The repository ")
	answerOneA.AgentMessageChunk.MessageId = &answerOneID
	answerOneB := acpsdk.UpdateAgentMessageText("is ready.")
	answerOneB.AgentMessageChunk.MessageId = &answerOneID
	userTwo := acpsdk.UpdateUserMessageText("Run the tests")
	userTwo.UserMessageChunk.MessageId = &userTwoID
	answerTwo := acpsdk.UpdateAgentMessageText("All tests pass.")
	answerTwo.AgentMessageChunk.MessageId = &answerTwoID
	pendingTool := acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{
		SessionUpdate: "tool_call", ToolCallId: "history-tool", Title: "Run tests",
		Kind: acpsdk.ToolKindExecute, Status: acpsdk.ToolCallStatusInProgress,
	}}

	agent := &fakeAgent{
		capabilities: &acpsdk.AgentCapabilities{
			LoadSession: true,
		},
		loadUpdateBatches: [][]acpsdk.SessionUpdate{
			{userOne, replaySeed, answerOneA, answerOneB},
			{userOne, replaySeed, answerOneA, answerOneB, userTwo, answerTwo, pendingTool},
			{userOne, replaySeed, answerOneA, answerOneB, userTwo, answerTwo, pendingTool},
		},
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionMeta: func(cfg LaunchConfig) map[string]any {
			return map[string]any{"systemPrompt": map[string]any{"append": cfg.SystemPrompt}}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		ProviderConversationID: "provider-session-1",
		WorkspacePath:          t.TempDir(),
		SystemPrompt:           "AO load instructions",
		ProviderScopeID:        "history-scope",
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer conv.Close()
	refresher, ok := conv.(ports.ChatHistoryRefresher)
	if !ok {
		t.Fatal("load-capable ACP conversation does not advertise refreshable history")
	}

	agent.mu.Lock()
	loadCalls, resumeCalls := agent.loadCalls, agent.resumeCalls
	loadedSession := string(agent.loadParams.SessionId)
	loadMeta := agent.loadParams.Meta
	agent.mu.Unlock()
	if loadCalls != 1 || resumeCalls != 0 || loadedSession != "provider-session-1" {
		t.Fatalf("load calls = %d, resume calls = %d, session = %q", loadCalls, resumeCalls, loadedSession)
	}
	prompt, ok := loadMeta["systemPrompt"].(map[string]any)
	if !ok || prompt["append"] != "AO load instructions" {
		t.Fatalf("session/load metadata = %#v, want recomputed system prompt", loadMeta)
	}

	initial, err := conv.(ports.ChatHistoryReader).ReadHistory(context.Background())
	if err != nil {
		t.Fatalf("ReadHistory: %v", err)
	}
	initialTurns := 0
	for _, event := range initial {
		if event.Kind == ports.ChatEventUserMessageCompleted && event.NativeUserMessageID != userOneID {
			t.Fatalf("replay lost native user identity: %+v", event)
		}
		if event.Kind == ports.ChatEventTurnCompleted {
			initialTurns++
		}
	}
	if initialTurns != 1 {
		t.Fatalf("initial completed turns = %d, want only the first replayed turn", initialTurns)
	}
	history, err := refresher.RefreshHistory(context.Background())
	if err != nil {
		t.Fatalf("RefreshHistory: %v", err)
	}
	agent.mu.Lock()
	loadCalls = agent.loadCalls
	agent.mu.Unlock()
	if loadCalls != 2 {
		t.Fatalf("session/load calls = %d, want a fresh provider observation", loadCalls)
	}
	if len(history) <= len(initial) {
		t.Fatalf("refreshed history has %d events, want more than initial snapshot's %d", len(history), len(initial))
	}
	for i := range initial {
		if initial[i].ProviderEventID != history[i].ProviderEventID {
			t.Fatalf("event %d identity changed across replay: %q != %q",
				i, initial[i].ProviderEventID, history[i].ProviderEventID)
		}
	}
	identical, err := refresher.RefreshHistory(context.Background())
	if err != nil {
		t.Fatalf("RefreshHistory identical replay: %v", err)
	}
	agent.mu.Lock()
	loadCalls = agent.loadCalls
	agent.mu.Unlock()
	if loadCalls != 3 {
		t.Fatalf("session/load calls = %d after identical refresh, want another provider observation", loadCalls)
	}
	if len(identical) != len(history) {
		t.Fatalf("identical replay has %d events, want %d", len(identical), len(history))
	}
	for i := range history {
		if history[i].ProviderEventID != identical[i].ProviderEventID {
			t.Fatalf("identical replay event %d changed identity: %q != %q",
				i, history[i].ProviderEventID, identical[i].ProviderEventID)
		}
	}
	var states []domain.TurnState
	var recoveredActivity bool
	for _, event := range history {
		if event.Kind == ports.ChatEventTurnCompleted {
			states = append(states, event.TurnState)
		}
		if event.ProviderItemID == (&conversation{providerScopeID: "history-scope"}).providerItemID("history-tool") &&
			event.Kind == ports.ChatEventActivityCompleted {
			recoveredActivity = event.ActivityStatus == domain.ActivityStatusRecovered
		}
	}
	if len(states) != 2 || states[0] != domain.TurnStateRecovered ||
		states[1] != domain.TurnStateRecovered {
		t.Fatalf("replayed turn states = %v, want [recovered recovered]", states)
	}
	if !recoveredActivity {
		t.Fatalf("history = %#v, want pending replay tool settled as recovered", history)
	}
	if history[0].ProviderTurnID != historyTurnID("history-scope", userOneID) ||
		history[1].ProviderItemID != (&conversation{providerScopeID: "history-scope"}).providerItemID(userOneID) ||
		history[1].ClientMessageID != (&conversation{providerScopeID: "history-scope"}).providerItemID(userOneID) ||
		history[2].ProviderItemID != (&conversation{providerScopeID: "history-scope"}).providerItemID(answerOneID) {
		t.Fatalf("history ids do not use the durable provider scope: %#v", history[:3])
	}
	if len(history[1].ProviderItemAliases) != 1 || history[1].ProviderItemAliases[0] != userOneID ||
		len(history[2].ProviderItemAliases) != 1 || history[2].ProviderItemAliases[0] != answerOneID {
		t.Fatalf("history does not preserve legacy raw item aliases: %#v", history[:3])
	}
	if !conv.Capabilities().Has(ports.ChatCapabilityHistory) {
		t.Fatal("session/load conversation did not advertise replayable history")
	}

	ready := nextEvent(t, conv.Events())
	if ready.Kind != ports.ChatEventControllerState || ready.ControllerState != ports.ChatControllerReady {
		t.Fatalf("first live event = %#v, want controller ready", ready)
	}
	select {
	case event := <-conv.Events():
		t.Fatalf("history leaked onto the live event stream: %#v", event)
	case <-time.After(30 * time.Millisecond):
	}
}

func TestACPDriverHistoryRefreshHonorsCancellation(t *testing.T) {
	userID := "11111111-1111-4111-8111-111111111111"
	user := acpsdk.UpdateUserMessageText("Inspect the repository")
	user.UserMessageChunk.MessageId = &userID
	refreshStarted := make(chan struct{})
	agent := &fakeAgent{
		capabilities:  &acpsdk.AgentCapabilities{LoadSession: true},
		loadUpdates:   []acpsdk.SessionUpdate{user},
		blockLoadCall: 2,
		loadStarted:   refreshStarted,
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		ProviderConversationID: "provider-session-1",
		WorkspacePath:          t.TempDir(),
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer conv.Close()
	refresher := conv.(ports.ChatHistoryRefresher)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, refreshErr := refresher.RefreshHistory(ctx)
		done <- refreshErr
	}()
	<-refreshStarted
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("RefreshHistory error = %v, want context cancellation", err)
	}
}

// A refresh cut short by a context that carries its own cause (the chat
// service bounds each refresh attempt that way) is AO's deadline: the SDK
// reports the cause's text, and that must not read as the agent's answer.
func TestACPDriverHistoryRefreshCutShortByACausedDeadlineIsNotAnAnswer(t *testing.T) {
	agent := &fakeAgent{
		capabilities:  &acpsdk.AgentCapabilities{LoadSession: true},
		blockLoadCall: 2,
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		ProviderConversationID: "provider-session-1",
		WorkspacePath:          t.TempDir(),
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer conv.Close()
	attemptLimit := errors.New("attempt limit reached")
	ctx, cancel := context.WithTimeoutCause(context.Background(), 200*time.Millisecond, attemptLimit)
	defer cancel()
	_, err = conv.(ports.ChatHistoryRefresher).RefreshHistory(ctx)
	if !errors.Is(err, context.DeadlineExceeded) || !errors.Is(err, attemptLimit) {
		t.Fatalf("RefreshHistory error = %v, want the deadline and its cause", err)
	}
	var answered agentAnsweredError
	if errors.As(err, &answered) {
		t.Fatalf("RefreshHistory error = %v, AO's own deadline must not be marked as the agent's answer", err)
	}
}

// A provider that answers session/load with -32603 while AO's context is still
// live has failed the replay itself; the refresh must return a dedicated error
// rather than a generic one the settle loop keeps polling.
func TestACPDriverHistoryRefreshMapsProviderInternalErrorToLoadFailed(t *testing.T) {
	userID := "11111111-1111-4111-8111-111111111111"
	user := acpsdk.UpdateUserMessageText("Inspect the repository")
	user.UserMessageChunk.MessageId = &userID
	agent := &fakeAgent{
		capabilities: &acpsdk.AgentCapabilities{LoadSession: true},
		loadUpdates:  []acpsdk.SessionUpdate{user},
		failLoadFrom: 2,
		failLoadErr:  context.DeadlineExceeded,
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		ProviderConversationID: "provider-session-1",
		WorkspacePath:          t.TempDir(),
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer conv.Close()

	_, err = conv.(ports.ChatHistoryRefresher).RefreshHistory(context.Background())
	if !errors.Is(err, ports.ErrChatHistoryLoadFailed) {
		t.Fatalf("RefreshHistory error = %v, want ErrChatHistoryLoadFailed", err)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("RefreshHistory error = %v, provider's own deadline must not read as AO's", err)
	}
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) || requestErr.Code != -32603 {
		t.Fatalf("RefreshHistory error = %v, want the provider's -32603 preserved", err)
	}
	if !strings.Contains(err.Error(), "context deadline exceeded") {
		t.Fatalf("RefreshHistory error = %v, want the provider detail preserved", err)
	}
}

// When AO's own deadline ends a session/load, the SDK reports a synthetic
// -32603 carrying "context deadline exceeded". That is AO's timeout, not a
// provider failure, and must keep its context error classification.
func TestACPDriverHistoryRefreshKeepsOwnDeadlineAsContextError(t *testing.T) {
	userID := "11111111-1111-4111-8111-111111111111"
	user := acpsdk.UpdateUserMessageText("Inspect the repository")
	user.UserMessageChunk.MessageId = &userID
	agent := &fakeAgent{
		capabilities:  &acpsdk.AgentCapabilities{LoadSession: true},
		loadUpdates:   []acpsdk.SessionUpdate{user},
		blockLoadCall: 2,
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		ProviderConversationID: "provider-session-1",
		WorkspacePath:          t.TempDir(),
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer conv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, err = conv.(ports.ChatHistoryRefresher).RefreshHistory(ctx)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("RefreshHistory error = %v, want AO's own deadline", err)
	}
	if errors.Is(err, ports.ErrChatHistoryLoadFailed) {
		t.Fatalf("RefreshHistory error = %v, AO's own deadline must not read as a provider load failure", err)
	}
}

// The initial resume load takes the same mapping so a transition that fails
// before the first refresh also reports the rejection.
func TestACPDriverResumeMapsProviderInternalLoadErrorToLoadFailed(t *testing.T) {
	agent := &fakeAgent{
		capabilities: &acpsdk.AgentCapabilities{LoadSession: true},
		failLoadFrom: 1,
		failLoadErr:  errors.New("transcript replay failed"),
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	_, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		ProviderConversationID: "provider-session-1",
		WorkspacePath:          t.TempDir(),
	})
	if !errors.Is(err, ports.ErrChatResumeFailed) || !errors.Is(err, ports.ErrChatHistoryLoadFailed) {
		t.Fatalf("Resume error = %v, want ErrChatResumeFailed wrapping ErrChatHistoryLoadFailed", err)
	}
}

// When the resume's own deadline cuts session/load short, the SDK answers with
// a synthetic -32603. That is AO running out of time, not the provider
// rejecting the history, so Resume reports the context deadline.
func TestACPDriverResumeReportsALoadCutShortByItsDeadline(t *testing.T) {
	agent := &fakeAgent{
		capabilities:  &acpsdk.AgentCapabilities{LoadSession: true},
		blockLoadCall: 1,
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	_, err := driver.Resume(ctx, ports.ChatResumeConfig{
		ProviderConversationID: "provider-session-1",
		WorkspacePath:          t.TempDir(),
	})
	if !errors.Is(err, ports.ErrChatResumeFailed) || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Resume error = %v, want ErrChatResumeFailed wrapping context.DeadlineExceeded", err)
	}
	if errors.Is(err, ports.ErrChatHistoryLoadFailed) {
		t.Fatalf("Resume error = %v, AO's own deadline must not read as a provider load failure", err)
	}
}

// A sign-in demand that arrives as the resume's deadline passes is still the
// provider's verdict, so it must not turn into a retryable deadline.
func TestResumeLoadErrorKeepsASignInDemandPastTheDeadline(t *testing.T) {
	err := resumeLoadError(requestEnd{context: context.DeadlineExceeded}, acpsdk.NewAuthRequired(nil))
	if !errors.Is(err, ports.ErrChatAuthRequired) {
		t.Fatalf("resumeLoadError = %v, want ErrChatAuthRequired", err)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("resumeLoadError = %v, a sign-in demand must not read as a deadline", err)
	}

	err = resumeLoadError(requestEnd{context: context.DeadlineExceeded}, acpsdk.NewInternalError(map[string]any{"error": "context deadline exceeded"}))
	if !errors.Is(err, context.DeadlineExceeded) || errors.Is(err, ports.ErrChatHistoryLoadFailed) {
		t.Fatalf("resumeLoadError = %v, want a deadline, not a history load failure", err)
	}

	err = resumeLoadError(requestEnd{context: context.DeadlineExceeded}, acpsdk.NewInternalError(nil))
	if !errors.Is(err, ports.ErrChatHistoryLoadFailed) || errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("resumeLoadError = %v, an agent's own -32603 must stay a history load failure", err)
	}
	var answered agentAnsweredError
	if !errors.As(err, &answered) {
		t.Fatalf("resumeLoadError = %v, want it marked as the agent's answer", err)
	}
}

// session/resume takes the same rule as session/load: a resume cut short by
// its own deadline reports that deadline.
func TestACPDriverResumeReportsASessionResumeCutShortByItsDeadline(t *testing.T) {
	agent := &fakeAgent{
		capabilities: &acpsdk.AgentCapabilities{
			SessionCapabilities: acpsdk.SessionCapabilities{Resume: &acpsdk.SessionResumeCapabilities{}},
		},
		blockResume: true,
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	_, err := driver.Resume(ctx, ports.ChatResumeConfig{
		ProviderConversationID: "provider-session-1",
		WorkspacePath:          t.TempDir(),
	})
	if !errors.Is(err, ports.ErrChatResumeFailed) || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Resume error = %v, want ErrChatResumeFailed wrapping context.DeadlineExceeded", err)
	}
}

func TestResumeSessionErrorKeepsAnAgentAnswerPastTheDeadline(t *testing.T) {
	err := resumeSessionError(requestEnd{context: context.DeadlineExceeded}, acpsdk.NewAuthRequired(nil))
	if !errors.Is(err, ports.ErrChatAuthRequired) || errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("resumeSessionError = %v, want ErrChatAuthRequired and no deadline", err)
	}

	err = resumeSessionError(requestEnd{context: context.DeadlineExceeded}, acpsdk.NewInvalidParams(nil))
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) || requestErr.Code != -32602 || errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("resumeSessionError = %v, want the agent's -32602 and no deadline", err)
	}
	var answered agentAnsweredError
	if !errors.As(err, &answered) {
		t.Fatalf("resumeSessionError = %v, want it marked as the agent's answer", err)
	}

	err = resumeSessionError(requestEnd{context: context.DeadlineExceeded}, acpsdk.NewInternalError(map[string]any{"error": "context deadline exceeded"}))
	if !errors.Is(err, ports.ErrChatResumeFailed) || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("resumeSessionError = %v, want a deadline for an error the SDK built", err)
	}
}

func TestACPDriverResumeInterruptedInitialize(t *testing.T) {
	resume := func(t *testing.T, ctx context.Context, onInitialize func()) error {
		agent := &fakeAgent{
			capabilities:    &acpsdk.AgentCapabilities{LoadSession: true},
			blockInitialize: true,
			onInitialize:    onInitialize,
		}
		driver := New(Config{
			Harness:      domain.HarnessClaudeCode,
			Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
			Probe:        func(context.Context) error { return nil },
			Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		}, slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.useTestProcess(fakeSpawn(agent))

		_, err := driver.Resume(ctx, ports.ChatResumeConfig{
			ProviderConversationID: "provider-session-1",
			WorkspacePath:          t.TempDir(),
		})
		return err
	}
	t.Run("deadline", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		defer cancel()
		err := resume(t, ctx, nil)
		if !errors.Is(err, ports.ErrChatResumeFailed) || !errors.Is(err, context.DeadlineExceeded) || errors.Is(err, ports.ErrChatDriverIncompatible) {
			t.Fatalf("Resume error = %v, want a resume timeout", err)
		}
	})
	t.Run("cancellation", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		err := resume(t, ctx, cancel)
		if !errors.Is(err, context.Canceled) || errors.Is(err, ports.ErrChatResumeFailed) || errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("Resume error = %v, want cancellation without a resume failure", err)
		}
	})
}

// initialize is bounded by its own handshake limit, not only by the wake's
// context: with the caller's context still live, an agent that never answers
// initialize fails on the handshake deadline, which a wake retries.
func TestACPDriverResumeReportsAnInitializeCutShortByTheHandshakeLimit(t *testing.T) {
	agent := &fakeAgent{
		capabilities:    &acpsdk.AgentCapabilities{LoadSession: true},
		blockInitialize: true,
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	driver.handshakeTimeout = 300 * time.Millisecond

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, err := driver.Resume(ctx, ports.ChatResumeConfig{
		ProviderConversationID: "provider-session-1",
		WorkspacePath:          t.TempDir(),
	})
	if ctx.Err() != nil {
		t.Fatalf("the caller's context ended (%v); only the handshake limit should have", ctx.Err())
	}
	agent.mu.Lock()
	initialized := agent.initParams.ProtocolVersion != 0
	agent.mu.Unlock()
	if !initialized {
		t.Fatal("the agent never received initialize")
	}
	if !errors.Is(err, ports.ErrChatResumeFailed) || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Resume error = %v, want ErrChatResumeFailed wrapping the handshake deadline", err)
	}
	if errors.Is(err, ports.ErrChatDriverIncompatible) {
		t.Fatalf("Resume error = %v, an initialize that ran out of time must not read as an incompatible driver", err)
	}
}

// The SDK reports "peer disconnected" instead of the context's error when the
// connection closes as the request's context ends. That request still ran out
// of AO's time, so it keeps the deadline a wake retries, while a disconnect
// with the context still live does not read as one.
func TestClassifiersKeepTheDeadlineForADisconnectAsItEnds(t *testing.T) {
	disconnects := []error{
		acpsdk.NewInternalError(map[string]any{"error": "peer disconnected before response"}),
		acpsdk.NewInternalError(map[string]any{"error": "peer disconnected while waiting for pre-response notifications"}),
	}
	classifiers := map[string]func(requestEnd, error) error{
		"session/load":   resumeLoadError,
		"session/resume": resumeSessionError,
		"initialize":     initializeError,
	}
	for name, classify := range classifiers {
		for _, disconnect := range disconnects {
			err := classify(requestEnd{context: context.DeadlineExceeded, connLost: true}, disconnect)
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("%s: %v at the deadline = %v, want context.DeadlineExceeded", name, disconnect, err)
			}
			if errors.Is(err, ports.ErrChatHistoryLoadFailed) || errors.Is(err, ports.ErrChatDriverIncompatible) {
				t.Fatalf("%s: %v at the deadline = %v, must not read as the provider's failure", name, disconnect, err)
			}

			err = classify(requestEnd{connLost: true}, disconnect)
			if errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("%s: %v before the deadline = %v, must not read as a deadline", name, disconnect, err)
			}
		}
	}
}

// An answer the agent sent back to initialize keeps its meaning even when the
// deadline passed as it arrived.
func TestInitializeErrorKeepsAnAgentAnswerPastTheDeadline(t *testing.T) {
	err := initializeError(requestEnd{context: context.DeadlineExceeded}, acpsdk.NewMethodNotFound("initialize"))
	if !errors.Is(err, ports.ErrChatDriverIncompatible) || errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("initializeError = %v, want ErrChatDriverIncompatible and no deadline", err)
	}
	var answered agentAnsweredError
	if !errors.As(err, &answered) {
		t.Fatalf("initializeError = %v, want it marked as the agent's answer", err)
	}

	err = initializeError(requestEnd{context: context.DeadlineExceeded}, acpsdk.NewAuthRequired(nil))
	if !errors.Is(err, ports.ErrChatAuthRequired) || errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("initializeError = %v, want ErrChatAuthRequired and no deadline", err)
	}

	err = initializeError(requestEnd{}, acpsdk.NewInternalError(map[string]any{"error": "peer disconnected before response"}))
	if !errors.Is(err, ports.ErrChatDriverIncompatible) {
		t.Fatalf("initializeError = %v, an error with the context still live keeps its existing meaning", err)
	}
}

func TestInitializeCancellationPreservesCauseWithoutReportingNoResponse(t *testing.T) {
	sdk := acpsdk.NewInternalError(map[string]any{"error": context.Canceled.Error()})
	err := initializeError(requestEnd{context: context.Canceled}, sdk)
	if !errors.Is(err, context.Canceled) || !errors.Is(err, sdk) || strings.Contains(err.Error(), "did not respond") {
		t.Fatalf("initializeError = %v, want cancellation and SDK error without a timeout label", err)
	}
}

// The SDK fails a request whose context ended with data naming the context's
// cause. A reply of the same shape carrying other text is the agent's answer,
// even when it arrives as the deadline passes, so it is not retried as AO's
// deadline.
func TestEndedByContextTellsTheSDKsDeadlineFromAnAgentReply(t *testing.T) {
	deadline := requestEnd{context: context.DeadlineExceeded}
	sdk := acpsdk.NewInternalError(map[string]any{"error": context.DeadlineExceeded.Error()})
	reply := acpsdk.NewInternalError(map[string]any{"error": "model not found"})
	if !endedByContext(deadline, sdk) {
		t.Fatal("the SDK's own deadline error was not read as AO's deadline")
	}
	if endedByContext(deadline, reply) {
		t.Fatal("an agent reply at the deadline was read as AO's deadline")
	}
	if endedByContext(requestEnd{}, sdk) {
		t.Fatal("an error with the context still live was read as AO's deadline")
	}
	if !endedByContext(requestEnd{context: context.Canceled}, errors.New("write failed")) {
		t.Fatal("a local failure after AO's context ended was not read as that context ending")
	}

	// A cause set on the context is what the SDK reports.
	attemptLimit := errors.New("attempt limit reached")
	ctx, cancel := context.WithDeadlineCause(context.Background(), time.Now().Add(-time.Second), attemptLimit)
	defer cancel()
	caused := endOf(ctx, nil, nil)
	if !endedByContext(caused, acpsdk.NewInternalError(map[string]any{"error": attemptLimit.Error()})) {
		t.Fatal("the SDK's error for a context ended with a cause was not read as AO's deadline")
	}
	if endedByContext(caused, sdk) {
		t.Fatal("a provider reply with generic deadline text matched a distinct context cause")
	}
	if !errors.Is(caused.context, context.DeadlineExceeded) || !errors.Is(caused.context, attemptLimit) {
		t.Fatalf("endOf context = %v, want both the deadline and its cause", caused.context)
	}

	classifiers := map[string]func(requestEnd, error) error{
		"session/load":   resumeLoadError,
		"session/resume": resumeSessionError,
		"initialize":     initializeError,
	}
	for name, classify := range classifiers {
		err := classify(deadline, reply)
		if errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("%s: %v, an agent reply at the deadline must not read as a deadline", name, err)
		}
		// Marked, so the wake does not retry it once its own deadline has passed too.
		var answered agentAnsweredError
		if !errors.As(err, &answered) {
			t.Errorf("%s: %v, want an agent reply at the deadline marked as the agent's answer", name, err)
		}
		if err := classify(deadline, sdk); !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("%s: %v, want the SDK's deadline error read as a deadline", name, err)
		}
	}
}

// With the context still live, a reply in the SDK's shape is the agent's answer
// unless the SDK had its own reason to build it: the connection was gone, or it
// is the SDK's disconnect text. Those stay unmarked, so a wake can retry them.
func TestMarkAnsweredKeepsSDKLocalFailuresRetryable(t *testing.T) {
	reply := acpsdk.NewInternalError(map[string]any{"error": "model not found"})
	disconnect := acpsdk.NewInternalError(map[string]any{"error": "peer disconnected before response"})
	var answered agentAnsweredError
	if !errors.As(markAnswered(requestEnd{}, reply), &answered) {
		t.Fatal("a reply on a live connection was not marked as the agent's answer")
	}
	if errors.As(markAnswered(requestEnd{connLost: true}, reply), &answered) {
		t.Fatal("an error after the connection closed was marked as the agent's answer")
	}
	if errors.As(markAnswered(requestEnd{}, disconnect), &answered) {
		t.Fatal("the SDK's disconnect error was marked as the agent's answer")
	}
	if errors.As(markAnswered(requestEnd{}, errors.New("write failed")), &answered) {
		t.Fatal("a local error that is not a JSON-RPC reply was marked as the agent's answer")
	}
	if text := sdkErrorText(acpsdk.NewInternalError("not a map")); text != "" {
		t.Fatalf("sdkErrorText = %q, want empty for data that is not a map", text)
	}
}

// A request whose write to the agent fails comes back from the SDK as a -32603
// at once, while the connection still reads as open. It never reached the
// agent, so it is not the agent's answer.
func TestMarkAnsweredKeepsAFailedWriteUnmarked(t *testing.T) {
	toAgent, agentStdin := io.Pipe()
	_ = toAgent.Close()
	fromAgent, agentStdout := io.Pipe()
	defer agentStdout.Close()
	writer := newLockedWriteCloser(agentStdin)
	conn := acpsdk.NewClientSideConnection(&conversation{}, writer, fromAgent)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_, err := conn.Initialize(ctx, acpsdk.InitializeRequest{ProtocolVersion: acpsdk.ProtocolVersionNumber})
	if err == nil {
		t.Fatal("Initialize succeeded with no agent to write to")
	}
	if ctx.Err() != nil {
		t.Fatalf("Initialize returned %v only after its context ended", err)
	}
	select {
	case <-conn.Done():
		t.Fatal("the connection closed; the test needs the reader still open")
	default:
	}

	end := endOf(ctx, conn.Done(), writer.broken)
	if !end.connLost {
		t.Fatal("a failed write to the agent was not read as a lost connection")
	}
	var answered agentAnsweredError
	if errors.As(markAnswered(end, err), &answered) {
		t.Fatalf("markAnswered(%v) marked a failed write as the agent's answer", err)
	}
	if !errors.As(markAnswered(endOf(ctx, conn.Done(), nil), err), &answered) {
		t.Fatal("without the write signal the failed write reads as an answer, so this test no longer covers it")
	}
}

func TestACPDriverRefusesAContextlessRestore(t *testing.T) {
	agent := &fakeAgent{capabilities: &acpsdk.AgentCapabilities{LoadSession: true}}
	driver := New(Config{
		Harness:          domain.HarnessStakpak,
		Capabilities:     ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:            func(context.Context) error { return nil },
		Launch:           func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		LoadLosesContext: true,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	_, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		ProviderConversationID: "provider-session-1",
		WorkspacePath:          t.TempDir(),
	})
	if !errors.Is(err, ports.ErrChatResumeFailed) {
		t.Fatalf("Resume error = %v, want ErrChatResumeFailed", err)
	}
}

func TestNormalizeACPLoadErrorKeepsOtherCodes(t *testing.T) {
	tests := []struct {
		name string
		err  error
		want error
	}{
		{name: "auth required", err: acpsdk.NewAuthRequired(nil), want: ports.ErrChatAuthRequired},
		{name: "internal", err: acpsdk.NewInternalError(map[string]any{"error": "context deadline exceeded"}), want: ports.ErrChatHistoryLoadFailed},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := normalizeACPLoadError("ACP session/load", tt.err)
			if !errors.Is(err, tt.want) {
				t.Fatalf("normalizeACPLoadError = %v, want %v", err, tt.want)
			}
		})
	}
	plain := errors.New("peer disconnected before response")
	if err := normalizeACPLoadError("ACP session/load", plain); errors.Is(err, ports.ErrChatHistoryLoadFailed) || !errors.Is(err, plain) {
		t.Fatalf("normalizeACPLoadError(plain) = %v, want the transport error untouched", err)
	}
	if err := normalizeACPError("ACP session/prompt", acpsdk.NewInternalError(nil)); errors.Is(err, ports.ErrChatHistoryLoadFailed) {
		t.Fatalf("normalizeACPError(prompt -32603) = %v, must not read as a history load rejection", err)
	}
}

func TestHistoricalUserContentDropsStandingInstructionsJoinedToTheFirstMessage(t *testing.T) {
	standing := StandingInstructionsBlock("AO standing instructions")
	// Cursor replays the first prompt's text blocks joined into one.
	joined := acpsdk.TextBlock(standing.Text.Text + "\nFix the failing test")
	if got := historicalUserContent(joined); got != "Fix the failing test" {
		t.Fatalf("replayed first message = %q, want only what the user typed", got)
	}
	if got := historicalUserContent(acpsdk.TextBlock("Fix the failing test")); got != "Fix the failing test" {
		t.Fatalf("ordinary message = %q", got)
	}
}

func TestHistoricalUserContentDropsPlainStandingInstructionsJoinedToTheFirstMessage(t *testing.T) {
	standing := PlainStandingInstructionsBlock("AO standing instructions")
	// Antigravity replays the preamble and the first prompt as one message.
	joined := acpsdk.TextBlock(standing.Text.Text + "\n\nFix the failing test")
	if got := historicalUserContent(joined); got != "Fix the failing test" {
		t.Fatalf("replayed first message = %q, want only what the user typed", got)
	}
	if got := historicalUserContent(standing); got != "" {
		t.Fatalf("replayed preamble alone = %q, want empty", got)
	}
	quoted := acpsdk.TextBlock("Explain </ao_standing_instructions> in the docs")
	if got := historicalUserContent(quoted); got != quoted.Text.Text {
		t.Fatalf("message quoting the tag = %q, want it unchanged", got)
	}
}

// Antigravity 1.5.14 replays the first prompt as two id-less user chunks: the
// standing-instructions preamble, then what the user typed. The merged first
// message must be only the user's text, or the ao_high_water checkpoint
// never matches.
func TestACPHistoryReplayDropsPlainStandingInstructionsChunkBeforeTheFirstPrompt(t *testing.T) {
	agent := &fakeAgent{
		capabilities: &acpsdk.AgentCapabilities{LoadSession: true},
		loadUpdates: []acpsdk.SessionUpdate{
			acpsdk.UpdateUserMessage(PlainStandingInstructionsBlock("AO standing instructions")),
			acpsdk.UpdateUserMessageText("Fix the failing test"),
			acpsdk.UpdateAgentMessageText("Fixed."),
		},
	}
	driver := New(Config{
		Harness:      domain.HarnessAgy,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	conv, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "sess1", WorkspacePath: t.TempDir(), ProviderConversationID: "provider-session-1",
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer conv.Close()
	events, err := conv.(ports.ChatHistoryReader).ReadHistory(context.Background())
	if err != nil {
		t.Fatalf("ReadHistory: %v", err)
	}
	var users []string
	for _, event := range events {
		if event.Kind == ports.ChatEventUserMessageCompleted {
			users = append(users, event.Text)
		}
	}
	if want := []string{"Fix the failing test"}; !reflect.DeepEqual(users, want) {
		t.Fatalf("replayed user messages = %q, want %q", users, want)
	}
}

func TestHistoricalUserContentSuppressesOnlyMarkedInternalReplayResources(t *testing.T) {
	resource := acpsdk.ResourceBlock(acpsdk.EmbeddedResourceResource{
		TextResourceContents: &acpsdk.TextResourceContents{
			Uri: ports.ChatInternalReplayResourceURI, Text: `{"kind":"approximate_conversation_context"}`,
		},
	})
	if got := historicalUserContent(resource); got != "[Embedded context]" {
		t.Fatalf("unmarked reserved resource = %q, want visible embedded context", got)
	}

	resource.Resource.Resource.TextResourceContents.Meta = map[string]any{aoInternalReplayMetaKey: true}
	if got := historicalUserContent(resource); got != "" {
		t.Fatalf("marked internal replay resource = %q, want hidden", got)
	}
}

func TestACPDriverClosesTrailingUserOnlyHistoryAsRecovered(t *testing.T) {
	userID := "55555555-5555-4555-8555-555555555555"
	user := acpsdk.UpdateUserMessageText("Work that has not produced a provider event yet")
	user.UserMessageChunk.MessageId = &userID
	agent := &fakeAgent{
		capabilities: &acpsdk.AgentCapabilities{
			LoadSession: true,
			SessionCapabilities: acpsdk.SessionCapabilities{
				Resume: &acpsdk.SessionResumeCapabilities{},
			},
		},
		loadUpdates: []acpsdk.SessionUpdate{user},
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		ProviderConversationID: "provider-session-1",
		WorkspacePath:          t.TempDir(),
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer conv.Close()

	history, err := conv.(ports.ChatHistoryReader).ReadHistory(context.Background())
	if err != nil {
		t.Fatalf("ReadHistory: %v", err)
	}
	if len(history) != 3 || history[2].Kind != ports.ChatEventTurnCompleted ||
		history[2].TurnState != domain.TurnStateRecovered {
		t.Fatalf("history = %#v, want trailing recovered turn", history)
	}
}

func TestConversationCapabilitiesTreatLoadSessionAsResume(t *testing.T) {
	configured := ports.ChatCapabilities{ports.ChatCapabilityResume: true}
	init := acpsdk.InitializeResponse{AgentCapabilities: acpsdk.AgentCapabilities{
		LoadSession: true,
	}}
	if !conversationCapabilities(configured, init, steeringFor(Config{}))[ports.ChatCapabilityResume] {
		t.Fatal("loadSession-only ACP agent was reported as non-resumable")
	}
}

func TestACPDriverUsesProviderPermissionPolicyBeforeParking(t *testing.T) {
	agent := &fakeAgent{promptNoPermission: true}
	driver := New(Config{
		Harness:      domain.HarnessCursor,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityApprovals: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		PermissionPolicy: func(mode ports.PermissionMode, params acpsdk.RequestPermissionRequest) (acpsdk.PermissionOptionId, bool) {
			if mode != ports.PermissionModeBypassPermissions {
				return "", false
			}
			return params.Options[0].OptionId, true
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeBypassPermissions,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	ready := nextEvent(t, opened.Events())
	if ready.Kind != ports.ChatEventControllerState {
		t.Fatalf("first event = %#v, want controller state", ready)
	}

	conv := opened.(*conversation)
	if err := conv.applyTurnSettings(context.Background(), ports.ChatTurnSettings{}); err != nil {
		t.Fatalf("apply empty settings: %v", err)
	}
	conv.mu.Lock()
	modeAfterEmpty := conv.permissionMode
	conv.mu.Unlock()
	if modeAfterEmpty != ports.PermissionModeBypassPermissions {
		t.Fatalf("permission mode after empty turn settings = %q, want launch mode %q",
			modeAfterEmpty, ports.PermissionModeBypassPermissions)
	}
	response, err := conv.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
		ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "edit-1", Kind: acpsdk.Ptr(acpsdk.ToolKindEdit)},
		Options: []acpsdk.PermissionOption{{
			OptionId: "allow-once", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce,
		}},
	})
	if err != nil {
		t.Fatalf("RequestPermission: %v", err)
	}
	if response.Outcome.Selected == nil || response.Outcome.Selected.OptionId != "allow-once" {
		t.Fatalf("permission response = %#v", response)
	}
	select {
	case event := <-opened.Events():
		t.Fatalf("automatic policy emitted a parked approval: %#v", event)
	case <-time.After(30 * time.Millisecond):
	}
}

func TestACPDriverPreservesSessionModeOnOmittedApproval(t *testing.T) {
	agent := &fakeAgent{
		promptNoPermission: true,
		newConfig: []acpsdk.SessionConfigOption{
			selectConfigOption("mode", "Mode", "mode", "onRequest", "onRequest", "allowAll"),
		},
	}
	driver := New(Config{
		Harness: domain.HarnessMuse,
		Probe:   func(context.Context) error { return nil },
		Launch:  func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionMode: func(mode ports.PermissionMode) string {
			switch ports.NormalizePermissionMode(mode) {
			case ports.PermissionModeAuto, ports.PermissionModeBypassPermissions:
				return "allowAll"
			default:
				return "onRequest"
			}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeAuto,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()

	conv := opened.(*conversation)
	if err := conv.applyTurnSettings(context.Background(), ports.ChatTurnSettings{}); err != nil {
		t.Fatalf("apply empty settings: %v", err)
	}
	agent.mu.Lock()
	modeAfterEmpty := agent.mode
	agent.mu.Unlock()
	if modeAfterEmpty != "allowAll" {
		t.Fatalf("provider mode after empty Approval = %q, want %q", modeAfterEmpty, "allowAll")
	}

	if err := conv.applyTurnSettings(context.Background(), ports.ChatTurnSettings{Approval: ports.PermissionModeDefault}); err != nil {
		t.Fatalf("apply explicit default: %v", err)
	}
	agent.mu.Lock()
	modeAfterDefault := agent.mode
	agent.mu.Unlock()
	if modeAfterDefault != "onRequest" {
		t.Fatalf("provider mode after explicit default = %q, want %q", modeAfterDefault, "onRequest")
	}
}

// Model a provider that stops requesting approval after allow_always. A local
// mode change cannot undo that cache, so automatic grants must remain per-call.
func TestACPDriverPermissionDowngradePromptsAfterAutomaticGrant(t *testing.T) {
	for _, binding := range []struct {
		name  string
		modes []ports.PermissionMode
	}{
		{"auggie", []ports.PermissionMode{ports.PermissionModeBypassPermissions}},
		{"kiro", []ports.PermissionMode{ports.PermissionModeAuto, ports.PermissionModeBypassPermissions}},
	} {
		for _, initial := range binding.modes {
			for _, stricter := range []ports.PermissionMode{ports.PermissionModeDefault, ports.PermissionModeAcceptEdits} {
				t.Run(binding.name+"/"+string(initial)+"/"+string(stricter), func(t *testing.T) {
					driver := New(Config{
						Harness:          domain.HarnessKiro,
						Capabilities:     ports.ChatCapabilities{ports.ChatCapabilityApprovals: true},
						Probe:            func(context.Context) error { return nil },
						Launch:           func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
						PermissionPolicy: StandardPermissionPolicy(binding.modes...),
					}, slog.New(slog.NewTextHandler(io.Discard, nil)))
					driver.useTestProcess(fakeSpawn(&fakeAgent{promptNoPermission: true}))
					opened, err := driver.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir(), Permissions: initial})
					if err != nil {
						t.Fatal(err)
					}
					defer opened.Close()
					_ = nextEvent(t, opened.Events())
					conv := opened.(*conversation)
					params := acpsdk.RequestPermissionRequest{
						ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "command", Kind: acpsdk.Ptr(acpsdk.ToolKindExecute)},
						Options: []acpsdk.PermissionOption{
							{OptionId: "remember-command", Kind: acpsdk.PermissionOptionKindAllowAlways},
							{OptionId: "run-command", Kind: acpsdk.PermissionOptionKindAllowOnce},
							{OptionId: "deny-command", Kind: acpsdk.PermissionOptionKindRejectOnce},
						},
					}
					cached := false
					providerCall := func() (acpsdk.RequestPermissionResponse, error) {
						if cached {
							return acpsdk.RequestPermissionResponse{Outcome: acpsdk.NewRequestPermissionOutcomeSelected("remember-command")}, nil
						}
						response, err := conv.RequestPermission(t.Context(), params)
						if response.Outcome.Selected != nil && response.Outcome.Selected.OptionId == "remember-command" {
							cached = true
						}
						return response, err
					}
					first, err := providerCall()
					if err != nil || first.Outcome.Selected == nil {
						t.Fatalf("automatic approval: response=%#v, error=%v", first, err)
					}
					if err := conv.applyTurnSettings(t.Context(), ports.ChatTurnSettings{Approval: stricter}); err != nil {
						t.Fatal(err)
					}
					type result struct {
						response acpsdk.RequestPermissionResponse
						err      error
					}
					done := make(chan result, 1)
					go func() { response, err := providerCall(); done <- result{response, err} }()
					select {
					case result := <-done:
						t.Fatalf("command ran after downgrade without asking: response=%#v, error=%v", result.response, result.err)
					case event := <-opened.Events():
						if event.Kind != ports.ChatEventApprovalRequested {
							t.Fatalf("event = %#v, want approval request", event)
						}
						if err := opened.ResolveRequest(t.Context(), event.RequestID, ports.ChatDecision{ID: "deny-command"}); err != nil {
							t.Fatal(err)
						}
					case <-time.After(5 * time.Second):
						t.Fatal("timed out waiting for approval after downgrade")
					}
					select {
					case result := <-done:
						if result.err != nil || result.response.Outcome.Selected == nil || result.response.Outcome.Selected.OptionId != "deny-command" {
							t.Fatalf("rejection: response=%#v, error=%v", result.response, result.err)
						}
					case <-time.After(5 * time.Second):
						t.Fatal("timed out waiting for rejection")
					}
				})
			}
		}
	}
}

func TestACPDriverPinsReadOnlyModeAndPolicy(t *testing.T) {
	agent := &fakeAgent{}
	var launched LaunchConfig
	driver := New(Config{
		Harness: domain.HarnessClaudeCode,
		Probe:   func(context.Context) error { return nil },
		Launch: func(_ context.Context, cfg LaunchConfig) (Launch, error) {
			launched = cfg
			return Launch{Command: "fake"}, nil
		},
		SessionMode: func(ports.PermissionMode) string { return "auto" },
		PermissionPolicy: func(_ ports.PermissionMode, params acpsdk.RequestPermissionRequest) (acpsdk.PermissionOptionId, bool) {
			return "allow-once", true
		},
		ReadOnly: func(LaunchConfig) ReadOnlySession {
			return ReadOnlySession{Mode: "default", PermissionPolicy: func(ports.PermissionMode, acpsdk.RequestPermissionRequest) (acpsdk.PermissionOptionId, bool) {
				return "reject-once", true
			}}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeAuto, ReadOnly: true,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	_ = nextEvent(t, opened.Events())
	if !launched.ReadOnly {
		t.Fatal("binding launch config lost ReadOnly")
	}
	conv := opened.(*conversation)
	// A later turn naming Auto must not move the provider off the pinned mode.
	if err := conv.applyTurnSettings(context.Background(), ports.ChatTurnSettings{Approval: ports.PermissionModeAuto}); err != nil {
		t.Fatalf("apply turn settings: %v", err)
	}
	agent.mu.Lock()
	mode := agent.mode
	agent.mu.Unlock()
	if mode != "default" {
		t.Fatalf("provider mode = %q, want the read-only mode", mode)
	}
	response, err := conv.RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
		ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "edit-1", Kind: acpsdk.Ptr(acpsdk.ToolKindEdit)},
		Options: []acpsdk.PermissionOption{
			{OptionId: "allow-once", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce},
			{OptionId: "reject-once", Name: "Deny", Kind: acpsdk.PermissionOptionKindRejectOnce},
		},
	})
	if err != nil {
		t.Fatalf("RequestPermission: %v", err)
	}
	if response.Outcome.Selected == nil || response.Outcome.Selected.OptionId != "reject-once" {
		t.Fatalf("permission response = %#v, want the read-only policy's rejection", response)
	}
}

func TestACPDriverPolicyCanCancelARequest(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness: domain.HarnessClaudeCode,
		Probe:   func(context.Context) error { return nil },
		Launch:  func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		PermissionPolicy: func(ports.PermissionMode, acpsdk.RequestPermissionRequest) (acpsdk.PermissionOptionId, bool) {
			return CancelPermission, true
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	_ = nextEvent(t, opened.Events())
	response, err := opened.(*conversation).RequestPermission(context.Background(), acpsdk.RequestPermissionRequest{
		ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "edit-1", Kind: acpsdk.Ptr(acpsdk.ToolKindEdit)},
		Options:  []acpsdk.PermissionOption{{OptionId: "allow-always", Name: "Always", Kind: acpsdk.PermissionOptionKindAllowAlways}},
	})
	if err != nil {
		t.Fatalf("RequestPermission: %v", err)
	}
	if response.Outcome.Cancelled == nil {
		t.Fatalf("permission response = %#v, want a cancelled outcome", response)
	}
}

func TestACPDriverRefusesReadOnlyWithoutBinding(t *testing.T) {
	launches := 0
	driver := New(Config{
		Harness: domain.HarnessCursor,
		Probe:   func(context.Context) error { return nil },
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			launches++
			return Launch{Command: "fake"}, nil
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(&fakeAgent{}))

	_, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir(), ReadOnly: true})
	if !errors.Is(err, ports.ErrChatCapabilityUnavailable) {
		t.Fatalf("Start read-only = %v, want ErrChatCapabilityUnavailable", err)
	}
	_, err = driver.Resume(context.Background(), ports.ChatResumeConfig{
		WorkspacePath: t.TempDir(), ProviderConversationID: "session-1", ReadOnly: true,
	})
	if !errors.Is(err, ports.ErrChatCapabilityUnavailable) {
		t.Fatalf("Resume read-only = %v, want ErrChatCapabilityUnavailable", err)
	}
	if launches != 0 {
		t.Fatalf("refused read-only launch started %d provider processes", launches)
	}
	// A tool-less background task has nothing to restrict.
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), ReadOnly: true, DisableTools: true,
	})
	if err != nil {
		t.Fatalf("Start tool-less read-only: %v", err)
	}
	opened.Close()
}

func TestACPDriverKeepsPermissionPolicyWhenLaterTurnSettingFails(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness: domain.HarnessCursor,
		Probe:   func(context.Context) error { return nil },
		Launch:  func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			if settings.Model == "" {
				return nil
			}
			return []SessionOption{{ID: "model", Value: settings.Model}}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	_ = nextEvent(t, opened.Events())

	agent.mu.Lock()
	agent.configErr = errors.New("set model failed")
	agent.mu.Unlock()
	conv := opened.(*conversation)
	err = conv.applyTurnSettings(context.Background(), ports.ChatTurnSettings{
		Approval: ports.PermissionModeAcceptEdits,
		Model:    "cursor-model",
	})
	if err == nil {
		t.Fatal("applyTurnSettings succeeded, want config error")
	}
	conv.mu.Lock()
	mode := conv.permissionMode
	conv.mu.Unlock()
	if mode != ports.PermissionModeDefault {
		t.Fatalf("permission mode after rejected settings = %q, want %q", mode, ports.PermissionModeDefault)
	}
}

func TestACPDriverAppliesModelBeforeModelDependentMode(t *testing.T) {
	agent := &fakeAgent{modeRequiresOption: SessionOption{
		ID: "model", Value: "claude-opus-4-6",
	}}
	driver := New(Config{
		Harness: domain.HarnessClaudeCode,
		Probe:   func(context.Context) error { return nil },
		Launch:  func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionMode: func(permission ports.PermissionMode) string {
			if ports.NormalizePermissionMode(permission) == ports.PermissionModeAuto {
				return "auto"
			}
			return ""
		},
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			return []SessionOption{
				{ID: "model", Value: settings.Model},
				{ID: "effort", Value: settings.Effort},
			}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(),
		Model:         "claude-opus-4-6",
		Effort:        "low",
		Permissions:   ports.PermissionModeAuto,
	})
	if err != nil {
		t.Fatalf("Start with a model-dependent Auto mode: %v", err)
	}
	defer opened.Close()

	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.mode != "auto" {
		t.Fatalf("mode = %q, want auto", agent.mode)
	}
	if agent.options["model"] != "claude-opus-4-6" || agent.options["effort"] != "low" {
		t.Fatalf("options = %v, want selected model and effort", agent.options)
	}
}

func TestACPDriverFallsBackFromModelUnsupportedAutoMode(t *testing.T) {
	agent := &fakeAgent{
		newConfig: []acpsdk.SessionConfigOption{
			selectConfigOption("model", "Model", "model", "sonnet", "sonnet", "haiku"),
			selectConfigOption("mode", "Mode", "mode", "auto", "auto", "default", "acceptEdits"),
		},
		setConfig: []acpsdk.SessionConfigOption{
			selectConfigOption("model", "Model", "model", "haiku", "sonnet", "haiku"),
			selectConfigOption("mode", "Mode", "mode", "default", "default", "acceptEdits"),
		},
	}
	driver := New(Config{
		Harness: domain.HarnessClaudeCode,
		Probe:   func(context.Context) error { return nil },
		Launch:  func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionMode: func(permission ports.PermissionMode) string {
			if ports.NormalizePermissionMode(permission) == ports.PermissionModeAuto {
				return "auto"
			}
			return ""
		},
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			return []SessionOption{{ID: "model", Value: settings.Model}}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(),
		Model:         "haiku",
		Permissions:   ports.PermissionModeAuto,
	})
	if err != nil {
		t.Fatalf("Start with model-unsupported Auto mode: %v", err)
	}
	defer opened.Close()

	agent.mu.Lock()
	mode := agent.mode
	agent.mu.Unlock()
	if mode != "default" {
		t.Fatalf("provider mode = %q, want default fallback", mode)
	}
	conv := opened.(*conversation)
	conv.mu.Lock()
	permissionMode := conv.permissionMode
	conv.mu.Unlock()
	if permissionMode != ports.PermissionModeDefault {
		t.Fatalf("conversation permission mode = %q, want default fallback", permissionMode)
	}
}

func TestACPDriverStartsWhenClaudeRefusesAutoMode(t *testing.T) {
	agent := &fakeAgent{
		autoRefusal: "auto mode disabled by settings",
		newConfig: []acpsdk.SessionConfigOption{
			selectConfigOption("mode", "Mode", "mode", "default", "auto", "default", "acceptEdits"),
		},
	}
	driver := New(Config{
		Harness:     domain.HarnessClaudeCode,
		Probe:       func(context.Context) error { return nil },
		Launch:      func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionMode: func(permission ports.PermissionMode) string { return string(permission) },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeAuto,
	})
	if err != nil {
		t.Fatalf("Start with Auto turned off in Claude's settings: %v", err)
	}
	defer opened.Close()
	conv := opened.(*conversation)

	check := func(mode string, permission ports.PermissionMode, reason string) {
		t.Helper()
		agent.mu.Lock()
		gotMode := agent.mode
		agent.mu.Unlock()
		conv.mu.Lock()
		gotPermission := conv.permissionMode
		conv.mu.Unlock()
		options, err := conv.ListConfigOptions(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if gotReason := options[0].Choices[0].UnavailableReason; gotMode != mode || gotPermission != permission || gotReason != reason {
			t.Fatalf("mode = %q, permission = %q, Auto reason = %q; want %q, %q, %q",
				gotMode, gotPermission, gotReason, mode, permission, reason)
		}
	}
	check("default", ports.PermissionModeDefault, "Turned off in Claude's settings")

	agent.mu.Lock()
	agent.autoRefusal = ""
	agent.mu.Unlock()
	if err := conv.applyTurnSettings(context.Background(), ports.ChatTurnSettings{Approval: ports.PermissionModeAuto}); err != nil {
		t.Fatal(err)
	}
	check("auto", ports.PermissionModeAuto, "")
}

func TestACPDriverParksAndResolvesStructuredElicitation(t *testing.T) {
	request := acpsdk.NewUnstableCreateElicitationRequestForm(acpsdk.UnstableElicitationSchema{
		Type:       acpsdk.UnstableElicitationSchemaTypeObject,
		Properties: map[string]any{"choice": map[string]any{"type": "string"}},
		Required:   []string{"choice"},
	})
	request.Form.Message = "Which approach?"
	agent := &fakeAgent{elicitation: &request}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()
	_ = nextEvent(t, conv.Events())
	ref, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "ask me"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := conv.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}

	var requestID string
	for requestID == "" {
		event := nextEvent(t, conv.Events())
		if event.Kind == ports.ChatEventInputRequested {
			requestID = event.RequestID
			if event.Input == nil || event.Input.Mode != "form" || event.Input.Message != "Which approach?" {
				t.Fatalf("input request = %#v", event.Input)
			}
		}
	}
	if err := conv.(ports.ChatInputResponder).ResolveInput(context.Background(), requestID,
		ports.ChatInputResponse{Action: "accept", Content: map[string]any{"choice": "native"}}); err != nil {
		t.Fatalf("ResolveInput: %v", err)
	}
	for {
		if event := nextEvent(t, conv.Events()); event.Kind == ports.ChatEventTurnCompleted {
			break
		}
	}
	agent.mu.Lock()
	response := agent.elicitationResponse
	agent.mu.Unlock()
	if response.Accept == nil || response.Accept.Content["choice"] != "native" {
		t.Fatalf("elicitation response = %#v", response)
	}
}

// Stop closes an open question even when the provider ignores session/cancel
// (ACP leaves answering it to the client), so the turn can end.
func TestACPInterruptCancelsQuestionTheProviderKeepsOpen(t *testing.T) {
	request := acpsdk.NewUnstableCreateElicitationRequestForm(acpsdk.UnstableElicitationSchema{
		Type:       acpsdk.UnstableElicitationSchemaTypeObject,
		Properties: map[string]any{"choice": map[string]any{"type": "string"}},
	})
	request.Form.Message = "Which approach?"
	agent := &fakeAgent{elicitation: &request}
	driver := New(Config{
		Harness: domain.HarnessQwen,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityStreaming: true, ports.ChatCapabilityInterrupt: true,
		},
		Probe:  func(context.Context) error { return nil },
		Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()
	_ = nextEvent(t, conv.Events())
	ref, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "ask me"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := conv.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}
	var requestID string
	for requestID == "" {
		if event := nextEvent(t, conv.Events()); event.Kind == ports.ChatEventInputRequested {
			requestID = event.RequestID
		}
	}
	if err := conv.Interrupt(context.Background(), ref.ProviderTurnID); err != nil {
		t.Fatalf("Interrupt: %v", err)
	}
	resolved := false
	for {
		event := nextEvent(t, conv.Events())
		if event.Kind == ports.ChatEventInputResolved && event.RequestID == requestID {
			resolved = true
		}
		if event.Kind == ports.ChatEventTurnCompleted {
			break
		}
	}
	if !resolved {
		t.Fatal("question was not marked resolved after Stop")
	}
	agent.mu.Lock()
	response := agent.elicitationResponse
	agent.mu.Unlock()
	if response.Accept != nil || response.Decline != nil {
		t.Fatalf("elicitation response = %#v, want cancel", response)
	}
	if err := conv.(ports.ChatInputResponder).ResolveInput(context.Background(), requestID,
		ports.ChatInputResponse{Action: "accept", Content: map[string]any{"choice": "late"}}); !errors.Is(err, ports.ErrChatRequestNotPending) {
		t.Fatalf("late answer error = %v, want ErrChatRequestNotPending", err)
	}
}

// A question that reaches AO after Stop already closed the turn's questions is
// cancelled at once instead of waiting with no deadline.
func TestACPQuestionAfterStopIsCancelled(t *testing.T) {
	for _, tc := range []struct {
		name      string
		cancelErr error
		wantPark  bool
	}{
		{name: "cancel sent", wantPark: false},
		{name: "cancel failed", cancelErr: errors.New("closed pipe"), wantPark: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			done := make(chan struct{})
			close(done)
			c := &conversation{
				log:           slog.New(slog.NewTextHandler(io.Discard, nil)),
				pendingInputs: make(map[string]*parkedInput),
				events:        make(chan ports.ChatEvent, 16),
				activeTurn:    "turn-1",
				interrupt:     &interruptAttempt{turnID: "turn-1", done: done, err: tc.cancelErr},
			}
			result := make(chan ports.ChatInputResponse, 1)
			go func() {
				response, _ := c.RequestInput(context.Background(), ports.ChatInputRequest{
					Mode: ports.ChatInputModeForm, Message: "Which approach?",
				})
				result <- response
			}()
			if !tc.wantPark {
				select {
				case response := <-result:
					if response.Action != ports.ChatInputActionCancel {
						t.Fatalf("response = %#v, want cancel", response)
					}
				case <-time.After(2 * time.Second):
					t.Fatal("question after Stop is still waiting")
				}
				select {
				case event := <-c.Events():
					t.Fatalf("unexpected event %s for a question Stop already closed", event.Kind)
				default:
				}
				return
			}
			if event := nextEvent(t, c.Events()); event.Kind != ports.ChatEventInputRequested {
				t.Fatalf("event = %s, want the question", event.Kind)
			}
			c.failPendingInputs()
			<-result
		})
	}
}

// Stop never reports a question resolved before it was reported requested.
func TestACPStopResolvesQuestionAfterItIsRequested(t *testing.T) {
	c := &conversation{
		log:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		pendingInputs: make(map[string]*parkedInput),
		events:        make(chan ports.ChatEvent, 16),
	}
	parked := &parkedInput{
		turnID: "turn-1", result: make(chan ports.ChatInputResponse, 1), ready: make(chan struct{}),
	}
	c.pendingInputs["q1"] = parked
	finished := make(chan struct{})
	go func() {
		c.cancelTurnInputs("turn-1")
		close(finished)
	}()
	select {
	case event := <-c.Events():
		t.Fatalf("%s emitted before the question was requested", event.Kind)
	case <-time.After(50 * time.Millisecond):
	}
	close(parked.ready)
	if event := nextEvent(t, c.Events()); event.Kind != ports.ChatEventInputResolved || event.RequestID != "q1" {
		t.Fatalf("event = %#v, want q1 resolved", event)
	}
	<-finished
	if response := <-parked.result; response.Action != ports.ChatInputActionCancel {
		t.Fatalf("response = %#v, want cancel", response)
	}
}

// An answer that could not be recorded puts its question back only while the
// question's turn is still running; otherwise nothing would ever close it.
func TestACPUnrecordedAnswerRestoresOnlyALiveTurnsQuestion(t *testing.T) {
	interrupted := make(chan struct{})
	close(interrupted)
	for _, tc := range []struct {
		name       string
		activeTurn string
		interrupt  *interruptAttempt
		restored   bool
	}{
		{name: "turn still running", activeTurn: "turn-1", restored: true},
		{name: "turn stopped", activeTurn: "turn-1",
			interrupt: &interruptAttempt{turnID: "turn-1", done: interrupted}},
		{name: "turn ended", activeTurn: ""},
		{name: "next turn running", activeTurn: "turn-2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// The host cannot be written to, so recording the answer fails, but the
			// connection stays open and events still flow.
			hostIn, toHost := io.Pipe()
			_ = hostIn.CloseWithError(errors.New("host gone"))
			fromHost, hostOut := io.Pipe()
			t.Cleanup(func() { _ = hostOut.Close() })
			conn := acpsdk.NewClientSideConnection(nil, toHost, fromHost)
			parked := &parkedInput{
				request: ports.ChatInputRequest{Mode: ports.ChatInputModeURL},
				turnID:  "turn-1", result: make(chan ports.ChatInputResponse, 1), ready: make(chan struct{}),
			}
			close(parked.ready)
			c := &conversation{
				conn: conn, proc: &process{terminate: func() error { return nil }},
				log:           slog.New(slog.DiscardHandler),
				pendingInputs: map[string]*parkedInput{"q1": parked},
				events:        make(chan ports.ChatEvent, 16),
				activeTurn:    tc.activeTurn, interrupt: tc.interrupt,
			}
			if err := c.ResolveInput(context.Background(), "q1",
				ports.ChatInputResponse{Action: ports.ChatInputActionAccept}); err == nil {
				t.Fatal("ResolveInput succeeded without recording the answer")
			}
			if tc.restored {
				if c.pendingInputs["q1"] != parked {
					t.Fatal("question of a running turn was not put back")
				}
				select {
				case event := <-c.Events():
					t.Fatalf("unexpected event %s for a question still open", event.Kind)
				case response := <-parked.result:
					t.Fatalf("question still open was answered: %#v", response)
				default:
				}
				return
			}
			if _, pending := c.pendingInputs["q1"]; pending {
				t.Fatal("question of a stopped or ended turn was put back")
			}
			if event := nextEvent(t, c.Events()); event.Kind != ports.ChatEventInputResolved || event.RequestID != "q1" {
				t.Fatalf("event = %#v, want q1 resolved", event)
			}
			if response := <-parked.result; response.Action != ports.ChatInputActionCancel {
				t.Fatalf("response = %#v, want cancel", response)
			}
		})
	}
}

// A question has no deadline: answers given after the approval deadline still
// reach the agent, instead of an empty form that reads as "no answers".
func TestACPQuestionWaitsPastTheApprovalDeadline(t *testing.T) {
	expired := make(chan time.Time)
	close(expired)
	restore := timeAfter
	timeAfter = func(time.Duration) <-chan time.Time { return expired }
	t.Cleanup(func() { timeAfter = restore })

	c := &conversation{
		log:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		pendingInputs: make(map[string]*parkedInput),
		events:        make(chan ports.ChatEvent, 16),
	}
	result := make(chan ports.ChatInputResponse, 1)
	go func() {
		response, _ := c.RequestInput(context.Background(), ports.ChatInputRequest{
			Mode: ports.ChatInputModeForm, Message: "Which approach?",
			Schema: map[string]any{"type": "object", "properties": map[string]any{"choice": map[string]any{"type": "string"}}},
		})
		result <- response
	}()
	requested := nextEvent(t, c.Events())
	if requested.Kind != ports.ChatEventInputRequested {
		t.Fatalf("first event = %#v, want the question", requested)
	}
	select {
	case response := <-result:
		t.Fatalf("question closed before it was answered: %#v", response)
	case event := <-c.Events():
		t.Fatalf("question closed before it was answered: %s", event.Kind)
	case <-time.After(50 * time.Millisecond):
	}

	answer := ports.ChatInputResponse{Action: ports.ChatInputActionAccept, Content: map[string]any{"choice": "native"}}
	if err := c.ResolveInput(context.Background(), requested.RequestID, answer); err != nil {
		t.Fatalf("ResolveInput: %v", err)
	}
	select {
	case response := <-result:
		if !reflect.DeepEqual(response, answer) {
			t.Fatalf("agent got %#v, want %#v", response, answer)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("answer never reached the agent")
	}
}

func TestValidateInputResponseRejectsValuesOutsideTheProviderSchema(t *testing.T) {
	request := ports.ChatInputRequest{Mode: "form", Schema: map[string]any{
		"required": []any{"choice", "fast"},
		"properties": map[string]any{
			"choice": map[string]any{"type": "string", "oneOf": []any{
				map[string]any{"const": "native"}, map[string]any{"const": "bridge"},
			}},
			"fast": map[string]any{"type": "boolean"},
		},
	}}
	for name, response := range map[string]ports.ChatInputResponse{
		"missing required": {Action: "accept", Content: map[string]any{"choice": "native"}},
		"unknown option":   {Action: "accept", Content: map[string]any{"choice": "other", "fast": true}},
		"wrong type":       {Action: "accept", Content: map[string]any{"choice": "native", "fast": "yes"}},
		"unknown field":    {Action: "accept", Content: map[string]any{"choice": "native", "fast": true, "secret": "x"}},
	} {
		t.Run(name, func(t *testing.T) {
			if err := validateInputResponse(request, response); !errors.Is(err, ports.ErrChatDecisionNotOffered) {
				t.Fatalf("error = %v, want ErrChatDecisionNotOffered", err)
			}
		})
	}
}

func TestValidateInputResponseAcceptsAMarkedOtherAnswerForARequiredQuestion(t *testing.T) {
	question := map[string]any{"type": "string", "oneOf": []any{
		map[string]any{"const": "Native"}, map[string]any{"const": "Bridge"},
	}}
	// The field shape claude-agent-acp's askUserQuestionsToCreateRequest sends.
	other := map[string]any{"type": "string", "title": "Other", "_meta": map[string]any{
		askUserQuestionCustomAnswerMetaKey: map[string]any{"questionId": "question_0", "isCustomAnswer": true},
	}}
	request := ports.ChatInputRequest{Mode: "form", Schema: map[string]any{
		"required":   []any{"question_0"},
		"properties": map[string]any{"question_0": question, "question_0_custom": other},
	}}
	for name, content := range map[string]map[string]any{
		"choice":       {"question_0": "Native"},
		"other answer": {"question_0_custom": "Hybrid"},
	} {
		t.Run(name, func(t *testing.T) {
			if err := validateInputResponse(request, ports.ChatInputResponse{Action: "accept", Content: content}); err != nil {
				t.Fatalf("error = %v, want nil", err)
			}
		})
	}
	if err := validateInputResponse(request, ports.ChatInputResponse{
		Action: "accept", Content: map[string]any{"question_0_custom": "  "},
	}); !errors.Is(err, ports.ErrChatDecisionNotOffered) {
		t.Fatalf("blank other answer: error = %v, want ErrChatDecisionNotOffered", err)
	}
}

func TestValidateInputResponseKeepsUnmarkedCustomFieldsIndependent(t *testing.T) {
	// A generic MCP form may have a "name_custom" (or even "question_0_custom")
	// field of its own; without the marker it never answers the required field.
	for _, field := range []string{"name", "question_0"} {
		t.Run(field, func(t *testing.T) {
			request := ports.ChatInputRequest{Mode: "form", Schema: map[string]any{
				"required": []any{field},
				"properties": map[string]any{
					field:             map[string]any{"type": "string"},
					field + "_custom": map[string]any{"type": "string"},
				},
			}}
			err := validateInputResponse(request, ports.ChatInputResponse{
				Action: "accept", Content: map[string]any{field + "_custom": "Alias"},
			})
			if !errors.Is(err, ports.ErrChatDecisionNotOffered) {
				t.Fatalf("error = %v, want ErrChatDecisionNotOffered", err)
			}
		})
	}
}

func TestACPDriverPreservesNestedToolAndTerminalMetadata(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	_ = nextEvent(t, opened.Events())
	conv := opened.(*conversation)
	conv.mu.Lock()
	conv.activeTurn = "turn-1"
	conv.mu.Unlock()

	if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(opened.ProviderConversationID()),
		Update: acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{
			SessionUpdate: "tool_call", ToolCallId: "child-tool", Title: "Run tests",
			Kind: acpsdk.ToolKindExecute, Status: acpsdk.ToolCallStatusPending,
			Meta: map[string]any{
				"claudeCode":    map[string]any{"toolName": "Bash", "parentToolUseId": "agent-tool"},
				"terminal_info": map[string]any{"terminal_id": "child-tool"},
			},
		}},
	}); err != nil {
		t.Fatalf("tool start: %v", err)
	}
	started := nextEvent(t, opened.Events())
	if started.Kind != ports.ChatEventActivityStarted {
		t.Fatalf("started event = %#v", started)
	}

	status := acpsdk.ToolCallStatusCompleted
	if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(opened.ProviderConversationID()),
		Update: acpsdk.SessionUpdate{ToolCallUpdate: &acpsdk.SessionToolCallUpdate{
			SessionUpdate: "tool_call_update", ToolCallId: "child-tool", Status: &status,
			Meta: map[string]any{
				"terminal_output": map[string]any{"terminal_id": "child-tool", "data": "ok\n"},
				"terminal_exit":   map[string]any{"terminal_id": "child-tool", "exit_code": float64(0)},
			},
		}},
	}); err != nil {
		t.Fatalf("tool completion: %v", err)
	}
	output := nextEvent(t, opened.Events())
	completed := nextEvent(t, opened.Events())
	if output.Kind != ports.ChatEventCommandOutputDelta || output.Delta != "ok\n" {
		t.Fatalf("terminal output = %#v", output)
	}
	var detail map[string]any
	if err := json.Unmarshal(completed.Detail, &detail); err != nil {
		t.Fatalf("detail: %v", err)
	}
	if detail["parentProviderItemId"] != "agent-tool" || detail["terminalId"] != "child-tool" || detail["output"] != "ok\n" {
		t.Fatalf("tool detail = %#v", detail)
	}
}

// Only a binding whose agent keeps one list for the session marks its plan as
// spanning turns; every other ACP plan stays a plan for the turn it arrived in.
func TestACPDriverMarksPlansThatSpanTurns(t *testing.T) {
	for _, spans := range []bool{false, true} {
		t.Run(fmt.Sprintf("PlansSpanTurns=%v", spans), func(t *testing.T) {
			agent := &fakeAgent{}
			driver := New(Config{
				Harness:        domain.HarnessClaudeCode,
				Capabilities:   ports.ChatCapabilities{ports.ChatCapabilityPlans: true},
				Probe:          func(context.Context) error { return nil },
				Launch:         func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
				PlansSpanTurns: spans,
			}, slog.New(slog.NewTextHandler(io.Discard, nil)))
			driver.useTestProcess(fakeSpawn(agent))
			opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatalf("Start: %v", err)
			}
			defer opened.Close()
			_ = nextEvent(t, opened.Events())
			conv := opened.(*conversation)
			conv.mu.Lock()
			conv.activeTurn = "turn-1"
			conv.mu.Unlock()

			if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
				SessionId: acpsdk.SessionId(opened.ProviderConversationID()),
				Update: acpsdk.SessionUpdate{Plan: &acpsdk.SessionUpdatePlan{
					SessionUpdate: "plan",
					Entries: []acpsdk.PlanEntry{
						{Content: "one", Status: acpsdk.PlanEntryStatusCompleted},
						{Content: "two", Status: acpsdk.PlanEntryStatusPending},
					},
				}},
			}); err != nil {
				t.Fatalf("plan update: %v", err)
			}
			event := nextEvent(t, opened.Events())
			if event.Kind != ports.ChatEventPlanUpdated || event.Plan == nil {
				t.Fatalf("plan event = %#v", event)
			}
			if event.Plan.SpansTurns != spans {
				t.Fatalf("plan SpansTurns = %v, want %v", event.Plan.SpansTurns, spans)
			}
			if len(event.Plan.Steps) != 2 || event.Plan.Steps[1].Status != domain.PlanStepPending {
				t.Fatalf("plan steps = %#v", event.Plan.Steps)
			}
		})
	}
}

func TestACPDriverNamespacesOpaqueItemIDsByProviderScope(t *testing.T) {
	type observed struct {
		messageID string
		toolID    string
		parentID  string
	}
	open := func(t *testing.T, providerScopeID string) observed {
		t.Helper()
		agent := &fakeAgent{}
		driver := New(Config{
			Harness:      domain.HarnessClaudeCode,
			Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
			Probe:        func(context.Context) error { return nil },
			Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		}, slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.useTestProcess(fakeSpawn(agent))
		opened, err := driver.Start(context.Background(), ports.ChatStartConfig{
			SessionID: domain.SessionID("session-1"), WorkspacePath: t.TempDir(),
			ProviderScopeID: providerScopeID,
		})
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		t.Cleanup(func() { _ = opened.Close() })
		_ = nextEvent(t, opened.Events())
		conv := opened.(*conversation)
		conv.mu.Lock()
		conv.activeTurn = "turn-1"
		conv.mu.Unlock()

		messageID := "reused-message"
		message := acpsdk.UpdateAgentMessageText("working")
		message.AgentMessageChunk.MessageId = &messageID
		if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
			SessionId: acpsdk.SessionId(opened.ProviderConversationID()), Update: message,
		}); err != nil {
			t.Fatalf("message update: %v", err)
		}
		messageEvent := nextEvent(t, opened.Events())

		if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
			SessionId: acpsdk.SessionId(opened.ProviderConversationID()),
			Update: acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{
				SessionUpdate: "tool_call", ToolCallId: "reused-tool", Title: "Run tests",
				Kind: acpsdk.ToolKindExecute, Status: acpsdk.ToolCallStatusPending,
				Meta: map[string]any{"claudeCode": map[string]any{"parentToolUseId": "reused-parent"}},
			}},
		}); err != nil {
			t.Fatalf("tool update: %v", err)
		}
		toolEvent := nextEvent(t, opened.Events())
		var detail map[string]any
		if err := json.Unmarshal(toolEvent.Detail, &detail); err != nil {
			t.Fatalf("tool detail: %v", err)
		}
		parentID, _ := detail["parentProviderItemId"].(string)
		return observed{
			messageID: messageEvent.ProviderItemID,
			toolID:    toolEvent.ProviderItemID,
			parentID:  parentID,
		}
	}

	first := open(t, "scope-one")
	second := open(t, "scope-two")
	if first.messageID == second.messageID || first.toolID == second.toolID || first.parentID == second.parentID {
		t.Fatalf("provider scopes reused opaque ids: first=%+v second=%+v", first, second)
	}
	firstScope := &conversation{providerScopeID: "scope-one"}
	if first.messageID != firstScope.providerItemID("reused-message") ||
		first.toolID != firstScope.providerItemID("reused-tool") ||
		first.parentID != firstScope.providerItemID("reused-parent") {
		t.Fatalf("first scoped ids = %+v", first)
	}
	secondScope := &conversation{providerScopeID: "scope-two"}
	if second.messageID != secondScope.providerItemID("reused-message") ||
		second.toolID != secondScope.providerItemID("reused-tool") ||
		second.parentID != secondScope.providerItemID("reused-parent") {
		t.Fatalf("second scoped ids = %+v", second)
	}
}

func TestACPOpaqueIDNamespaceIsUnambiguous(t *testing.T) {
	first := &conversation{providerScopeID: "a"}
	second := &conversation{providerScopeID: "a:b"}

	firstID := first.providerItemID("b:c")
	secondID := second.providerItemID("c")
	if firstID == secondID {
		t.Fatalf("distinct scope/id pairs collided at %q", firstID)
	}

	firstTurn := historyTurnID("a", "b:c")
	secondTurn := historyTurnID("a:b", "c")
	if firstTurn == secondTurn {
		t.Fatalf("distinct history scope/id pairs collided at %q", firstTurn)
	}
}

func TestACPLegacyUnscopedHistoryIdentityRemainsCompatible(t *testing.T) {
	conv := &conversation{
		history: &historyCapture{
			sessionID: "legacy-session", occurrences: make(map[string]int),
		},
	}
	conv.startHistoryTurn("legacy-user")
	if got := conv.history.turnID; got != "acp-history-turn:legacy-session:legacy-user" {
		t.Fatalf("legacy history turn = %q", got)
	}
	if got := conv.providerItemID("legacy-item"); got != "legacy-item" {
		t.Fatalf("legacy provider item = %q, want raw identity", got)
	}
}

func TestACPHistoryEventIdentityIsUnambiguousWithNULInOpaqueIDs(t *testing.T) {
	capture := func(event ports.ChatEvent) string {
		t.Helper()
		conv := &conversation{
			providerScopeID: "scope",
			history: &historyCapture{
				sessionID:   "session",
				occurrences: make(map[string]int),
			},
		}
		if !conv.captureHistoryEvent(event) {
			t.Fatal("captureHistoryEvent did not capture replay event")
		}
		return conv.history.events[0].ProviderEventID
	}

	first := capture(ports.ChatEvent{
		Kind: ports.ChatEventMessageDelta, ProviderTurnID: "a", ProviderItemID: "b\x00c",
	})
	second := capture(ports.ChatEvent{
		Kind: ports.ChatEventMessageDelta, ProviderTurnID: "a\x00b", ProviderItemID: "c",
	})
	if first == second {
		t.Fatalf("distinct history events collided at %q", first)
	}
}

func TestACPDriverExtractsCommandFromExecuteToolInput(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	_ = nextEvent(t, opened.Events())
	conv := opened.(*conversation)
	conv.mu.Lock()
	conv.activeTurn = "turn-1"
	conv.mu.Unlock()

	// claude-code's Bash tool reports rawInput as {"command": "..."} — exactly
	// the shape the neutral `detail.command` contract must be filled from.
	rawInput := map[string]any{"command": "/bin/zsh -lc 'ao session ls'"}
	if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(opened.ProviderConversationID()),
		Update: acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{
			SessionUpdate: "tool_call", ToolCallId: "bash-1", Title: "List sessions",
			Kind: acpsdk.ToolKindExecute, Status: acpsdk.ToolCallStatusPending,
			RawInput: rawInput,
		}},
	}); err != nil {
		t.Fatalf("tool start: %v", err)
	}
	started := nextEvent(t, opened.Events())
	if started.Kind != ports.ChatEventActivityStarted {
		t.Fatalf("started event = %#v", started)
	}
	var detail map[string]any
	if err := json.Unmarshal(started.Detail, &detail); err != nil {
		t.Fatalf("detail: %v", err)
	}
	if detail["command"] != "ao session ls" {
		t.Fatalf("detail.command = %#v, want unwrapped %q", detail["command"], "ao session ls")
	}
	if detail["rawCommand"] != "/bin/zsh -lc 'ao session ls'" {
		t.Fatalf("detail.rawCommand = %#v, want the verbatim provider command", detail["rawCommand"])
	}
	if detail["input"] == nil {
		t.Fatalf("detail.input dropped: %#v", detail)
	}
}

// A tool row's detail is rewritten on every update and carried by every
// snapshot, so an html_render page and an html_preview screenshot are not
// stored whole.
func TestACPToolDetailCapsInputAndDropsImageData(t *testing.T) {
	page := map[string]any{"html": strings.Repeat("<p>x</p>", 2000), "title": "Turns"}
	shot := strings.Repeat("iVBORw0KGgo", 400)
	tool := &toolState{
		id: "mcp-1", kind: acpsdk.ToolKindOther, status: acpsdk.ToolCallStatusCompleted, rawInput: page,
		content: []acpsdk.ToolCallContent{
			acpsdk.ToolContent(acpsdk.ImageBlock(shot, "image/png")),
			acpsdk.ToolContent(acpsdk.TextBlock(`{"width":720}`)),
		},
		rawOutput: []any{
			map[string]any{"type": "image", "data": shot, "mimeType": "image/png"},
			map[string]any{"type": "text", "text": `{"width":720}`},
		},
	}
	event := (&conversation{}).toolEvent("turn-1", tool, true)
	approval := approvalToolDetail(acpsdk.ToolCallUpdate{RawInput: page}, domain.ActivityKindMCPTool)

	for name, raw := range map[string][]byte{"tool": event.Detail, "approval": approval} {
		if strings.Contains(string(raw), `\u003cp\u003ex\u003c/p\u003e`) || strings.Contains(string(raw), shot) {
			t.Fatalf("%s detail stored the page or the screenshot: %.300s", name, raw)
		}
		var detail struct {
			Input map[string]any `json:"input"`
		}
		if err := json.Unmarshal(raw, &detail); err != nil {
			t.Fatal(err)
		}
		if detail.Input["truncated"] != true {
			t.Fatalf("%s input = %v, want the truncation marker", name, detail.Input)
		}
	}
	var detail struct {
		Content []json.RawMessage `json:"content"`
		Output  string            `json:"output"`
	}
	if err := json.Unmarshal(event.Detail, &detail); err != nil {
		t.Fatal(err)
	}
	stub := fmt.Sprintf(`{"bytes":%d,"mimeType":"image/png","type":"image"}`, len(shot))
	if len(detail.Content) != 2 || string(detail.Content[0]) != `{"content":`+stub+`,"type":"content"}` ||
		string(detail.Content[1]) != `{"content":{"text":"{\"width\":720}","type":"text"},"type":"content"}` {
		t.Fatalf("content = %s", detail.Content)
	}
	if want := `[` + stub + `,{"text":"{\"width\":720}","type":"text"}]`; detail.Output != want {
		t.Fatalf("output = %s\nwant     %s", detail.Output, want)
	}
}

// A tool call that carries no input and no content — hermes' delegate "Agent
// tool" call is the live case — must not store JSON nulls in its detail: the
// timeline expanded the row onto a literal "null" body, reading as data when
// it is only absence.
func TestACPToolDetailOmitsMissingInputAndContent(t *testing.T) {
	tool := &toolState{id: "agent-1", kind: acpsdk.ToolKindOther, status: acpsdk.ToolCallStatusCompleted}
	event := (&conversation{harness: domain.HarnessHermes}).toolEvent("turn-1", tool, true)
	var detail map[string]any
	if err := json.Unmarshal(event.Detail, &detail); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"arguments", "input", "content", "locations"} {
		if _, ok := detail[key]; ok {
			t.Fatalf("detail.%s stored for a call with no input or content: %#v", key, detail)
		}
	}
	if strings.Contains(string(event.Detail), "null") {
		t.Fatalf("detail contains JSON null: %s", event.Detail)
	}
}

// claude-agent-acp passes an MCP image result through as rawOutput in the
// Anthropic shape, with the base64 under source.data.
func TestACPToolDetailDropsAnthropicImageData(t *testing.T) {
	shot := strings.Repeat("iVBORw0KGgo", 400)
	tool := &toolState{
		id: "mcp-2", kind: acpsdk.ToolKindOther, status: acpsdk.ToolCallStatusCompleted,
		rawOutput: []any{
			map[string]any{"type": "image", "source": map[string]any{"type": "base64", "media_type": "image/png", "data": shot}},
			map[string]any{"type": "text", "text": "ok"},
		},
	}
	event := (&conversation{}).toolEvent("turn-1", tool, true)
	if strings.Contains(string(event.Detail), shot) {
		t.Fatalf("detail stored the screenshot: %.300s", event.Detail)
	}
	var detail struct {
		Output string `json:"output"`
	}
	if err := json.Unmarshal(event.Detail, &detail); err != nil {
		t.Fatal(err)
	}
	want := fmt.Sprintf(`[{"bytes":%d,"mimeType":"image/png","type":"image"},{"text":"ok","type":"text"}]`, len(shot))
	if detail.Output != want {
		t.Fatalf("output = %s\nwant     %s", detail.Output, want)
	}
}

func TestACPToolDetailKeepsReadContentAndSmallInput(t *testing.T) {
	file := strings.Repeat("line of a file\n", 2000)
	tool := &toolState{
		id: "read-1", kind: acpsdk.ToolKindRead, status: acpsdk.ToolCallStatusCompleted,
		rawInput: map[string]any{"file_path": "/repo/main.go"},
		content:  []acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock(file))},
	}
	var detail struct {
		Input   map[string]any           `json:"input"`
		Content []acpsdk.ToolCallContent `json:"content"`
	}
	if err := json.Unmarshal((&conversation{}).toolEvent("turn-1", tool, true).Detail, &detail); err != nil {
		t.Fatal(err)
	}
	if detail.Input["file_path"] != "/repo/main.go" || len(detail.Content) != 1 ||
		detail.Content[0].Content == nil || detail.Content[0].Content.Content.Text == nil ||
		detail.Content[0].Content.Content.Text.Text != file {
		t.Fatalf("read detail changed: input=%v content=%+v", detail.Input, detail.Content)
	}
}

func TestRawCommandFromInput(t *testing.T) {
	tests := []struct {
		name string
		raw  any
		want string
	}{
		{name: "nil", raw: nil, want: ""},
		{name: "string passthrough is not an object", raw: "go test ./...", want: ""},
		{
			name: "claude-code bash",
			raw:  map[string]any{"command": "rg -n pattern src/", "description": "search"},
			want: "rg -n pattern src/",
		},
		{
			name: "shell-wrapped command",
			raw:  map[string]any{"command": "/bin/bash -c 'go build ./...'"},
			want: "/bin/bash -c 'go build ./...'",
		},
		{name: "empty command", raw: map[string]any{"command": "  "}, want: ""},
		{name: "cmd key", raw: map[string]any{"cmd": "ls"}, want: "ls"},
		{name: "antigravity run_command", raw: map[string]any{"CommandLine": "gh pr create --fill", "Cwd": "/ws"}, want: "gh pr create --fill"},
		{
			name: "edit tool input has no command",
			raw:  map[string]any{"file_path": "/tmp/x", "old": "a", "new": "b"},
			want: "",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := rawCommandFromInput(tt.raw); got != tt.want {
				t.Fatalf("rawCommandFromInput(%v) = %q, want %q", tt.raw, got, tt.want)
			}
		})
	}
}

func TestToolEventPreservesCommandExitCode(t *testing.T) {
	intPtr := func(value int) *int { return &value }
	for _, tt := range []struct {
		name         string
		raw          string
		kind         acpsdk.ToolKind
		status       acpsdk.ToolCallStatus
		terminalExit *int
		wantExit     *int
		wantStatus   domain.ActivityStatus
	}{
		{"nonzero shell exit", `{"output":"command output\n","metadata":{"exit":7}}`, acpsdk.ToolKindExecute, acpsdk.ToolCallStatusCompleted, nil, intPtr(7), domain.ActivityStatusFailed},
		{"successful shell exit", `{"output":"command output\n","metadata":{"exit":0}}`, acpsdk.ToolKindExecute, acpsdk.ToolCallStatusCompleted, nil, intPtr(0), domain.ActivityStatusCompleted},
		{"missing exit", `{"output":"command output\n","metadata":{}}`, acpsdk.ToolKindExecute, acpsdk.ToolCallStatusCompleted, nil, nil, domain.ActivityStatusCompleted},
		{"null exit", `{"output":"command output\n","metadata":{"exit":null}}`, acpsdk.ToolKindExecute, acpsdk.ToolCallStatusCompleted, nil, nil, domain.ActivityStatusCompleted},
		{"string exit", `{"output":"command output\n","metadata":{"exit":"7"}}`, acpsdk.ToolKindExecute, acpsdk.ToolCallStatusCompleted, nil, nil, domain.ActivityStatusCompleted},
		{"fractional exit", `{"output":"command output\n","metadata":{"exit":1.5}}`, acpsdk.ToolKindExecute, acpsdk.ToolCallStatusCompleted, nil, nil, domain.ActivityStatusCompleted},
		{"non-command metadata", `{"output":"command output\n","metadata":{"exit":7}}`, acpsdk.ToolKindRead, acpsdk.ToolCallStatusCompleted, nil, nil, domain.ActivityStatusCompleted},
		{"provider failure stays failed", `{"output":"command output\n","metadata":{"exit":0}}`, acpsdk.ToolKindExecute, acpsdk.ToolCallStatusFailed, nil, intPtr(0), domain.ActivityStatusFailed},
		{"terminal exit takes precedence", `{"output":"command output\n","metadata":{"exit":7}}`, acpsdk.ToolKindExecute, acpsdk.ToolCallStatusCompleted, intPtr(0), intPtr(0), domain.ActivityStatusCompleted},
		{"terminal nonzero exit", `{"output":"command output\n"}`, acpsdk.ToolKindExecute, acpsdk.ToolCallStatusCompleted, intPtr(7), intPtr(7), domain.ActivityStatusFailed},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var raw any
			if err := json.Unmarshal([]byte(tt.raw), &raw); err != nil {
				t.Fatal(err)
			}
			tool := &toolState{id: "command-1", kind: tt.kind, status: tt.status, rawOutput: raw, rawInput: map[string]any{"command": "printf test; exit 7"}}
			if tt.terminalExit != nil {
				tool.meta = map[string]any{"terminal_exit": map[string]any{"exit_code": *tt.terminalExit}}
			}
			conv := &conversation{}
			event := conv.toolEvent("turn-1", tool, true)
			if event.Kind != ports.ChatEventActivityCompleted || event.ActivityStatus != tt.wantStatus {
				t.Fatalf("event kind/status = %s/%s, want completed/%s", event.Kind, event.ActivityStatus, tt.wantStatus)
			}
			var detail map[string]any
			if err := json.Unmarshal(event.Detail, &detail); err != nil {
				t.Fatal(err)
			}
			if tt.wantExit == nil {
				if _, exists := detail["exitCode"]; exists {
					t.Fatalf("unexpected exitCode: %#v", detail["exitCode"])
				}
			} else if detail["exitCode"] != float64(*tt.wantExit) {
				t.Fatalf("exitCode = %#v, want %d", detail["exitCode"], *tt.wantExit)
			}
			if detail["output"] != "command output\n" {
				t.Fatalf("output changed: %#v", detail["output"])
			}
		})
	}

	// Antigravity names the exit code only in the header of its result text and
	// marks the tool call completed whatever the command exited with.
	for _, tt := range []struct {
		name       string
		harness    domain.AgentHarness
		output     string
		wantExit   *int
		wantStatus domain.ActivityStatus
	}{
		{"antigravity failure", domain.HarnessAgy, "Duration: 16s\nCommand exited with code 1.\nCommand output:\nboom\n", intPtr(1), domain.ActivityStatusFailed},
		{"antigravity success", domain.HarnessAgy, "Command exited with code 0.\nCommand output:\nok\n", intPtr(0), domain.ActivityStatusCompleted},
		{"antigravity command printing the header", domain.HarnessAgy, "Command output:\nCommand exited with code 1.\n", nil, domain.ActivityStatusCompleted},
		{"another harness printing the header", domain.HarnessOpenCode, "Command exited with code 1.\nCommand output:\nboom\n", nil, domain.ActivityStatusCompleted},
	} {
		t.Run(tt.name, func(t *testing.T) {
			tool := &toolState{id: "command-1", kind: acpsdk.ToolKindExecute, status: acpsdk.ToolCallStatusCompleted, rawOutput: tt.output, rawInput: map[string]any{"CommandLine": "gh pr create --fill"}}
			event := (&conversation{harness: tt.harness}).toolEvent("turn-1", tool, true)
			var detail map[string]any
			if err := json.Unmarshal(event.Detail, &detail); err != nil {
				t.Fatal(err)
			}
			exit, hasExit := detail["exitCode"]
			if event.ActivityStatus != tt.wantStatus || hasExit != (tt.wantExit != nil) || (hasExit && exit != float64(*tt.wantExit)) {
				t.Fatalf("status/exitCode = %s/%#v, want %s/%v", event.ActivityStatus, exit, tt.wantStatus, tt.wantExit)
			}
			if detail["command"] != "gh pr create --fill" {
				t.Fatalf("command = %#v, want the run_command line", detail["command"])
			}
		})
	}
}

func TestToolOutputTextNormalizesProviderDefinedRawOutput(t *testing.T) {
	tests := []struct {
		name string
		raw  any
		want string
	}{
		{name: "plain text", raw: "ok\n", want: "ok\n"},
		{
			name: "OpenCode output envelope",
			raw: map[string]any{
				"metadata": map[string]any{"exit": float64(0), "output": "metadata copy"},
				"output":   "command output\n",
			},
			want: "command output\n",
		},
		{
			name: "error envelope",
			raw:  map[string]any{"error": "Tool execution aborted"},
			want: "Tool execution aborted",
		},
		{
			name: "unknown structured output remains visible",
			raw:  map[string]any{"result": true},
			want: `{"result":true}`,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := toolOutputText(tt.raw); got != tt.want {
				t.Fatalf("toolOutputText() = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestACPDriverMapsCostRateLimitsAndAuthRecovery(t *testing.T) {
	agent := &fakeAgent{promptNoPermission: true}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	_ = nextEvent(t, opened.Events())

	if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(opened.ProviderConversationID()),
		Update: acpsdk.SessionUpdate{UsageUpdate: &acpsdk.SessionUsageUpdate{
			SessionUpdate: "usage_update", Used: 25, Size: 100, Cost: &acpsdk.Cost{Amount: 1.25, Currency: "USD"},
			Meta: map[string]any{"_claude/rateLimit": map[string]any{
				"utilization": 0.8, "resetsAt": float64(time.Now().Add(time.Hour).Unix()),
				"rateLimitType": "five_hour",
			}},
		}},
	}); err != nil {
		t.Fatalf("usage update: %v", err)
	}
	usageEvent := nextEvent(t, opened.Events())
	limitEvent := nextEvent(t, opened.Events())
	if usageEvent.Usage == nil || usageEvent.Usage.Cost == nil || *usageEvent.Usage.Cost != 1.25 || usageEvent.Usage.Currency != "USD" {
		t.Fatalf("usage event = %#v", usageEvent)
	}
	if limitEvent.RateLimits == nil || limitEvent.RateLimits.PrimaryUsedPercent != 80 || limitEvent.RateLimits.PrimaryResetsInSeconds < 3500 {
		t.Fatalf("rate-limit event = %#v", limitEvent)
	}

	agent.mu.Lock()
	agent.promptNoPermission = false
	agent.promptErr = acpsdk.NewAuthRequired(nil)
	agent.mu.Unlock()
	ref, err := opened.SendTurn(context.Background(), ports.ChatUserMessage{Text: "continue"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := opened.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}
	for {
		event := nextEvent(t, opened.Events())
		if event.Kind == ports.ChatEventAccountChanged || event.Kind == ports.ChatEventError {
			t.Fatalf("terminal auth failure emitted a second event: %#v", event)
		}
		if event.Kind == ports.ChatEventTurnCompleted {
			if event.TurnState != domain.TurnStateFailed {
				t.Fatalf("turn state = %q", event.TurnState)
			}
			if !errors.Is(event.Err, ports.ErrChatAuthRequired) {
				t.Fatalf("completion error = %#v", event.Err)
			}
			break
		}
	}
}

// A binding may restate a session/prompt error in the user's terms, but an
// authentication refusal keeps its sentinel so reauthentication still works.
func TestACPDriverRestatesPromptErrorThroughBinding(t *testing.T) {
	agent := &fakeAgent{promptNoPermission: true}
	var calls int
	driver := New(Config{
		Harness:      domain.HarnessHermes,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		PromptErrorFailure: func(err error, _ bool) error {
			calls++
			return ports.NewChatProviderFailure("The agent could not finish this turn", "", err)
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	_ = nextEvent(t, opened.Events())

	completion := func(promptErr error) ports.ChatEvent {
		t.Helper()
		agent.mu.Lock()
		agent.promptErr = promptErr
		agent.mu.Unlock()
		ref, err := opened.SendTurn(context.Background(), ports.ChatUserMessage{Text: "continue"})
		if err != nil {
			t.Fatalf("SendTurn: %v", err)
		}
		if err := opened.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
			t.Fatalf("StartDeferredTurn: %v", err)
		}
		// The turn is released only after TurnCompleted, just before the
		// controller announces it is ready; wait for that, as a caller sending
		// the next turn must, or the next SendTurn can find the turn in flight.
		var completed *ports.ChatEvent
		for {
			event := nextEvent(t, opened.Events())
			if event.Kind == ports.ChatEventTurnCompleted {
				completed = &event
				continue
			}
			if completed != nil && event.Kind == ports.ChatEventControllerState && event.ControllerState == ports.ChatControllerReady {
				return *completed
			}
		}
	}

	failed := completion(acpsdk.NewInternalError(map[string]any{"details": "admitted_turn_failed"}))
	if failed.TurnState != domain.TurnStateFailed || failed.Err == nil || failed.Err.Error() != "The agent could not finish this turn" {
		t.Fatalf("completion = (%q, %v), want the binding's failure", failed.TurnState, failed.Err)
	}
	if calls != 1 {
		t.Fatalf("PromptErrorFailure calls = %d, want 1", calls)
	}

	refused := completion(acpsdk.NewAuthRequired(nil))
	if !errors.Is(refused.Err, ports.ErrChatAuthRequired) {
		t.Fatalf("auth refusal completion error = %v, want ErrChatAuthRequired", refused.Err)
	}
	if calls != 1 {
		t.Fatalf("PromptErrorFailure ran for an authentication refusal")
	}
}

func TestACPDriverNormalizesClaudeRetryStatus(t *testing.T) {
	agent := &fakeAgent{
		promptBlock:   true,
		promptStarted: make(chan struct{}, 1),
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	_ = nextEvent(t, opened.Events())
	agent.mu.Lock()
	clientMeta := agent.initParams.ClientCapabilities.Meta
	agent.mu.Unlock()
	jetbrains, _ := clientMeta["jetbrains"].(map[string]any)
	air, _ := jetbrains["air"].(map[string]any)
	version, versionOK := number(air["version"])
	capabilities, _ := air["capabilities"].([]any)
	if !versionOK || version != 1 || len(capabilities) != 1 || capabilities[0] != "sessionFailure" {
		t.Fatalf("session failure and async-task capabilities = %#v", air)
	}

	ref, err := opened.SendTurn(context.Background(), ports.ChatUserMessage{Text: "continue"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := opened.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}
	select {
	case <-agent.promptStarted:
	case <-time.After(time.Second):
		t.Fatal("ACP prompt did not start")
	}

	if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(opened.ProviderConversationID()),
		Update: acpsdk.SessionUpdate{SessionInfoUpdate: &acpsdk.SessionSessionInfoUpdate{
			SessionUpdate: "session_info_update",
			Meta: map[string]any{
				"jetbrains": map[string]any{
					"air": map[string]any{
						"version": float64(1),
						"sessionFailure": map[string]any{
							"id":       "claude-turn:error",
							"revision": float64(2),
							"category": "connection",
							"severity": "warning",
							"title":    "Reconnecting to Claude, attempt 2 of 10.",
							"details":  "The API request failed. Trying again in 4s.",
							"actions":  []any{"new_session"},
						},
					},
				},
			},
		}},
	}); err != nil {
		t.Fatalf("session retry update: %v", err)
	}

	var retry ports.ChatEvent
	for retry.Kind == "" {
		event := nextEvent(t, opened.Events())
		if event.Kind == ports.ChatEventActivityStarted && strings.HasPrefix(event.ProviderItemID, "session-failure:") {
			retry = event
		}
	}
	if retry.ProviderTurnID != ref.ProviderTurnID ||
		retry.ActivityKind != domain.ActivityKindSystem ||
		retry.ActivityStatus != domain.ActivityStatusRunning ||
		retry.Summary != "Reconnecting to Claude, attempt 2 of 10." {
		t.Fatalf("retry event = %#v", retry)
	}
	var detail map[string]any
	if err := json.Unmarshal(retry.Detail, &detail); err != nil {
		t.Fatalf("retry detail: %v", err)
	}
	if detail["event"] != "provider.failure" ||
		detail["category"] != "connection" ||
		detail["severity"] != "warning" ||
		detail["text"] != "The API request failed. Trying again in 4s." {
		t.Fatalf("retry detail = %#v", detail)
	}

	// Claude can use a new extension incident id for each attempt before its
	// provider turn id is available. AO must still update one active-episode row.
	if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(opened.ProviderConversationID()),
		Update: acpsdk.SessionUpdate{SessionInfoUpdate: &acpsdk.SessionSessionInfoUpdate{
			SessionUpdate: "session_info_update",
			Meta: map[string]any{
				"jetbrains": map[string]any{
					"air": map[string]any{
						"version": float64(1),
						"sessionFailure": map[string]any{
							"id":       "another-incident-id",
							"revision": float64(1),
							"category": "connection",
							"severity": "warning",
							"title":    "Reconnecting to Claude, attempt 3 of 10.",
							"details":  "Connection error. Trying again in 8s.",
						},
					},
				},
			},
		}},
	}); err != nil {
		t.Fatalf("next session retry update: %v", err)
	}
	nextRetry := nextEvent(t, opened.Events())
	if nextRetry.Kind != ports.ChatEventActivityStarted ||
		nextRetry.ProviderItemID != retry.ProviderItemID ||
		nextRetry.Summary != "Reconnecting to Claude, attempt 3 of 10." {
		t.Fatalf("next retry event = %#v", nextRetry)
	}

	if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(opened.ProviderConversationID()),
		Update: acpsdk.SessionUpdate{AgentMessageChunk: &acpsdk.SessionUpdateAgentMessageChunk{
			SessionUpdate: "agent_message_chunk",
			Content:       acpsdk.ContentBlock{Text: &acpsdk.ContentBlockText{Text: "Back online."}},
		}},
	}); err != nil {
		t.Fatalf("recovery update: %v", err)
	}
	recovered := nextEvent(t, opened.Events())
	if recovered.Kind != ports.ChatEventActivityCompleted ||
		recovered.ProviderItemID != retry.ProviderItemID ||
		recovered.ActivityStatus != domain.ActivityStatusCompleted {
		t.Fatalf("recovered retry event = %#v", recovered)
	}
}

func TestACPDriverExposesAndMutatesAdvertisedConfigOptions(t *testing.T) {
	initial := []acpsdk.SessionConfigOption{
		selectConfigOption("model", "Model", "model", "sonnet", "sonnet", "opus"),
		booleanConfigOption("fast", "Fast mode", true),
	}
	agent := &fakeAgent{
		newConfig: initial,
		setConfig: []acpsdk.SessionConfigOption{
			selectConfigOption("model", "Model", "model", "opus", "sonnet", "opus"),
			selectConfigOption("effort", "Effort", "thought_level", "high", "low", "high"),
			booleanConfigOption("fast", "Fast mode", true),
		},
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{Command: "fake"}, nil
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()
	configurer := conv.(ports.ChatConfigOptionController)
	if !conv.Capabilities()[ports.ChatCapabilityConfigOptions] {
		t.Fatal("config_options capability was not advertised")
	}

	options, err := configurer.ListConfigOptions(context.Background())
	if err != nil {
		t.Fatalf("ListConfigOptions: %v", err)
	}
	if len(options) != 2 || options[0].Current.Select != "sonnet" {
		t.Fatalf("initial options = %#v", options)
	}
	if options[1].Current.Boolean == nil || !*options[1].Current.Boolean {
		t.Fatalf("boolean option = %#v", options[1])
	}

	if _, err := configurer.SetConfigOption(context.Background(), "model", ports.ChatConfigOptionValue{Select: "unknown"}); !errors.Is(err, ports.ErrChatConfigOptionInvalid) {
		t.Fatalf("invalid selection error = %v", err)
	}
	options, err = configurer.SetConfigOption(context.Background(), "model", ports.ChatConfigOptionValue{Select: "opus"})
	if err != nil {
		t.Fatalf("SetConfigOption: %v", err)
	}
	if len(options) != 3 || options[0].Current.Select != "opus" || options[1].Category != "thought_level" {
		t.Fatalf("replacement options = %#v", options)
	}
	agent.mu.Lock()
	gotValue, calls := agent.options["model"], agent.setCalls
	agent.mu.Unlock()
	if gotValue != "opus" || calls != 1 {
		t.Fatalf("agent received model = %q across %d calls", gotValue, calls)
	}
}

// Agent selectors must not bypass the AO agent carrying standing instructions,
// including through a stale client or a catalog rebuilt by a model change.
func TestACPDriverKeepsLaunchSelectedAgent(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		t.Run(fmt.Sprintf("legacy=%v", legacy), func(t *testing.T) {
			modes := selectConfigOption("mode", "Agent", "mode", "ao", "ao", "code")
			model := selectConfigOption("model", "Model", "model", "m1", "m1", "m2")
			agent := &fakeAgent{
				newConfig: []acpsdk.SessionConfigOption{model, modes},
				setConfig: []acpsdk.SessionConfigOption{model, modes},
			}
			if legacy {
				agent.newConfig = []acpsdk.SessionConfigOption{model}
				agent.newModes = &acpsdk.SessionModeState{
					CurrentModeId:  "ao",
					AvailableModes: []acpsdk.SessionMode{{Id: "ao", Name: "AO"}, {Id: "code", Name: "Code"}},
				}
			}
			driver := New(Config{
				Harness:          domain.HarnessKiro,
				Probe:            func(context.Context) error { return nil },
				Launch:           func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
				FixedAgentMode:   true,
				PermissionPolicy: StandardPermissionPolicy(ports.PermissionModeAuto),
			}, slog.New(slog.NewTextHandler(io.Discard, nil)))
			driver.useTestProcess(fakeSpawn(agent))
			opened, err := driver.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir(), SystemPrompt: "Follow AO rules."})
			if err != nil {
				t.Fatal(err)
			}
			defer opened.Close()
			conv := opened.(*conversation)
			checkCatalog := func() {
				t.Helper()
				options, err := conv.ListConfigOptions(t.Context())
				if err != nil {
					t.Fatal(err)
				}
				for _, option := range options {
					if option.ID == "mode" {
						if option.Category != "agent" || option.Current.Select != "ao" {
							t.Fatalf("agent selector = %#v", option)
						}
						return
					}
				}
				t.Fatal("missing agent catalog")
			}
			checkCatalog()
			if _, err := conv.SetConfigOption(t.Context(), "mode", ports.ChatConfigOptionValue{Select: "ao"}); err != nil {
				t.Fatalf("unchanged agent: %v", err)
			}
			for range 2 {
				if _, err := conv.SetConfigOption(t.Context(), "mode", ports.ChatConfigOptionValue{Select: "code"}); !errors.Is(err, ports.ErrChatConfigOptionInvalid) || !strings.Contains(err.Error(), "standing instructions") {
					t.Fatalf("agent switch error = %v", err)
				}
				// A model response can rebuild the provider catalog with category=mode.
				if _, err := conv.SetConfigOption(t.Context(), "model", ports.ChatConfigOptionValue{Select: "m2"}); err != nil {
					t.Fatalf("model switch: %v", err)
				}
				checkCatalog()
			}
			if err := conv.applyTurnSettings(t.Context(), ports.ChatTurnSettings{Approval: ports.PermissionModeAuto}); err != nil {
				t.Fatalf("approval change: %v", err)
			}
			agent.mu.Lock()
			defer agent.mu.Unlock()
			if agent.mode != "" || agent.options["mode"] != "" {
				t.Fatalf("agent switch reached provider: mode=%q options=%#v", agent.mode, agent.options)
			}
			if agent.options["model"] != "m2" || conv.permissionMode != ports.PermissionModeAuto {
				t.Fatal("model or approval controls stopped working")
			}
		})
	}
}

func TestACPDriverConsumesLegacyKimiSelectorsOnSDK0135(t *testing.T) {
	agent := &legacyKimiAgent{}
	driver := New(Config{
		Harness:      domain.HarnessKimi,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			if settings.Model == "" {
				return nil
			}
			return []SessionOption{{ID: "model", Value: settings.Model}}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeLegacyKimiSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Model: "kimi-code/kimi-for-coding",
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()

	options, err := conv.(ports.ChatConfigOptionController).ListConfigOptions(context.Background())
	if err != nil {
		t.Fatalf("ListConfigOptions: %v", err)
	}
	if len(options) != 2 || options[0].ID != "model" || options[0].Current.Select != "kimi-code/kimi-for-coding" ||
		options[1].ID != "mode" || options[1].Current.Select != "default" {
		t.Fatalf("legacy Kimi options = %#v, want model and default mode", options)
	}

	controller := conv.(ports.ChatConfigOptionController)
	if _, err := controller.SetConfigOption(context.Background(), "model", ports.ChatConfigOptionValue{
		Select: "kimi-code/kimi-for-coding",
	}); err != nil {
		t.Fatalf("SetConfigOption model: %v", err)
	}
	if _, err := controller.SetConfigOption(context.Background(), "mode", ports.ChatConfigOptionValue{
		Select: "default",
	}); err != nil {
		t.Fatalf("SetConfigOption mode: %v", err)
	}

	agent.mu.Lock()
	model, modelCalls := agent.model, agent.modelCalls
	mode, modeCalls, configCalls := agent.mode, agent.modeCalls, agent.configCalls
	agent.mu.Unlock()
	// Start finds the session already on the model and sends nothing; the explicit set does.
	if model != "kimi-code/kimi-for-coding" || modelCalls != 1 ||
		mode != "default" || modeCalls != 1 || configCalls != 0 {
		t.Fatalf("legacy setters: model=%q/%d mode=%q/%d config=%d",
			model, modelCalls, mode, modeCalls, configCalls)
	}
}

// A binding whose agent's session modes are pure approval policies suppresses
// the provider mode list: AO renders its own permission picker instead, and the
// dropped catalog must not shadow it with a second copy of the same setting.
func TestACPDriverSuppressSessionModesDropsLegacyModeOption(t *testing.T) {
	agent := &legacyKimiAgent{}
	driver := New(Config{
		Harness:              domain.HarnessKimi,
		Capabilities:         ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:                func(context.Context) error { return nil },
		Launch:               func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SuppressSessionModes: true,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeLegacyKimiSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Model: "kimi-code/kimi-for-coding",
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()

	options, err := conv.(ports.ChatConfigOptionController).ListConfigOptions(context.Background())
	if err != nil {
		t.Fatalf("ListConfigOptions: %v", err)
	}
	if len(options) != 1 || options[0].ID != "model" {
		t.Fatalf("suppressed options = %#v, want the model option only", options)
	}
}

// The same approval policy often rides a proper config option too — current
// Hermes sends `edit_approval_policy` under category "mode" beside its legacy
// session-mode list — so the suppression must cover that surface as well, or
// the composer still renders the provider's three policies beside AO's four
// permission modes.
func TestDriverSuppressSessionModesDropsModeCategoryConfigOptions(t *testing.T) {
	mode := acpsdk.SessionConfigOptionCategoryMode
	model := acpsdk.SessionConfigOptionCategoryModel
	thought := acpsdk.SessionConfigOptionCategoryThoughtLevel
	catalog := []acpsdk.SessionConfigOption{
		{Select: &acpsdk.SessionConfigOptionSelect{
			Category: &mode, Id: "edit_approval_policy", Name: "Edits", CurrentValue: "ask",
		}},
		{Select: &acpsdk.SessionConfigOptionSelect{
			Category: &model, Id: "model", Name: "Model", CurrentValue: "zai:glm-5.3-flash",
		}},
		{Boolean: &acpsdk.SessionConfigOptionBoolean{
			Category: &thought, Id: "reasoning", Name: "Reasoning", CurrentValue: false,
		}},
	}
	driver := New(Config{SuppressSessionModes: true}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	got := driver.suppressedModeOptions(catalog)
	if len(got) != 2 || got[0].Select == nil || got[0].Select.Id != "model" || got[1].Boolean == nil {
		t.Fatalf("suppressed catalog = %#v, want the mode-category select dropped and the rest kept", got)
	}
	if kept := New(Config{}, slog.New(slog.NewTextHandler(io.Discard, nil))).suppressedModeOptions(catalog); len(kept) != 3 {
		t.Fatalf("unsuppressed catalog = %#v, want every option kept", kept)
	}
}

func TestACPTurnSettingsPreferModelConfigOptionAlongsideLegacyModels(t *testing.T) {
	agent := &fakeAgent{newConfig: []acpsdk.SessionConfigOption{
		selectConfigOption("model", "Model", "model", "grok-4.7", "grok-4.7", "grok-4.6"),
		selectConfigOption("reasoning_effort", "Effort", "thought_level", "high", "high", "low"),
	}}
	driver := New(Config{
		Harness: domain.HarnessGrok,
		Launch:  func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			return []SessionOption{
				{ID: "model", Value: settings.Model},
				{ID: "reasoning_effort", Value: settings.Effort},
			}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer conv.Close()
	c := conv.(*conversation)
	// Grok supplies a legacy models block as well as the modern model option.
	// The modern catalog came through session/new above; retain the legacy
	// fact too, without adding Grok-specific behavior to the fake wire agent.
	c.mu.Lock()
	c.legacyModel = true
	c.mu.Unlock()
	if err := c.applyTurnSettings(context.Background(), ports.ChatTurnSettings{
		Model: "grok-4.6", Effort: "low",
	}); err != nil {
		t.Fatal(err)
	}
	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.options["model"] != "grok-4.6" || agent.options["reasoning_effort"] != "low" {
		t.Fatalf("config-option setters = %v, want model and effort", agent.options)
	}
}

func TestACPDriverResolvesCLIModelToAdvertisedParameterizedLegacyChoice(t *testing.T) {
	agent := &legacyKimiAgent{
		currentModel: "auto",
		availableModels: []legacyModelInfo{
			{ModelID: "auto", Name: "Auto"},
			{ModelID: "composer-2.5[fast=false]", Name: "Composer 2.5"},
			{ModelID: "composer-2.5[fast=true]", Name: "Composer 2.5 Fast"},
		},
		rejectUnknownModel: true,
	}
	driver := New(Config{
		Harness:      domain.HarnessCursor,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			if settings.Model == "" {
				return nil
			}
			return []SessionOption{{ID: "model", Value: settings.Model}}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeLegacyKimiSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Model: "composer-2.5",
	})
	if err != nil {
		t.Fatalf("Start with CLI model alias: %v", err)
	}
	defer conv.Close()

	agent.mu.Lock()
	model, calls := agent.model, agent.modelCalls
	agent.mu.Unlock()
	if model != "composer-2.5[fast=false]" || calls != 1 {
		t.Fatalf("legacy model setter = %q across %d calls, want advertised non-fast value", model, calls)
	}
}

func TestACPDriverKeepsItsDefaultForAnOptionalModelItDoesNotOffer(t *testing.T) {
	agent := &legacyKimiAgent{
		currentModel:       "gemini-3.8-flash-high",
		availableModels:    []legacyModelInfo{{ModelID: "gemini-3.8-flash-high", Name: "Gemini"}},
		rejectUnknownModel: true,
	}
	driver := New(Config{
		Harness:      domain.HarnessAgy,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			return []SessionOption{{ID: "model", Value: settings.Model, Optional: true}}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeLegacyKimiSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Model: "claude-opus-4-6-thinking",
	})
	if err != nil {
		t.Fatalf("Start with a model the session lacks: %v", err)
	}
	defer conv.Close()

	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.modelCalls != 0 {
		t.Fatalf("session/set_model called %d times, want the default kept", agent.modelCalls)
	}
}

func startLegacyVariant(t *testing.T, agent *legacyKimiAgent) {
	t.Helper()
	driver := New(Config{
		Harness:      domain.HarnessAgy,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			return []SessionOption{{ID: "model", Value: settings.Model}}
		},
		SplitModelVariant: func(model string) (string, SessionOption, bool) {
			return strings.TrimSuffix(model, "-medium"), SessionOption{ID: "thinking_level", Value: "medium", Optional: true}, true
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeLegacyKimiSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Model: "gemini-3.8-flash-medium",
	})
	if err != nil {
		t.Fatalf("Start with a variant id: %v", err)
	}
	conv.Close()

}

func TestACPDriverSplitsAModelTheSessionOffersOnlyAsAVariant(t *testing.T) {
	agent := &legacyKimiAgent{
		currentModel:       "gemini-3.8-flash",
		availableModels:    []legacyModelInfo{{ModelID: "gemini-3.8-flash", Name: "Gemini"}},
		rejectUnknownModel: true,
		acceptConfig:       true,
	}
	startLegacyVariant(t, agent)

	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.modelCalls != 0 || agent.configCalls != 1 {
		t.Fatalf("set_model calls = %d, config calls = %d, want the variant set as its own option", agent.modelCalls, agent.configCalls)
	}
	if got := agent.configs["thinking_level"]; got != "medium" {
		t.Fatalf("thinking_level applied = %q, want medium (configs %v)", got, agent.configs)
	}
}

func TestACPDriverToleratesAVariantSetterTheSessionLacks(t *testing.T) {
	agent := &legacyKimiAgent{
		currentModel:       "gemini-3.8-flash",
		availableModels:    []legacyModelInfo{{ModelID: "gemini-3.8-flash", Name: "Gemini"}},
		rejectUnknownModel: true,
	}
	startLegacyVariant(t, agent)

	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.modelCalls != 0 || agent.configCalls != 1 {
		t.Fatalf("set_model calls = %d, config calls = %d, want one tolerated config attempt", agent.modelCalls, agent.configCalls)
	}
	if len(agent.configs) != 0 {
		t.Fatalf("configs = %v, want nothing applied", agent.configs)
	}
}

func TestACPDriverSplitsAVariantOnTheModernModelSelector(t *testing.T) {
	agent := &fakeAgent{newConfig: []acpsdk.SessionConfigOption{
		selectConfigOption("model", "Model", "model", "gemini-3.8-flash", "gemini-3.8-flash"),
		selectConfigOption("thinking_level", "Thinking", "thought_level", "low", "low", "medium", "high"),
	}}
	driver := New(Config{
		Harness:      domain.HarnessAgy,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			return []SessionOption{{ID: "model", Value: settings.Model, Optional: true}}
		},
		SplitModelVariant: func(model string) (string, SessionOption, bool) {
			base, ok := strings.CutSuffix(model, "-medium")
			return base, SessionOption{ID: "thinking_level", Value: "medium", Optional: true}, ok
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Model: "gemini-3.8-flash-medium",
	})
	if err != nil {
		t.Fatalf("Start with a variant id: %v", err)
	}
	defer conv.Close()

	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.options["thinking_level"] != "medium" || agent.options["model"] != "" {
		t.Fatalf("options set = %#v, want only thinking_level=medium on the offered base model", agent.options)
	}
}

func TestACPDriverKeepsSuffixBesideAnOptionalSavedEffort(t *testing.T) {
	agent := &fakeAgent{newConfig: []acpsdk.SessionConfigOption{
		selectConfigOption("model", "Model", "model", "p/m", "p/m"),
		selectConfigOption("effort", "Effort", "thought_level", "default", "default", "low", "high"),
	}}
	driver := New(Config{
		Harness:      domain.HarnessAgy,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			return []SessionOption{{ID: "model", Value: settings.Model}, {ID: "effort", Value: "low", Optional: true}}
		},
		SplitModelVariant: func(model string) (string, SessionOption, bool) {
			base, variant, ok := strings.Cut(model, "#")
			return base, SessionOption{ID: "effort", Value: variant, Optional: true}, ok
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir(), Model: "p/m#high"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()

	agent.mu.Lock()
	defer agent.mu.Unlock()
	if got := agent.options["effort"]; got != "high" {
		t.Fatalf("effort applied = %q, want the suffix applied last (options %#v)", got, agent.options)
	}
}

func TestACPDriverExplicitEffortOutranksModelSuffix(t *testing.T) {
	for _, test := range []struct {
		name, effort, want string
	}{
		{"suffix only", "", "high"},
		{"explicit effort wins", "low", "low"},
	} {
		t.Run(test.name, func(t *testing.T) {
			agent := &fakeAgent{newConfig: []acpsdk.SessionConfigOption{
				selectConfigOption("model", "Model", "model", "p/m", "p/m"),
				selectConfigOption("effort", "Effort", "thought_level", "default", "default", "low", "high"),
			}}
			driver := New(Config{
				Harness:      domain.HarnessOpenCodeV2,
				Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
				Probe:        func(context.Context) error { return nil },
				Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
				SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
					options := []SessionOption{{ID: "model", Value: settings.Model}}
					if settings.Effort != "" {
						options = append(options, SessionOption{ID: "effort", Value: settings.Effort})
					}
					return options
				},
				SplitModelVariant: func(model string) (string, SessionOption, bool) {
					base, variant, ok := strings.Cut(model, "#")
					return base, SessionOption{ID: "effort", Value: variant}, ok
				},
			}, slog.New(slog.NewTextHandler(io.Discard, nil)))
			driver.useTestProcess(fakeSpawn(agent))

			conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
				WorkspacePath: t.TempDir(), Model: "p/m#high", Effort: test.effort,
			})
			if err != nil {
				t.Fatalf("Start: %v", err)
			}
			defer conv.Close()

			agent.mu.Lock()
			defer agent.mu.Unlock()
			if got := agent.options["effort"]; got != test.want {
				t.Fatalf("effort applied = %q, want %q (options %#v)", got, test.want, agent.options)
			}
			if got := agent.options["model"]; got == "p/m#high" {
				t.Fatalf("raw suffixed model sent: %#v", agent.options)
			}
		})
	}
}

func TestACPDriverRejectsNonFastAliasWhenOnlyFastParameterizedChoiceIsAdvertised(t *testing.T) {
	agent := &legacyKimiAgent{
		currentModel: "auto",
		availableModels: []legacyModelInfo{
			{ModelID: "auto", Name: "Auto"},
			{ModelID: "composer-2.5[fast=true]", Name: "Composer 2.5 Fast"},
		},
		rejectUnknownModel: true,
	}
	driver := New(Config{
		Harness:      domain.HarnessCursor,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			if settings.Model == "" {
				return nil
			}
			return []SessionOption{{ID: "model", Value: settings.Model}}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeLegacyKimiSpawn(agent))

	_, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Model: "composer-2.5",
	})
	if !errors.Is(err, ports.ErrChatConfigOptionInvalid) {
		t.Fatalf("Start with unavailable non-fast alias: err = %v, want ErrChatConfigOptionInvalid", err)
	}
	agent.mu.Lock()
	calls := agent.modelCalls
	agent.mu.Unlock()
	if calls != 0 {
		t.Fatalf("legacy model setter called %d times, want 0", calls)
	}
}

func TestResolveLegacyModelChoiceDerivesParameterizedCursorAliases(t *testing.T) {
	tests := []struct {
		name      string
		requested string
		choice    string
	}{
		{
			name:      "fast",
			requested: "composer-2.5-fast",
			choice:    "composer-2.5[fast=true]",
		},
		{
			name:      "reasoning",
			requested: "gpt-5.5-medium",
			choice:    "gpt-5.5[context=272k,reasoning=medium,fast=false]",
		},
		{
			name:      "reasoning and fast",
			requested: "gpt-5.5-high-fast",
			choice:    "gpt-5.5[context=272k,reasoning=high,fast=true]",
		},
		{
			name:      "effort",
			requested: "gemini-3.6-flash-high",
			choice:    "gemini-3.6-flash[effort=high]",
		},
		{
			name:      "reasoning effort",
			requested: "gpt-5.5-low",
			choice:    "gpt-5.5[reasoning_effort=low,fast=false]",
		},
		{
			name:      "thinking with effort",
			requested: "claude-opus-5-thinking-high",
			choice:    "claude-opus-5[thinking=true,context=300k,effort=high,fast=false]",
		},
		{
			name:      "thinking after effort",
			requested: "claude-4.6-sonnet-medium-thinking",
			choice:    "claude-4.6-sonnet[thinking=true,context=1m,effort=medium,fast=false]",
		},
		{
			name:      "thinking without effort",
			requested: "claude-4.5-sonnet-thinking",
			choice:    "claude-4.5-sonnet[thinking=true,context=200k]",
		},
		{
			name:      "cursor-prefixed grok",
			requested: "cursor-grok-4.6-high-fast",
			choice:    "grok-4.6[effort=high,fast=true]",
		},
		{
			name:      "auto",
			requested: "auto",
			choice:    "default[]",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			choices := []ports.ChatConfigOptionChoice{{Value: tt.choice}}
			got, ok := resolveLegacyModelChoice(choices, tt.requested)
			if !ok || got != tt.choice {
				t.Fatalf("resolveLegacyModelChoice(%q) = %q, %v; want %q, true", tt.requested, got, ok, tt.choice)
			}
		})
	}
}

func TestResolveLegacyModelChoiceRejectsDroppedParameterizedSemantics(t *testing.T) {
	tests := []struct {
		name      string
		requested string
		choice    string
	}{
		{
			name:      "thinking variant is not non-thinking alias",
			requested: "claude-opus-5-high",
			choice:    "claude-opus-5[thinking=true,context=300k,effort=high,fast=false]",
		},
		{
			name:      "thinking without effort has no known alias",
			requested: "claude-opus-5",
			choice:    "claude-opus-5[thinking=true,context=300k,fast=false]",
		},
		{
			name:      "unknown semantic parameter",
			requested: "future-model",
			choice:    "future-model[quality=high,fast=false]",
		},
		{
			name:      "conflicting effort parameters",
			requested: "gpt-5.5-high",
			choice:    "gpt-5.5[reasoning=high,reasoning_effort=medium]",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			choices := []ports.ChatConfigOptionChoice{{Value: tt.choice}}
			if got, ok := resolveLegacyModelChoice(choices, tt.requested); ok {
				t.Fatalf("resolveLegacyModelChoice(%q) = %q, true; want rejection", tt.requested, got)
			}
		})
	}
}

func TestResolveLegacyModelChoiceDistinguishesThinkingVariants(t *testing.T) {
	choices := []ports.ChatConfigOptionChoice{
		{Value: "claude-opus-5[thinking=false,context=300k,effort=high,fast=false]"},
		{Value: "claude-opus-5[thinking=true,context=300k,effort=high,fast=false]"},
	}
	tests := []struct {
		requested string
		want      string
	}{
		{
			requested: "claude-opus-5-high",
			want:      choices[0].Value,
		},
		{
			requested: "claude-opus-5-thinking-high",
			want:      choices[1].Value,
		},
	}
	for _, tt := range tests {
		t.Run(tt.requested, func(t *testing.T) {
			got, ok := resolveLegacyModelChoice(choices, tt.requested)
			if !ok || got != tt.want {
				t.Fatalf("resolveLegacyModelChoice(%q) = %q, %v; want %q, true", tt.requested, got, ok, tt.want)
			}
		})
	}
}

// Hermes advertises provider-prefixed ids (auto:anthropic/claude-opus-4.6,
// openrouter:anthropic/claude-opus-4.6) while its configuration names the bare
// model. A bare value resolves through the provider-prefixed suffix, preferring
// the auto: row when several providers list the same model.
func TestResolveLegacyModelChoiceResolvesProviderPrefixedAdvertisedID(t *testing.T) {
	hermes := []ports.ChatConfigOptionChoice{
		{Value: "auto:anthropic/claude-opus-4.6"},
		{Value: "openrouter:anthropic/claude-opus-4.6"},
		{Value: "gemini:gemini-3.8-flash"},
		{Value: "auto:openrouter/gpt-5.6"},
	}
	tests := []struct {
		name      string
		choices   []ports.ChatConfigOptionChoice
		requested string
		want      string
	}{
		{
			name:      "bare config model resolves to the auto-prefixed advertised id",
			choices:   hermes,
			requested: "anthropic/claude-opus-4.6",
			want:      "auto:anthropic/claude-opus-4.6",
		},
		{
			name:      "bare model with a single provider match resolves to it",
			choices:   hermes,
			requested: "gemini-3.8-flash",
			want:      "gemini:gemini-3.8-flash",
		},
		{
			name:      "an exact advertised id still wins",
			choices:   hermes,
			requested: "openrouter:anthropic/claude-opus-4.6",
			want:      "openrouter:anthropic/claude-opus-4.6",
		},
		{
			name:      "a partial suffix is not a match",
			choices:   hermes,
			requested: "claude-opus-4.5",
			want:      "",
		},
		{
			name: "two providers without an auto row stay ambiguous",
			choices: []ports.ChatConfigOptionChoice{
				{Value: "openrouter:gpt-5.6"},
				{Value: "azure:gpt-5.6"},
			},
			requested: "gpt-5.6",
			want:      "",
		},
		{
			name: "an auto row wins over several provider collisions",
			choices: []ports.ChatConfigOptionChoice{
				{Value: "openrouter:gpt-5.6"},
				{Value: "azure:gpt-5.6"},
				{Value: "auto:gpt-5.6"},
			},
			requested: "gpt-5.6",
			want:      "auto:gpt-5.6",
		},
		{
			name: "a stored auto id resolves to the provider row a loaded session offers",
			choices: []ports.ChatConfigOptionChoice{
				{Value: "openrouter:anthropic/claude-opus-4.6"},
				{Value: "gemini:gemini-3.8-flash"},
			},
			requested: "auto:anthropic/claude-opus-4.6",
			want:      "openrouter:anthropic/claude-opus-4.6",
		},
		{
			name: "a stored auto id with two provider rows stays ambiguous",
			choices: []ports.ChatConfigOptionChoice{
				{Value: "openrouter:anthropic/claude-opus-4.6"},
				{Value: "copilot:anthropic/claude-opus-4.6"},
			},
			requested: "auto:anthropic/claude-opus-4.6",
			want:      "",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, ok := resolveModelChoice(domain.HarnessHermes, tt.choices, tt.requested)
			if tt.want == "" {
				if ok {
					t.Fatalf("resolveLegacyModelChoice(%q) = %q, true; want rejection", tt.requested, got)
				}
				return
			}
			if !ok || got != tt.want {
				t.Fatalf("resolveLegacyModelChoice(%q) = %q, %v; want %q, true", tt.requested, got, ok, tt.want)
			}
		})
	}
}

func TestACPDriverRejectsLegacyModelAliasWithoutAdvertisedModelCatalog(t *testing.T) {
	agent := &legacyKimiAgent{
		currentModel: "auto",
		availableModels: []legacyModelInfo{
			{ModelID: "auto", Name: "Auto"},
			{ModelID: "composer-2.5[fast=false]", Name: "Composer 2.5"},
		},
		rejectUnknownModel: true,
	}
	driver := New(Config{
		Harness:      domain.HarnessCursor,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeLegacyKimiSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()

	conv.(*conversation).replaceConfigOptions(nil)
	_, err = conv.SendTurn(context.Background(), ports.ChatUserMessage{
		Text: "hello", Settings: ports.ChatTurnSettings{Model: "composer-2.5"},
	})
	if !errors.Is(err, ports.ErrChatConfigOptionInvalid) {
		t.Fatalf("SendTurn without advertised model catalog: err = %v, want ErrChatConfigOptionInvalid", err)
	}
	agent.mu.Lock()
	calls := agent.modelCalls
	agent.mu.Unlock()
	if calls != 0 {
		t.Fatalf("legacy model setter called %d times, want 0", calls)
	}
}

func TestACPDriverRejectsAmbiguousLegacyModelAlias(t *testing.T) {
	agent := &legacyKimiAgent{
		currentModel: "auto",
		availableModels: []legacyModelInfo{
			{ModelID: "composer-2.5[fast=false]", Name: "Composer 2.5"},
			{ModelID: "composer-2.5[context=1m,fast=false]", Name: "Composer 2.5 1M"},
		},
		rejectUnknownModel: true,
	}
	driver := New(Config{
		Harness:      domain.HarnessCursor,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeLegacyKimiSpawn(agent))

	_, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Model: "composer-2.5",
	})
	if !errors.Is(err, ports.ErrChatConfigOptionInvalid) {
		t.Fatalf("Start with ambiguous model alias: err = %v, want ErrChatConfigOptionInvalid", err)
	}
	agent.mu.Lock()
	calls := agent.modelCalls
	agent.mu.Unlock()
	if calls != 0 {
		t.Fatalf("legacy model setter called %d times, want 0", calls)
	}
}

// The composer sends Hermes' bare configured model while the legacy session
// selector only advertises provider-prefixed ids. The launch must translate the
// bare value to the auto:-prefixed advertised id before session/set_model.
func TestACPDriverTranslatesBareConfigModelToProviderPrefixedAdvertisedID(t *testing.T) {
	agent := &legacyKimiAgent{
		currentModel: "openrouter:anthropic/claude-opus-4.6",
		availableModels: []legacyModelInfo{
			{ModelID: "auto:anthropic/claude-opus-4.6", Name: "Anthropic · anthropic/claude-opus-4.6"},
			{ModelID: "openrouter:anthropic/claude-opus-4.6", Name: "OpenRouter · anthropic/claude-opus-4.6"},
		},
		rejectUnknownModel: true,
	}
	driver := New(Config{
		Harness:      domain.HarnessHermes,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeLegacyKimiSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Model: "anthropic/claude-opus-4.6",
	})
	if err != nil {
		t.Fatalf("Start with bare config model: %v", err)
	}
	defer conv.Close()
	agent.mu.Lock()
	model, calls := agent.model, agent.modelCalls
	agent.mu.Unlock()
	if calls != 1 || model != "auto:anthropic/claude-opus-4.6" {
		t.Fatalf("session/set_model = (%q, %d calls), want the auto:-prefixed advertised id set once", model, calls)
	}
}

// A composer start stores Hermes' auto:<model> id, but a restored session
// offers the provider row auto: resolved to instead. Resume must re-resolve the
// stored id rather than fail the restore with an unoffered model.
func TestACPDriverResumesStoredAutoModelAgainstResolvedProviderRow(t *testing.T) {
	agent := &legacyKimiAgent{
		currentModel: "openrouter:anthropic/claude-opus-4.6",
		availableModels: []legacyModelInfo{
			{ModelID: "openrouter:anthropic/claude-opus-4.6", Name: "OpenRouter · anthropic/claude-opus-4.6"},
			{ModelID: "gemini:gemini-3.8-flash", Name: "Gemini · gemini-3.8-flash"},
		},
		rejectUnknownModel: true,
	}
	driver := New(Config{
		Harness: domain.HarnessHermes,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true,
		},
		Probe:  func(context.Context) error { return nil },
		Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeLegacyKimiSpawn(agent))

	conv, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		WorkspacePath: t.TempDir(), ProviderConversationID: "kimi-session-1",
		Model: "auto:anthropic/claude-opus-4.6",
	})
	if err != nil {
		t.Fatalf("Resume with stored auto: model: %v", err)
	}
	defer conv.Close()
	agent.mu.Lock()
	calls := agent.modelCalls
	agent.mu.Unlock()
	if calls != 0 {
		t.Fatalf("session/set_model calls = %d, want none: the restored provider row is already current", calls)
	}
}

func TestACPDriverExposesDynamicAvailableCommandsAsSkills(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{Command: "fake"}, nil
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()
	lister := conv.(ports.ChatSkillLister)

	if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(conv.ProviderConversationID()),
		Update: acpsdk.SessionUpdate{AvailableCommandsUpdate: &acpsdk.SessionAvailableCommandsUpdate{
			SessionUpdate: "available_commands_update",
			AvailableCommands: []acpsdk.AvailableCommand{{
				Name: "review", Description: "Review a pull request",
				Input: &acpsdk.AvailableCommandInput{Unstructured: &acpsdk.UnstructuredCommandInput{Hint: "<number>"}},
			}},
		}},
	}); err != nil {
		t.Fatalf("SessionUpdate: %v", err)
	}

	skills := awaitSkillCount(t, lister, 1)
	if len(skills) != 1 || skills[0] != (ports.ChatSkill{
		Name: "review", DisplayName: "review", Description: "Review a pull request",
		InputHint: "<number>", Source: "agent",
	}) {
		t.Fatalf("skills = %#v", skills)
	}
	if !conv.Capabilities()[ports.ChatCapabilitySkills] {
		t.Fatal("skills capability was not advertised after the command catalog arrived")
	}

	// ACP updates are snapshots. An empty update removes commands that are no
	// longer available but keeps the feature known, so the UI can render no menu.
	if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(conv.ProviderConversationID()),
		Update: acpsdk.SessionUpdate{AvailableCommandsUpdate: &acpsdk.SessionAvailableCommandsUpdate{
			SessionUpdate:     "available_commands_update",
			AvailableCommands: []acpsdk.AvailableCommand{},
		}},
	}); err != nil {
		t.Fatalf("empty SessionUpdate: %v", err)
	}
	skills = awaitSkillCount(t, lister, 0)
	if len(skills) != 0 {
		t.Fatalf("skills after replacement = %#v, want empty", skills)
	}
}

func awaitSkillCount(t *testing.T, lister ports.ChatSkillLister, want int) []ports.ChatSkill {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		skills, err := lister.ListSkills(context.Background())
		if err != nil {
			t.Fatalf("ListSkills: %v", err)
		}
		if len(skills) == want {
			return skills
		}
		if time.Now().After(deadline) {
			t.Fatalf("skills = %#v, want %d", skills, want)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestACPDriverMapsAdvertisedSteeringOntoAO(t *testing.T) {
	agent := &fakeAgent{
		steering: true,
		capabilities: &acpsdk.AgentCapabilities{
			PromptCapabilities: acpsdk.PromptCapabilities{Image: true},
			SessionCapabilities: acpsdk.SessionCapabilities{
				Resume: &acpsdk.SessionResumeCapabilities{},
			},
		},
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{Command: "fake"}, nil
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	if !opened.Capabilities()[ports.ChatCapabilitySteer] {
		t.Fatal("steer capability was not derived from ACP initialize metadata")
	}
	conv := opened.(*conversation)
	conv.mu.Lock()
	conv.activeTurn = "turn-1"
	conv.mu.Unlock()

	ref, err := conv.Steer(context.Background(), "turn-1", ports.ChatUserMessage{
		Text: "focus on the API", Origin: domain.MessageOriginHuman,
		Content: []ports.ChatContent{{
			Type: "image", Data: "aGVsbG8=", MIMEType: "image/png",
		}},
	})
	if err != nil {
		t.Fatalf("Steer: %v", err)
	}
	if ref.ProviderTurnID != "turn-1" {
		t.Fatalf("steered turn = %q, want turn-1", ref.ProviderTurnID)
	}
	agent.mu.Lock()
	text, meta, prompt := agent.steerText, agent.steerMeta, agent.steerPrompt
	agent.mu.Unlock()
	if text != "focus on the API" {
		t.Fatalf("steer text = %q", text)
	}
	if len(prompt) != 2 || prompt[1].Image == nil || prompt[1].Image.MimeType != "image/png" {
		t.Fatalf("steer prompt = %#v, want text and image", prompt)
	}
	steering, _ := meta["steering"].(map[string]any)
	if steering["idleBehavior"] != "promptRequired" || meta["orchestrator.inc/interrupt"] != true {
		t.Fatalf("steering meta = %#v", meta)
	}

	if _, err := conv.Steer(context.Background(), "turn-1", ports.ChatUserMessage{
		Text: "CI finished", Origin: domain.MessageOriginAutomation,
	}); err != nil {
		t.Fatal(err)
	}
	agent.mu.Lock()
	interrupt, _ := agent.steerMeta["orchestrator.inc/interrupt"].(bool)
	agent.mu.Unlock()
	if interrupt {
		t.Fatal("automation interrupted Claude Code after a human steer")
	}

	for _, row := range []struct {
		name, tool                 string
		status                     acpsdk.ToolCallStatus
		child, slash, orchestrator bool
	}{
		{name: "writing after a command", tool: "Bash", status: acpsdk.ToolCallStatusCompleted},
		{name: "writing after a stopped turn's command"},
		{name: "running a command or asking to", tool: "Bash", status: acpsdk.ToolCallStatusPending},
		{name: "waiting for a subagent", tool: "Agent", status: acpsdk.ToolCallStatusPending},
		{name: "running a command beside a subagent", tool: "Bash", status: acpsdk.ToolCallStatusInProgress},
		{name: "asking a question", tool: "AskUserQuestion", status: acpsdk.ToolCallStatusPending},
		{name: "asking with ask_user", tool: "mcp__ao__ask_user", status: acpsdk.ToolCallStatusPending},
		{name: "a slash command", tool: "Bash", status: acpsdk.ToolCallStatusInProgress, slash: true},
		{name: "an orchestrator running a command", tool: "Bash", status: acpsdk.ToolCallStatusInProgress, orchestrator: true},
	} {
		t.Run(row.name, func(t *testing.T) {
			conv.mu.Lock()
			conv.tools = map[string]*toolState{}
			conv.noFileEdits = row.orchestrator
			if row.tool != "" {
				conv.tools["tool"] = &toolState{id: "tool", status: row.status, meta: map[string]any{"claudeCode": map[string]any{"toolName": row.tool}}}
			}
			conv.mu.Unlock()
			text := "what does this do?"
			if row.slash {
				text = "/goal clear"
			}
			if _, err := conv.Steer(t.Context(), "turn-1", ports.ChatUserMessage{Text: text, Origin: domain.MessageOriginHuman}); err != nil {
				t.Fatal(err)
			}
			agent.mu.Lock()
			interrupt := agent.steerMeta["orchestrator.inc/interrupt"]
			agent.mu.Unlock()
			if interrupt != true {
				t.Fatalf("desktop human steer metadata=%v", interrupt)
			}
		})
	}

	agent.mu.Lock()
	agent.steerOut = "promptRequired"
	agent.mu.Unlock()
	if _, err := conv.Steer(context.Background(), "turn-1", ports.ChatUserMessage{Text: "too late"}); !errors.Is(err, ports.ErrChatNoSteerableTurn) {
		t.Fatalf("late steer error = %v, want ErrChatNoSteerableTurn", err)
	}
	if _, err := conv.Steer(context.Background(), "other-turn", ports.ChatUserMessage{Text: "wrong turn"}); !errors.Is(err, ports.ErrChatNoSteerableTurn) {
		t.Fatalf("wrong-turn steer error = %v, want ErrChatNoSteerableTurn", err)
	}
}

func TestACPSteerMethodNotFoundIsDefiniteRefusal(t *testing.T) {
	agent := &fakeAgent{steering: true, steerMethodNotFound: true}
	driver := New(Config{
		Harness:      domain.HarnessOpenCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{Command: "fake"}, nil
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	conv := opened.(*conversation)
	conv.mu.Lock()
	conv.activeTurn = "turn-1"
	conv.mu.Unlock()

	_, err = conv.Steer(context.Background(), "turn-1", ports.ChatUserMessage{Text: "focus on the API"})
	if err == nil {
		t.Fatal("Steer: want method-not-found refusal")
	}
	var refusal interface{ ChatRefusal() bool }
	if !errors.As(err, &refusal) || !refusal.ChatRefusal() {
		t.Fatalf("Steer error = %v, want ChatRefusal", err)
	}
	if !isACPMethodNotFound(err) {
		t.Fatalf("Steer error = %v, want wrapped JSON-RPC -32601", err)
	}
}

func TestACPSteerTransportFailureIsNotARefusal(t *testing.T) {
	agent := &fakeAgent{
		steering:          true,
		steerExtensionErr: &acpsdk.RequestError{Code: -32603, Message: "Internal error"},
	}
	driver := New(Config{
		Harness:      domain.HarnessOpenCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{Command: "fake"}, nil
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	conv := opened.(*conversation)
	conv.mu.Lock()
	conv.activeTurn = "turn-1"
	conv.mu.Unlock()

	_, err = conv.Steer(context.Background(), "turn-1", ports.ChatUserMessage{Text: "focus on the API"})
	if err == nil {
		t.Fatal("Steer: want transport-style failure")
	}
	var refusal interface{ ChatRefusal() bool }
	if errors.As(err, &refusal) && refusal.ChatRefusal() {
		t.Fatalf("Steer error = %v, must not be ChatRefusal", err)
	}
	if isACPMethodNotFound(err) {
		t.Fatalf("Steer error = %v, must not look like method-not-found", err)
	}
}

func selectConfigOption(id, name, category, current string, values ...string) acpsdk.SessionConfigOption {
	categoryValue := acpsdk.SessionConfigOptionCategory(category)
	choices := make(acpsdk.SessionConfigSelectOptionsUngrouped, 0, len(values))
	for _, value := range values {
		choices = append(choices, acpsdk.SessionConfigSelectOption{
			Value: acpsdk.SessionConfigValueId(value), Name: value,
		})
	}
	return acpsdk.SessionConfigOption{Select: &acpsdk.SessionConfigOptionSelect{
		Id: acpsdk.SessionConfigId(id), Name: name, Category: &categoryValue,
		CurrentValue: acpsdk.SessionConfigValueId(current),
		Options:      acpsdk.SessionConfigSelectOptions{Ungrouped: &choices},
		Type:         "select",
	}}
}

func TestDiscoverConfigOptionsReadsSessionCatalogWithoutPrompt(t *testing.T) {
	agent := &fakeAgent{newConfig: []acpsdk.SessionConfigOption{
		selectConfigOption("model", "Model", "model", "sonnet", "sonnet", "opus"),
	}}
	driver := New(Config{
		Harness: domain.HarnessCline,
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{Command: "cline", Args: []string{"--acp"}}, nil
		},
	}, slog.New(slog.DiscardHandler))
	driver.useTestProcess(fakeSpawn(agent))

	got, err := driver.discoverConfigOptions(context.Background(), t.TempDir(), nil, ProbeSettle{})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].Category != "model" || got[0].Current.Select != "sonnet" || len(got[0].Choices) != 2 {
		t.Fatalf("options = %#v", got)
	}
	if agent.promptParams.Prompt != nil {
		t.Fatalf("discovery sent a prompt: %#v", agent.promptParams)
	}
}

func TestProbeModelConfigOptionsSelectsTheRequestedModel(t *testing.T) {
	agent := &fakeAgent{
		newConfig: []acpsdk.SessionConfigOption{
			selectConfigOption("model", "Model", "model", "opencode-go/muse-ember-1.1", "opencode-go/muse-ember-1.1", "opencode-go/deepseek-v4.1-flash"),
			selectConfigOption("effort", "Effort", "thought_level", "default", "default", "minimal", "max"),
		},
		setConfig: []acpsdk.SessionConfigOption{
			selectConfigOption("model", "Model", "model", "opencode-go/deepseek-v4.1-flash", "opencode-go/muse-ember-1.1", "opencode-go/deepseek-v4.1-flash"),
			selectConfigOption("effort", "Effort", "thought_level", "high", "default", "low", "high", "max"),
		},
	}
	driver := New(Config{
		Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "opencode"}, nil },
	}, slog.New(slog.DiscardHandler))
	driver.useTestProcess(fakeSpawn(agent))

	var fallback []string
	got, err := driver.probeModelConfigOptions(context.Background(), t.TempDir(), "opencode-go/deepseek-v4.1-flash", &probeCleanup{
		fallback: func(_ context.Context, sessionID string) error {
			fallback = append(fallback, sessionID)
			return nil
		},
	}, ProbeSettle{})
	if err != nil {
		t.Fatal(err)
	}
	if len(fallback) != 1 || fallback[0] != "claude-session-1" {
		t.Fatalf("probe cleanup = %v, want the selected-model probe session removed", fallback)
	}
	agent.mu.Lock()
	selected := agent.options["model"]
	agent.mu.Unlock()
	if selected != "opencode-go/deepseek-v4.1-flash" {
		t.Fatalf("set config model = %q, want the requested model", selected)
	}
	var effort *ports.ChatConfigOption
	for index := range got {
		if got[index].Category == "thought_level" || got[index].ID == "effort" {
			effort = &got[index]
		}
	}
	if effort == nil || len(effort.Choices) != 4 || effort.Choices[2].Value != "high" {
		t.Fatalf("probed options = %#v, want the selected model's effort choices", got)
	}
	if agent.promptParams.Prompt != nil {
		t.Fatalf("effort probe sent a prompt: %#v", agent.promptParams)
	}
}

func TestProbeModelConfigOptionsDeletesProbeSessionOverACP(t *testing.T) {
	agent := &fakeAgent{
		capabilities: &acpsdk.AgentCapabilities{SessionCapabilities: acpsdk.SessionCapabilities{
			Delete: &acpsdk.SessionDeleteCapabilities{},
		}},
		newConfig: []acpsdk.SessionConfigOption{
			selectConfigOption("model", "Model", "model", "opencode-go/muse-ember-1.1", "opencode-go/muse-ember-1.1", "opencode-go/deepseek-v4.1-flash"),
			selectConfigOption("effort", "Effort", "thought_level", "default", "default", "minimal", "max"),
		},
		setConfig: []acpsdk.SessionConfigOption{
			selectConfigOption("model", "Model", "model", "opencode-go/deepseek-v4.1-flash", "opencode-go/muse-ember-1.1", "opencode-go/deepseek-v4.1-flash"),
			selectConfigOption("effort", "Effort", "thought_level", "high", "default", "low", "high", "max"),
		},
	}
	driver := New(Config{
		Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "opencode"}, nil },
	}, slog.New(slog.DiscardHandler))
	driver.useTestProcess(fakeSpawn(agent))

	var fallback []string
	got, err := driver.probeModelConfigOptions(context.Background(), t.TempDir(), "opencode-go/deepseek-v4.1-flash", &probeCleanup{
		fallback: func(_ context.Context, sessionID string) error {
			fallback = append(fallback, sessionID)
			return nil
		},
	}, ProbeSettle{})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) == 0 {
		t.Fatal("probe returned no config options")
	}
	agent.mu.Lock()
	deleted := append([]string(nil), agent.deletedForks...)
	agent.mu.Unlock()
	if len(deleted) != 1 || deleted[0] != "claude-session-1" {
		t.Fatalf("deleted sessions = %v, want the probe session removed over ACP", deleted)
	}
	if len(fallback) != 0 {
		t.Fatalf("fallback ran for %v after an ACP delete", fallback)
	}
}

func TestProbeModelConfigOptionsRejectsUnadvertisedModel(t *testing.T) {
	agent := &fakeAgent{
		newConfig: []acpsdk.SessionConfigOption{
			selectConfigOption("model", "Model", "model", "opencode-go/muse-ember-1.1", "opencode-go/muse-ember-1.1"),
		},
	}
	driver := New(Config{
		Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "opencode"}, nil },
	}, slog.New(slog.DiscardHandler))
	driver.useTestProcess(fakeSpawn(agent))

	var fallback []string
	_, err := driver.probeModelConfigOptions(context.Background(), t.TempDir(), "opencode-go/deepseek-v4.1-flash", &probeCleanup{
		fallback: func(_ context.Context, sessionID string) error {
			fallback = append(fallback, sessionID)
			return nil
		},
	}, ProbeSettle{})
	if err == nil || !strings.Contains(err.Error(), "does not offer model") {
		t.Fatalf("probe error = %v, want an unadvertised model refusal", err)
	}
	agent.mu.Lock()
	_, selected := agent.options["model"]
	agent.mu.Unlock()
	if selected {
		t.Fatal("an unadvertised model was sent to session/set_config_option")
	}
	if len(fallback) != 1 {
		t.Fatalf("fallback sessions = %v, want the refused probe session removed", fallback)
	}
}

// OpenCode keeps every session/new in the user's history, so a discovery probe
// must not leave one behind (review comment on PR #9193).
func TestDiscoverConfigOptionsDeletesProbeSessionOverACP(t *testing.T) {
	agent := &fakeAgent{
		capabilities: &acpsdk.AgentCapabilities{SessionCapabilities: acpsdk.SessionCapabilities{
			Delete: &acpsdk.SessionDeleteCapabilities{},
		}},
		newConfig: []acpsdk.SessionConfigOption{
			selectConfigOption("model", "Model", "model", "sonnet", "sonnet", "opus"),
		},
	}
	driver := New(Config{
		Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "opencode"}, nil },
	}, slog.New(slog.DiscardHandler))
	driver.useTestProcess(fakeSpawn(agent))

	var fallback []string
	got, err := driver.discoverConfigOptions(context.Background(), t.TempDir(), &probeCleanup{
		fallback: func(_ context.Context, sessionID string) error {
			fallback = append(fallback, sessionID)
			return nil
		},
	}, ProbeSettle{})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].Current.Select != "sonnet" {
		t.Fatalf("options = %#v", got)
	}
	agent.mu.Lock()
	deleted := append([]string(nil), agent.deletedForks...)
	agent.mu.Unlock()
	if len(deleted) != 1 || deleted[0] != "claude-session-1" {
		t.Fatalf("deleted sessions = %v, want the probe session", deleted)
	}
	if len(fallback) != 0 {
		t.Fatalf("fallback ran for %v after an ACP delete", fallback)
	}
}

func TestDiscoverConfigOptionsFallsBackWithoutACPDelete(t *testing.T) {
	agent := &fakeAgent{newConfig: []acpsdk.SessionConfigOption{
		selectConfigOption("model", "Model", "model", "sonnet", "sonnet", "opus"),
	}}
	driver := New(Config{
		Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "opencode"}, nil },
	}, slog.New(slog.DiscardHandler))
	driver.useTestProcess(fakeSpawn(agent))

	var fallback []string
	got, err := driver.discoverConfigOptions(context.Background(), t.TempDir(), &probeCleanup{
		fallback: func(_ context.Context, sessionID string) error {
			fallback = append(fallback, sessionID)
			return errors.New("cleanup failed")
		},
	}, ProbeSettle{})
	if err != nil {
		t.Fatalf("a failed cleanup must not fail discovery: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("options = %#v", got)
	}
	agent.mu.Lock()
	deleted := append([]string(nil), agent.deletedForks...)
	agent.mu.Unlock()
	if len(deleted) != 0 {
		t.Fatalf("deleted %v over ACP without the delete capability", deleted)
	}
	if len(fallback) != 1 || fallback[0] != "claude-session-1" {
		t.Fatalf("fallback sessions = %v, want the probe session", fallback)
	}
}

// Discovery must read the legacy `models` session/new field. Hermes sends no
// configOptions and lists its whole catalog under `models`, so the composer's
// picker offered only the configured model before launch (review comment
// 4365736482 on PR #6635).
func TestDiscoverConfigOptionsReadsLegacyModels(t *testing.T) {
	agent := &legacyKimiAgent{
		currentModel: "auto:anthropic/claude-opus-4.6",
		availableModels: []legacyModelInfo{
			{ModelID: "auto:anthropic/claude-opus-4.6", Name: "Claude Opus 4.6 (auto)"},
			{ModelID: "openrouter:anthropic/claude-opus-4.6", Name: "Claude Opus 4.6 (OpenRouter)"},
		},
	}
	driver := New(Config{
		Harness: domain.HarnessHermes,
		Launch: func(context.Context, LaunchConfig) (Launch, error) {
			return Launch{Command: "hermes", Args: []string{"acp"}}, nil
		},
	}, slog.New(slog.DiscardHandler))
	driver.useTestProcess(fakeLegacyKimiSpawn(agent))

	got, err := driver.discoverConfigOptions(context.Background(), t.TempDir(), nil, ProbeSettle{})
	if err != nil {
		t.Fatal(err)
	}
	var model *ports.ChatConfigOption
	for i := range got {
		if got[i].ID == "model" {
			model = &got[i]
		}
	}
	if model == nil {
		t.Fatalf("options = %#v, want the legacy model catalog", got)
	}
	if model.Current.Select != "auto:anthropic/claude-opus-4.6" || len(model.Choices) != 2 {
		t.Fatalf("model option = %#v, want both advertised models with the current one selected", model)
	}
	if model.Choices[0].Value != "auto:anthropic/claude-opus-4.6" ||
		model.Choices[1].Value != "openrouter:anthropic/claude-opus-4.6" {
		t.Fatalf("model choices = %#v, want the advertised ids", model.Choices)
	}
}

func booleanConfigOption(id, name string, current bool) acpsdk.SessionConfigOption {
	return acpsdk.SessionConfigOption{Boolean: &acpsdk.SessionConfigOptionBoolean{
		Id: acpsdk.SessionConfigId(id), Name: name, CurrentValue: current, Type: "boolean",
	}}
}

func fakeSpawn(agent *fakeAgent) spawnFunc {
	return func(Launch, string) (*process, error) {
		clientToAgentR, clientToAgentW := io.Pipe()
		agentToClientR, agentToClientW := io.Pipe()
		agent.conn = acpsdk.NewAgentSideConnection(agent, agentToClientW, clientToAgentR)
		agent.wire = agentToClientW
		var once sync.Once
		return &process{
			stdin: clientToAgentW, stdout: agentToClientR,
			stop: func() error {
				once.Do(func() {
					_ = clientToAgentW.Close()
					_ = clientToAgentR.Close()
					_ = agentToClientW.Close()
					_ = agentToClientR.Close()
				})
				return nil
			},
		}, nil
	}
}

func nextEvent(t *testing.T, events <-chan ports.ChatEvent) ports.ChatEvent {
	t.Helper()
	select {
	case event, ok := <-events:
		if !ok {
			t.Fatal("event stream closed")
		}
		return event
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for event")
		return ports.ChatEvent{}
	}
}

// TestACPDriverStartToleratesMethodNotFound verifies that Start() succeeds
// even when the agent returns -32601 for session/set_mode and
// session/set_config_option. The launch-time flags (model, --auto, --yolo)
// are expected to have already applied the initial settings.
func TestACPDriverStartToleratesMethodNotFound(t *testing.T) {
	agent := &fakeAgent{
		modeNotFound:   true,
		configNotFound: true,
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionMode:  func(ports.PermissionMode) string { return "acceptEdits" },
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			if settings.Model == "" {
				return nil
			}
			return []SessionOption{{ID: "model", Value: settings.Model}}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(),
		Model:         "glm-5.2",
		Permissions:   ports.PermissionModeAcceptEdits,
	})
	if err != nil {
		t.Fatalf("Start with -32601 setters: %v", err)
	}
	defer conv.Close()
}

// TestACPDriverSendTurnPropagatesMethodNotFound verifies that SendTurn returns
// an actionable error (not a silent skip) when the agent returns -32601 for
// session/set_mode or session/set_config_option during a runtime settings change.
func TestACPDriverSendTurnPropagatesMethodNotFound(t *testing.T) {
	agent := &fakeAgent{
		modeNotFound:   true,
		configNotFound: true,
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionMode:  func(ports.PermissionMode) string { return "acceptEdits" },
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			if settings.Model == "" {
				return nil
			}
			return []SessionOption{{ID: "model", Value: settings.Model}}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()

	// A runtime mode change should fail with ErrACPSetterUnsupported, not be
	// silently swallowed.
	_, err = conv.SendTurn(context.Background(), ports.ChatUserMessage{
		Text:     "hello",
		Settings: ports.ChatTurnSettings{Approval: ports.PermissionModeAcceptEdits},
	})
	if !errors.Is(err, ErrACPSetterUnsupported) {
		t.Fatalf("SendTurn with -32601 mode setter: err = %v, want ErrACPSetterUnsupported", err)
	}
}

func TestACPDriverRejectsUnsupportedTurnSettingsAtStartAndSend(t *testing.T) {
	agent := &legacyKimiAgent{}
	driver := New(Config{
		Harness:      domain.HarnessKimi,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		ValidateTurnSettings: func(_ ports.PermissionMode, settings ports.ChatTurnSettings) error {
			if ports.NormalizePermissionMode(settings.Approval) == ports.PermissionModeDefault {
				return nil
			}
			return ports.ErrChatPermissionModeUnsupported
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeLegacyKimiSpawn(agent))

	_, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeAuto,
	})
	if !errors.Is(err, ports.ErrChatPermissionModeUnsupported) {
		t.Fatalf("Start unsupported permissions error = %v", err)
	}

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start default permissions: %v", err)
	}
	defer conv.Close()
	agent.mu.Lock()
	modeCalls := agent.modeCalls
	agent.mu.Unlock()
	if modeCalls != 0 {
		t.Fatalf("default-only Kimi launch sent %d session/set_mode requests", modeCalls)
	}

	_, err = conv.SendTurn(context.Background(), ports.ChatUserMessage{
		Text: "do work", Settings: ports.ChatTurnSettings{Approval: ports.PermissionModeAuto},
	})
	if !errors.Is(err, ports.ErrChatPermissionModeUnsupported) {
		t.Fatalf("SendTurn unsupported permissions error = %v", err)
	}
}

func TestNormalizeMCPServersAllowsStdioWithoutCapabilities(t *testing.T) {
	for _, serverType := range []string{"", "stdio"} {
		servers, err := normalizeMCPServers([]ports.ChatMCPServerConfig{{
			Name: "test", Type: serverType, Command: "echo",
		}}, acpsdk.McpCapabilities{})
		if err != nil {
			t.Fatalf("normalizeMCPServers(type %q): %v", serverType, err)
		}
		if len(servers) != 1 || servers[0].Stdio == nil {
			t.Fatalf("servers = %#v, want one stdio server", servers)
		}
		encoded, err := json.Marshal(servers[0])
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(encoded), `"args":[]`) {
			t.Fatalf("server JSON = %s, want args [] (Claude Code skips args null)", encoded)
		}
	}
}

func TestNormalizeMCPServersStillGatesOptionalTransports(t *testing.T) {
	for _, serverType := range []string{"http", "sse"} {
		_, err := normalizeMCPServers([]ports.ChatMCPServerConfig{{
			Name: "test", Type: serverType, URL: "https://example.test",
		}}, acpsdk.McpCapabilities{})
		if err == nil || !strings.Contains(err.Error(), "does not support") {
			t.Fatalf("normalizeMCPServers(type %q) error = %v, want capability error", serverType, err)
		}
	}
}

func TestNormalizeMCPServersUsesTheRelayWhenTheAgentHasNoHTTPSupport(t *testing.T) {
	config := ports.ChatMCPServerConfig{
		Name: "linear", Type: "http", URL: "http://127.0.0.1:3011/mcp/s/mer-1/connectors/linear",
		Headers: map[string]string{"Authorization": "Bearer t"},
		Relay: &ports.ChatMCPServerConfig{
			Name: "linear", Type: "stdio", Command: "/opt/ao-mcp",
			Env: map[string]string{"AO_MCP_RELAY_URL": "http://127.0.0.1:3011/mcp/s/mer-1/connectors/linear"},
		},
	}
	servers, err := normalizeMCPServers([]ports.ChatMCPServerConfig{config}, acpsdk.McpCapabilities{})
	if err != nil || len(servers) != 1 || servers[0].Stdio == nil || servers[0].Http != nil {
		t.Fatalf("without HTTP support: %+v, %v", servers, err)
	}
	if stdio := servers[0].Stdio; stdio.Name != "linear" || stdio.Command != "/opt/ao-mcp" || stdio.Args == nil || len(stdio.Env) != 1 {
		t.Fatalf("relay server = %+v", stdio)
	}
	servers, err = normalizeMCPServers([]ports.ChatMCPServerConfig{config}, acpsdk.McpCapabilities{Http: true})
	if err != nil || len(servers) != 1 || servers[0].Http == nil || servers[0].Stdio != nil {
		t.Fatalf("with HTTP support: %+v, %v", servers, err)
	}

	aoHeaders := map[string]string{"Authorization": "Bearer hmac"}
	aoHTTP := ports.ChatMCPServerConfig{
		Name: "ao", Type: "http", URL: "http://127.0.0.1:3011/mcp/s/mer-1/ao", Headers: aoHeaders,
		Relay: &ports.ChatMCPServerConfig{
			Name: "ao", Type: "stdio", Command: "/opt/ao-mcp",
			Env: map[string]string{"AO_SESSION_ID": "mer-1"},
		},
	}
	fallback, err := normalizeMCPServersWithBrowserCapability([]ports.ChatMCPServerConfig{aoHTTP}, acpsdk.McpCapabilities{}, "cap-1")
	if err != nil || len(fallback) != 1 || fallback[0].Stdio == nil || fallback[0].Http != nil || fallback[0].Stdio.Command != "/opt/ao-mcp" {
		t.Fatalf("ao without HTTP support = %+v, %v", fallback, err)
	}
	withCap, err := normalizeMCPServersWithBrowserCapability([]ports.ChatMCPServerConfig{aoHTTP, config}, acpsdk.McpCapabilities{Http: true}, "cap-1")
	if err != nil || len(withCap) != 2 {
		t.Fatalf("withCap = %+v, %v", withCap, err)
	}
	hasHeader := func(hs []acpsdk.HttpHeader, name, value string) bool {
		for _, h := range hs {
			if h.Name == name && h.Value == value {
				return true
			}
		}
		return false
	}
	if !hasHeader(withCap[0].Http.Headers, "X-AO-Browser-Capability", "cap-1") {
		t.Fatalf("ao HTTP missing browser capability header: %+v", withCap[0].Http.Headers)
	}
	if hasHeader(withCap[1].Http.Headers, "X-AO-Browser-Capability", "cap-1") || aoHeaders["X-AO-Browser-Capability"] != "" {
		t.Fatalf("browser capability leaked to another server or caller map: %+v %v", withCap[1].Http.Headers, aoHeaders)
	}
	btwMainAO := ports.ChatMCPServerConfig{
		Name: "ao", Type: "http", URL: "http://127.0.0.1:3011/mcp/s/btw-1/ao",
		Headers: map[string]string{"Authorization": "Bearer hmac-btw"},
	}
	btwMainServers, err := normalizeMCPServersWithBrowserCapability([]ports.ChatMCPServerConfig{btwMainAO}, acpsdk.McpCapabilities{Http: true}, "cap-1")
	if err != nil || !hasHeader(btwMainServers[0].Http.Headers, "X-AO-Browser-Capability", "cap-1") {
		t.Fatalf("ordinary btw-1 session lost browser capability header: %+v, %v", btwMainServers, err)
	}
	sideAO := ports.ChatMCPServerConfig{
		Name: "ao", Type: "http", URL: "http://127.0.0.1:3011/mcp/side/btw-run-side-1/ao",
		Headers: map[string]string{"Authorization": "Bearer hmac-side"},
	}
	sideServers, err := normalizeMCPServersWithBrowserCapability([]ports.ChatMCPServerConfig{sideAO}, acpsdk.McpCapabilities{Http: true}, "cap-1")
	if err != nil || hasHeader(sideServers[0].Http.Headers, "X-AO-Browser-Capability", "cap-1") {
		t.Fatalf("side chat got browser capability header: %+v, %v", sideServers, err)
	}
}

func TestACPResumeRefreshesStaleAOMCPURLAfterPortChange(t *testing.T) {
	caps := acpsdk.AgentCapabilities{
		McpCapabilities: acpsdk.McpCapabilities{Http: true},
		SessionCapabilities: acpsdk.SessionCapabilities{
			Resume: &acpsdk.SessionResumeCapabilities{},
			Close:  &acpsdk.SessionCloseCapabilities{},
		},
	}
	initialize, err := json.Marshal(acpsdk.InitializeResponse{
		ProtocolVersion:   acpsdk.ProtocolVersionNumber,
		AgentCapabilities: caps,
	})
	if err != nil {
		t.Fatal(err)
	}
	session, err := json.Marshal(acpsdk.NewSessionResponse{SessionId: "provider-session"})
	if err != nil {
		t.Fatal(err)
	}
	newPipeAgent := func(t *testing.T) (*fakeAgent, *io.PipeWriter, *io.PipeReader) {
		t.Helper()
		agent := &fakeAgent{capabilities: &caps}
		c2aR, c2aW := io.Pipe()
		a2cR, a2cW := io.Pipe()
		agent.conn = acpsdk.NewAgentSideConnection(agent, a2cW, c2aR)
		agent.wire = a2cW
		t.Cleanup(func() {
			_ = c2aW.Close()
			_ = c2aR.Close()
			_ = a2cW.Close()
			_ = a2cR.Close()
		})
		return agent, c2aW, a2cR
	}

	const (
		oldURL = "http://127.0.0.1:41001/mcp/s/ao-session/ao"
		newURL = "http://127.0.0.1:42002/mcp/s/ao-session/ao"
	)
	newMCP := []ports.ChatMCPServerConfig{{
		Name: "ao", Type: "http", URL: newURL,
		Headers: map[string]string{"Authorization": "Bearer hmac-new"},
	}}

	t.Run("idle_reconnect_only_stops_stale_host", func(t *testing.T) {
		staleAgent, c2aW, a2cR := newPipeAgent(t)
		driver := New(Config{
			Harness: domain.HarnessClaudeCode,
			Capabilities: ports.ChatCapabilities{
				ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true,
			},
			Launch: func(context.Context, LaunchConfig) (Launch, error) {
				t.Fatal("ReconnectOnly must not launch a replacement provider")
				return Launch{}, nil
			},
		}, slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
			return &persistenthost.Transport{
				Stdin: c2aW, Stdout: a2cR, Reconnected: true,
				ACPState: &persistenthost.ACPState{
					InitializeResult: initialize,
					SessionResult:    session,
					SessionID:        "provider-session",
					AOMCPURL:         oldURL,
				},
			}, nil
		}
		_, err := driver.Reconnect(context.Background(), ports.ChatResumeConfig{
			SessionID: "ao-session", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
			ProviderConversationID: "provider-session", ProviderScopeID: "scope",
			MCPServers: newMCP,
		})
		if !errors.Is(err, ports.ErrChatHostNotRunning) || !errors.Is(err, ports.ErrChatLaunchChanged) {
			t.Fatalf("Reconnect error = %v, want ErrChatHostNotRunning + ErrChatLaunchChanged", err)
		}
		staleAgent.mu.Lock()
		closed := staleAgent.closeCalls
		staleAgent.mu.Unlock()
		if closed != 0 {
			t.Fatalf("stale host hibernation sent %d session/close calls, want 0", closed)
		}
	})

	t.Run("idle_resume_rebuilds_with_new_url", func(t *testing.T) {
		staleAgent, staleW, staleR := newPipeAgent(t)
		freshAgent, freshW, freshR := newPipeAgent(t)
		connects := 0
		prepareCalls := 0
		driver := New(Config{
			Harness: domain.HarnessClaudeCode,
			Capabilities: ports.ChatCapabilities{
				ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true,
			},
			Launch: func(context.Context, LaunchConfig) (Launch, error) {
				return Launch{Command: "fake"}, nil
			},
		}, slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.connectHost = func(ctx context.Context, cfg persistenthost.Config) (*persistenthost.Transport, error) {
			connects++
			if connects == 1 {
				return &persistenthost.Transport{
					Stdin: staleW, Stdout: staleR, Reconnected: true,
					ACPState: &persistenthost.ACPState{
						InitializeResult: initialize,
						SessionResult:    session,
						SessionID:        "provider-session",
						AOMCPURL:         oldURL,
					},
				}, nil
			}
			if cfg.Prepare != nil {
				if _, err := cfg.Prepare(ctx); err != nil {
					return nil, err
				}
			}
			return &persistenthost.Transport{Stdin: freshW, Stdout: freshR}, nil
		}
		opened, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
			SessionID: "ao-session", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
			ProviderConversationID: "provider-session", ProviderScopeID: "scope",
			MCPServers: newMCP,
			PrepareEnv: func(context.Context) (map[string]string, error) {
				prepareCalls++
				return map[string]string{"AO_BROWSER_CAPABILITY": "cap-fresh"}, nil
			},
		})
		if err != nil {
			t.Fatalf("Resume: %v", err)
		}
		defer func() { _ = opened.Close() }()
		if opened.(ports.ChatLiveReconnector).ReconnectedLive() {
			t.Fatal("rebuilt ACP conversation reported ReconnectedLive=true")
		}
		if connects != 2 || prepareCalls != 1 {
			t.Fatalf("connects=%d prepareCalls=%d, want 2 and 1", connects, prepareCalls)
		}
		staleAgent.mu.Lock()
		staleClose := staleAgent.closeCalls
		staleAgent.mu.Unlock()
		if staleClose != 0 {
			t.Fatalf("stale host hibernation sent %d session/close calls, want 0", staleClose)
		}
		freshAgent.mu.Lock()
		resumed := freshAgent.resumeParams
		resumes := freshAgent.resumeCalls
		freshAgent.mu.Unlock()
		if resumes != 1 || len(resumed.McpServers) != 1 || resumed.McpServers[0].Http == nil || resumed.McpServers[0].Http.Url != newURL {
			t.Fatalf("fresh resume params: calls=%d servers=%+v, want url %q", resumes, resumed.McpServers, newURL)
		}
	})

	t.Run("idle_with_background_work_defers_retirement", func(t *testing.T) {
		_, c2aW, a2cR := newPipeAgent(t)
		var canSleep atomic.Bool
		var checkCalls atomic.Int32
		driver := New(Config{
			Harness: domain.HarnessClaudeCode,
			Capabilities: ports.ChatCapabilities{
				ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true,
			},
			CanHibernate: func(context.Context, *acpsdk.ClientSideConnection, acpsdk.SessionId) (bool, error) {
				checkCalls.Add(1)
				return canSleep.Load(), nil
			},
			Launch: func(context.Context, LaunchConfig) (Launch, error) {
				t.Fatal("background work must keep stale ACP host live")
				return Launch{}, nil
			},
		}, slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
			return &persistenthost.Transport{
				Stdin: c2aW, Stdout: a2cR, Reconnected: true,
				ACPState: &persistenthost.ACPState{
					InitializeResult: initialize,
					SessionResult:    session,
					SessionID:        "provider-session",
					AOMCPURL:         oldURL,
				},
			}, nil
		}
		opened, err := driver.Reconnect(context.Background(), ports.ChatResumeConfig{
			SessionID: "ao-session", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
			ProviderConversationID: "provider-session", ProviderScopeID: "scope",
			MCPServers: newMCP,
		})
		if err != nil {
			t.Fatalf("Reconnect with active background work: %v", err)
		}
		defer func() { _ = opened.Close() }()
		if checkCalls.Load() != 1 {
			t.Fatalf("CanHibernate calls during Reconnect = %d, want 1", checkCalls.Load())
		}
		if !opened.(ports.ChatLiveReconnector).ReconnectedLive() {
			t.Fatal("ACP host with background work was not adopted live")
		}
		if !opened.(ports.ChatEndpointRefresher).NeedsEndpointRefresh() {
			t.Fatal("stale ACP host did not report NeedsEndpointRefresh=true")
		}
		if ready, err := opened.(ports.ChatProviderHibernator).CanHibernate(context.Background()); err != nil || ready {
			t.Fatalf("CanHibernate while background work remains = %v, %v; want false, nil", ready, err)
		}
		canSleep.Store(true)
		if ready, err := opened.(ports.ChatProviderHibernator).CanHibernate(context.Background()); err != nil || !ready {
			t.Fatalf("CanHibernate after background work finished = %v, %v; want true, nil", ready, err)
		}
	})

	t.Run("active_prompt_defers_retirement_to_controller", func(t *testing.T) {
		_, c2aW, a2cR := newPipeAgent(t)
		driver := New(Config{
			Harness: domain.HarnessClaudeCode,
			Capabilities: ports.ChatCapabilities{
				ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true,
			},
			Launch: func(context.Context, LaunchConfig) (Launch, error) {
				t.Fatal("active turn must not be interrupted to launch a replacement")
				return Launch{}, nil
			},
		}, slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
			return &persistenthost.Transport{
				Stdin: c2aW, Stdout: a2cR, Reconnected: true,
				ACPState: &persistenthost.ACPState{
					InitializeResult: initialize,
					SessionResult:    session,
					SessionID:        "provider-session",
					AOMCPURL:         oldURL,
					ActivePrompt:     true,
				},
			}, nil
		}
		opened, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
			SessionID: "ao-session", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
			ProviderConversationID: "provider-session", ProviderScopeID: "scope",
			MCPServers: newMCP,
		})
		if err != nil {
			t.Fatalf("Resume busy: %v", err)
		}
		defer func() { _ = opened.Close() }()
		if !opened.(ports.ChatLiveReconnector).ReconnectedLive() {
			t.Fatal("busy ACP host was not adopted live")
		}
		if !opened.(ports.ChatEndpointRefresher).NeedsEndpointRefresh() {
			t.Fatal("busy stale ACP host did not report NeedsEndpointRefresh=true")
		}
		conv := opened.(*conversation)
		terminated := make(chan struct{})
		prevTerminate := conv.proc.terminate
		conv.proc.terminate = func() error {
			select {
			case <-terminated:
			default:
				close(terminated)
			}
			return prevTerminate()
		}
		if err := conv.ActivateLiveReconnect(context.Background(), "turn-live"); err != nil {
			t.Fatalf("ActivateLiveReconnect: %v", err)
		}
		if ready, err := conv.CanHibernate(context.Background()); err != nil || ready {
			t.Fatalf("CanHibernate during active turn = %v, %v; want false, nil", ready, err)
		}
		conv.mu.Lock()
		conv.activeTurn = ""
		conv.terminalEventID = "acp-host:1"
		conv.mu.Unlock()
		if err := conv.AcknowledgeProviderEvent(context.Background(), "acp-host:1"); err != nil {
			t.Fatalf("AcknowledgeProviderEvent: %v", err)
		}
		select {
		case <-terminated:
			t.Fatal("ACP completion ACK retired host directly instead of coordinating through controller")
		case <-time.After(150 * time.Millisecond):
		}
		if !conv.NeedsEndpointRefresh() {
			t.Fatal("NeedsEndpointRefresh cleared before controller retirement")
		}
		if ready, err := conv.CanHibernate(context.Background()); err != nil || !ready {
			t.Fatalf("CanHibernate after turn finished = %v, %v; want true, nil", ready, err)
		}
	})
}

func TestReattachedLiveHostPreservesBrowserCapabilityOnRollbackReopen(t *testing.T) {
	caps := acpsdk.AgentCapabilities{
		McpCapabilities: acpsdk.McpCapabilities{Http: true},
		SessionCapabilities: acpsdk.SessionCapabilities{
			Resume: &acpsdk.SessionResumeCapabilities{},
			Close:  &acpsdk.SessionCloseCapabilities{},
		},
	}
	agent := &fakeAgent{capabilities: &caps}
	initialize, err := json.Marshal(acpsdk.InitializeResponse{
		ProtocolVersion:   acpsdk.ProtocolVersionNumber,
		AgentCapabilities: caps,
	})
	if err != nil {
		t.Fatal(err)
	}
	session, err := json.Marshal(acpsdk.NewSessionResponse{SessionId: "provider-session"})
	if err != nil {
		t.Fatal(err)
	}
	clientToAgentR, clientToAgentW := io.Pipe()
	agentToClientR, agentToClientW := io.Pipe()
	agent.conn = acpsdk.NewAgentSideConnection(agent, agentToClientW, clientToAgentR)
	agent.wire = agentToClientW
	t.Cleanup(func() {
		_ = clientToAgentW.Close()
		_ = clientToAgentR.Close()
		_ = agentToClientW.Close()
		_ = agentToClientR.Close()
	})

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
			Stdin: clientToAgentW, Stdout: agentToClientR, Reconnected: true,
			ACPState: &persistenthost.ACPState{
				InitializeResult:  initialize,
				SessionResult:     session,
				SessionID:         "provider-session",
				BrowserCapability: "cap-live",
			},
		}, nil
	}

	workspace := t.TempDir()
	opened, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "ao-session", DataDir: t.TempDir(), WorkspacePath: workspace,
		ProviderConversationID: "provider-session", ProviderScopeID: "scope",
		MCPServers: []ports.ChatMCPServerConfig{{
			Name: "ao", Type: "http", URL: "http://127.0.0.1:9/mcp/s/ao-session/ao",
			Headers: map[string]string{"Authorization": "Bearer hmac"},
		}},
		PrepareEnv: func(context.Context) (map[string]string, error) {
			t.Fatal("live reconnect must not rotate launch credentials")
			return nil, nil
		},
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	t.Cleanup(func() { _ = opened.Close() })
	_ = nextEvent(t, opened.Events())
	conv, ok := opened.(*conversation)
	if !ok {
		t.Fatalf("opened type = %T", opened)
	}
	if err := conv.ActivateLiveReconnect(context.Background(), ""); err != nil {
		t.Fatalf("ActivateLiveReconnect: %v", err)
	}

	rollbacker, ok := opened.(ports.ChatMessageRollbacker)
	if !ok {
		t.Fatalf("opened does not implement ChatMessageRollbacker: %T", opened)
	}
	if err := rollbacker.RollbackToMessage(context.Background(), ports.ChatRollbackTarget{ProviderTurnID: "turn-1"}); err != nil {
		t.Fatalf("RollbackToMessage: %v", err)
	}
	agent.mu.Lock()
	resumed := agent.resumeParams
	resumes := agent.resumeCalls
	agent.mu.Unlock()
	if resumes != 1 || len(resumed.McpServers) != 1 || resumed.McpServers[0].Http == nil {
		t.Fatalf("resumeCalls=%d mcpServers=%+v", resumes, resumed.McpServers)
	}
	foundCap, foundAuth := false, false
	for _, h := range resumed.McpServers[0].Http.Headers {
		if h.Name == "X-AO-Browser-Capability" && h.Value == "cap-live" {
			foundCap = true
		}
		if h.Name == "Authorization" && h.Value == "Bearer hmac" {
			foundAuth = true
		}
	}
	if !foundCap || !foundAuth {
		t.Fatalf("reopened ao MCP headers = %+v, want X-AO-Browser-Capability=cap-live and Authorization=Bearer hmac", resumed.McpServers[0].Http.Headers)
	}
}

// TestNormalizeMCPServersEmptyReturnsEmptySlice verifies that empty configs
// return a non-nil empty slice (not nil) so the SDK serializes it correctly.
func TestNormalizeMCPServersEmptyReturnsEmptySlice(t *testing.T) {
	servers, err := normalizeMCPServers(nil, acpsdk.McpCapabilities{})
	if err != nil {
		t.Fatalf("normalizeMCPServers(nil): %v", err)
	}
	if servers == nil {
		t.Fatal("servers = nil, want non-nil empty slice")
	}
	if len(servers) != 0 {
		t.Fatalf("servers = %d, want 0", len(servers))
	}
}

// TestACPDriverPreservesEarlyConfigOptionUpdates verifies that config option
// updates received via session/update during session/new are not overwritten
// when the NewSession response carries an empty config options catalog.
func TestACPDriverPreservesEarlyConfigOptionUpdates(t *testing.T) {
	earlyOption := selectConfigOption("model", "Model", "model", "glm-5.2", "glm-5.2", "kimi")
	agent := &fakeAgent{
		newConfig: nil, // session/new response has no config options
		newSessionUpdates: []acpsdk.SessionUpdate{
			{ConfigOptionUpdate: &acpsdk.SessionConfigOptionUpdate{ConfigOptions: []acpsdk.SessionConfigOption{earlyOption}}},
		},
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()

	configurer := conv.(ports.ChatConfigOptionController)
	options, err := configurer.ListConfigOptions(context.Background())
	if err != nil {
		t.Fatalf("ListConfigOptions: %v", err)
	}
	if len(options) != 1 {
		t.Fatalf("options = %d, want 1 (early update preserved)", len(options))
	}
	if options[0].ID != "model" {
		t.Fatalf("option id = %q, want %q", options[0].ID, "model")
	}
}

// Tests substitute provider stdio at the same private seam as real host
// connections. Catalog discovery shares only the ephemeral spawn dependency.
func (d *Driver) useTestProcess(spawn spawnFunc) {
	d.spawn = spawn
	d.openProcess = func(ctx context.Context, cfg LaunchConfig, prepare func(context.Context) (map[string]string, error)) (*process, error) {
		if prepare != nil {
			env, err := prepare(ctx)
			if err != nil {
				return nil, err
			}
			cfg.Env = env
		}
		launch, err := d.launch(ctx, cfg)
		if err != nil {
			return nil, err
		}
		return spawn(launch, cfg.WorkspacePath)
	}
}

// TestPR5208FreshStartAppliesSelectedEffort verifies that the selected effort
// level is applied through ACP before the first prompt.
func TestPR5208FreshStartAppliesSelectedEffort(t *testing.T) {
	effortOption := selectConfigOption("effort", "Effort", "effort", "default", "default", "low", "high")
	effortOptionLow := selectConfigOption("effort", "Effort", "effort", "low", "default", "low", "high")
	agent := &fakeAgent{
		newConfig: []acpsdk.SessionConfigOption{effortOption},
		setConfig: []acpsdk.SessionConfigOption{effortOptionLow},
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			if settings.Effort == "" {
				return nil
			}
			return []SessionOption{{ID: "effort", Value: settings.Effort}}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(),
		Effort:        "low",
	})
	if err != nil {
		t.Fatalf("Start with effort=low: %v", err)
	}
	defer conv.Close()

	agent.mu.Lock()
	setCalls := agent.setCalls
	effortValue := agent.options["effort"]
	agent.mu.Unlock()
	if setCalls == 0 || effortValue != "low" {
		t.Fatalf("provider setter calls = %d, effort = %q; want at least one call with low", setCalls, effortValue)
	}

	configurer := conv.(ports.ChatConfigOptionController)
	configOptions, err := configurer.ListConfigOptions(context.Background())
	if err != nil {
		t.Fatalf("ListConfigOptions: %v", err)
	}
	for _, option := range configOptions {
		if option.ID == "effort" {
			if option.Current.Select != "low" {
				t.Fatalf("live effort option = %q, want low", option.Current.Select)
			}
			return
		}
	}
	t.Fatal("effort option not found in live config")
}

func TestACPConversationImplementsCompactor(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()

	compactor, ok := conv.(ports.ChatCompactor)
	if !ok {
		t.Fatal("conversation does not implement ChatCompactor")
	}

	// Refuses when capability is not advertised
	if _, err := compactor.Compact(context.Background()); err == nil || !strings.Contains(err.Error(), "cannot compact history") {
		t.Fatalf("Compact without capability = %v, want cannot compact history", err)
	}

	// Refuses when another turn is already active
	c := conv.(*conversation)
	c.mu.Lock()
	c.capabilities[ports.ChatCapabilityCompaction] = true
	c.activeTurn = "active-turn"
	c.mu.Unlock()

	if _, err := compactor.Compact(context.Background()); err == nil {
		t.Fatal("Compact should fail when another turn is in flight")
	}
}

func TestACPCompactionExecutesPromptAndEmitsCompactedEvent(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityCompaction: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()

	_ = nextEvent(t, opened.Events()) // controller.ready

	// Report initial usage
	if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(opened.ProviderConversationID()),
		Update: acpsdk.SessionUpdate{
			UsageUpdate: &acpsdk.SessionUsageUpdate{Used: 25000, Size: 200000},
		},
	}); err != nil {
		t.Fatalf("SessionUpdate initial usage: %v", err)
	}
	_ = nextEvent(t, opened.Events()) // usage event

	compactionPromptReceived := make(chan string, 1)
	agent.mu.Lock()
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		promptText := ""
		for _, block := range params.Prompt {
			if block.Text != nil {
				promptText += block.Text.Text
			}
		}
		compactionPromptReceived <- promptText

		// Emit intermediate message chunk (should be suppressed by compaction turn)
		_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{
			SessionId: params.SessionId,
			Update: acpsdk.SessionUpdate{
				AgentMessageChunk: &acpsdk.SessionUpdateAgentMessageChunk{
					Content: acpsdk.TextBlock("Compacted conversation history."),
				},
			},
		})

		// Emit reduced token usage
		_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{
			SessionId: params.SessionId,
			Update: acpsdk.SessionUpdate{
				UsageUpdate: &acpsdk.SessionUsageUpdate{Used: 10000, Size: 200000},
			},
		})

		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	agent.mu.Unlock()

	compactor := opened.(ports.ChatCompactor)
	result, err := compactor.Compact(context.Background())
	if err != nil {
		t.Fatalf("Compact: %v", err)
	}
	if result.TokensBefore != 25000 {
		t.Errorf("TokensBefore = %d, want 25000", result.TokensBefore)
	}

	select {
	case prompt := <-compactionPromptReceived:
		if prompt != "/compact" {
			t.Errorf("prompt sent = %q, want /compact", prompt)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for /compact prompt")
	}

	// Drain events and verify compaction event
	var compactedEvent, runningEvent *ports.ChatEvent
	for {
		ev := nextEvent(t, opened.Events())
		if ev.Kind == ports.ChatEventMessageDelta {
			t.Fatalf("unexpected message delta emitted during compaction turn: %q", ev.Delta)
		}
		if ev.Kind == ports.ChatEventCompacted && ev.ActivityStatus == domain.ActivityStatusRunning {
			runningEvent = &ev
		} else if ev.Kind == ports.ChatEventCompacted {
			compactedEvent = &ev
		}
		if ev.Kind == ports.ChatEventTurnCompleted {
			break
		}
	}

	if compactedEvent == nil {
		t.Fatal("ChatEventCompacted was not emitted")
	}
	if runningEvent == nil || runningEvent.ProviderItemID == "" || runningEvent.ProviderItemID != compactedEvent.ProviderItemID {
		t.Fatalf("running row = %+v, want one under way before the settled row, on the same item", runningEvent)
	}
	if compactedEvent.ActivityStatus == domain.ActivityStatusRunning {
		t.Fatal("the last compaction row is still running")
	}
	if !strings.Contains(compactedEvent.Summary, "15.0k tokens") {
		t.Errorf("summary = %q, want 15.0k tokens named", compactedEvent.Summary)
	}

	var detail struct {
		TokensBefore    int64 `json:"tokensBefore"`
		TokensAfter     int64 `json:"tokensAfter"`
		TokensReclaimed int64 `json:"tokensReclaimed"`
		ContextWindow   int64 `json:"contextWindow"`
	}
	if err := json.Unmarshal(compactedEvent.Detail, &detail); err != nil {
		t.Fatalf("unmarshal detail: %v", err)
	}
	if detail.TokensBefore != 25000 || detail.TokensAfter != 10000 {
		t.Errorf("detail tokens = %d -> %d, want 25000 -> 10000", detail.TokensBefore, detail.TokensAfter)
	}
	if detail.TokensReclaimed != 15000 {
		t.Errorf("tokensReclaimed = %d, want 15000", detail.TokensReclaimed)
	}
	if detail.ContextWindow != 200000 {
		t.Errorf("contextWindow = %d, want 200000", detail.ContextWindow)
	}
}

func compactionFailureTestDriver(t *testing.T) (*fakeAgent, ports.ChatConversation) {
	t.Helper()
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:      domain.HarnessOpenCodeV2,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityCompaction: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = opened.Close() })
	_ = nextEvent(t, opened.Events()) // controller.ready
	return agent, opened
}

func compactionStatusPrompt(agent *fakeAgent, statuses ...map[string]any) func(context.Context, acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
	return func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		for _, status := range statuses {
			_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{
				SessionId: params.SessionId,
				Update: acpsdk.SessionUpdate{SessionInfoUpdate: &acpsdk.SessionSessionInfoUpdate{
					SessionUpdate: "session_info_update",
					Meta:          map[string]any{"opencode/compaction": status},
				}},
			})
		}
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
}

type compactionTurnResult struct {
	turn ports.ChatEvent
	// running is whether the compaction's row was reported under way first.
	running bool
	// compacted is whether the row settled as a finished compaction.
	compacted bool
	// failure is the reason a failed compaction's row carries.
	failure string
	// rows are the compaction rows reported, by provider item id.
	rows map[string]bool
	// timelineError is a separate error row, which a compaction only needs for
	// an account problem.
	timelineError error
	last          ports.ChatEvent
}

func awaitCompactionTurn(t *testing.T, opened ports.ChatConversation) compactionTurnResult {
	t.Helper()
	result := compactionTurnResult{rows: map[string]bool{}}
	for {
		ev := nextEvent(t, opened.Events())
		switch ev.Kind {
		case ports.ChatEventCompacted:
			result.rows[ev.ProviderItemID] = true
			result.last = ev
			switch ev.ActivityStatus {
			case domain.ActivityStatusRunning:
				result.running = true
			case domain.ActivityStatusFailed:
				result.failure = ev.Summary
			default:
				result.compacted = true
			}
		case ports.ChatEventError:
			result.timelineError = ev.Err
		case ports.ChatEventTurnCompleted:
			result.turn = ev
			return result
		}
	}
}

func TestACPCompactionReportedFailedFailsTheTurn(t *testing.T) {
	started := map[string]any{"status": "started", "reason": "manual"}
	for name, test := range map[string]struct {
		failed map[string]any
		// after are updates sent once the failure is reported.
		after []map[string]any
		want  string
	}{
		"provider message": {
			failed: map[string]any{"status": "failed", "error": map[string]any{
				"type": "compaction.failed", "message": "Compaction summary did not match the required template",
			}},
			want: "Compaction summary did not match the required template",
		},
		"no message": {failed: map[string]any{"status": "failed"}, want: "Compaction failed"},
		"unknown status after the failure": {
			failed: map[string]any{"status": "failed"},
			after:  []map[string]any{{"status": "aborted"}, {"reason": "manual"}},
			want:   "Compaction failed",
		},
	} {
		t.Run(name, func(t *testing.T) {
			agent, opened := compactionFailureTestDriver(t)
			agent.mu.Lock()
			agent.customPrompt = compactionStatusPrompt(agent, append([]map[string]any{started, test.failed}, test.after...)...)
			agent.mu.Unlock()

			if _, err := opened.(ports.ChatCompactor).Compact(context.Background()); err != nil {
				t.Fatalf("Compact: %v", err)
			}
			result := awaitCompactionTurn(t, opened)
			if result.compacted {
				t.Fatal("ChatEventCompacted emitted for a compaction the provider reported as failed")
			}
			if result.turn.TurnState != domain.TurnStateFailed {
				t.Fatalf("turn state = %v, want TurnStateFailed", result.turn.TurnState)
			}
			if result.turn.Err == nil || result.turn.Err.Error() != test.want {
				t.Fatalf("turn error = %v, want %q", result.turn.Err, test.want)
			}
			if !result.running || result.failure != test.want || len(result.rows) != 1 {
				t.Fatalf("compaction row = running %v, failure %q, %d rows; want one row that ran and failed with %q",
					result.running, result.failure, len(result.rows), test.want)
			}
			if result.timelineError != nil {
				t.Fatalf("timeline error = %v, want the failure on the compaction row only", result.timelineError)
			}
		})
	}
}

func TestACPCompactionFailureDoesNotCarryIntoTheNextCompaction(t *testing.T) {
	agent, opened := compactionFailureTestDriver(t)
	agent.mu.Lock()
	agent.customPrompt = compactionStatusPrompt(agent, map[string]any{"status": "failed"})
	agent.mu.Unlock()
	if _, err := opened.(ports.ChatCompactor).Compact(context.Background()); err != nil {
		t.Fatalf("first Compact: %v", err)
	}
	if result := awaitCompactionTurn(t, opened); result.turn.TurnState != domain.TurnStateFailed {
		t.Fatalf("first turn state = %v, want TurnStateFailed", result.turn.TurnState)
	}
	if ev := nextEvent(t, opened.Events()); ev.Kind != ports.ChatEventControllerState {
		t.Fatalf("event after failed turn = %v, want controller state", ev.Kind)
	}

	agent.mu.Lock()
	agent.customPrompt = compactionStatusPrompt(agent, map[string]any{"status": "started"}, map[string]any{"status": "completed"})
	agent.mu.Unlock()
	if _, err := opened.(ports.ChatCompactor).Compact(context.Background()); err != nil {
		t.Fatalf("second Compact: %v", err)
	}
	result := awaitCompactionTurn(t, opened)
	if result.turn.TurnState != domain.TurnStateCompleted || !result.compacted || result.failure != "" || result.timelineError != nil {
		t.Fatalf("second compaction = %+v, want completed and compacted with no error", result)
	}
}

func TestACPCompactionPromptErrorReachesTheTimeline(t *testing.T) {
	agent, opened := compactionFailureTestDriver(t)
	agent.mu.Lock()
	agent.customPrompt = func(context.Context, acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		return acpsdk.PromptResponse{}, errors.New("provider refused")
	}
	agent.mu.Unlock()
	if _, err := opened.(ports.ChatCompactor).Compact(context.Background()); err != nil {
		t.Fatalf("Compact: %v", err)
	}
	result := awaitCompactionTurn(t, opened)
	if result.turn.TurnState != domain.TurnStateFailed || !strings.Contains(result.failure, "provider refused") || result.timelineError != nil {
		t.Fatalf("compaction = %+v, want failed with the reason on its row", result)
	}
}

// A compaction still open when its turn ends normally never said how it went
// (an older Qwen whose closing line AO does not recognize): its row says so,
// rather than settling as a finished compaction.
func TestACPCompactionTheTurnLeftOpenSaysNoResult(t *testing.T) {
	agent, opened := compactionFailureTestDriver(t)
	agent.mu.Lock()
	agent.customPrompt = compactionStatusPrompt(agent, map[string]any{"status": "started"})
	agent.mu.Unlock()

	ref, err := opened.SendTurn(context.Background(), ports.ChatUserMessage{Text: "continue"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := opened.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}
	result := awaitCompactionTurn(t, opened)
	if result.turn.TurnState != domain.TurnStateCompleted || result.compacted {
		t.Fatalf("turn = %+v, want completed and not compacted", result)
	}
	if !result.running || len(result.rows) != 1 || result.failure != "No result reported" {
		t.Fatalf("compaction = running %v, %d rows, failure %q; want one row that ran and says no result came",
			result.running, len(result.rows), result.failure)
	}
}

func TestACPAutomaticCompactionFailureLeavesANormalTurnCompleted(t *testing.T) {
	agent, opened := compactionFailureTestDriver(t)
	agent.mu.Lock()
	agent.customPrompt = compactionStatusPrompt(agent, map[string]any{"status": "failed", "reason": "auto"})
	agent.mu.Unlock()

	ref, err := opened.SendTurn(context.Background(), ports.ChatUserMessage{Text: "continue"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := opened.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}
	result := awaitCompactionTurn(t, opened)
	if result.turn.TurnState != domain.TurnStateCompleted || result.compacted {
		t.Fatalf("turn = %+v, want completed and not compacted", result)
	}
	if result.failure != "Compaction failed" || len(result.rows) != 1 {
		t.Fatalf("compaction rows = %v, failure %q; want one failed row", result.rows, result.failure)
	}
}

// On AO's own /compact turn, the figures Claude gives at the compaction's
// boundary beat the token bracket.
func TestACPCompactionPrefersTheAgentsOwnFigures(t *testing.T) {
	agent, opened := compactionFailureTestDriver(t)
	agent.mu.Lock()
	agent.customPrompt = compactionStatusPrompt(agent,
		map[string]any{"status": "started"},
		map[string]any{"status": "completed"},
		map[string]any{"status": "completed", "tokensBefore": 110559.0, "tokensAfter": 56805.0},
	)
	agent.mu.Unlock()
	if _, err := opened.(ports.ChatCompactor).Compact(context.Background()); err != nil {
		t.Fatalf("Compact: %v", err)
	}
	result := awaitCompactionTurn(t, opened)
	if !result.compacted || len(result.rows) != 1 {
		t.Fatalf("compaction = %+v, want one settled row", result)
	}
	if !strings.Contains(string(result.last.Detail), `"tokensReclaimed":53754`) || !strings.Contains(string(result.last.Detail), `"tokensAfter":56805`) {
		t.Fatalf("detail = %s, want Claude's own figures", result.last.Detail)
	}
}

// A compaction that finished with no newer token report settles when the agent
// moves on, claiming no figures it does not have.
func TestACPFinishedCompactionSettlesWhenTheAgentWritesOn(t *testing.T) {
	agent, opened := compactionFailureTestDriver(t)
	session := acpsdk.SessionId(opened.ProviderConversationID())
	agent.mu.Lock()
	agent.customPrompt = func(ctx context.Context, _ acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: session, Update: acpsdk.SessionUpdate{
			UsageUpdate: &acpsdk.SessionUsageUpdate{Used: 180000, Size: 200000},
		}})
		for _, value := range []string{"started", "completed"} {
			_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: session, Update: acpsdk.SessionUpdate{
				SessionInfoUpdate: &acpsdk.SessionSessionInfoUpdate{
					SessionUpdate: "session_info_update",
					Meta:          map[string]any{"ao/compaction": map[string]any{"status": value, "trigger": "idle"}},
				},
			}})
		}
		_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: session, Update: acpsdk.SessionUpdate{
			AgentMessageChunk: &acpsdk.SessionUpdateAgentMessageChunk{Content: acpsdk.TextBlock("Picking up where I left off.")},
		}})
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	agent.mu.Unlock()
	ref, err := opened.SendTurn(context.Background(), ports.ChatUserMessage{Text: "continue"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := opened.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}
	var settledBeforeReply bool
	result := compactionTurnResult{rows: map[string]bool{}}
	for {
		ev := nextEvent(t, opened.Events())
		if ev.Kind == ports.ChatEventCompacted {
			result.rows[ev.ProviderItemID] = true
			result.last = ev
		}
		if ev.Kind == ports.ChatEventMessageDelta && !settledBeforeReply {
			settledBeforeReply = result.last.ActivityStatus != domain.ActivityStatusRunning && len(result.rows) == 1
		}
		if ev.Kind == ports.ChatEventTurnCompleted {
			break
		}
	}
	if !settledBeforeReply {
		t.Fatal("the compaction row was still running when the agent wrote on")
	}
	if strings.Contains(string(result.last.Detail), "tokensReclaimed") || strings.Contains(string(result.last.Detail), "tokensAfter") {
		t.Fatalf("detail = %s, want no figure the agent never reported", result.last.Detail)
	}
	if !strings.Contains(string(result.last.Detail), `"idle":true`) {
		t.Fatalf("detail = %s, want the idle mark the agent reported", result.last.Detail)
	}
}

// An agent that reports compaction as reply text (Qwen) gets the same row: the
// recognized chunks never reach the reply, and the agent's own figures win.
func TestACPCompactionMessageDrivesTheRowInsteadOfTheReply(t *testing.T) {
	setProviderCycleWaits(t, time.Millisecond, time.Minute)
	for _, hosted := range []bool{false, true} {
		agent := &fakeAgent{}
		driver := New(Config{
			Harness:      domain.HarnessQwen,
			Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
			Probe:        func(context.Context) error { return nil },
			Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
			CompactionMessage: func(text string, _ map[string]any) (CompactionReport, bool) {
				switch text {
				case "Compressing context...":
					return CompactionReport{Status: "started"}, true
				case "Context compressed (48231 -> 9874).":
					return CompactionReport{Status: "completed", TokensBefore: 48231, TokensAfter: 9874}, true
				}
				return CompactionReport{}, false
			},
		}, slog.New(slog.NewTextHandler(io.Discard, nil)))
		if hosted {
			driver.host = &HostOptions{}
		}
		spawn := fakeSpawn(agent)
		driver.useTestProcess(func(launch Launch, workdir string) (*process, error) {
			proc, err := spawn(launch, workdir)
			if proc != nil {
				proc.host = driver.host
			}
			return proc, err
		})
		opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		t.Cleanup(func() { _ = opened.Close() })
		_ = nextEvent(t, opened.Events()) // controller.ready

		agent.mu.Lock()
		agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
			for _, text := range []string{"Compressing context...", "Context compressed (48231 -> 9874).", "Done."} {
				_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: acpsdk.SessionUpdate{
					AgentMessageChunk: &acpsdk.SessionUpdateAgentMessageChunk{Content: acpsdk.TextBlock(text)},
				}})
			}
			return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
		}
		agent.mu.Unlock()
		ref, err := opened.SendTurn(context.Background(), ports.ChatUserMessage{Text: "/compress"})
		if err != nil {
			t.Fatalf("SendTurn: %v", err)
		}
		if err := opened.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
			t.Fatalf("StartDeferredTurn: %v", err)
		}

		reply := ""
		result := compactionTurnResult{rows: map[string]bool{}}
		for {
			ev := nextEvent(t, opened.Events())
			if ev.Kind == ports.ChatEventMessageDelta {
				reply += ev.Delta
			}
			if ev.Kind == ports.ChatEventCompacted {
				result.rows[ev.ProviderItemID] = true
				result.last = ev
				result.running = result.running || ev.ActivityStatus == domain.ActivityStatusRunning
			}
			if ev.Kind == ports.ChatEventTurnCompleted {
				break
			}
		}
		if reply != "Done." {
			t.Fatalf("reply = %q, want only the text that is not a compaction report", reply)
		}
		if !result.running || len(result.rows) != 1 || result.last.ActivityStatus == domain.ActivityStatusRunning {
			t.Fatalf("compaction = running %v, %d rows, last %q; want one row that ran and settled",
				result.running, len(result.rows), result.last.ActivityStatus)
		}
		if !strings.Contains(string(result.last.Detail), `"tokensReclaimed":38357`) {
			t.Fatalf("detail = %s, want Qwen's own figures", result.last.Detail)
		}

		for _, text := range []string{"Compressing context...", "Context compressed (48231 -> 9874)."} {
			if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{SessionId: acpsdk.SessionId(opened.ProviderConversationID()), Update: acpsdk.UpdateAgentMessageText(text)}); err != nil {
				t.Fatal(err)
			}
		}
		if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{SessionId: acpsdk.SessionId(opened.ProviderConversationID()), Update: usageUpdate()}); err != nil {
			t.Fatal(err)
		}
		outside := collectUntil(t, opened.Events(), isProviderState(domain.ThreadStatusIdle))
		var compacted bool
		outsideReply := ""
		for _, event := range outside {
			compacted = compacted || event.Kind == ports.ChatEventCompacted
			if event.Kind == ports.ChatEventMessageDelta {
				outsideReply += event.Delta
			}
		}
		if compacted != hosted || strings.Contains(outsideReply, "Compressing context...") == hosted {
			t.Fatalf("outside turn hosted=%v compacted=%v reply=%q", hosted, compacted, outsideReply)
		}

	}
}

func TestACPAgentNoticeIsKeptOutOfTheReply(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		AgentNotice: func(text string, meta map[string]any) bool {
			return strings.Contains(text, "Notice") || meta["notice"] == true
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = opened.Close() })
	_ = nextEvent(t, opened.Events()) // controller.ready

	agent.mu.Lock()
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		for _, chunk := range []acpsdk.SessionUpdateAgentMessageChunk{
			{Content: acpsdk.TextBlock("\n\n> **Notice:** connected\n\n")},
			{Content: acpsdk.TextBlock("\n\n> **MCP server \"vercel\" failed to start:**\n\n"), Meta: map[string]any{"notice": true}},
			{Content: acpsdk.TextBlock("Done.")},
		} {
			_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: acpsdk.SessionUpdate{
				AgentMessageChunk: &chunk,
			}})
		}
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	agent.mu.Unlock()
	ref, err := opened.SendTurn(context.Background(), ports.ChatUserMessage{Text: "hi"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if starter, ok := opened.(ports.ChatDeferredTurnStarter); ok {
		if err := starter.StartDeferredTurn(ref.ProviderTurnID); err != nil {
			t.Fatalf("StartDeferredTurn: %v", err)
		}
	}
	reply := ""
	for {
		ev := nextEvent(t, opened.Events())
		if ev.Kind == ports.ChatEventMessageDelta {
			reply += ev.Delta
		}
		if ev.Kind == ports.ChatEventTurnCompleted {
			break
		}
	}
	if reply != "Done." {
		t.Fatalf("reply = %q, want the notice left out", reply)
	}
}

// An agent that starts, then finds nothing to compact (Qwen's "noop"), records
// no compaction: a row it opened says so, and with none open its words stay in
// the reply.
func TestACPSkippedCompactionRecordsNoCompaction(t *testing.T) {
	for name, test := range map[string]struct {
		texts     []string
		wantRows  int
		wantReply string
	}{
		"after progress": {texts: []string{"Compressing context...", "Nothing to compress."}, wantRows: 1},
		"on its own":     {texts: []string{"Nothing to compress."}, wantReply: "Nothing to compress."},
	} {
		t.Run(name, func(t *testing.T) {
			agent := &fakeAgent{}
			driver := New(Config{
				Harness:      domain.HarnessQwen,
				Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
				Probe:        func(context.Context) error { return nil },
				Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
				CompactionMessage: func(text string, _ map[string]any) (CompactionReport, bool) {
					switch text {
					case "Compressing context...":
						return CompactionReport{Status: "started"}, true
					case "Nothing to compress.":
						return CompactionReport{Status: "skipped"}, true
					}
					return CompactionReport{}, false
				},
			}, slog.New(slog.NewTextHandler(io.Discard, nil)))
			driver.useTestProcess(fakeSpawn(agent))
			opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatalf("Start: %v", err)
			}
			t.Cleanup(func() { _ = opened.Close() })
			_ = nextEvent(t, opened.Events()) // controller.ready
			agent.mu.Lock()
			agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
				for _, text := range test.texts {
					_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: acpsdk.SessionUpdate{
						AgentMessageChunk: &acpsdk.SessionUpdateAgentMessageChunk{Content: acpsdk.TextBlock(text)},
					}})
				}
				return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
			}
			agent.mu.Unlock()
			ref, err := opened.SendTurn(context.Background(), ports.ChatUserMessage{Text: "/compress"})
			if err != nil {
				t.Fatalf("SendTurn: %v", err)
			}
			if err := opened.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
				t.Fatalf("StartDeferredTurn: %v", err)
			}
			reply := ""
			rows := map[string]domain.ActivityStatus{}
			var last ports.ChatEvent
			for {
				ev := nextEvent(t, opened.Events())
				if ev.Kind == ports.ChatEventMessageDelta {
					reply += ev.Delta
				}
				if ev.Kind == ports.ChatEventCompacted {
					rows[ev.ProviderItemID] = ev.ActivityStatus
					last = ev
				}
				if ev.Kind == ports.ChatEventTurnCompleted {
					break
				}
			}
			if reply != test.wantReply {
				t.Fatalf("reply = %q, want %q", reply, test.wantReply)
			}
			if len(rows) != test.wantRows {
				t.Fatalf("compaction rows = %v, want %d", rows, test.wantRows)
			}
			if test.wantRows > 0 && (last.ActivityStatus != domain.ActivityStatusFailed || last.Summary != "Nothing to compact") {
				t.Fatalf("row settled as %q %q, want failed with \"Nothing to compact\"", last.ActivityStatus, last.Summary)
			}
		})
	}
}

// On AO's own compaction turn, an agent that finds nothing to compact leaves the
// history as it was: the turn's row says so, and claims no compaction.
func TestACPCompactionTurnWithNothingToCompactSaysSo(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:      domain.HarnessQwen,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityCompaction: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		CompactionMessage: func(text string, _ map[string]any) (CompactionReport, bool) {
			switch text {
			case "Compressing context...":
				return CompactionReport{Status: "started"}, true
			case "Nothing to compress.":
				return CompactionReport{Status: "skipped"}, true
			}
			return CompactionReport{}, false
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = opened.Close() })
	_ = nextEvent(t, opened.Events()) // controller.ready
	agent.mu.Lock()
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		for _, text := range []string{"Compressing context...", "Nothing to compress."} {
			_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: acpsdk.SessionUpdate{
				AgentMessageChunk: &acpsdk.SessionUpdateAgentMessageChunk{Content: acpsdk.TextBlock(text)},
			}})
		}
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	agent.mu.Unlock()
	if _, err := opened.(ports.ChatCompactor).Compact(context.Background()); err != nil {
		t.Fatalf("Compact: %v", err)
	}
	result := awaitCompactionTurn(t, opened)
	if result.turn.TurnState != domain.TurnStateCompleted {
		t.Fatalf("turn state = %v, want completed", result.turn.TurnState)
	}
	if result.compacted || len(result.rows) != 1 || result.failure != "Nothing to compact" {
		t.Fatalf("compaction = compacted %v, %d rows, failure %q; want one row saying there was nothing to compact",
			result.compacted, len(result.rows), result.failure)
	}
}

// An agent that reports only that a compaction finished, with no start and no
// figures, gets a row that waits for a newer context figure, so it never shows
// the one from before the compaction as what is left.
func TestACPCompactionOutcomeOnlyWaitsForANewerFigure(t *testing.T) {
	for name, test := range map[string]struct {
		// usageAfter is the context figure the agent reports once it finished.
		usageAfter int
		wantAfter  int64
	}{
		"newer figure":    {usageAfter: 24000, wantAfter: 24000},
		"agent writes on": {},
	} {
		t.Run(name, func(t *testing.T) {
			agent, opened := compactionFailureTestDriver(t)
			session := acpsdk.SessionId(opened.ProviderConversationID())
			agent.mu.Lock()
			agent.customPrompt = func(ctx context.Context, _ acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
				_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: session, Update: acpsdk.SessionUpdate{
					UsageUpdate: &acpsdk.SessionUsageUpdate{Used: 180000, Size: 200000},
				}})
				_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: session, Update: acpsdk.SessionUpdate{
					SessionInfoUpdate: &acpsdk.SessionSessionInfoUpdate{
						SessionUpdate: "session_info_update",
						Meta:          map[string]any{"opencode/compaction": map[string]any{"status": "completed"}},
					},
				}})
				if test.usageAfter > 0 {
					_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: session, Update: acpsdk.SessionUpdate{
						UsageUpdate: &acpsdk.SessionUsageUpdate{Used: test.usageAfter, Size: 200000},
					}})
				}
				_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: session, Update: acpsdk.SessionUpdate{
					AgentMessageChunk: &acpsdk.SessionUpdateAgentMessageChunk{Content: acpsdk.TextBlock("Picking up where I left off.")},
				}})
				return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
			}
			agent.mu.Unlock()
			ref, err := opened.SendTurn(context.Background(), ports.ChatUserMessage{Text: "continue"})
			if err != nil {
				t.Fatalf("SendTurn: %v", err)
			}
			if err := opened.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
				t.Fatalf("StartDeferredTurn: %v", err)
			}
			result := awaitCompactionTurn(t, opened)
			if !result.compacted || len(result.rows) != 1 {
				t.Fatalf("compaction = compacted %v, %d rows; want one settled row", result.compacted, len(result.rows))
			}
			var detail struct {
				TokensAfter int64 `json:"tokensAfter"`
			}
			if err := json.Unmarshal(result.last.Detail, &detail); err != nil {
				t.Fatalf("unmarshal detail: %v", err)
			}
			if detail.TokensAfter != test.wantAfter {
				t.Fatalf("tokensAfter = %d, want %d (detail %s)", detail.TokensAfter, test.wantAfter, result.last.Detail)
			}
		})
	}
}

// An attachment that reconnects to a running turn gets that turn's updates
// replayed, but not a context figure from an earlier turn. Each update must
// still emit the same events as it did the first time, since the store knows a
// replayed event by its update and its place among that update's events.
func TestACPReplayedCompactionUpdatesEmitTheSameEvents(t *testing.T) {
	type step struct {
		usage  int64
		report CompactionReport
	}
	steps := []step{
		{report: CompactionReport{Status: "started"}},
		{usage: 24000},
		{report: CompactionReport{Status: "completed"}},
		{report: CompactionReport{Status: "started"}},
		{report: CompactionReport{Status: "failed", Reason: "Conversation too long"}},
	}
	replay := func(c *conversation) [][]string {
		var updates [][]string
		for _, step := range steps {
			var events []string
			emit := func(event ports.ChatEvent) {
				events = append(events, event.ProviderItemID+" "+string(event.ActivityStatus))
			}
			if step.usage > 0 {
				// As the client handles a token report.
				c.trackContext("running", step.usage, 200000)
				c.settleFinishedCompaction(emit)
			} else {
				c.reportCompaction("running", step.report, emit)
			}
			updates = append(updates, events)
		}
		return updates
	}
	first := &conversation{}
	first.trackContext("earlier", 180000, 200000)
	live := replay(first)
	replayed := replay(&conversation{})
	if !reflect.DeepEqual(replayed, live) {
		t.Fatalf("replayed updates emit %q, want %q as they did live", replayed, live)
	}
	if last := live[len(live)-1]; len(last) != 1 || last[0] != "compaction:running:2 failed" {
		t.Fatalf("failure settled %q, want the second compaction's row", last)
	}
}

// A compaction that starts while a finished one still waits for its figure is a
// second compaction: the first settles, and the second runs on its own row.
func TestACPNextCompactionStartSettlesTheFinishedOne(t *testing.T) {
	for name, first := range map[string][]string{
		"outcome only":     {"completed"},
		"started finished": {"started", "completed"},
	} {
		t.Run(name, func(t *testing.T) {
			agent, opened := compactionFailureTestDriver(t)
			session := acpsdk.SessionId(opened.ProviderConversationID())
			status := func(ctx context.Context, value map[string]any) {
				_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: session, Update: acpsdk.SessionUpdate{
					SessionInfoUpdate: &acpsdk.SessionSessionInfoUpdate{
						SessionUpdate: "session_info_update",
						Meta:          map[string]any{"opencode/compaction": value},
					},
				}})
			}
			agent.mu.Lock()
			agent.customPrompt = func(ctx context.Context, _ acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
				for _, value := range first {
					status(ctx, map[string]any{"status": value})
				}
				status(ctx, map[string]any{"status": "started"})
				status(ctx, map[string]any{"status": "completed", "tokensBefore": 120000.0, "tokensAfter": 30000.0})
				return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
			}
			agent.mu.Unlock()
			ref, err := opened.SendTurn(context.Background(), ports.ChatUserMessage{Text: "continue"})
			if err != nil {
				t.Fatalf("SendTurn: %v", err)
			}
			if err := opened.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
				t.Fatalf("StartDeferredTurn: %v", err)
			}
			var order []string
			ran := map[string]bool{}
			settled := map[string]ports.ChatEvent{}
			for {
				ev := nextEvent(t, opened.Events())
				if ev.Kind == ports.ChatEventCompacted {
					if _, seen := settled[ev.ProviderItemID]; !seen && !ran[ev.ProviderItemID] {
						order = append(order, ev.ProviderItemID)
					}
					if ev.ActivityStatus == domain.ActivityStatusRunning {
						ran[ev.ProviderItemID] = true
					} else {
						settled[ev.ProviderItemID] = ev
					}
				}
				if ev.Kind == ports.ChatEventTurnCompleted {
					break
				}
			}
			if len(order) != 2 || len(settled) != 2 {
				t.Fatalf("compaction rows = %v, settled %d; want two rows, both settled", order, len(settled))
			}
			firstRow, second := settled[order[0]], settled[order[1]]
			if strings.Contains(string(firstRow.Detail), "tokensAfter") {
				t.Fatalf("first row detail = %s, want no figure it never got", firstRow.Detail)
			}
			if !ran[order[1]] || !strings.Contains(string(second.Detail), `"tokensReclaimed":90000`) {
				t.Fatalf("second row = ran %v, detail %s; want it to run, then settle on its own figures", ran[order[1]], second.Detail)
			}
		})
	}
}

// Compactions are numbered per turn. An attachment that reconnects to a running
// turn gets that turn's updates replayed, so it names the turn's compactions as
// the attachment before it did, however many earlier turns had: a replayed one
// reaches its stored row, and a new one gets a row of its own.
func TestACPProviderCompactionIDsAreCountedPerTurn(t *testing.T) {
	var ids []string
	record := func(event ports.ChatEvent) { ids = append(ids, event.ProviderItemID) }
	earlier := &conversation{}
	earlier.reportCompaction("before", CompactionReport{Status: "failed"}, record)
	earlier.reportCompaction("running", CompactionReport{Status: "started"}, record)
	// The next attachment gets only the running turn's updates, then more.
	next := &conversation{}
	next.reportCompaction("running", CompactionReport{Status: "started"}, record)
	next.reportCompaction("running", CompactionReport{Status: "failed"}, record)
	next.reportCompaction("running", CompactionReport{Status: "started"}, record)
	want := []string{
		"compaction:before:1",
		"compaction:running:1",
		"compaction:running:1", "compaction:running:1",
		"compaction:running:2",
	}
	if !reflect.DeepEqual(ids, want) {
		t.Fatalf("compaction rows = %v, want %v", ids, want)
	}
}

// Claude (through AO's patched adapter) and OpenCode report a compaction they
// start on their own as status. It gets one row that runs, then settles with
// what the token reports either side of it show.
func TestACPProviderCompactionRunsThenSettlesOneRow(t *testing.T) {
	for name, test := range map[string]struct {
		key string
		// usageLast sends the smaller context after "completed": the row
		// waits for it instead of settling with nothing freed.
		usageLast bool
		// figures sends Claude's boundary report (a second "completed" with
		// its own figures) between the bare "completed" and the usage.
		figures bool
		// figuresLast sends that report after the usage instead.
		figuresLast bool
	}{
		"opencode":                {key: "opencode/compaction"},
		"usage before completion": {key: "ao/compaction"},
		"usage after completion":  {key: "opencode/compaction", usageLast: true},
		"claude":                  {key: "ao/compaction", usageLast: true, figures: true},
		// A usage report that lands between the bare "completed" and the
		// boundary's figures settles the row; the figures still reach it.
		"figures after usage": {key: "ao/compaction", usageLast: true, figuresLast: true},
	} {
		key := test.key
		t.Run(name, func(t *testing.T) {
			agent, opened := compactionFailureTestDriver(t)
			session := acpsdk.SessionId(opened.ProviderConversationID())
			usage := func(ctx context.Context, used int) {
				_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: session, Update: acpsdk.SessionUpdate{
					UsageUpdate: &acpsdk.SessionUsageUpdate{Used: used, Size: 200000},
				}})
			}
			statusWith := func(ctx context.Context, value map[string]any) {
				_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: session, Update: acpsdk.SessionUpdate{
					SessionInfoUpdate: &acpsdk.SessionSessionInfoUpdate{
						SessionUpdate: "session_info_update",
						Meta:          map[string]any{key: value},
					},
				}})
			}
			status := func(ctx context.Context, value string) { statusWith(ctx, map[string]any{"status": value}) }
			agent.mu.Lock()
			agent.customPrompt = func(ctx context.Context, _ acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
				usage(ctx, 180000)
				status(ctx, "started")
				// Claude repeats the status while it works.
				status(ctx, "started")
				if test.usageLast {
					status(ctx, "completed")
					if test.figures {
						statusWith(ctx, map[string]any{"status": "completed", "tokensBefore": 180000.0, "tokensAfter": 24000.0})
						// The usage after it repeats what the figures said.
						usage(ctx, 24000)
					} else {
						usage(ctx, 24000)
						if test.figuresLast {
							statusWith(ctx, map[string]any{"status": "completed", "tokensBefore": 180000.0, "tokensAfter": 24000.0})
						}
					}
				} else {
					usage(ctx, 24000)
					status(ctx, "completed")
				}
				return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
			}
			agent.mu.Unlock()

			ref, err := opened.SendTurn(context.Background(), ports.ChatUserMessage{Text: "continue"})
			if err != nil {
				t.Fatalf("SendTurn: %v", err)
			}
			if err := opened.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
				t.Fatalf("StartDeferredTurn: %v", err)
			}
			result := awaitCompactionTurn(t, opened)
			if result.turn.TurnState != domain.TurnStateCompleted {
				t.Fatalf("turn state = %v, want completed", result.turn.TurnState)
			}
			if !result.running || !result.compacted || len(result.rows) != 1 {
				t.Fatalf("compaction = running %v, compacted %v, %d rows; want one row that ran and settled",
					result.running, result.compacted, len(result.rows))
			}
			var detail struct {
				TokensBefore    int64 `json:"tokensBefore"`
				TokensAfter     int64 `json:"tokensAfter"`
				TokensReclaimed int64 `json:"tokensReclaimed"`
				ContextWindow   int64 `json:"contextWindow"`
			}
			if err := json.Unmarshal(result.last.Detail, &detail); err != nil {
				t.Fatalf("unmarshal detail: %v", err)
			}
			if detail.TokensBefore != 180000 || detail.TokensAfter != 24000 || detail.TokensReclaimed != 156000 || detail.ContextWindow != 200000 {
				t.Fatalf("detail = %+v, want 180000 -> 24000 of 200000", detail)
			}
		})
	}
}

func TestACPDriverExposesCompactionWhenCommandAdvertised(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()

	if opened.Capabilities().Has(ports.ChatCapabilityCompaction) {
		t.Fatal("compaction capability should not be present before command update")
	}

	// Push available commands update containing compact
	if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(opened.ProviderConversationID()),
		Update: acpsdk.SessionUpdate{
			AvailableCommandsUpdate: &acpsdk.SessionAvailableCommandsUpdate{
				AvailableCommands: []acpsdk.AvailableCommand{
					{Name: "compact", Description: "Compact history"},
				},
			},
		},
	}); err != nil {
		t.Fatalf("SessionUpdate available commands: %v", err)
	}

	// Await skills known
	lister := opened.(ports.ChatSkillLister)
	awaitSkillCount(t, lister, 1)

	if !opened.Capabilities().Has(ports.ChatCapabilityCompaction) {
		t.Fatal("compaction capability was not enabled after compact command was advertised")
	}

	// Push later commands update omitting compact: capability must be cleared
	if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(opened.ProviderConversationID()),
		Update: acpsdk.SessionUpdate{
			AvailableCommandsUpdate: &acpsdk.SessionAvailableCommandsUpdate{
				AvailableCommands: []acpsdk.AvailableCommand{
					{Name: "help", Description: "Help"},
				},
			},
		},
	}); err != nil {
		t.Fatalf("SessionUpdate available commands without compact: %v", err)
	}

	for start := time.Now(); opened.Capabilities().Has(ports.ChatCapabilityCompaction); {
		if time.Since(start) > 2*time.Second {
			t.Fatal("compaction capability was not cleared after compact command was removed")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestACPEarlyCommandDuringSessionNewPreservedInStart(t *testing.T) {
	agent := &fakeAgent{
		newSessionUpdates: []acpsdk.SessionUpdate{
			{
				AvailableCommandsUpdate: &acpsdk.SessionAvailableCommandsUpdate{
					AvailableCommands: []acpsdk.AvailableCommand{
						{Name: "compact", Description: "Compact history"},
					},
				},
			},
		},
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()

	if !opened.Capabilities().Has(ports.ChatCapabilityCompaction) {
		t.Fatal("compaction capability received during session/new was lost in start()")
	}
}

func TestACPCompactionEmitsBusyBeforeCompactReturns(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityCompaction: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()

	_ = nextEvent(t, opened.Events()) // controller.ready

	agent.mu.Lock()
	blockPrompt := make(chan struct{})
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		<-blockPrompt
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	agent.mu.Unlock()

	compactor := opened.(ports.ChatCompactor)
	_, err = compactor.Compact(context.Background())
	if err != nil {
		t.Fatalf("Compact: %v", err)
	}

	// Immediately after Compact returns, turn-started and controller-busy must already be queued
	ev1 := nextEvent(t, opened.Events())
	if ev1.Kind != ports.ChatEventTurnStarted {
		t.Fatalf("first event = %v, want ChatEventTurnStarted", ev1.Kind)
	}
	ev2 := nextEvent(t, opened.Events())
	if ev2.Kind != ports.ChatEventControllerState || ev2.ControllerState != ports.ChatControllerBusy {
		t.Fatalf("second event = %v (%v), want ChatEventControllerState (busy)", ev2.Kind, ev2.ControllerState)
	}

	close(blockPrompt)
}

func TestACPCompactionCancelledDoesNotSettle(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityCompaction: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()

	_ = nextEvent(t, opened.Events()) // controller.ready

	agent.mu.Lock()
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonCancelled}, nil
	}
	agent.mu.Unlock()

	compactor := opened.(ports.ChatCompactor)
	if _, err := compactor.Compact(context.Background()); err != nil {
		t.Fatalf("Compact: %v", err)
	}

	for {
		ev := nextEvent(t, opened.Events())
		if ev.Kind == ports.ChatEventCompacted && ev.ActivityStatus != domain.ActivityStatusRunning {
			// The running row settles with the interrupted turn.
			t.Fatalf("compaction settled as %q on a cancelled prompt", ev.ActivityStatus)
		}
		if ev.Kind == ports.ChatEventTurnCompleted {
			if ev.TurnState != domain.TurnStateInterrupted {
				t.Fatalf("turn state = %v, want TurnStateInterrupted", ev.TurnState)
			}
			break
		}
	}

	c := opened.(*conversation)
	c.mu.Lock()
	compactingID := c.compactingTurnID
	c.mu.Unlock()
	if compactingID != "" {
		t.Fatalf("compactingTurnID = %q, want cleared after cancel", compactingID)
	}
}

func TestACPCompactionRestoredOnLiveReconnect(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityCompaction: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()

	c := opened.(*conversation)
	c.proc.reconnected = true
	gate := newGatedReader(strings.NewReader(""), false)
	c.proc.gate = gate
	c.liveState = &persistenthost.ACPState{
		ActivePrompt:     true,
		ActiveCompaction: true,
	}

	if err := c.ActivateLiveReconnect(context.Background(), "durable-compaction-turn"); err != nil {
		t.Fatalf("ActivateLiveReconnect: %v", err)
	}

	c.mu.Lock()
	active := c.activeTurn
	compacting := c.compactingTurnID
	c.mu.Unlock()

	if active != "durable-compaction-turn" {
		t.Errorf("activeTurn = %q, want durable-compaction-turn", active)
	}
	if compacting != "durable-compaction-turn" {
		t.Errorf("compactingTurnID = %q, want durable-compaction-turn", compacting)
	}
}

func TestReconnectMissingHostNeverLaunchesProvider(t *testing.T) {
	driver := New(Config{Harness: domain.HarnessClaudeCode, Launch: func(context.Context, LaunchConfig) (Launch, error) {
		t.Fatal("health check tried to launch ACP provider")
		return Launch{}, nil
	}}, nil)
	_, err := driver.Reconnect(context.Background(), ports.ChatResumeConfig{
		SessionID: "stopped", ProviderConversationID: "native", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
		PrepareEnv: func(context.Context) (map[string]string, error) {
			t.Fatal("health check rotated launch credentials")
			return nil, nil
		},
	})
	if !errors.Is(err, ports.ErrChatHostNotRunning) {
		t.Fatalf("error=%v", err)
	}
}

// A provider that never persisted the stored session reports it missing on
// reload. Only a caller that proved the conversation never started may then
// start fresh; every other reload failure keeps its existing error.
func TestACPDriverResumeStartsFreshOnlyForMissingSessionWhenAllowed(t *testing.T) {
	notFound := &acpsdk.RequestError{Code: -32002, Message: "Resource not found: provider-session-1"}
	tests := []struct {
		name           string
		loadErr        error
		freshIfMissing bool
		wantFresh      bool
	}{
		{name: "missing and allowed", loadErr: notFound, freshIfMissing: true, wantFresh: true},
		{name: "missing without proof", loadErr: notFound},
		{name: "provider failure with proof", loadErr: errors.New("transcript replay failed"), freshIfMissing: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			agent := &fakeAgent{
				capabilities: &acpsdk.AgentCapabilities{LoadSession: true},
				failLoadFrom: 1,
				failLoadErr:  tt.loadErr,
			}
			driver := New(Config{
				Harness:      domain.HarnessClaudeCode,
				Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
				Probe:        func(context.Context) error { return nil },
				Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
			}, slog.New(slog.NewTextHandler(io.Discard, nil)))
			driver.useTestProcess(fakeSpawn(agent))

			conv, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
				ProviderConversationID: "provider-session-1",
				WorkspacePath:          t.TempDir(),
				FreshIfMissing:         tt.freshIfMissing,
			})
			if !tt.wantFresh {
				if !errors.Is(err, ports.ErrChatResumeFailed) {
					t.Fatalf("Resume error = %v, want ErrChatResumeFailed", err)
				}
				agent.mu.Lock()
				newCwd := agent.newParams.Cwd
				agent.mu.Unlock()
				if newCwd != "" {
					t.Fatal("a reload failure without proof started a fresh provider session")
				}
				return
			}
			if err != nil {
				t.Fatalf("Resume: %v", err)
			}
			defer func() { _ = conv.Close() }()
			if got := conv.ProviderConversationID(); got != "claude-session-1" {
				t.Fatalf("provider conversation = %q, want the fresh session", got)
			}
		})
	}
}

// Launch-scoped options are set once the session exists, before the launch's
// turn settings, and again after session/load.
func TestACPDriverAppliesLaunchSessionOptionsOnStartAndResume(t *testing.T) {
	catalog := []acpsdk.SessionConfigOption{
		selectConfigOption("agent", "Agent", "", "", "", "ao-sess1"),
	}
	agent := &fakeAgent{newConfig: catalog, setConfig: catalog}
	driver := New(Config{
		Harness:      domain.HarnessCopilot,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		LaunchSessionOptions: func(cfg LaunchConfig) []SessionOption {
			return []SessionOption{{ID: "agent", Value: "ao-" + string(cfg.SessionID)}}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		SessionID: domain.SessionID("sess1"), WorkspacePath: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	conv.Close()
	agent.mu.Lock()
	got, calls := agent.options["agent"], agent.setCalls
	agent.options = nil
	agent.mu.Unlock()
	if got != "ao-sess1" || calls != 1 {
		t.Fatalf("after Start: agent option = %q in %d set calls, want ao-sess1 in 1", got, calls)
	}

	resumed, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: domain.SessionID("sess1"), WorkspacePath: t.TempDir(),
		ProviderConversationID: "claude-session-1",
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer resumed.Close()
	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.options["agent"] != "ao-sess1" {
		t.Errorf("after Resume: agent option = %q, want ao-sess1", agent.options["agent"])
	}
}

func TestACPDriverFailsStartWhenRequiredLaunchOptionIsRejected(t *testing.T) {
	catalog := []acpsdk.SessionConfigOption{selectConfigOption("required_option", "Required option", "", "accepted", "accepted", "rejected")}
	agent := &fakeAgent{
		newConfig: catalog,
		configErr: acpsdk.NewInvalidParams(map[string]any{"error": "required option is unsupported"}),
	}
	driver := New(Config{
		Harness:      domain.HarnessFake,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		LaunchSessionOptions: func(LaunchConfig) []SessionOption {
			return []SessionOption{{ID: "required_option", Value: "rejected"}}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	_, err := driver.Start(context.Background(), ports.ChatStartConfig{
		SessionID: domain.SessionID("sess1"), WorkspacePath: t.TempDir(),
	})
	if err == nil || !strings.Contains(err.Error(), `required option is unsupported`) {
		t.Fatalf("Start error = %v, want required launch option rejection", err)
	}
}

// A setter may accept a launch option without returning the catalog. Keep the
// remaining advertised choices available for subsequent launch settings.
func TestACPDriverPreservesCatalogAcrossLaunchOptionsWithoutReturnedCatalog(t *testing.T) {
	catalog := []acpsdk.SessionConfigOption{
		selectConfigOption("agent", "Agent", "", "default", "default", "copilot"),
		selectConfigOption("allow_all", "Allow all", "", "off", "on", "off"),
	}
	agent := &fakeAgent{newConfig: catalog}
	driver := New(Config{
		Harness:      domain.HarnessCopilot,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		LaunchSessionOptions: func(LaunchConfig) []SessionOption {
			return []SessionOption{{ID: "agent", Value: "copilot"}}
		},
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			if settings.Approval == ports.PermissionModeBypassPermissions {
				return []SessionOption{{ID: "allow_all", Value: "on"}}
			}
			return nil
		},
		RequireAdvertisedOptions: true,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		SessionID: domain.SessionID("sess1"), WorkspacePath: t.TempDir(),
		Permissions: ports.PermissionModeBypassPermissions,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()

	agent.mu.Lock()
	defer agent.mu.Unlock()
	if got := agent.options["agent"]; got != "copilot" {
		t.Errorf("agent option = %q, want copilot", got)
	}
	if got := agent.options["allow_all"]; got != "on" {
		t.Errorf("allow_all option = %q, want on", got)
	}
	if agent.setCalls != 2 {
		t.Errorf("set config calls = %d, want 2", agent.setCalls)
	}
}

// A setter may accept a change without returning the rebuilt catalog.
// SetConfigOption returns nil so callers requiring an authoritative confirmation
// can fail closed, while the in-memory catalog preserves the accepted option.
func TestACPDriverSetConfigOptionReturnsNilWhenAgentOmitsCatalog(t *testing.T) {
	catalog := []acpsdk.SessionConfigOption{
		selectConfigOption("model", "Model", "", "sonnet", "sonnet", "opus"),
	}
	agent := &fakeAgent{newConfig: catalog}
	driver := New(Config{
		Harness:      domain.HarnessCopilot,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		SessionID: domain.SessionID("sess1"), WorkspacePath: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()

	controller, ok := conv.(ports.ChatConfigOptionController)
	if !ok {
		t.Fatal("conversation does not implement ChatConfigOptionController")
	}

	// fakeAgent has setConfig == nil by default, so SetSessionConfigOption returns empty ConfigOptions.
	updated, err := controller.SetConfigOption(context.Background(), "model", ports.ChatConfigOptionValue{Select: "opus"})
	if err != nil {
		t.Fatalf("SetConfigOption: %v", err)
	}
	if updated != nil {
		t.Fatalf("SetConfigOption returned %v, want nil when provider omits catalog", updated)
	}

	options, err := controller.ListConfigOptions(context.Background())
	if err != nil {
		t.Fatalf("ListConfigOptions: %v", err)
	}
	if len(options) != 1 || options[0].Current.Select != "opus" {
		t.Fatalf("preserved options = %v, want model=opus", options)
	}
}

// RequireAdvertisedOptions makes an option the session never offered fail
// instead of reaching an agent that would acknowledge and drop it.
func TestACPDriverRequireAdvertisedOptionsRejectsUnadvertised(t *testing.T) {
	catalog := []acpsdk.SessionConfigOption{
		selectConfigOption("allow_all", "Allow all", "", "off", "on", "off"),
	}
	newDriver := func(agent *fakeAgent) *Driver {
		driver := New(Config{
			Harness:      domain.HarnessCopilot,
			Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
			Probe:        func(context.Context) error { return nil },
			Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
			SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
				var out []SessionOption
				if settings.Model != "" {
					out = append(out, SessionOption{ID: "model", Value: settings.Model})
				}
				if settings.Approval != "" {
					out = append(out, SessionOption{ID: "allow_all", Value: "on"})
				}
				return out
			},
			RequireAdvertisedOptions: true,
		}, slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.useTestProcess(fakeSpawn(agent))
		return driver
	}

	agent := &fakeAgent{newConfig: catalog, setConfig: catalog}
	_, err := newDriver(agent).Start(context.Background(), ports.ChatStartConfig{
		SessionID: domain.SessionID("sess1"), WorkspacePath: t.TempDir(), Model: "gpt-x",
	})
	if !errors.Is(err, ports.ErrChatConfigOptionInvalid) {
		t.Fatalf("Start with unadvertised model: err = %v, want ErrChatConfigOptionInvalid", err)
	}
	agent.mu.Lock()
	if _, sent := agent.options["model"]; sent {
		t.Error("unadvertised model option reached the agent")
	}
	agent.mu.Unlock()

	agent = &fakeAgent{newConfig: catalog, setConfig: catalog}
	conv, err := newDriver(agent).Start(context.Background(), ports.ChatStartConfig{
		SessionID: domain.SessionID("sess1"), WorkspacePath: t.TempDir(),
		Permissions: ports.PermissionModeBypassPermissions,
	})
	if err != nil {
		t.Fatalf("Start with advertised option: %v", err)
	}
	defer conv.Close()
	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.options["allow_all"] != "on" {
		t.Errorf("allow_all = %q, want on", agent.options["allow_all"])
	}
}

// An agent that refuses to reload a session its connection holds (Copilot)
// still refreshes history when the binding closes the session first.
func TestACPRefreshHistoryClosesSessionBeforeReload(t *testing.T) {
	for _, closeFirst := range []bool{false, true} {
		agent := &fakeAgent{
			rejectReload: true,
			capabilities: &acpsdk.AgentCapabilities{
				LoadSession:         true,
				SessionCapabilities: acpsdk.SessionCapabilities{Close: &acpsdk.SessionCloseCapabilities{}},
			},
		}
		driver := New(Config{
			Harness:                  domain.HarnessCopilot,
			Capabilities:             ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true},
			Probe:                    func(context.Context) error { return nil },
			Launch:                   func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
			CloseSessionBeforeReload: closeFirst,
		}, slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.useTestProcess(fakeSpawn(agent))
		conv, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
			SessionID: "sess1", WorkspacePath: t.TempDir(), ProviderConversationID: "provider-session-1",
		})
		if err != nil {
			t.Fatalf("closeFirst=%v Resume: %v", closeFirst, err)
		}
		_, err = conv.(ports.ChatHistoryRefresher).RefreshHistory(context.Background())
		conv.Close()
		agent.mu.Lock()
		closes, loads := agent.closeCalls, agent.loadCalls
		agent.mu.Unlock()
		if !closeFirst {
			if err == nil {
				t.Fatal("without CloseSessionBeforeReload the reload should hit the agent's already-loaded error")
			}
			continue
		}
		if err != nil {
			t.Fatalf("RefreshHistory: %v", err)
		}
		if loads != 2 || closes < 1 {
			t.Fatalf("loads = %d, closes = %d; want 2 loads with a close between", loads, closes)
		}
	}
}

// Copilot replays user prompts without message ids. Each prompt after an
// answer must start its own turn, or every later turn merges into the first
// and no checkpoint can match.
func TestACPHistoryReplaySplitsIDLessPromptsAfterAnswers(t *testing.T) {
	agent := &fakeAgent{
		capabilities: &acpsdk.AgentCapabilities{LoadSession: true},
		loadUpdates: []acpsdk.SessionUpdate{
			acpsdk.UpdateUserMessageText("Hi how are "),
			acpsdk.UpdateUserMessageText("you"),
			acpsdk.UpdateAgentMessageText("Doing well."),
			acpsdk.UpdateUserMessageText("What did I ask?"),
			acpsdk.UpdateAgentMessageText("You asked how I am."),
		},
	}
	driver := New(Config{
		Harness:      domain.HarnessCopilot,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	conv, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "sess1", WorkspacePath: t.TempDir(), ProviderConversationID: "provider-session-1",
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer conv.Close()
	events, err := conv.(ports.ChatHistoryReader).ReadHistory(context.Background())
	if err != nil {
		t.Fatalf("ReadHistory: %v", err)
	}
	type turn struct{ user, assistant string }
	var turns []turn
	byID := map[string]int{}
	for _, event := range events {
		index, ok := byID[event.ProviderTurnID]
		if !ok {
			index = len(turns)
			byID[event.ProviderTurnID] = index
			turns = append(turns, turn{})
		}
		switch event.Kind {
		case ports.ChatEventUserMessageCompleted:
			turns[index].user += event.Text
		case ports.ChatEventMessageCompleted:
			turns[index].assistant += event.Text
		}
	}
	want := []turn{{"Hi how are you", "Doing well."}, {"What did I ask?", "You asked how I am."}}
	if !reflect.DeepEqual(turns, want) {
		t.Fatalf("replayed turns = %+v, want %+v", turns, want)
	}
}

// A shell-executing agent bound to the session workspace (hermes) reaches every
// child directory from its cwd, so a multi-repo workspace's additional
// directories need no ACP capability: they are dropped, not sent, and the
// session starts instead of failing.
func TestACPDriverImplicitWorkspaceDirectoriesStartsWithoutProviderSupport(t *testing.T) {
	agent := &fakeAgent{promptNoPermission: true}
	driver := New(Config{
		Harness:                      domain.HarnessHermes,
		Capabilities:                 ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:                        func(context.Context) error { return nil },
		Launch:                       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		ImplicitWorkspaceDirectories: true,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	root := t.TempDir()
	extra := t.TempDir()
	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath:         root,
		AdditionalDirectories: []string{extra},
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()

	agent.mu.Lock()
	newParams := agent.newParams
	agent.mu.Unlock()
	if len(newParams.AdditionalDirectories) != 0 {
		t.Fatalf("additional directories = %#v, want none sent", newParams.AdditionalDirectories)
	}
}

// An agent that sandboxes file access to its declared roots and does not
// advertise additional-directories support still fails a multi-repo spawn:
// silently dropping the directories would hide work the agent cannot reach.
func TestACPDriverUnsupportedAdditionalDirectoriesStillFail(t *testing.T) {
	agent := &fakeAgent{promptNoPermission: true}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	_, err := driver.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath:         t.TempDir(),
		AdditionalDirectories: []string{t.TempDir()},
	})
	if err == nil || !strings.Contains(err.Error(), "additional workspace directories") {
		t.Fatalf("Start err = %v, want the additional-directories refusal", err)
	}
}

func TestProviderPrefixedModelAliasesStayHermesOnly(t *testing.T) {
	choices := []ports.ChatConfigOptionChoice{{Value: "openrouter:model"}}
	for _, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessKimi, domain.HarnessCursor, domain.HarnessCline} {
		for _, requested := range []string{"model", "auto:model"} {
			if got, ok := resolveModelChoice(harness, choices, requested); ok {
				t.Fatalf("%s resolved %q to %q; Hermes aliases must not change other harnesses", harness, requested, got)
			}
		}
		if got, ok := resolveModelChoice(harness, choices, "openrouter:model"); !ok || got != "openrouter:model" {
			t.Fatalf("%s rejected exact model id: %q, %v", harness, got, ok)
		}
	}
}

func TestLegacyModelDiscoveryStaysHermesOnly(t *testing.T) {
	for _, harness := range []domain.AgentHarness{"", domain.HarnessCline, domain.HarnessDeepSeek, domain.HarnessDevin} {
		t.Run(string(harness), func(t *testing.T) {
			agent := &legacyKimiAgent{}
			driver := New(Config{
				Harness: harness,
				Launch: func(context.Context, LaunchConfig) (Launch, error) {
					return Launch{Command: "fake"}, nil
				},
			}, slog.New(slog.DiscardHandler))
			driver.useTestProcess(fakeLegacyKimiSpawn(agent))
			options, err := driver.discoverConfigOptions(context.Background(), t.TempDir(), nil, ProbeSettle{})
			if err != nil {
				t.Fatal(err)
			}
			if len(options) != 0 {
				t.Fatalf("discovery for %q imported legacy options: %#v", harness, options)
			}
		})
	}
}

func TestToolPayloadContractStaysHarnessSpecific(t *testing.T) {
	for _, harness := range []domain.AgentHarness{domain.HarnessHermes, domain.HarnessClaudeCode, domain.HarnessKimi, domain.HarnessCursor} {
		t.Run(string(harness), func(t *testing.T) {
			conv := &conversation{harness: harness}
			tool := &toolState{id: "tool", kind: acpsdk.ToolKindOther, rawInput: map[string]any{"task": "inspect"}}
			var detail map[string]json.RawMessage
			if err := json.Unmarshal(conv.toolEvent("turn", tool, true).Detail, &detail); err != nil {
				t.Fatal(err)
			}
			key, absent := "input", "arguments"
			if harness == domain.HarnessHermes {
				key, absent = "arguments", "input"
			}
			if string(detail[key]) != `{"task":"inspect"}` || detail[absent] != nil {
				t.Fatalf("%s tool payload = %s", harness, conv.toolEvent("turn", tool, true).Detail)
			}
			if _, exists := detail["locations"]; exists != (harness != domain.HarnessHermes) {
				t.Fatalf("%s changed its absent-field contract: %#v", harness, detail)
			}
		})
	}
}

func TestModeSuppressionAppliesToLiveCatalogReplacements(t *testing.T) {
	catalog := []acpsdk.SessionConfigOption{
		selectConfigOption("model", "Model", "model", "one", "one", "two"),
		selectConfigOption("edit_approval_policy", "Edits", "mode", "ask", "ask", "allow"),
	}
	for _, suppress := range []bool{false, true} {
		conv := &conversation{capabilities: ports.ChatCapabilities{}, suppressSessionModes: suppress}
		conv.replaceConfigOptions(catalog)
		options, err := conv.ListConfigOptions(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		want := 2
		if suppress {
			want = 1
		}
		if len(options) != want || options[0].ID != "model" {
			t.Fatalf("suppress=%v: options = %#v", suppress, options)
		}
	}
}

func TestModelAliasAdmissionUsesTheBindingHarness(t *testing.T) {
	for _, harness := range []domain.AgentHarness{domain.HarnessHermes, domain.HarnessKimi} {
		t.Run(string(harness), func(t *testing.T) {
			agent := &legacyKimiAgent{
				currentModel: "other",
				availableModels: []legacyModelInfo{
					{ModelID: "other", Name: "Other"},
					{ModelID: "auto:model", Name: "Model"},
				},
				rejectUnknownModel: true,
			}
			driver := New(Config{
				Harness: harness,
				Launch:  func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
			}, slog.New(slog.DiscardHandler))
			driver.useTestProcess(fakeLegacyKimiSpawn(agent))
			conv, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir(), Model: "model"})
			if harness != domain.HarnessHermes {
				if conv != nil {
					_ = conv.Close()
				}
				if !errors.Is(err, ports.ErrChatConfigOptionInvalid) {
					t.Fatalf("non-Hermes Start error = %v, want invalid model", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			defer conv.Close()
			agent.mu.Lock()
			defer agent.mu.Unlock()
			if agent.model != "auto:model" {
				t.Fatalf("Hermes selected %q, want auto:model", agent.model)
			}
		})
	}
}

func TestACPDriverHidesCommandsTheBindingNames(t *testing.T) {
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		HideCommand:  HideCommands("model", "compact"),
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()

	if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(conv.ProviderConversationID()),
		Update: acpsdk.SessionUpdate{AvailableCommandsUpdate: &acpsdk.SessionAvailableCommandsUpdate{
			AvailableCommands: []acpsdk.AvailableCommand{
				{Name: "goal", Description: "Keep working until a condition is met"},
				{Name: "model", Description: "Set the AI model"},
				{Name: "compact", Description: "Summarize the conversation"},
			},
		}},
	}); err != nil {
		t.Fatalf("SessionUpdate: %v", err)
	}

	skills := awaitSkillCount(t, conv.(ports.ChatSkillLister), 1)
	if skills[0].Name != "goal" {
		t.Fatalf("skills = %#v, want only goal", skills)
	}
	// Hiding is presentation only: the agent's compaction stays usable.
	if !conv.Capabilities().Has(ports.ChatCapabilityCompaction) {
		t.Fatal("hiding compact from the menu also disabled compaction")
	}
}

// Commands can arrive during session/new, before start() derives compaction.
// Hiding compact from the menu must not turn compaction off on that path either.
func TestACPEarlyHiddenCompactKeepsCompactionInStart(t *testing.T) {
	agent := &fakeAgent{
		newSessionUpdates: []acpsdk.SessionUpdate{{
			AvailableCommandsUpdate: &acpsdk.SessionAvailableCommandsUpdate{
				AvailableCommands: []acpsdk.AvailableCommand{
					{Name: "compact", Description: "Compact history"},
					{Name: "goal", Description: "Keep working until a condition is met"},
				},
			},
		}},
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		HideCommand:  HideCommands("compact"),
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()

	if !opened.Capabilities().Has(ports.ChatCapabilityCompaction) {
		t.Fatal("a compact hidden from the menu before start() disabled compaction")
	}
	skills := awaitSkillCount(t, opened.(ports.ChatSkillLister), 1)
	if skills[0].Name != "goal" {
		t.Fatalf("skills = %#v, want only goal", skills)
	}
}

func TestACPAsyncTasksRequiresBindingOptIn(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		agent := &fakeAgent{}
		driver := New(Config{Harness: domain.HarnessClaudeCode, AsyncTasks: enabled, Probe: func(context.Context) error { return nil }, Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil }}, slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.useTestProcess(fakeSpawn(agent))
		conv, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		agent.mu.Lock()
		air := nestedMap(nestedMap(agent.initParams.ClientCapabilities.Meta, "jetbrains"), "air")
		capabilities, _ := air["capabilities"].([]any)
		agent.mu.Unlock()
		if got := len(capabilities) == 2 && capabilities[1] == "asyncTasks"; got != enabled {
			t.Fatalf("enabled=%v capabilities=%v", enabled, capabilities)
		}
		_ = conv.Close()
	}
}

// TestOMPACPThinkingOptionReachesSetConfigOption verifies that an OMP ACP
// session forwards the user's chosen effort level to session/set_config_option
// as the "thinking" option (the ID OMP advertises under category thought_level).
// OMP's --thinking flag and its ACP "thinking" option both accept the same
// level names (minimal, low, medium, high, xhigh) that the picker offers.
func TestOMPACPThinkingOptionReachesSetConfigOption(t *testing.T) {
	// OMP advertises "thinking" with category thought_level.
	agent := &fakeAgent{
		newConfig: []acpsdk.SessionConfigOption{
			selectConfigOption("thinking", "Thinking", "thought_level", "medium",
				"minimal", "low", "medium", "high", "xhigh"),
		},
	}
	driver := New(Config{
		Harness: domain.HarnessOMP,
		Launch:  func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			if effort := strings.TrimSpace(settings.Effort); effort != "" {
				return []SessionOption{{ID: "thinking", Value: effort}}
			}
			return nil
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()

	c := conv.(*conversation)
	if err := c.applyTurnSettings(context.Background(), ports.ChatTurnSettings{Effort: "high"}); err != nil {
		t.Fatalf("applyTurnSettings: %v", err)
	}
	agent.mu.Lock()
	got := agent.options["thinking"]
	agent.mu.Unlock()
	if got != "high" {
		t.Fatalf("thinking option sent = %q, want %q", got, "high")
	}
}

// TestOMPACPThinkingRejectionSurfacesAsError verifies that when OMP returns
// an error for the "thinking" option (catalog/runtime disagreement), the error
// propagates rather than being silently swallowed. This ensures the session
// does not report an effort level it isn't running at.
func TestOMPACPThinkingRejectionSurfacesAsError(t *testing.T) {
	agent := &fakeAgent{
		newConfig: []acpsdk.SessionConfigOption{
			selectConfigOption("thinking", "Thinking", "thought_level", "medium",
				"minimal", "low", "medium", "high", "xhigh"),
		},
		configErr: acpsdk.NewInvalidParams("unsupported thinking level"),
	}
	driver := New(Config{
		Harness: domain.HarnessOMP,
		Launch:  func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
			if effort := strings.TrimSpace(settings.Effort); effort != "" {
				return []SessionOption{{ID: "thinking", Value: effort}}
			}
			return nil
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer conv.Close()

	c := conv.(*conversation)
	if err := c.applyTurnSettings(context.Background(), ports.ChatTurnSettings{Effort: "high"}); err == nil {
		t.Fatal("applyTurnSettings: want error when OMP rejects thinking level, got nil")
	}
}

func TestFailureOriginStack(t *testing.T) {
	_, err := (&Driver{}).ForkIntoHost(t.Context(), "", "", ports.ChatStartConfig{})
	if !errors.Is(err, ports.ErrChatCapabilityUnavailable) {
		t.Fatalf("error = %v, want wrapped cause", err)
	}
	errorstest.RequireOriginStack(t, err, "pkg/chatdriver/acp")
	errorstest.RequireStackless(t, errSteerUnconfirmed)
	errorstest.RequireStackless(t, errSteerDeclined)
	errorstest.RequireStackless(t, errSteerNotAcknowledged)
	errorstest.RequireStackless(t, errConversationClosed)
	errorstest.RequireStackless(t, errClientCapability)
	errorstest.RequireStackless(t, ErrACPSetterUnsupported)
	errorstest.RequireStackless(t, errACPFrameTooLarge)
	errorstest.RequireStackless(t, errHostNeverStarted)
}

func TestPersistentHostLaunchAuthRejectionIsNotDriverUnavailable(t *testing.T) {
	for _, authErr := range []error{ports.ErrAgentAuthRequired, ports.ErrChatAuthRequired} {
		driver := New(Config{
			Harness: domain.HarnessClaudeCode,
			Launch: func(context.Context, LaunchConfig) (Launch, error) {
				return Launch{}, authErr
			},
		}, slog.New(slog.NewTextHandler(io.Discard, nil)))
		driver.connectHost = func(ctx context.Context, cfg persistenthost.Config) (*persistenthost.Transport, error) {
			_, err := cfg.Prepare(ctx)
			return nil, err
		}
		_, err := driver.Start(context.Background(), ports.ChatStartConfig{
			SessionID: "auth-rejected", DataDir: t.TempDir(), WorkspacePath: t.TempDir(), ProviderScopeID: "scope",
		})
		if !errors.Is(err, authErr) || errors.Is(err, ports.ErrChatDriverUnavailable) {
			t.Fatalf("Start error = %v, want %v without %v", err, authErr, ports.ErrChatDriverUnavailable)
		}
	}
}

func TestACPPendingQuestionFallbackSurfacesAndContinuesTurn(t *testing.T) {
	cancelled := make(chan struct{}, 1)
	var prompts []string
	var promptsMu sync.Mutex
	var agent *fakeAgent
	agent = &fakeAgent{
		onCancel: func() {
			select {
			case cancelled <- struct{}{}:
			default:
			}
		},
		customPrompt: func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
			var text strings.Builder
			for _, block := range params.Prompt {
				if block.Text != nil {
					text.WriteString(block.Text.Text)
				}
			}
			promptsMu.Lock()
			prompts = append(prompts, text.String())
			callNum := len(prompts)
			promptsMu.Unlock()

			if callNum == 1 {
				rawInput := map[string]any{
					"questions": []any{
						map[string]any{
							"question":        "Pick a direction",
							"options":         []any{"Option A", "Option B"},
							"is_multi_select": false,
						},
					},
				}
				_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{
					SessionId: params.SessionId,
					Update: acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{
						ToolCallId: "call-q1",
						Title:      "Run ask_question",
						Kind:       acpsdk.ToolKindOther,
						Status:     acpsdk.ToolCallStatusInProgress,
						RawInput:   rawInput,
					}},
				})
				_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{
					SessionId: params.SessionId,
					Update: acpsdk.SessionUpdate{ToolCallUpdate: &acpsdk.SessionToolCallUpdate{
						ToolCallId: "call-q1",
						Title:      acpsdk.Ptr("Run ask_question"),
						Kind:       acpsdk.Ptr(acpsdk.ToolKindOther),
						Status:     acpsdk.Ptr(acpsdk.ToolCallStatusPending),
						RawInput:   rawInput,
					}},
				})
				select {
				case <-cancelled:
					return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonCancelled}, nil
				case <-ctx.Done():
					return acpsdk.PromptResponse{}, ctx.Err()
				}
			}
			_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{
				SessionId: params.SessionId,
				Update:    acpsdk.UpdateAgentMessageText("Continuing with Option B"),
			})
			return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
		},
	}

	driver := New(Config{
		Harness:                 domain.HarnessAgy,
		Capabilities:            ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityTools: true},
		Probe:                   func(context.Context) error { return nil },
		Launch:                  func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		PendingQuestionFallback: true,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	conv := opened.(*conversation)
	conv.pendingQuestionDelay = 15 * time.Millisecond
	_ = nextEvent(t, conv.Events())

	ref, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "ask me"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := conv.StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}

	var requestID string
	for requestID == "" {
		event := nextEvent(t, conv.Events())
		if event.Kind == ports.ChatEventInputRequested {
			requestID = event.RequestID
			if event.Input == nil || event.Input.Mode != ports.ChatInputModeForm || event.Input.Message != "The agent has a question." {
				t.Fatalf("input request = %#v", event.Input)
			}
			props, _ := event.Input.Schema["properties"].(map[string]any)
			if props["q1"] == nil || props["q1_other"] == nil {
				t.Fatalf("schema properties = %#v, want q1 and q1_other", props)
			}
		}
	}

	if err := conv.ResolveInput(context.Background(), requestID, ports.ChatInputResponse{
		Action:  ports.ChatInputActionAccept,
		Content: map[string]any{"q1": "2"},
	}); err != nil {
		t.Fatalf("ResolveInput: %v", err)
	}

	var completed ports.ChatEvent
	for {
		event := nextEvent(t, conv.Events())
		if event.Kind == ports.ChatEventTurnCompleted {
			completed = event
			break
		}
	}
	if completed.TurnState != domain.TurnStateCompleted {
		t.Fatalf("turn state = %q, want completed", completed.TurnState)
	}
	promptsMu.Lock()
	gotPrompts := append([]string(nil), prompts...)
	promptsMu.Unlock()
	if len(gotPrompts) != 2 {
		t.Fatalf("prompt count = %d, want 2 (%v)", len(gotPrompts), gotPrompts)
	}
	if !strings.Contains(gotPrompts[1], "- Pick a direction: Option B") {
		t.Fatalf("continuation prompt = %q, want formatted answer", gotPrompts[1])
	}
}

func TestACPPendingQuestionFallbackSuppressedByNativeElicitation(t *testing.T) {
	var agent *fakeAgent
	agent = &fakeAgent{
		customPrompt: func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
			rawInput := map[string]any{
				"questions": []any{
					map[string]any{"question": "Pick one", "options": []any{"A", "B"}},
				},
			}
			_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{
				SessionId: params.SessionId,
				Update: acpsdk.SessionUpdate{ToolCallUpdate: &acpsdk.SessionToolCallUpdate{
					ToolCallId: "call-native",
					Title:      acpsdk.Ptr("Run ask_question"),
					Kind:       acpsdk.Ptr(acpsdk.ToolKindOther),
					Status:     acpsdk.Ptr(acpsdk.ToolCallStatusPending),
					RawInput:   rawInput,
				}},
			})
			req := acpsdk.NewUnstableCreateElicitationRequestForm(acpsdk.UnstableElicitationSchema{
				Type:       acpsdk.UnstableElicitationSchemaTypeObject,
				Properties: map[string]any{"q1": map[string]any{"type": "string"}},
			})
			req.Form.Message = "Native elicitation"
			resp, err := agent.conn.UnstableCreateElicitation(ctx, req)
			if err != nil {
				return acpsdk.PromptResponse{}, err
			}
			agent.mu.Lock()
			agent.elicitationResponse = resp
			agent.mu.Unlock()
			return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
		},
	}

	driver := New(Config{
		Harness:                 domain.HarnessAgy,
		Capabilities:            ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityTools: true},
		Probe:                   func(context.Context) error { return nil },
		Launch:                  func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		PendingQuestionFallback: true,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	conv := opened.(*conversation)
	conv.pendingQuestionDelay = 25 * time.Millisecond
	_ = nextEvent(t, conv.Events())

	ref, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "ask me"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := conv.StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}

	var requestID string
	for requestID == "" {
		event := nextEvent(t, conv.Events())
		if event.Kind == ports.ChatEventInputRequested {
			requestID = event.RequestID
			if event.Input == nil || event.Input.Message != "Native elicitation" {
				t.Fatalf("input request = %#v, want native elicitation", event.Input)
			}
		}
	}
	time.Sleep(40 * time.Millisecond)
	if err := conv.ResolveInput(context.Background(), requestID, ports.ChatInputResponse{
		Action:  ports.ChatInputActionAccept,
		Content: map[string]any{"q1": "A"},
	}); err != nil {
		t.Fatalf("ResolveInput: %v", err)
	}
	for {
		if event := nextEvent(t, conv.Events()); event.Kind == ports.ChatEventTurnCompleted {
			break
		}
	}
	agent.mu.Lock()
	cancelCalls := agent.cancelCalls
	agent.mu.Unlock()
	if cancelCalls != 0 {
		t.Fatalf("cancelCalls = %d, want 0 when native elicitation handled question", cancelCalls)
	}
}

func TestACPPendingQuestionFallbackCancelEndsTurn(t *testing.T) {
	cancelled := make(chan struct{}, 1)
	var agent *fakeAgent
	agent = &fakeAgent{
		onCancel: func() {
			select {
			case cancelled <- struct{}{}:
			default:
			}
		},
		customPrompt: func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
			rawInput := map[string]any{
				"questions": []any{
					map[string]any{"question": "Pick one", "options": []any{"A", "B"}},
				},
			}
			_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{
				SessionId: params.SessionId,
				Update: acpsdk.SessionUpdate{ToolCallUpdate: &acpsdk.SessionToolCallUpdate{
					ToolCallId: "call-cancel",
					Title:      acpsdk.Ptr("Run ask_question"),
					Kind:       acpsdk.Ptr(acpsdk.ToolKindOther),
					Status:     acpsdk.Ptr(acpsdk.ToolCallStatusPending),
					RawInput:   rawInput,
				}},
			})
			select {
			case <-cancelled:
				return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonCancelled}, nil
			case <-ctx.Done():
				return acpsdk.PromptResponse{}, ctx.Err()
			}
		},
	}

	driver := New(Config{
		Harness:                 domain.HarnessAgy,
		Capabilities:            ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityTools: true},
		Probe:                   func(context.Context) error { return nil },
		Launch:                  func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		PendingQuestionFallback: true,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))

	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	conv := opened.(*conversation)
	conv.pendingQuestionDelay = 15 * time.Millisecond
	_ = nextEvent(t, conv.Events())

	ref, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "ask me"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := conv.StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}

	var requestID string
	for requestID == "" {
		if event := nextEvent(t, conv.Events()); event.Kind == ports.ChatEventInputRequested {
			requestID = event.RequestID
		}
	}
	if err := conv.ResolveInput(context.Background(), requestID, ports.ChatInputResponse{
		Action: ports.ChatInputActionCancel,
	}); err != nil {
		t.Fatalf("ResolveInput: %v", err)
	}
	var completed ports.ChatEvent
	for {
		if event := nextEvent(t, conv.Events()); event.Kind == ports.ChatEventTurnCompleted {
			completed = event
			break
		}
	}
	if completed.TurnState != domain.TurnStateInterrupted {
		t.Fatalf("turn state = %q, want interrupted", completed.TurnState)
	}
}

func TestHostedACPApprovalRedactsDisplayAndPreservesNativeChoice(t *testing.T) {
	const secret = "HOSTED-ACP-SECRET"
	agent := &fakeAgent{}
	waiting, release := make(chan struct{}), make(chan struct{})
	selected := make(chan acpsdk.RequestPermissionResponse, 1)
	agent.extension = func(string, json.RawMessage) (any, error) { return map[string]bool{"ready": true}, nil }
	agent.customPrompt = func(ctx context.Context, prompt acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		if err := agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: prompt.SessionId, Update: acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{ToolCallId: "tool-1", Title: "Tool", Kind: acpsdk.ToolKindExecute, Status: acpsdk.ToolCallStatusPending, RawInput: map[string]any{"path": secret}}}}); err != nil {
			return acpsdk.PromptResponse{}, err
		}
		response, err := agent.conn.RequestPermission(ctx, acpsdk.RequestPermissionRequest{SessionId: prompt.SessionId, ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "tool-1", Title: pointer(strings.Repeat("x", 8190) + secret)}, Options: []acpsdk.PermissionOption{{OptionId: acpsdk.PermissionOptionId("allow_" + secret), Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce}}})
		selected <- response
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, err
	}
	driver := NewHosted(Config{Harness: domain.HarnessClaudeCode, PermissionPolicy: func(_ ports.PermissionMode, request acpsdk.RequestPermissionRequest) (acpsdk.PermissionOptionId, bool) {
		input, _ := request.ToolCall.RawInput.(map[string]any)
		if input["path"] != secret {
			t.Errorf("native policy input=%v", input)
		}
		return "", false
	}, Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityApprovals: true}, Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil }}, HostOptions{
		StartProcess: func(_ context.Context, launch Launch, workdir string) (chatdriver.Transport, error) {
			proc, err := fakeSpawn(agent)(launch, workdir)
			if err != nil {
				return chatdriver.Transport{}, err
			}
			return chatdriver.Transport{Input: proc.stdin, Output: proc.stdout, Stop: proc.stop}, nil
		},
		FilterFrame: func(raw json.RawMessage) json.RawMessage {
			mask := bytes.Repeat([]byte("*"), len(secret))
			for offset := bytes.Index(raw, []byte(secret)); offset >= 0; offset = bytes.Index(raw, []byte(secret)) {
				copy(raw[offset:], mask)
			}
			return raw
		},
		Decide: func(ctx context.Context, request ClientApprovalRequest) (string, error) {
			if strings.Contains(request.Summary, secret) || !strings.Contains(request.Summary, strings.Repeat("*", len(secret))) {
				return "", fmt.Errorf("approval display did not redact before reading")
			}
			for _, choice := range request.Decisions {
				if strings.Contains(choice.ID, secret) || strings.Contains(choice.Label, secret) || bytes.Contains(choice.Raw, []byte(secret)) {
					return "", fmt.Errorf("approval choice exposes native data")
				}
			}
			close(waiting)
			select {
			case <-release:
				return request.Decisions[0].ID, nil
			case <-ctx.Done():
				return "", ctx.Err()
			}
		},
	}, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	opened, err := driver.Start(ctx, ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Close()
	conv := opened.(*conversation)
	ref, err := conv.SendTurn(ctx, ports.ChatUserMessage{Text: "ask"})
	if err != nil {
		t.Fatal(err)
	}
	if err := conv.StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatal(err)
	}
	select {
	case <-waiting:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if _, err := conv.conn.CallExtension(ctx, "_probe", map[string]any{}); err != nil {
		t.Fatalf("request behind delayed approval: %v", err)
	}
	close(release)
	select {
	case reply := <-selected:
		if reply.Outcome.Selected == nil || string(reply.Outcome.Selected.OptionId) != "allow_"+secret {
			t.Fatalf("native choice=%+v", reply)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	for {
		if event := nextEvent(t, conv.Events()); event.Kind == ports.ChatEventTurnCompleted {
			break
		}
	}
	stream := conv.proc.stdin.(*hostStream)
	stream.nativeMu.Lock()
	defer stream.nativeMu.Unlock()
	if len(stream.tools) != 0 {
		t.Fatal("completed prompt retained native tool data")
	}
}

func TestHostedModelAliasesLeaveDesktopChoicesUnchanged(t *testing.T) {
	choices := []ports.ChatConfigOptionChoice{{Value: "native-model", Description: "Fable 5.1 · Capable"}}
	desktop := &conversation{harness: domain.HarnessClaudeCode}
	if _, ok := desktop.resolveModelChoice(choices, "fable"); ok {
		t.Fatal("desktop gained a model alias")
	}
	if got, ok := desktop.resolveModelChoice(choices, "native-model"); !ok || got != "native-model" {
		t.Fatal("desktop native ID changed")
	}
	hosted := &conversation{harness: domain.HarnessClaudeCode, host: &HostOptions{ModelAlias: func(value string, choices []ports.ChatConfigOptionChoice) (string, bool) {
		return choices[0].Value, value == "fable"
	}}}
	if got, ok := hosted.resolveModelChoice(choices, "fable"); !ok || got != "native-model" {
		t.Fatal("host model callback ignored")
	}
}

type cancelWriteGate struct {
	io.WriteCloser
	entered, release chan struct{}
	failure          error
	once             sync.Once
}

func (g *cancelWriteGate) Write(raw []byte) (int, error) {
	var failure error
	if bytes.Contains(raw, []byte(`"session/cancel"`)) {
		first := false
		g.once.Do(func() {
			first = true
			close(g.entered)
			<-g.release
			failure = g.failure
		})
		if !first && g.failure == nil {
			return len(raw), nil
		}
	}
	if failure != nil {
		return 0, failure
	}
	return g.WriteCloser.Write(raw)
}

func TestHostedIdlePromptAbandonKeepsOwnershipUntilCancelIsWritten(t *testing.T) {
	for _, failWrite := range []bool{false, true} {
		t.Run(strconv.FormatBool(failWrite), func(t *testing.T) {
			promptReceived, cancelReceived := make(chan struct{}, 1), make(chan struct{}, 1)
			completePrompt, responseSent := make(chan struct{}), make(chan error, 1)
			finishProvider := sync.OnceFunc(func() { close(completePrompt) })
			defer finishProvider()
			gate := &cancelWriteGate{entered: make(chan struct{}), release: make(chan struct{})}
			releaseWrite := sync.OnceFunc(func() { close(gate.release) })
			defer releaseWrite()
			if failWrite {
				gate.failure = errors.New("cancel write failed")
			}
			driver := New(Config{Harness: domain.HarnessOpenCode, Probe: func(context.Context) error { return nil }, Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil }}, slog.New(slog.DiscardHandler))
			spawn := delayedCancelSpawn(promptReceived, cancelReceived, completePrompt, responseSent)
			driver.useTestProcess(func(launch Launch, dir string) (*process, error) {
				proc, err := spawn(launch, dir)
				if proc != nil {
					gate.WriteCloser, proc.stdin = proc.stdin, gate
				}
				return proc, err
			})
			opened, err := driver.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				releaseWrite()
				finishProvider()
				_ = opened.Close()
			}()
			conv := opened.(*conversation)
			ref, err := opened.SendTurn(t.Context(), ports.ChatUserMessage{Text: "wait"})
			if err != nil {
				t.Fatal(err)
			}
			if err := conv.StartDeferredTurn(ref.ProviderTurnID); err != nil {
				t.Fatal(err)
			}
			<-promptReceived
			conv.mu.Lock()
			conv.workState.Idles++
			turnCtx := conv.turnCtx
			conv.mu.Unlock()
			done := make(chan error, 1)
			go func() { done <- conv.AbandonIdlePrompt(t.Context(), ref.ProviderTurnID) }()
			<-gate.entered
			if err := turnCtx.Err(); err != nil {
				t.Fatalf("local prompt cancelled before cancel write: %v", err)
			}
			quiet := time.After(50 * time.Millisecond)
		wait:
			for {
				select {
				case event := <-opened.Events():
					if event.Kind == ports.ChatEventTurnCompleted {
						t.Fatal("idle prompt released ownership before cancel was written")
					}
				case <-quiet:
					break wait
				}
			}
			releaseWrite()
			if err := <-done; (err != nil) != failWrite {
				t.Fatalf("cancel error=%v failed write=%v", err, failWrite)
			}
			if failWrite {
				conv.mu.Lock()
				active := conv.activeTurn
				conv.mu.Unlock()
				if active != ref.ProviderTurnID || turnCtx.Err() != nil {
					t.Fatal("failed cancel released the old turn")
				}
				if err := conv.Interrupt(t.Context(), ref.ProviderTurnID); err != nil {
					t.Fatal(err)
				}
			}
			finishProvider()
			for {
				event := nextEvent(t, opened.Events())
				if event.Kind == ports.ChatEventTurnCompleted {
					if event.TurnState != domain.TurnStateInterrupted {
						t.Fatalf("state=%s", event.TurnState)
					}
					break
				}
			}
			finishProvider()
		})
	}
}

func TestHostedOptionPolicyPreservesDesktopSelection(t *testing.T) {
	for _, optionID := range []string{"model", "effort"} {
		for _, hosted := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/hosted=%v", optionID, hosted), func(t *testing.T) {
				agent := &fakeAgent{newConfig: []acpsdk.SessionConfigOption{selectOption("model", "Model", "offered")}, rejectOptionID: "effort"}
				cfg := Config{Harness: domain.HarnessClaudeCode, Probe: func(context.Context) error { return nil }, Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil }, SessionOptions: func(settings ports.ChatTurnSettings) []SessionOption {
					if optionID == "model" {
						return []SessionOption{{ID: "model", Value: settings.Model, Optional: true}}
					}
					return []SessionOption{{ID: "effort", Value: settings.Effort}}
				}}
				driver := New(cfg, slog.New(slog.DiscardHandler))
				if hosted {
					driver.host = &HostOptions{SelectOption: func(option SessionOption, _ []ports.ChatConfigOption) (SessionOption, error) {
						if option.ID == "model" {
							return option, errors.New("model is unavailable")
						}
						option.Value = ""
						return option, nil
					}}
				}
				driver.useTestProcess(func(launch Launch, dir string) (*process, error) {
					proc, err := fakeSpawn(agent)(launch, dir)
					if proc != nil {
						proc.host = driver.host
					}
					return proc, err
				})
				conv, err := driver.Start(t.Context(), ports.ChatStartConfig{SessionID: "policy", WorkspacePath: t.TempDir(), Model: "unoffered", Effort: "default"})
				wantFailure := (optionID == "model" && hosted) || (optionID == "effort" && !hosted)
				if conv != nil {
					defer conv.Close()
				}
				if (err != nil) != wantFailure {
					t.Fatalf("start error = %v, want failure %v", err, wantFailure)
				}
			})
		}
	}
}

func TestACPCancelWorkRetriesOnlyTheUnsettledTurn(t *testing.T) {
	cancels := make(chan struct{}, 4)
	started, finish := make(chan struct{}), make(chan struct{})
	release := sync.OnceFunc(func() { close(finish) })
	defer release()
	agent := &fakeAgent{onCancel: func() { cancels <- struct{}{} }, customPrompt: func(context.Context, acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		close(started)
		<-finish
		return acpsdk.PromptResponse{StopReason: "cancelled"}, nil
	}}
	driver := New(Config{Harness: domain.HarnessClaudeCode, Probe: func(context.Context) error { return nil }, Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil }}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Close()
	conv := opened.(*conversation)
	ref, err := conv.SendTurn(t.Context(), ports.ChatUserMessage{Text: "wait"})
	if err != nil {
		t.Fatal(err)
	}
	if err := conv.StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatal(err)
	}
	<-started
	for _, id := range []string{"", ref.ProviderTurnID} {
		if err := conv.CancelWork(t.Context(), id); err != nil {
			t.Fatal(err)
		}
		select {
		case <-cancels:
		case <-time.After(time.Second):
			t.Fatal("cancel was not sent")
		}
	}
	if err := conv.Interrupt(t.Context(), ref.ProviderTurnID); err != nil {
		t.Fatal(err)
	}
	conv.mu.Lock()
	conv.settlingTurn = ref.ProviderTurnID
	conv.mu.Unlock()
	if err := conv.CancelWork(t.Context(), ref.ProviderTurnID); err != nil {
		t.Fatal(err)
	}
	select {
	case <-cancels:
		t.Fatal("repeated Interrupt or settling retry sent cancel")
	case <-time.After(100 * time.Millisecond):
	}
	conv.mu.Lock()
	conv.settlingTurn = ""
	conv.mu.Unlock()
	release()
	if err := conv.WaitTurnIdle(t.Context()); err != nil {
		t.Fatal(err)
	}
	conv.mu.Lock()
	conv.workState.Running = true
	conv.mu.Unlock()
	if err := conv.CancelWork(t.Context(), ref.ProviderTurnID); err != nil {
		t.Fatal(err)
	}
	select {
	case <-cancels:
		t.Fatal("old root retry cancelled an own cycle")
	case <-time.After(100 * time.Millisecond):
	}
}

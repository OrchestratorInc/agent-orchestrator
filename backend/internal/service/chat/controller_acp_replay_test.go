package chat_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/museacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
)

const acpReplayFrames = 20543

// The test binary doubles as the detached host, as in the ACP driver's tests.
func TestMain(m *testing.M) {
	if len(os.Args) >= 8 && os.Args[1] == "chat-host" {
		if os.Args[5] != string(persistenthost.ProtocolACP) || os.Args[7] != "--" {
			os.Exit(2)
		}
		err := persistenthost.Run(context.Background(), persistenthost.Config{
			SessionID: os.Args[2], DataDir: os.Args[3], Workdir: os.Args[4],
			Env: os.Environ(), Argv: os.Args[8:], Protocol: persistenthost.ProtocolACP,
			OwnershipFingerprint: os.Args[6],
		})
		if err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	if len(os.Args) >= 3 && os.Args[1] == "acp" && os.Args[2] == "--trust-workspace" && os.Getenv("MUSE_EXPERIMENTAL_ACP") == "on" {
		runFakeMuseACP()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestACPReplayProviderHelper(t *testing.T) {
	if os.Getenv("AO_TEST_CHAT_ACP_REPLAY") != "1" {
		return
	}
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		var request struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if json.Unmarshal(scanner.Bytes(), &request) != nil {
			continue
		}
		switch request.Method {
		case "initialize":
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"resume":{}}},"authMethods":[]}}`+"\n", request.ID)
		case "session/new":
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"replay-provider"}}`+"\n", request.ID)
		case "session/prompt":
			_, _ = fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"replay-provider","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"~"}}}}`)
			deadline := time.Now().Add(time.Minute)
			for {
				if _, err := os.Stat(os.Getenv("AO_TEST_CHAT_ACP_RELEASE")); err == nil {
					break
				}
				if time.Now().After(deadline) {
					os.Exit(2)
				}
				time.Sleep(time.Millisecond)
			}
			frames := acpReplayFrames
			if raw := os.Getenv("AO_TEST_CHAT_ACP_FRAMES"); raw != "" {
				frames, _ = strconv.Atoi(raw)
			}
			for range frames {
				if _, err := fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"replay-provider","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"x"}}}}`); err != nil {
					os.Exit(1)
				}
			}
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}`+"\n", request.ID)
		}
	}
	os.Exit(0)
}

func TestACPReplayProjectsExactlyOnceAcrossDaemonRestarts(t *testing.T) {
	// Instrumented SQLite projection of 20k events takes nearly five minutes on
	// CI. Leave bounded time for the full archive checks and final restart too.
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Minute)
	defer cancel()
	st := openStore(t)
	dataDir, workspace := t.TempDir(), t.TempDir()
	logPath := filepath.Join(dataDir, "acp.log")
	logFile, err := os.Create(logPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if t.Failed() {
			logs, _ := os.ReadFile(logPath)
			t.Logf("ACP diagnostics:\n%s", logs)
		}
		_ = logFile.Close()
	})
	logger := slog.New(slog.NewTextHandler(logFile, nil))
	releasePath := filepath.Join(dataDir, "release")
	cfg := acp.Config{
		Harness: domain.HarnessOpenCode,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true,
			ports.ChatCapabilityApprovals: true, ports.ChatCapabilityInterrupt: true,
		},
		Probe: func(context.Context) error { return nil },
		Launch: func(context.Context, acp.LaunchConfig) (acp.Launch, error) {
			return acp.Launch{
				Command: os.Args[0], Args: []string{"-test.run=^TestACPReplayProviderHelper$"},
				Env: map[string]string{"AO_TEST_CHAT_ACP_REPLAY": "1", "AO_TEST_CHAT_ACP_RELEASE": releasePath},
			}, nil
		},
	}
	var ids atomic.Uint64
	newService := func() *chatsvc.Service {
		svc := chatsvc.New(chatsvc.Options{
			Store: st, Reader: fullSnapshotReader(st), Sessions: st,
			Drivers: fakeRegistry{driver: acp.New(cfg, logger)}, Activity: &recordingActivity{}, Log: logger,
			NewID: func() string { return fmt.Sprintf("replay-%d", ids.Add(1)) }, DataDir: dataDir,
		})
		t.Cleanup(func() {
			stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer stopCancel()
			svc.StopAll(stopCtx)
		})
		return svc
	}
	t.Cleanup(func() {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer stopCancel()
		if err := persistenthost.Shutdown(stopCtx, dataDir, string(testSession)); err != nil {
			t.Errorf("host cleanup: %v", err)
		}
	})
	firstService := newService()
	start := chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Kind: domain.KindOrchestrator,
		Harness: domain.HarnessOpenCode, DataDir: dataDir, WorkspacePath: workspace,
	}
	first, err := firstService.Start(ctx, start)
	if err != nil {
		t.Fatal(err)
	}
	hostBefore := readACPReplayHost(t, dataDir)
	turn, err := first.Send(ctx, ports.ChatUserMessage{Text: "burst while AO is detached"})
	if err != nil {
		t.Fatal(err)
	}
	awaitACPReplay(ctx, t, "initial output projected", func() bool {
		rows, readErr := st.LoadConversationSnapshot(ctx, first.ConversationID())
		if readErr != nil {
			t.Fatal(readErr)
		}
		return len(rows.Turns) == 1 && rows.Turns[0].State == domain.TurnStateRunning &&
			len(rows.Messages) == 2 && rows.Messages[1].Text == "~"
	})
	stopCtx, stopCancel := context.WithTimeout(ctx, 5*time.Second)
	firstService.StopAll(stopCtx)
	stopCancel()
	if err := os.WriteFile(releasePath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	journal := filepath.Join(dataDir, "chat-hosts", string(testSession), "acp-prompt.journal")
	awaitACPReplay(ctx, t, "detached burst journaled", func() bool {
		content, readErr := os.ReadFile(journal)
		return readErr == nil && bytes.Count(content, []byte{'\n'}) == acpReplayFrames+1
	})
	t.Logf("host journaled %d detached updates plus one already projected seed", acpReplayFrames)
	cfg.Launch = func(context.Context, acp.LaunchConfig) (acp.Launch, error) {
		return acp.Launch{}, errors.New("replacement launch disabled: must adopt same host")
	}
	start.ProviderConversationID = first.ProviderConversationID()
	start.ReconnectOnly = true
	secondService := newService()
	second, err := secondService.Start(ctx, start)
	if err != nil {
		t.Fatalf("reconnect: %v", err)
	}
	hostAfter := readACPReplayHost(t, dataDir)
	if hostAfter.PID != hostBefore.PID || !hostAfter.StartedAt.Equal(hostBefore.StartedAt) ||
		second.ProviderConversationID() != first.ProviderConversationID() {
		t.Fatal("reconnect replaced the native provider")
	}
	// The real SQLite projector consumes immediately; replay naturally outruns it.
	replayStarted := time.Now()
	lastProgress := replayStarted
	awaitACPReplay(ctx, t, "replay completion committed", func() bool {
		logs, _ := os.ReadFile(logPath)
		if bytes.Contains(logs, []byte("notification queue overflow")) {
			t.Fatal("ACP replay overflowed while the real SQLite projector was consuming")
		}
		// Poll one indexed row; reserve full snapshots for sparse diagnostics and final assertions.
		replayTurn, readErr := st.TurnByID(ctx, turn.ID)
		if readErr != nil {
			t.Fatal(readErr)
		}
		if second.State() == ports.ChatControllerStopped {
			t.Fatalf("replay stopped before completion: %+v", replayTurn)
		}
		if time.Since(lastProgress) >= 5*time.Second {
			lastProgress = time.Now()
			rows, readErr := st.LoadConversationSnapshot(ctx, second.ConversationID())
			if readErr != nil {
				t.Fatal(readErr)
			}
			textBytes := 0
			if len(rows.Messages) > 1 {
				textBytes = len(rows.Messages[1].Text)
			}
			t.Logf("replay progress elapsed=%s assistant_bytes=%d/%d turn=%s controller=%s", time.Since(replayStarted).Round(time.Millisecond), textBytes, acpReplayFrames+1, replayTurn.State, second.State())
		}
		complete := replayTurn.State == domain.TurnStateCompleted
		if complete {
			t.Logf("replay completed after %s", time.Since(replayStarted).Round(time.Millisecond))
		}
		return complete
	})
	// Replay can consume the wait budget. The committed snapshot and archive are
	// separate reads and must not fail because that wait just expired.
	readCtx, readCancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer readCancel()
	rows, err := st.LoadConversationSnapshot(readCtx, second.ConversationID())
	if err != nil {
		t.Fatal(err)
	}
	expected := "~" + strings.Repeat("x", acpReplayFrames)
	if len(rows.Turns) != 1 || rows.Turns[0].ProviderTurnID != turn.ProviderTurnID || len(rows.Messages) != 2 ||
		rows.Messages[1].Text != expected || rows.Messages[1].Streaming {
		t.Fatal("replay changed the turn or lost/duplicated content")
	}
	archive, err := st.ProviderEventsSince(readCtx, second.ConversationID(), 0, acpReplayFrames+100)
	if err != nil {
		t.Fatal(err)
	}
	deltas, completions := 0, 0
	for _, event := range archive {
		switch event.Method {
		case string(ports.ChatEventMessageDelta):
			deltas++
		case string(ports.ChatEventTurnCompleted):
			completions++
		}
	}
	if deltas != acpReplayFrames+1 || completions != 1 {
		t.Fatalf("durable archive has %d deltas and %d completions", deltas, completions)
	}
	awaitACPReplay(ctx, t, "terminal ACK cleared the host journal", func() bool {
		info, statErr := os.Stat(journal)
		return statErr == nil && info.Size() == 0
	})
	t.Logf("same host committed exactly %d unique deltas, %d assistant bytes and one completion; terminal ACK cleared journal", deltas, len(expected))
	stopCtx, stopCancel = context.WithTimeout(ctx, 5*time.Second)
	secondService.StopAll(stopCtx)
	stopCancel()
	third, err := newService().Start(ctx, start)
	if err != nil {
		t.Fatalf("restart after completion ACK: %v", err)
	}
	if third.State() != ports.ChatControllerReady || third.ProviderConversationID() != first.ProviderConversationID() {
		t.Fatal("restart after completion ACK did not retain a ready native conversation")
	}
	t.Log("third daemon-style restart reattached ready to the same native conversation")
}

func TestStopWhileACPTurnSettles(t *testing.T) {
	t.Run("keeping the queue sends the queued message", func(t *testing.T) {
		stopWhileACPTurnSettles(t, (*chatsvc.Controller).InterruptPreservingQueue, domain.TurnStateCompleted)
	})
	t.Run("a user's Stop cancels the queued message", func(t *testing.T) {
		stopWhileACPTurnSettles(t, (*chatsvc.Controller).Interrupt, domain.TurnStateInterrupted)
	})
}

func stopWhileACPTurnSettles(t *testing.T, stop func(*chatsvc.Controller, context.Context) error, wantQueued domain.TurnState) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	st := openStore(t)
	dataDir := t.TempDir()
	releasePath := filepath.Join(dataDir, "release")
	settling, settle := make(chan struct{}, 2), make(chan struct{})
	logger := slog.New(slog.DiscardHandler)
	driver := acp.New(acp.Config{
		Harness: domain.HarnessOpenCode,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true,
			ports.ChatCapabilityApprovals: true, ports.ChatCapabilityInterrupt: true,
		},
		Probe: func(context.Context) error { return nil },
		PromptResponseFailure: func(acpsdk.PromptResponse, string) error {
			settling <- struct{}{}
			<-settle
			return nil
		},
		Launch: func(context.Context, acp.LaunchConfig) (acp.Launch, error) {
			return acp.Launch{
				Command: os.Args[0], Args: []string{"-test.run=^TestACPReplayProviderHelper$"},
				Env: map[string]string{
					"AO_TEST_CHAT_ACP_REPLAY": "1", "AO_TEST_CHAT_ACP_RELEASE": releasePath, "AO_TEST_CHAT_ACP_FRAMES": "1",
				},
			}, nil
		},
	}, logger)
	var ids atomic.Uint64
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Reader: fullSnapshotReader(st), Sessions: st,
		Drivers: fakeRegistry{driver: driver}, Activity: &recordingActivity{}, Log: logger,
		NewID: func() string { return fmt.Sprintf("settle-%d", ids.Add(1)) }, DataDir: dataDir,
	})
	t.Cleanup(func() {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer stopCancel()
		svc.StopAll(stopCtx)
		if err := persistenthost.Shutdown(stopCtx, dataDir, string(testSession)); err != nil {
			t.Errorf("host cleanup: %v", err)
		}
	})
	ctrl, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Kind: domain.KindWorker,
		Harness: domain.HarnessOpenCode, DataDir: dataDir, WorkspacePath: t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	first, err := ctrl.Send(ctx, ports.ChatUserMessage{Text: "first"})
	if err != nil {
		t.Fatal(err)
	}
	queued, err := ctrl.Send(ctx, ports.ChatUserMessage{Text: "second"})
	if err != nil || queued.State != domain.TurnStateQueued {
		t.Fatalf("queue: %+v, %v", queued, err)
	}
	if err := os.WriteFile(releasePath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case <-settling:
	case <-ctx.Done():
		t.Fatal("the first turn never settled")
	}
	time.AfterFunc(100*time.Millisecond, func() { close(settle) })
	if err := stop(ctrl, ctx); err != nil {
		t.Fatalf("stop: %v", err)
	}
	for id, want := range map[string]domain.TurnState{first.ID: domain.TurnStateCompleted, queued.ID: wantQueued} {
		var turn domain.ConversationTurn
		awaitACPReplay(ctx, t, "turn settled", func() bool {
			if turn, err = st.TurnByID(ctx, id); err != nil {
				t.Fatal(err)
			}
			return turn.State.Terminal()
		})
		if turn.State != want {
			t.Fatalf("turn %s = %s (%s), want %s", id, turn.State, turn.ErrorMessage, want)
		}
	}
}

func awaitACPReplay(ctx context.Context, t *testing.T, stage string, ready func() bool) {
	t.Helper()
	for !ready() {
		select {
		case <-ctx.Done():
			t.Fatalf("timeout: %s", stage)
		case <-time.After(20 * time.Millisecond):
		}
	}
}

func readACPReplayHost(t *testing.T, dataDir string) persistenthost.Descriptor {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dataDir, "chat-hosts", string(testSession), "host.json"))
	if err != nil {
		t.Fatal(err)
	}
	var descriptor persistenthost.Descriptor
	if err := json.Unmarshal(raw, &descriptor); err != nil {
		t.Fatal(err)
	}
	return descriptor
}

type museStubPlugin struct{ bin string }

func (p museStubPlugin) ResolveBinary(context.Context) (string, error) { return p.bin, nil }
func (p museStubPlugin) AuthStatus(context.Context) (ports.AgentAuthStatus, error) {
	return ports.AgentAuthStatusAuthorized, nil
}

func runFakeMuseACP() {
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		var request struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if json.Unmarshal(scanner.Bytes(), &request) != nil {
			continue
		}
		switch request.Method {
		case "initialize":
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"resume":{}}},"authMethods":[]}}`+"\n", request.ID)
		case "session/new":
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"muse-live-session","configOptions":[{"id":"mode","name":"Mode","category":"mode","type":"select","currentValue":"onRequest","options":[{"value":"onRequest","name":"On Request"},{"value":"allowAll","name":"Allow All"}]},{"id":"model","name":"Model","category":"model","type":"select","currentValue":"muse-ember-1.1","options":[{"value":"muse-ember-1.1","name":"muse-ember-1.1"}]}]}}`+"\n", request.ID)
		case "session/set_mode", "session/set_config_option":
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{}}`+"\n", request.ID)
		}
	}
}

func TestMusePickerRejectsSandboxCrossingAndKeepsHostReconnectable(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	st := openStore(t)
	dataDir, workspace := t.TempDir(), t.TempDir()
	logger := slog.New(slog.DiscardHandler)
	var ids atomic.Uint64
	newService := func() *chatsvc.Service {
		svc := chatsvc.New(chatsvc.Options{
			Store: st, Reader: fullSnapshotReader(st), Sessions: st,
			Drivers: fakeRegistry{driver: museacp.New(museStubPlugin{bin: os.Args[0]}, logger)},
			Log:     logger, NewID: func() string { return fmt.Sprintf("muse-%d", ids.Add(1)) }, DataDir: dataDir,
		})
		t.Cleanup(func() {
			stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer stopCancel()
			svc.StopAll(stopCtx)
		})
		return svc
	}
	t.Cleanup(func() {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer stopCancel()
		if err := persistenthost.Shutdown(stopCtx, dataDir, string(testSession)); err != nil {
			t.Errorf("host cleanup: %v", err)
		}
	})

	firstService := newService()
	start := chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Kind: domain.KindWorker,
		Harness: domain.HarnessMuse, Permissions: ports.PermissionModeDefault,
		DataDir: dataDir, WorkspacePath: workspace,
	}
	first, err := firstService.Start(ctx, start)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	hostBefore := readACPReplayHost(t, dataDir)

	if _, err := firstService.SetTurnSettings(ctx, testSession, domain.ConversationSettings{
		ApprovalMode: domain.PermissionModeBypassPermissions,
	}); !errors.Is(err, ports.ErrChatRuntimeSettingUnsupported) {
		t.Fatalf("SetTurnSettings(default -> bypass) = %v, want ErrChatRuntimeSettingUnsupported", err)
	}
	stored, err := st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Settings.ApprovalMode != domain.PermissionModeDefault {
		t.Fatalf("stored approval mode after rejected bypass = %q, want %q", stored.Settings.ApprovalMode, domain.PermissionModeDefault)
	}

	if _, err := firstService.SetTurnSettings(ctx, testSession, domain.ConversationSettings{
		ApprovalMode: domain.PermissionModeAuto,
	}); err != nil {
		t.Fatalf("SetTurnSettings(default -> auto): %v", err)
	}
	saved, err := firstService.SetTurnSettings(ctx, testSession, domain.ConversationSettings{
		Model: "muse-ember-1.1",
	})
	if err != nil {
		t.Fatalf("SetTurnSettings(model with omitted approval): %v", err)
	}
	if saved.ApprovalMode != domain.PermissionModeAuto {
		t.Fatalf("omitted ApprovalMode cleared active mode: got %q, want %q", saved.ApprovalMode, domain.PermissionModeAuto)
	}
	if _, err := firstService.SetTurnSettings(ctx, testSession, domain.ConversationSettings{
		ApprovalMode: domain.PermissionModeBypassPermissions,
	}); !errors.Is(err, ports.ErrChatRuntimeSettingUnsupported) {
		t.Fatalf("SetTurnSettings(auto -> bypass on sandboxed host) = %v, want ErrChatRuntimeSettingUnsupported", err)
	}

	stopCtx, stopCancel := context.WithTimeout(ctx, 5*time.Second)
	firstService.StopAll(stopCtx)
	stopCancel()

	start.ProviderConversationID = first.ProviderConversationID()
	start.ReconnectOnly = true
	secondService := newService()
	second, err := secondService.Start(ctx, start)
	if err != nil {
		t.Fatalf("reconnect after picker saves: %v", err)
	}
	hostAfter := readACPReplayHost(t, dataDir)
	if hostAfter.PID != hostBefore.PID || !hostAfter.StartedAt.Equal(hostBefore.StartedAt) ||
		second.ProviderConversationID() != first.ProviderConversationID() {
		t.Fatalf("reconnect did not adopt same live host: before=%+v after=%+v", hostBefore, hostAfter)
	}
	if _, err := secondService.SetTurnSettings(ctx, testSession, domain.ConversationSettings{
		ApprovalMode: domain.PermissionModeBypassPermissions,
	}); !errors.Is(err, ports.ErrChatRuntimeSettingUnsupported) {
		t.Fatalf("SetTurnSettings(bypass after reconnect) = %v, want ErrChatRuntimeSettingUnsupported", err)
	}
}

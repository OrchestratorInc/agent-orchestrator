package acp

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"path/filepath"
	"runtime"
	"testing"
	"testing/synctest"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/failuretelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestACPCompletionDrainsQueuedCrossSessionSend(t *testing.T) {
	dir, workspace := t.TempDir(), t.TempDir()
	st := sqlitetest.MustOpenAt(t, dir)
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		const projectID = "queued-acp-project"
		now := time.Now().UTC()
		if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: projectID, Path: dir, RegisteredAt: now}); err != nil {
			t.Fatal(err)
		}
		session, err := st.CreateSession(ctx, domain.SessionRecord{
			ProjectID: projectID, Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
			Mode: domain.SessionModeChat, CreatedAt: now, UpdatedAt: now,
		})
		if err != nil {
			t.Fatal(err)
		}
		prompts := make(chan acpsdk.PromptRequest, 4)
		finishFirst := make(chan struct{})
		agent := &fakeAgent{customPrompt: func(ctx context.Context, req acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
			prompts <- req
			if req.MessageId != nil && *req.MessageId == "first" {
				select {
				case <-finishFirst:
				case <-ctx.Done():
					return acpsdk.PromptResponse{}, ctx.Err()
				}
			}
			return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
		}}
		driver := New(Config{
			Harness: domain.HarnessClaudeCode,
			Capabilities: ports.ChatCapabilities{
				ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true,
				ports.ChatCapabilityApprovals: true, ports.ChatCapabilityInterrupt: true,
			},
			Probe:  func(context.Context) error { return nil },
			Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		}, nil)
		driver.useTestProcess(fakeSpawn(agent))
		gated := &completionGateDriver{Driver: driver}
		svc := chatsvc.New(chatsvc.Options{Store: st, Sessions: st, Drivers: completionGateRegistry{gated}, NewID: uuid.NewString})
		ctrl, err := svc.Start(ctx, chatsvc.StartConfig{
			SessionID: session.ID, ProjectID: projectID, Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, WorkspacePath: workspace,
		})
		if err != nil {
			t.Fatal(err)
		}
		conv := gated.conv
		t.Cleanup(func() {
			go func() {
				for range conv.conversation.Events() {
				}
			}()
			close(conv.forwarded)
			if err := ctrl.Close(context.Background()); err != nil {
				t.Errorf("close controller: %v", err)
			}
		})
		forward := func() ports.ChatEvent {
			event := nextEvent(t, conv.conversation.Events())
			conv.forwarded <- event
			return event
		}
		if _, err := ctrl.Send(ctx, ports.ChatUserMessage{Text: "first", ClientMessageID: "first"}); err != nil {
			t.Fatal(err)
		}
		state := forward()
		for state.ControllerState != ports.ChatControllerBusy {
			state = forward()
		}
		synctest.Wait()
		if len(prompts) != 1 {
			t.Fatalf("provider received %d initial requests, want 1", len(prompts))
		}
		<-prompts
		queued, err := svc.Send(ctx, session.ID, ports.ChatUserMessage{
			Text: "queued relay", ClientMessageID: "relay", Origin: domain.MessageOriginAutomation, SenderSessionID: "sender",
		})
		if err != nil || queued.State != domain.TurnStateQueued || queued.ProviderTurnID != "" {
			t.Fatalf("relay did not queue: state=%q provider turn=%q err=%v", queued.State, queued.ProviderTurnID, err)
		}
		db, err := sql.Open("sqlite", "file:"+filepath.Join(dir, "ao.db"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = db.Close() })
		if _, err := db.Exec(`CREATE TABLE failed_turn_states (id TEXT NOT NULL);
			CREATE TRIGGER record_failed_turn AFTER UPDATE OF state ON conversation_turns
			WHEN NEW.state = 'failed' AND OLD.state <> NEW.state BEGIN
				INSERT INTO failed_turn_states VALUES (NEW.id);
			END;`); err != nil {
			t.Fatal(err)
		}

		close(finishFirst)
		if event := forward(); event.Kind != ports.ChatEventAccountChanged {
			t.Fatalf("before completion: got %q, want account recovery", event.Kind)
		}
		synctest.Wait()
		conv.handleNotification(acpsdk.ClientMethodSessionUpdate, json.RawMessage(`{"sessionId":"`+conv.ProviderConversationID()+`","update":{"sessionUpdate":"async_task_spawned","asyncTaskId":"background","taskType":"command"}}`))
		if task, ok := conv.backgroundObserved.Get("background"); !ok || task.State != "running" {
			t.Fatalf("background task was not recorded at the completion boundary: %+v", task)
		}
		conv.mu.Lock()
		active := conv.activeTurn
		conv.mu.Unlock()
		if active != "" {
			t.Errorf("completion blocked on publication while activeTurn = %q, want a sendable slot", active)
		}
		if event := forward(); event.Kind != ports.ChatEventTurnCompleted {
			t.Fatalf("got %q, want completion", event.Kind)
		}
		synctest.Wait()
		beforeReady, err := st.TurnByID(ctx, queued.ID)
		if err != nil || beforeReady.State.Terminal() || beforeReady.ProviderTurnID == "" {
			t.Fatalf("relay after completion drain: state=%q provider turn=%q error=%q read error=%v",
				beforeReady.State, beforeReady.ProviderTurnID, beforeReady.ErrorMessage, err)
		}
		completed := forward()
		for completed.Kind != ports.ChatEventTurnCompleted || completed.ProviderTurnID != beforeReady.ProviderTurnID {
			completed = forward()
		}
		synctest.Wait()
		settled, err := st.TurnByID(ctx, queued.ID)
		if err != nil || settled.State != domain.TurnStateCompleted || settled.ProviderTurnID != beforeReady.ProviderTurnID {
			t.Fatalf("original relay row was not completed: %+v, err=%v", settled, err)
		}
		if got := len(prompts); got != 1 {
			t.Fatalf("provider received %d requests after the initial prompt, want 1", got)
		}
		request := <-prompts
		if request.MessageId == nil || *request.MessageId != "relay" || len(request.Prompt) != 1 ||
			request.Prompt[0].Text == nil || request.Prompt[0].Text.Text != "queued relay" {
			t.Fatalf("provider received a different request: %+v", request)
		}
		var failedTransitions int
		if err := db.QueryRow(`SELECT count(*) FROM failed_turn_states WHERE id = ?`, queued.ID).Scan(&failedTransitions); err != nil {
			t.Fatal(err)
		}
		if failedTransitions != 0 {
			t.Fatalf("relay entered failed state %d times", failedTransitions)
		}
	})
}

type completionGateDriver struct {
	*Driver
	conv *completionGateConversation
}

type completionGateRegistry struct{ driver *completionGateDriver }

func (r completionGateRegistry) Driver(_ domain.AgentHarness) (ports.ChatDriver, error) {
	return r.driver, nil
}

func (r completionGateRegistry) SupportsChat(_ domain.AgentHarness) bool { return true }

func (d *completionGateDriver) Start(ctx context.Context, cfg ports.ChatStartConfig) (ports.ChatConversation, error) {
	opened, err := d.Driver.Start(ctx, cfg)
	if err != nil {
		return nil, err
	}
	conv := opened.(*conversation)
	conv.eventMu.Lock()
	defer conv.eventMu.Unlock()
	forwarded := make(chan ports.ChatEvent, cap(conv.events))
	for len(conv.events) > 0 {
		forwarded <- <-conv.events
	}
	conv.events = make(chan ports.ChatEvent)
	d.conv = &completionGateConversation{conversation: conv, forwarded: forwarded}
	return d.conv, nil
}

type completionGateConversation struct {
	*conversation
	forwarded chan ports.ChatEvent
}

func (c *completionGateConversation) Events() <-chan ports.ChatEvent { return c.forwarded }

func TestControllerReadyReleasesActiveTurn(t *testing.T) {
	conv := &conversation{
		sessionID:  "session-1",
		activeTurn: "turn-1",
		events:     make(chan ports.ChatEvent),
		log:        slog.New(slog.DiscardHandler),
	}
	done := make(chan struct{})
	go func() {
		conv.finishPrompt("turn-1", acpsdk.PromptResponse{
			StopReason: acpsdk.StopReasonEndTurn,
			Meta:       map[string]any{persistenthost.ACPEventIDMetaKey: "terminal-event-1"},
		}, nil)
		close(done)
	}()

	account := nextEvent(t, conv.Events())
	if account.Kind != ports.ChatEventAccountChanged {
		t.Fatalf("first event = %#v, want account recovery", account)
	}
	deadline := time.Now().Add(time.Second)
	for {
		conv.mu.Lock()
		if conv.terminalEventID == "terminal-event-1" {
			break
		}
		conv.mu.Unlock()
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for terminal event correlation")
		}
		runtime.Gosched()
	}
	completed := nextEvent(t, conv.Events())
	if completed.Kind != ports.ChatEventTurnCompleted {
		conv.mu.Unlock()
		t.Fatalf("second event = %#v, want turn completion", completed)
	}
	readyEvents := make(chan ports.ChatEvent, 1)
	go func() { readyEvents <- <-conv.Events() }()
	select {
	case ready := <-readyEvents:
		active := conv.activeTurn
		conv.mu.Unlock()
		if ready.Kind == ports.ChatEventControllerState && ready.ControllerState == ports.ChatControllerReady && active != "" {
			t.Fatalf("ControllerReady emitted while activeTurn = %q", active)
		}
	case <-time.After(20 * time.Millisecond):
		// The turn-state transition is correctly waiting for the mutex, so Ready
		// cannot be observable until activeTurn has been released.
		conv.mu.Unlock()
		select {
		case ready := <-readyEvents:
			if ready.Kind != ports.ChatEventControllerState || ready.ControllerState != ports.ChatControllerReady {
				t.Fatalf("third event = %#v, want controller ready", ready)
			}
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for ControllerReady")
		}
	}
	if _, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "next"}); err != nil {
		t.Fatalf("SendTurn after ControllerReady: %v", err)
	}
	<-done
}

func TestEmptyTurnNoticeOnlyOnSuccessfulEmptyTurn(t *testing.T) {
	for _, tc := range []struct {
		name       string
		output     *ports.ChatEvent
		stopReason acpsdk.StopReason
		err        error
		compaction bool
		wantNotice bool
	}{
		{name: "empty", stopReason: acpsdk.StopReasonEndTurn, wantNotice: true},
		{name: "message", output: &ports.ChatEvent{Kind: ports.ChatEventMessageDelta, ProviderTurnID: "turn-1", Delta: "hello"}, stopReason: acpsdk.StopReasonEndTurn},
		{name: "tool only", output: &ports.ChatEvent{Kind: ports.ChatEventActivityCompleted, ProviderTurnID: "turn-1", ActivityKind: domain.ActivityKindCommand}, stopReason: acpsdk.StopReasonEndTurn},
		{name: "reported error", output: &ports.ChatEvent{Kind: ports.ChatEventError, ProviderTurnID: "turn-1"}, stopReason: acpsdk.StopReasonEndTurn},
		{name: "failed", stopReason: acpsdk.StopReasonEndTurn, err: errors.New("provider failed")},
		{name: "cancelled", stopReason: acpsdk.StopReasonCancelled},
		{name: "compaction", stopReason: acpsdk.StopReasonEndTurn, compaction: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conv := &conversation{
				sessionID: "session-1", activeTurn: "turn-1", emptyTurnNotice: "Cline returned no response.",
				events: make(chan ports.ChatEvent, 8), log: slog.New(slog.DiscardHandler),
			}
			if tc.compaction {
				conv.compactingTurnID = "turn-1"
			}
			if tc.output != nil {
				conv.emit(*tc.output)
			}
			conv.finishPrompt("turn-1", acpsdk.PromptResponse{StopReason: tc.stopReason}, tc.err)

			var noticeCount, accountCount int
			for len(conv.events) > 0 {
				event := <-conv.events
				if event.Kind == ports.ChatEventActivityCompleted && event.ActivityKind == domain.ActivityKindSystem {
					noticeCount++
					if event.Summary != conv.emptyTurnNotice || event.ProviderTurnID != "turn-1" || event.ProviderItemID == "" {
						t.Fatalf("notice = %#v", event)
					}
				}
				if event.Kind == ports.ChatEventAccountChanged {
					accountCount++
				}
			}
			if got := noticeCount == 1; got != tc.wantNotice {
				t.Fatalf("notice count = %d, want notice %v", noticeCount, tc.wantNotice)
			}
			if tc.wantNotice && accountCount != 0 {
				t.Fatalf("empty turn emitted %d account recovery events", accountCount)
			}
		})
	}
}

func TestEmptyTurnNoticeRequiresConfiguredBinding(t *testing.T) {
	conv := &conversation{
		sessionID: "session-1", activeTurn: "turn-1",
		events: make(chan ports.ChatEvent, 8), log: slog.New(slog.DiscardHandler),
	}
	conv.finishPrompt("turn-1", acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil)
	for len(conv.events) > 0 {
		if event := <-conv.events; event.Kind == ports.ChatEventActivityCompleted && event.ActivityKind == domain.ActivityKindSystem {
			t.Fatalf("unconfigured binding emitted empty-turn notice: %#v", event)
		}
	}
}

func TestACPDriverPromptResponseFailure(t *testing.T) {
	for _, tc := range []struct {
		name     string
		category string
		title    string
		details  string
		actions  []any
		reauth   bool
	}{
		{"subscription", "access", "This account does not have access to Claude Code.", "Choose an eligible plan to continue.", nil, false},
		{"authentication", "access", "Your login has expired.", "Run /login to sign in again.", []any{"login"}, true},
		{"quota", "limit", "Usage limit reached", "Resets at 10:00 tomorrow.", nil, false},
		{"rate limit", "limit", "Too many requests", "Retry after 30 seconds.", []any{"retry"}, false},
		{"network", "connection", "Connection closed", "", []any{"new_session"}, false},
		{"unknown category", "future-category", "任意のエラー 👋", "line one\nline two\nhttps://example.com/help", []any{nil, map[string]any{"login": true}}, false},
		{"duplicate detail", "service", "Provider unavailable", "Provider unavailable", nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			authRejected := 0
			authRecovered := 0
			meta := testPromptFailureMeta(map[string]any{
				"id": "incident-1", "revision": 1, "category": tc.category,
				"severity": "error", "title": tc.title, "details": tc.details, "actions": tc.actions,
			})
			meta[persistenthost.ACPEventIDMetaKey] = "terminal-event-1"
			agent := &fakeAgent{promptResponse: &acpsdk.PromptResponse{
				StopReason: acpsdk.StopReasonEndTurn, Meta: meta,
				Usage: &acpsdk.Usage{InputTokens: 12, OutputTokens: 3, TotalTokens: 15},
			}}
			driver := New(Config{
				Harness:      domain.HarnessClaudeCode,
				Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
				Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
				PromptResponseFailure: func(response acpsdk.PromptResponse, _ string) error {
					return promptResponseFailure(response.Meta)
				},
				OnAuthRejected: func() {
					authRejected++
				},
			}, slog.New(slog.NewTextHandler(io.Discard, nil)))
			driver.useTestProcess(fakeSpawn(agent))
			opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer opened.Close()
			_ = nextEvent(t, opened.Events())
			for attempt := 0; attempt < 2; attempt++ {
				ref, err := opened.SendTurn(context.Background(), ports.ChatUserMessage{Text: "hello"})
				if err != nil {
					t.Fatal(err)
				}
				if err := opened.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
					t.Fatal(err)
				}
				var usagesSeen, completionsSeen int
				for {
					event := nextEvent(t, opened.Events())
					switch event.Kind {
					case ports.ChatEventError:
						t.Fatalf("terminal failure emitted a second timeline event: %#v", event)
					case ports.ChatEventAccountChanged:
						if event.Account == nil || !event.Account.ReauthRecovered || attempt != 1 {
							t.Fatalf("unexpected account event: %#v", event)
						}
						authRecovered++
					case ports.ChatEventUsage:
						usagesSeen++
						if event.Usage == nil || event.Usage.TotalTokens != 15 {
							t.Fatalf("usage = %#v", event)
						}
					case ports.ChatEventTurnCompleted:
						completionsSeen++
						want := domain.TurnStateFailed
						if attempt == 1 {
							want = domain.TurnStateCompleted
						}
						if event.TurnState != want || event.ProviderTurnID != ref.ProviderTurnID {
							t.Fatalf("completion = %#v", event)
						}
						if attempt == 0 && event.ProviderEventID != "terminal-event-1" {
							t.Fatalf("lost host event ID: %#v", event)
						}
						if attempt == 0 {
							wantMessage := tc.title
							if tc.details != "" && tc.details != tc.title {
								wantMessage += "\n\n" + tc.details
							}
							if event.Err == nil || event.Err.Error() != wantMessage || errors.Is(event.Err, ports.ErrChatAuthRequired) != tc.reauth {
								t.Fatalf("completion error = %#v; want %q (reauth=%v)", event.Err, wantMessage, tc.reauth)
							}
						} else if event.Err != nil {
							t.Fatalf("successful completion retained prior failure: %#v", event.Err)
						}
					}
					if event.Kind == ports.ChatEventControllerState && event.ControllerState == ports.ChatControllerReady {
						break
					}
				}
				wantUsage := 1
				if attempt == 1 {
					wantUsage = 0
				}
				if usagesSeen != wantUsage || completionsSeen != 1 {
					t.Fatalf("events: usage=%d completions=%d", usagesSeen, completionsSeen)
				}
				// A successful follow-up must not inherit the preceding error.
				agent.mu.Lock()
				agent.promptResponse = &acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}
				agent.mu.Unlock()
			}
			wantAuthRejected := 0
			if tc.reauth {
				wantAuthRejected = 1
			}
			if authRejected != wantAuthRejected {
				t.Fatalf("auth cache invalidations = %d, want %d", authRejected, wantAuthRejected)
			}
			if authRecovered != 1 {
				t.Fatalf("auth recovery signals = %d, want 1", authRecovered)
			}
		})
	}
}

func testPromptFailureMeta(failure map[string]any) map[string]any {
	return map[string]any{"jetbrains": map[string]any{"air": map[string]any{
		"version": float64(1), "sessionFailure": failure,
	}}}
}

func TestPromptFailureLetsTurnSettlementCloseActiveRetry(t *testing.T) {
	for _, tc := range []struct {
		name, incident string
		recovered      bool
		promptErr      error
	}{
		{"same incident", "failure-1", false, nil},
		{"provider advances incident ID", "earlier-warning", false, nil},
		{"already recovered", "failure-1", true, nil},
		{"RPC failure", "failure-1", false, errors.New("connection closed")},
		{"cancelled RPC", "failure-1", false, context.Canceled},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conv := &conversation{
				activeTurn: "turn-1", events: make(chan ports.ChatEvent, 16), log: slog.New(slog.DiscardHandler),
				promptResponseFailure: func(response acpsdk.PromptResponse, _ string) error { return promptResponseFailure(response.Meta) },
			}
			_, ok := conv.sessionFailureEvent("turn-1", "", testPromptFailureMeta(map[string]any{
				"id": tc.incident, "severity": "warning", "title": "Retrying",
			}))
			if !ok {
				t.Fatal("missing retry activity")
			}
			if tc.recovered {
				conv.completeProviderFailure("turn-1", conv.emit)
			}
			conv.finishPrompt("turn-1", acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn, Meta: testPromptFailureMeta(map[string]any{
				"id": "failure-1", "severity": "error", "title": "Provider unavailable",
			})}, tc.promptErr)
			close(conv.events)
			completions := 0
			for event := range conv.events {
				if event.Kind == ports.ChatEventActivityCompleted {
					completions++
				}
			}
			want := 0
			if tc.recovered {
				want = 1
			}
			if completions != want {
				t.Fatalf("retry completions = %d, want %d", completions, want)
			}

		})
	}
}

func TestPromptResponseFailureIgnoresNonErrors(t *testing.T) {
	for _, tc := range []struct {
		name string
		meta map[string]any
	}{
		{"absent", nil},
		{"wrong namespace type", map[string]any{"jetbrains": "error"}},
		{"missing version", map[string]any{"jetbrains": map[string]any{"air": map[string]any{"sessionFailure": map[string]any{"id": "1", "title": "error", "severity": "error"}}}}},
		{"warning", testPromptFailureMeta(map[string]any{"id": "1", "title": "Trying again", "severity": "warning"})},
		{"unknown severity", testPromptFailureMeta(map[string]any{"id": "1", "title": "Notice", "severity": "future"})},
		{"missing severity", testPromptFailureMeta(map[string]any{"id": "1", "title": "Notice"})},
		{"missing id", testPromptFailureMeta(map[string]any{"title": "Failure", "severity": "error"})},
		{"blank title", testPromptFailureMeta(map[string]any{"id": "1", "title": " \n ", "severity": "error"})},
		{"invalid title", testPromptFailureMeta(map[string]any{"id": "1", "title": []any{"error"}, "severity": "error"})},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if failure := promptResponseFailure(tc.meta); failure != nil {
				t.Fatalf("failure=%#v", failure)
			}
		})
	}
}

func TestRetryEpisodesKeepRecoveredDiagnosticsAndReplayIdentity(t *testing.T) {
	for range 2 { // Replaying the same host events reconstructs the same row IDs.
		conv := &conversation{
			activeTurn: "turn-1", events: make(chan ports.ChatEvent, 16), log: slog.New(slog.DiscardHandler),
			promptResponseFailure: func(response acpsdk.PromptResponse, _ string) error { return promptResponseFailure(response.Meta) },
		}
		meta := testPromptFailureMeta(map[string]any{"id": "reused-incident", "severity": "warning", "title": "Retrying"})
		first, _ := conv.sessionFailureEvent("turn-1", "host:1", meta)
		attempt, _ := conv.sessionFailureEvent("turn-1", "host:2", meta)
		conv.completeProviderFailure("turn-1", conv.emit)
		second, _ := conv.sessionFailureEvent("turn-1", "host:4", meta)
		if first.ProviderItemID != "session-failure:host:1" || attempt.ProviderItemID != first.ProviderItemID || second.ProviderItemID != "session-failure:host:4" {
			t.Fatalf("episode identities: first=%q attempt=%q second=%q", first.ProviderItemID, attempt.ProviderItemID, second.ProviderItemID)
		}
		conv.finishPrompt("turn-1", acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn, Meta: testPromptFailureMeta(map[string]any{
			"id": "reused-incident", "severity": "error", "title": "Failed",
		})}, nil)
		close(conv.events)
		var settled []string
		for event := range conv.events {
			if event.Kind == ports.ChatEventActivityCompleted {
				settled = append(settled, event.ProviderItemID)
			}
		}
		if len(settled) != 1 || settled[0] != first.ProviderItemID {
			t.Fatalf("recovered diagnostic lost: %#v", settled)
		}

	}
}

func TestTurnHooksSeeTheModelTheTurnStartedWith(t *testing.T) {
	for _, tc := range []struct {
		name      string
		turnModel string
		want      string
	}{
		{name: "model changed mid-turn", turnModel: "model-A", want: "model-A"},
		// A turn reattached after a restart has no recorded model; the current
		// selection is not evidence of what it ran on.
		{name: "reattached turn", want: ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var failureModel, servedSelected string
			servedCalled := false
			conv := &conversation{
				sessionID: "session-1", activeTurn: "turn-1",
				events: make(chan ports.ChatEvent, 16), log: slog.New(slog.DiscardHandler),
				configOptions: []ports.ChatConfigOption{{
					ID: "model", Type: ports.ChatConfigOptionSelect,
					// The user switched to B while the turn was still running on A.
					Current: ports.ChatConfigOptionValue{Select: "model-B"},
				}},
				promptResponseFailure: func(_ acpsdk.PromptResponse, model string) error {
					failureModel = model
					return nil
				},
				servedModel: func(_ context.Context, _, selected string) (string, string) {
					servedCalled = true
					servedSelected = selected
					return "", ""
				},
			}
			if tc.turnModel != "" {
				conv.turnModelID, conv.turnModel = "turn-1", tc.turnModel
			}
			conv.finishPrompt("turn-1", acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil)
			if failureModel != tc.want {
				t.Fatalf("promptResponseFailure model = %q, want %q", failureModel, tc.want)
			}
			if tc.want == "" && servedCalled {
				t.Fatalf("servedModel called for a turn with no recorded model (selected %q)", servedSelected)
			}
			if tc.want != "" && servedSelected != tc.want {
				t.Fatalf("servedModel selected = %q, want %q", servedSelected, tc.want)
			}
		})
	}
}

func TestModelSwitchRefusesWhatTheBindingRejects(t *testing.T) {
	rejected := errors.New("requires a newer CLI")
	var checked []string
	conv := &conversation{
		sessionID: "session-1", events: make(chan ports.ChatEvent, 16), log: slog.New(slog.DiscardHandler),
		configOptions: []ports.ChatConfigOption{{
			ID: "model", Type: ports.ChatConfigOptionSelect,
			Current: ports.ChatConfigOptionValue{Select: "model-old"},
			Choices: []ports.ChatConfigOptionChoice{{Value: "model-old"}, {Value: "model-new"}},
		}},
		validateModel: func(_ context.Context, model string) error {
			checked = append(checked, model)
			if model == "model-new" {
				return rejected
			}
			return nil
		},
	}
	ctx := context.Background()
	_, err := conv.SetConfigOption(ctx, "model", ports.ChatConfigOptionValue{Select: "model-new"})
	if !errors.Is(err, ports.ErrChatConfigOptionInvalid) || !errors.Is(err, rejected) {
		t.Fatalf("SetConfigOption error = %v, want the binding's rejection as an invalid option", err)
	}
	if _, err := conv.SendTurn(ctx, ports.ChatUserMessage{Text: "hi", Settings: ports.ChatTurnSettings{Model: "model-new"}}); !errors.Is(err, rejected) {
		t.Fatalf("SendTurn error = %v, want the binding's rejection", err)
	}
	// A session already on the model is not re-checked, so it still opens.
	if err := conv.checkModelSwitch(ctx, "model-old"); err != nil {
		t.Fatalf("current model refused: %v", err)
	}
	if len(checked) != 2 {
		t.Fatalf("validated %v, want only the two switches to model-new", checked)
	}
}

func TestACPReplayedPromptFailure(t *testing.T) {
	meta := testPromptFailureMeta(map[string]any{
		"id": "failure-1", "severity": "error", "title": "Provider rejected this request", "details": "Original provider details",
	})
	for _, cancelled := range []bool{false, true} {
		for _, replay := range []bool{false, true} {
			response := acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn, Meta: meta}
			if cancelled {
				response.StopReason = acpsdk.StopReasonCancelled
			}
			conv := &conversation{
				activeTurn: "durable-turn", events: make(chan ports.ChatEvent, 16),
				log:                   slog.New(slog.NewTextHandler(io.Discard, nil)),
				promptResponseFailure: func(response acpsdk.PromptResponse, _ string) error { return promptResponseFailure(response.Meta) },
			}
			if replay {
				payload, err := json.Marshal(map[string]any{"eventId": "host:1", "result": response})
				if err != nil {
					t.Fatal(err)
				}
				if _, err := conv.HandleExtensionMethod(context.Background(), persistenthost.ACPPromptResultMethod, payload); err != nil {
					t.Fatal(err)
				}
			} else {
				conv.finishPrompt("durable-turn", response, nil)
			}
			close(conv.events)
			var completions int
			for event := range conv.events {
				if event.Kind == ports.ChatEventError {
					t.Fatalf("terminal failure emitted a second timeline event: %#v", event)
				}
				if event.Kind == ports.ChatEventTurnCompleted {
					completions++
					want := domain.TurnStateFailed
					if cancelled {
						want = domain.TurnStateInterrupted
					}
					if event.TurnState != want {
						t.Fatalf("cancelled=%v replay=%v: completion=%#v", cancelled, replay, event)
					}
					if replay && event.ProviderEventID != "host:1" {
						t.Fatalf("lost replay identity: %#v", event)
					}
					if cancelled {
						if event.Err != nil {
							t.Fatalf("cancelled completion has error: %#v", event)
						}
					} else {
						if event.Err == nil || event.Err.Error() != "Provider rejected this request\n\nOriginal provider details" {
							t.Fatalf("lost failure detail: %#v", event)
						}
					}
				}
			}
			if completions != 1 {
				t.Fatalf("cancelled=%v replay=%v: completions=%d", cancelled, replay, completions)
			}
		}
	}
}

// promptResponseFailure is a test binding used to exercise the generic
// provider callback without placing Claude's vendor contract in production ACP
// code.
func promptResponseFailure(meta map[string]any) error {
	failure := sessionFailure(meta)
	if failure["severity"] != "error" {
		return nil
	}
	title, _ := failure["title"].(string)
	details, _ := failure["details"].(string)
	var cause error
	if actions, ok := failure["actions"].([]any); ok {
		for _, action := range actions {
			if action == "login" {
				cause = ports.ErrChatAuthRequired
			}
		}
	}
	return ports.NewChatProviderFailure(title, details, cause)
}

func TestClaudeUsageLimitResetFromRateLimitEvents(t *testing.T) {
	now := time.Date(2026, 11, 8, 12, 10, 0, 0, time.UTC)
	fiveHour := now.Add(40 * time.Minute)
	weekly := now.Add(72 * time.Hour)
	info := func(status, kind string, reset time.Time, extra map[string]any) map[string]any {
		value := map[string]any{"status": status, "rateLimitType": kind}
		if !reset.IsZero() {
			value["resetsAt"] = float64(reset.Unix())
		}
		for key, item := range extra {
			value[key] = item
		}
		return map[string]any{"_claude/rateLimit": value}
	}
	for _, tc := range []struct {
		name   string
		events []map[string]any
		want   time.Time
	}{
		{"none", nil, time.Time{}},
		{"allowed only", []map[string]any{info("allowed_warning", "five_hour", fiveHour, nil)}, time.Time{}},
		{"rejected", []map[string]any{info("rejected", "five_hour", fiveHour, nil)}, fiveHour},
		{"rejected then allowed", []map[string]any{info("rejected", "five_hour", fiveHour, nil), info("allowed", "five_hour", fiveHour, nil)}, time.Time{}},
		{"overage allowed", []map[string]any{info("rejected", "five_hour", fiveHour, map[string]any{"overageStatus": "allowed"})}, time.Time{}},
		{"using overage", []map[string]any{info("rejected", "five_hour", fiveHour, map[string]any{"isUsingOverage": true})}, time.Time{}},
		{"latest of two windows", []map[string]any{info("rejected", "five_hour", fiveHour, nil), info("rejected", "seven_day", weekly, nil)}, weekly},
		{"one window without reset", []map[string]any{info("rejected", "five_hour", fiveHour, nil), info("rejected", "seven_day", time.Time{}, nil)}, time.Time{}},
		{"expired window dropped", []map[string]any{info("rejected", "five_hour", now.Add(-time.Minute), nil), info("rejected", "seven_day", weekly, nil)}, weekly},
		{"beyond a month", []map[string]any{info("rejected", "seven_day", now.Add(32*24*time.Hour), nil)}, time.Time{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := &conversation{}
			for _, meta := range tc.events {
				c.trackClaudeRateLimit(meta, now)
			}
			got, ok := c.claudeUsageLimitReset(now)
			if ok != !tc.want.IsZero() || !got.Equal(tc.want) {
				t.Fatalf("reset = %v, %v; want %v", got, ok, tc.want)
			}
		})
	}
}

func TestFinishPromptClassifiesCancelledRequestAsInterrupted(t *testing.T) {
	for _, tc := range []struct {
		name      string
		err       error
		wantState domain.TurnState
		wantErr   bool
		stopped   bool
	}{
		{
			name:      "context canceled",
			err:       context.Canceled,
			wantState: domain.TurnStateInterrupted,
		},
		{
			name:      "sdk request cancelled with context canceled",
			err:       acpsdk.NewRequestCancelled(map[string]any{"error": "context canceled"}),
			wantState: domain.TurnStateInterrupted,
		},
		{
			name:      "agent request cancelled -32800",
			err:       &acpsdk.RequestError{Code: -32800, Message: "Request cancelled"},
			wantState: domain.TurnStateInterrupted,
		},
		{
			name:      "sdk internal error with context canceled",
			err:       acpsdk.NewInternalError(map[string]any{"error": "context canceled"}),
			wantState: domain.TurnStateInterrupted,
		},
		{
			name:      "real internal error stays failed",
			err:       acpsdk.NewInternalError(map[string]any{"error": "provider crashed"}),
			wantState: domain.TurnStateFailed,
			wantErr:   true,
		},
		{
			name:      "accepted stop the agent did not confirm",
			err:       acpsdk.NewInternalError(map[string]any{"error": "offline", "details": StopUnconfirmedDetail}),
			wantState: domain.TurnStateFailed,
			wantErr:   true,
			stopped:   true,
		},
		{
			name:      "unconfirmed stop wrapped by the persistent host",
			err:       acpsdk.NewInternalError(map[string]any{"providerData": map[string]any{"details": StopUnconfirmedDetail}}),
			wantState: domain.TurnStateFailed,
			wantErr:   true,
			stopped:   true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conv := &conversation{
				activeTurn: "turn-1",
				events:     make(chan ports.ChatEvent, 16),
				log:        slog.New(slog.DiscardHandler),
			}
			if tc.stopped {
				conv.interrupt = &interruptAttempt{turnID: "turn-1", done: make(chan struct{})}
				close(conv.interrupt.done)
			}
			conv.finishPrompt("turn-1", acpsdk.PromptResponse{}, tc.err)
			close(conv.events)
			var completed *ports.ChatEvent
			for event := range conv.events {
				if event.Kind == ports.ChatEventTurnCompleted {
					ev := event
					completed = &ev
				}
			}
			if completed == nil {
				t.Fatal("missing TurnCompleted event")
			}
			if completed.TurnState != tc.wantState {
				t.Fatalf("TurnState = %q, want %q (err=%v)", completed.TurnState, tc.wantState, completed.Err)
			}
			if (completed.Err != nil) != tc.wantErr {
				t.Fatalf("Err = %v, wantErr = %v", completed.Err, tc.wantErr)
			}
		})
	}
}

type acpFailureSink struct{ events []ports.TelemetryEvent }

func (s *acpFailureSink) Emit(_ context.Context, ev ports.TelemetryEvent) {
	s.events = append(s.events, ev)
}

func (s *acpFailureSink) Close(context.Context) error { return nil }

func TestFailingStopReasonWithoutErrorIsRecorded(t *testing.T) {
	sink := &acpFailureSink{}
	t.Cleanup(failuretelemetry.Install(sink, nil))
	for _, reason := range []acpsdk.StopReason{acpsdk.StopReasonRefusal, acpsdk.StopReasonCancelled, acpsdk.StopReasonEndTurn} {
		conv := &conversation{
			harness: domain.HarnessCodex, sessionID: "session-1", activeTurn: "turn-1",
			events: make(chan ports.ChatEvent, 8), log: slog.New(slog.DiscardHandler),
		}
		conv.finishPrompt("turn-1", acpsdk.PromptResponse{StopReason: reason}, nil)
	}
	if len(sink.events) != 1 || sink.events[0].Name != failuretelemetry.ACPFailed ||
		sink.events[0].Payload["error_code"] != "stop_refusal" || sink.events[0].Payload["stage"] != "session_prompt" {
		t.Fatalf("events = %#v, want one session_prompt failure for the refusal", sink.events)
	}
}

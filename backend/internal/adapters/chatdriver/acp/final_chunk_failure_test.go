package acp

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A turn that ends normally on an inline error chunk fails when the binding's
// FinalChunkFailure recognizes its final top-level agent_message_chunk, while
// preserving chunk boundaries and optionally ignoring synthetic status tool calls.
func TestFinalChunkFailureReadsTheTurnsLastChunk(t *testing.T) {
	tool := func(id string) acpsdk.SessionUpdate {
		return acpsdk.StartToolCall(acpsdk.ToolCallId(id), "read file",
			acpsdk.WithStartKind(acpsdk.ToolKindRead), acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted))
	}
	watchStart := func(id string) acpsdk.SessionUpdate {
		return acpsdk.StartToolCall(acpsdk.ToolCallId(id), "Watching: wait for tests",
			acpsdk.WithStartKind(acpsdk.ToolKindOther))
	}
	watchUpdate := func(id string, status acpsdk.ToolCallStatus) acpsdk.SessionUpdate {
		return acpsdk.UpdateToolCall(acpsdk.ToolCallId(id), acpsdk.WithUpdateStatus(status))
	}
	plan := func() acpsdk.SessionUpdate {
		return acpsdk.UpdatePlan(acpsdk.PlanEntry{Content: "step", Priority: acpsdk.PlanEntryPriorityMedium, Status: acpsdk.PlanEntryStatusPending})
	}
	named := func(id, text string) acpsdk.SessionUpdate {
		update := acpsdk.UpdateAgentMessageText(text)
		update.AgentMessageChunk.MessageId = acpsdk.Ptr(id)
		return update
	}
	nested := func(parent, text string) acpsdk.SessionUpdate {
		update := acpsdk.UpdateAgentMessageText(text)
		update.AgentMessageChunk.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": parent}}
		return update
	}
	for _, tc := range []struct {
		name    string
		updates []acpsdk.SessionUpdate
		want    string // the chunk Match sees
		failed  bool
	}{
		{
			name:    "notice chunk appended after reply preserves chunk boundary",
			updates: []acpsdk.SessionUpdate{acpsdk.UpdateAgentMessageText("Looking at it."), acpsdk.UpdateAgentMessageText("\n\nNOTICE\nsecond line")},
			want:    "\n\nNOTICE\nsecond line",
			failed:  true,
		},
		{
			name:    "streamed quote split across chunks does not match notice prefix",
			updates: []acpsdk.SessionUpdate{acpsdk.UpdateAgentMessageText("The log said:\n\n"), acpsdk.UpdateAgentMessageText("NOTICE")},
			want:    "NOTICE",
		},
		{
			name:    "notice chunk after a tool call",
			updates: []acpsdk.SessionUpdate{acpsdk.UpdateAgentMessageText("Reading."), tool("call-1"), acpsdk.UpdateAgentMessageText("\n\nNOTICE")},
			want:    "\n\nNOTICE",
			failed:  true,
		},
		{
			name:    "reply after a tool call",
			updates: []acpsdk.SessionUpdate{acpsdk.UpdateAgentMessageText("\n\nNOTICE"), tool("call-1"), acpsdk.UpdateAgentMessageText("All done.")},
			want:    "All done.",
		},
		{
			name:    "tool call last clears chunk",
			updates: []acpsdk.SessionUpdate{acpsdk.UpdateAgentMessageText("\n\nNOTICE"), tool("call-1")},
		},
		{
			name: "ignored synthetic watch tool call preserves error chunk",
			updates: []acpsdk.SessionUpdate{
				acpsdk.UpdateAgentMessageText("Working."),
				acpsdk.UpdateAgentMessageText("\n\nNOTICE"),
				watchStart("watch-1"),
				watchUpdate("watch-1", acpsdk.ToolCallStatusInProgress),
				watchUpdate("watch-1", acpsdk.ToolCallStatusCompleted),
			},
			want:   "\n\nNOTICE",
			failed: true,
		},
		{
			name: "ignored synthetic watch tool call followed by recovery reply completes",
			updates: []acpsdk.SessionUpdate{
				acpsdk.UpdateAgentMessageText("\n\nNOTICE"),
				watchStart("watch-1"),
				watchUpdate("watch-1", acpsdk.ToolCallStatusCompleted),
				acpsdk.UpdateAgentMessageText("Recovered after shell finished."),
			},
			want: "Recovered after shell finished.",
		},
		{
			name: "ignored synthetic watch tool call followed by real tool clears chunk",
			updates: []acpsdk.SessionUpdate{
				acpsdk.UpdateAgentMessageText("\n\nNOTICE"),
				watchStart("watch-1"),
				watchUpdate("watch-1", acpsdk.ToolCallStatusCompleted),
				tool("call-2"),
			},
		},
		{
			name:    "named message then a tool call",
			updates: []acpsdk.SessionUpdate{named("m1", "\n\nNOTICE"), tool("call-1")},
		},
		{
			name:    "named message last",
			updates: []acpsdk.SessionUpdate{tool("call-1"), named("m1", "\n\nNOTICE")},
			want:    "\n\nNOTICE",
			failed:  true,
		},
		{
			name:    "plan last",
			updates: []acpsdk.SessionUpdate{acpsdk.UpdateAgentMessageText("\n\nNOTICE"), plan()},
		},
		{
			name:    "notice after a plan",
			updates: []acpsdk.SessionUpdate{plan(), acpsdk.UpdateAgentMessageText("\n\nNOTICE")},
			want:    "\n\nNOTICE",
			failed:  true,
		},
		{
			name:    "reasoning last",
			updates: []acpsdk.SessionUpdate{acpsdk.UpdateAgentMessageText("\n\nNOTICE"), acpsdk.UpdateAgentThoughtText("hmm")},
		},
		{
			name:    "nested subagent message after notice does not clear lastMessageChunk",
			updates: []acpsdk.SessionUpdate{tool("call-1"), acpsdk.UpdateAgentMessageText("\n\nNOTICE"), nested("call-1", "child done")},
			want:    "\n\nNOTICE",
			failed:  true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			agent := &fakeAgent{}
			agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
				for _, update := range tc.updates {
					_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update})
				}
				return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
			}
			var mu sync.Mutex
			var seen []string
			driver := New(Config{
				Harness:      domain.HarnessCursor,
				Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityTools: true},
				Probe:        func(context.Context) error { return nil },
				Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
				FinalChunkFailure: &FinalChunkFailure{
					Match: func(chunk string) error {
						mu.Lock()
						seen = append(seen, chunk)
						mu.Unlock()
						if strings.HasPrefix(chunk, "\n\nNOTICE") {
							return errors.New("NOTICE")
						}
						return nil
					},
					IgnoreToolCall: func(tc acpsdk.SessionUpdateToolCall) bool {
						return strings.HasPrefix(string(tc.ToolCallId), "watch-") && tc.Kind == acpsdk.ToolKindOther
					},
				},
			}, slog.New(slog.NewTextHandler(io.Discard, nil)))
			driver.useTestProcess(fakeSpawn(agent))
			opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer opened.Close()

			turn := startTurn(t, opened, "go")
			events := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool {
				return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == turn
			})
			done := events[len(events)-1]
			mu.Lock()
			defer mu.Unlock()
			if len(seen) != 1 || seen[0] != tc.want {
				t.Fatalf("hook saw %q, want [%q]", seen, tc.want)
			}
			if tc.failed {
				if done.TurnState != domain.TurnStateFailed || done.Err == nil || done.Err.Error() != "NOTICE" {
					t.Fatalf("completion = %v %v, want failed with NOTICE", done.TurnState, done.Err)
				}
			} else if done.TurnState != domain.TurnStateCompleted || done.Err != nil {
				t.Fatalf("completion = %v %v, want completed", done.TurnState, done.Err)
			}
		})
	}
}

// Extension plans published through bridge.UpdatePlan clear the tracked chunk
// just like standard ACP plan updates.
func TestFinalChunkFailureClearedByExtensionUpdatePlan(t *testing.T) {
	var seen []string
	conv := &conversation{
		sessionID:      "session-1",
		activeTurn:     "turn-1",
		messages:       map[string]string{},
		thoughts:       map[string]string{},
		nestedMessages: map[string]nestedMessageState{},
		tools:          map[string]*toolState{},
		events:         make(chan ports.ChatEvent, 16),
		log:            slog.New(slog.DiscardHandler),
		finalChunkFailure: &FinalChunkFailure{
			Match: func(chunk string) error {
				seen = append(seen, chunk)
				if strings.HasPrefix(chunk, "\n\nNOTICE") {
					return errors.New("NOTICE")
				}
				return nil
			},
		},
	}
	if err := conv.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: "session-1",
		Update:    acpsdk.UpdateAgentMessageText("\n\nNOTICE"),
	}); err != nil {
		t.Fatal(err)
	}
	conv.UpdatePlan(&domain.ConversationPlan{Steps: []domain.ConversationPlanStep{{Text: "step", Status: domain.PlanStepPending}}})
	conv.finishPrompt("turn-1", acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil)
	done := collectUntil(t, conv.Events(), func(e ports.ChatEvent) bool {
		return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == "turn-1"
	})
	last := done[len(done)-1]
	if last.TurnState != domain.TurnStateCompleted || last.Err != nil {
		t.Fatalf("completion = %v %v, want completed", last.TurnState, last.Err)
	}
	if len(seen) != 1 || seen[0] != "" {
		t.Fatalf("hook saw %q, want [\"\"]", seen)
	}
}

// The hook does not run for a turn that already failed or was cancelled, and
// compaction summary text does not trigger it.
func TestFinalChunkFailureSkipsTurnsThatDidNotComplete(t *testing.T) {
	for _, tc := range []struct {
		name            string
		stop            acpsdk.StopReason
		responseFailure func(acpsdk.PromptResponse, string) error
	}{
		{name: "cancelled", stop: acpsdk.StopReasonCancelled},
		{name: "refusal", stop: acpsdk.StopReasonRefusal},
		{
			name: "already failed by PromptResponseFailure",
			stop: acpsdk.StopReasonEndTurn,
			responseFailure: func(acpsdk.PromptResponse, string) error {
				return errors.New("response failure")
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			agent := &fakeAgent{}
			agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
				_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: acpsdk.UpdateAgentMessageText("\n\nNOTICE")})
				return acpsdk.PromptResponse{StopReason: tc.stop}, nil
			}
			called := make(chan struct{}, 1)
			driver := New(Config{
				Harness:               domain.HarnessCursor,
				Capabilities:          ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
				Probe:                 func(context.Context) error { return nil },
				Launch:                func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
				PromptResponseFailure: tc.responseFailure,
				FinalChunkFailure: &FinalChunkFailure{
					Match: func(string) error {
						called <- struct{}{}
						return errors.New("NOTICE")
					},
				},
			}, slog.New(slog.NewTextHandler(io.Discard, nil)))
			driver.useTestProcess(fakeSpawn(agent))
			opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer opened.Close()

			turn := startTurn(t, opened, "go")
			events := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool {
				return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == turn
			})
			if done := events[len(events)-1]; done.Err != nil && done.Err.Error() == "NOTICE" {
				t.Fatalf("hook's failure replaced the turn's own outcome: %v", done.Err)
			}
			select {
			case <-called:
				t.Fatal("hook ran for a turn that did not complete")
			default:
			}
		})
	}

	t.Run("compaction summary does not trip hook", func(t *testing.T) {
		var seen []string
		conv := &conversation{
			sessionID:        "session-1",
			activeTurn:       "turn-1",
			compactingTurnID: "turn-1",
			messages:         map[string]string{},
			thoughts:         map[string]string{},
			nestedMessages:   map[string]nestedMessageState{},
			tools:            map[string]*toolState{},
			events:           make(chan ports.ChatEvent, 16),
			log:              slog.New(slog.DiscardHandler),
			finalChunkFailure: &FinalChunkFailure{
				Match: func(chunk string) error {
					seen = append(seen, chunk)
					if strings.HasPrefix(chunk, "\n\nNOTICE") {
						return errors.New("NOTICE")
					}
					return nil
				},
			},
		}
		if err := conv.SessionUpdate(context.Background(), acpsdk.SessionNotification{
			SessionId: "session-1",
			Update:    acpsdk.UpdateAgentMessageText("\n\nNOTICE"),
		}); err != nil {
			t.Fatal(err)
		}
		conv.finishPrompt("turn-1", acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil)
		done := collectUntil(t, conv.Events(), func(e ports.ChatEvent) bool {
			return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == "turn-1"
		})
		last := done[len(done)-1]
		if last.TurnState != domain.TurnStateCompleted || last.Err != nil {
			t.Fatalf("compaction completion = %v %v, want completed", last.TurnState, last.Err)
		}
		if len(seen) != 1 || seen[0] != "" {
			t.Fatalf("hook saw %q, want [\"\"]", seen)
		}
	})
}

// Across a SteerPrompt handoff, FinalChunkFailure reads the final post-steer
// chunk rather than the pre-steer chunk.
func TestFinalChunkFailureAcrossSteerPrompt(t *testing.T) {
	for _, tc := range []struct {
		name      string
		preSteer  string
		postSteer string
		wantFail  bool
	}{
		{name: "recovery after steer completes", preSteer: "\n\nNOTICE", postSteer: "All done.", wantFail: false},
		{name: "notice after steer fails", preSteer: "Starting.", postSteer: "\n\nNOTICE", wantFail: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			agent := newHandoffAgent()
			agent.agentInfo = &acpsdk.Implementation{Name: "prompt-steerer", Version: "1.0.0"}
			defer close(agent.stop)

			origPrompt := agent.customPrompt
			var callMu sync.Mutex
			calls := 0
			var sessionID acpsdk.SessionId
			agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
				callMu.Lock()
				calls++
				callNum := calls
				sessionID = params.SessionId
				callMu.Unlock()
				if callNum == 1 {
					_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{
						SessionId: params.SessionId,
						Update:    acpsdk.UpdateAgentMessageText(tc.preSteer),
					})
				}
				return origPrompt(ctx, params)
			}

			var seenMu sync.Mutex
			var seen []string
			driver := New(Config{
				Harness:      domain.HarnessCursor,
				Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
				Probe:        func(context.Context) error { return nil },
				Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
				SteerPrompt:  testSteerPrompt(2 * time.Second),
				FinalChunkFailure: &FinalChunkFailure{
					Match: func(chunk string) error {
						seenMu.Lock()
						seen = append(seen, chunk)
						seenMu.Unlock()
						if strings.HasPrefix(chunk, "\n\nNOTICE") {
							return errors.New("NOTICE")
						}
						return nil
					},
				},
			}, slog.New(slog.NewTextHandler(io.Discard, nil)))
			driver.useTestProcess(fakeSpawn(agent.fakeAgent))
			opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer opened.Close()

			turn := startTurn(t, opened, "first")
			<-agent.started

			conv := opened.(*conversation)
			if _, err := conv.Steer(context.Background(), turn, ports.ChatUserMessage{Text: "follow up"}); err != nil {
				t.Fatalf("Steer: %v", err)
			}
			<-agent.started
			callMu.Lock()
			sid := sessionID
			callMu.Unlock()
			if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
				SessionId: sid,
				Update:    acpsdk.UpdateAgentMessageText(tc.postSteer),
			}); err != nil {
				t.Fatalf("SessionUpdate: %v", err)
			}
			close(agent.release)

			events := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool {
				return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == turn
			})
			done := events[len(events)-1]
			seenMu.Lock()
			defer seenMu.Unlock()
			if len(seen) != 1 || seen[0] != tc.postSteer {
				t.Fatalf("hook saw %q, want [%q]", seen, tc.postSteer)
			}
			if tc.wantFail {
				if done.TurnState != domain.TurnStateFailed || done.Err == nil || done.Err.Error() != "NOTICE" {
					t.Fatalf("completion = %v %v, want failed with NOTICE", done.TurnState, done.Err)
				}
			} else if done.TurnState != domain.TurnStateCompleted || done.Err != nil {
				t.Fatalf("completion = %v %v, want completed", done.TurnState, done.Err)
			}
		})
	}
}

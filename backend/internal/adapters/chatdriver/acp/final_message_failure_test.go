package acp

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A turn that ends normally on a notice the agent streamed as reply text fails
// when the binding's FinalMessageFailure recognizes its last message, and the
// hook sees only a message nothing came after.
func TestFinalMessageFailureReadsTheTurnsLastMessage(t *testing.T) {
	tool := func(id string) acpsdk.SessionUpdate {
		return acpsdk.StartToolCall(acpsdk.ToolCallId(id), "read file",
			acpsdk.WithStartKind(acpsdk.ToolKindRead), acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted))
	}
	plan := func() acpsdk.SessionUpdate {
		return acpsdk.UpdatePlan(acpsdk.PlanEntry{Content: "step", Priority: acpsdk.PlanEntryPriorityMedium, Status: acpsdk.PlanEntryStatusPending})
	}
	named := func(id, text string) acpsdk.SessionUpdate {
		update := acpsdk.UpdateAgentMessageText(text)
		update.AgentMessageChunk.MessageId = acpsdk.Ptr(id)
		return update
	}
	for _, tc := range []struct {
		name    string
		updates []acpsdk.SessionUpdate
		want    string // the message the hook sees
		failed  bool
	}{
		{
			name:    "notice appended to the reply",
			updates: []acpsdk.SessionUpdate{acpsdk.UpdateAgentMessageText("Looking at it."), acpsdk.UpdateAgentMessageText("\nNOTICE\n")},
			want:    "Looking at it.\nNOTICE\n",
			failed:  true,
		},
		{
			name:    "notice after a tool call",
			updates: []acpsdk.SessionUpdate{acpsdk.UpdateAgentMessageText("Reading."), tool("call-1"), acpsdk.UpdateAgentMessageText("\nNOTICE\n")},
			want:    "\nNOTICE\n",
			failed:  true,
		},
		{
			name:    "reply after a tool call",
			updates: []acpsdk.SessionUpdate{acpsdk.UpdateAgentMessageText("\nNOTICE\n"), tool("call-1"), acpsdk.UpdateAgentMessageText("All done.")},
			want:    "All done.",
		},
		{
			name:    "tool call last",
			updates: []acpsdk.SessionUpdate{acpsdk.UpdateAgentMessageText("\nNOTICE\n"), tool("call-1")},
		},
		{
			name:    "named message then a tool call",
			updates: []acpsdk.SessionUpdate{named("m1", "\nNOTICE\n"), tool("call-1")},
		},
		{
			name:    "named message last",
			updates: []acpsdk.SessionUpdate{tool("call-1"), named("m1", "\nNOTICE\n")},
			want:    "\nNOTICE\n",
			failed:  true,
		},
		{
			name:    "plan last",
			updates: []acpsdk.SessionUpdate{acpsdk.UpdateAgentMessageText("\nNOTICE\n"), plan()},
		},
		{
			name:    "notice after a plan",
			updates: []acpsdk.SessionUpdate{plan(), acpsdk.UpdateAgentMessageText("\nNOTICE\n")},
			want:    "\nNOTICE\n",
			failed:  true,
		},
		{
			name:    "reasoning last",
			updates: []acpsdk.SessionUpdate{acpsdk.UpdateAgentMessageText("\nNOTICE\n"), acpsdk.UpdateAgentThoughtText("hmm")},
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
				Harness:      domain.HarnessAgy,
				Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityTools: true},
				Probe:        func(context.Context) error { return nil },
				Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
				FinalMessageFailure: func(message string) error {
					mu.Lock()
					seen = append(seen, message)
					mu.Unlock()
					if strings.HasSuffix(strings.TrimSpace(message), "NOTICE") {
						return errors.New("NOTICE")
					}
					return nil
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

// The hook does not run for a turn that already failed or was cancelled.
func TestFinalMessageFailureSkipsTurnsThatDidNotComplete(t *testing.T) {
	for _, stop := range []acpsdk.StopReason{acpsdk.StopReasonCancelled, acpsdk.StopReasonRefusal} {
		t.Run(string(stop), func(t *testing.T) {
			agent := &fakeAgent{}
			agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
				_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: acpsdk.UpdateAgentMessageText("\nNOTICE\n")})
				return acpsdk.PromptResponse{StopReason: stop}, nil
			}
			called := make(chan struct{}, 1)
			driver := New(Config{
				Harness:      domain.HarnessAgy,
				Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
				Probe:        func(context.Context) error { return nil },
				Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
				FinalMessageFailure: func(string) error {
					called <- struct{}{}
					return errors.New("NOTICE")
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
}

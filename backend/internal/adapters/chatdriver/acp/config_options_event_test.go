package acp

import (
	"context"
	"io"
	"log/slog"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// The agent's options live in the driver's memory: a new set it pushes (its
// permission mode switched from another client, say) is announced, so the
// controller can tell every client with the chat open to read them again. The
// same set pushed again changes nothing and is not announced.
func TestACPDriverAnnouncesPushedConfigOptions(t *testing.T) {
	agent := &fakeAgent{newConfig: []acpsdk.SessionConfigOption{selectConfigOption("mode", "Mode", "mode", "default", "default", "dontAsk")}}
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
	t.Cleanup(func() { _ = opened.Close() })
	_ = nextEvent(t, opened.Events()) // controller.ready

	agent.mu.Lock()
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		switched := selectConfigOption("mode", "Mode", "mode", "dontAsk", "default", "dontAsk")
		for range 2 {
			_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: acpsdk.SessionUpdate{
				ConfigOptionUpdate: &acpsdk.SessionConfigOptionUpdate{ConfigOptions: []acpsdk.SessionConfigOption{switched}},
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
	announced := 0
	for {
		ev := nextEvent(t, opened.Events())
		if ev.Kind == ports.ChatEventConfigOptions {
			announced++
		}
		if ev.Kind == ports.ChatEventTurnCompleted {
			break
		}
	}
	if announced != 1 {
		t.Fatalf("announced %d times, want once: a new set is announced, the same set again is not", announced)
	}
	options, err := opened.(ports.ChatConfigOptionController).ListConfigOptions(context.Background())
	if err != nil {
		t.Fatalf("ListConfigOptions: %v", err)
	}
	if len(options) != 1 || options[0].Current.Select != "dontAsk" {
		t.Fatalf("options = %+v, want the pushed mode", options)
	}
}

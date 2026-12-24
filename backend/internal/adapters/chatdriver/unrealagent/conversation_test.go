//go:build darwin || linux

package unrealagent

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/unreallabsai/unreal-agent/harness/inbox"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestConversationProtocolMismatchSignalsReadyAndStopped(t *testing.T) {
	hostInput, providerInput := io.Pipe()
	providerOutput, hostOutput := io.Pipe()
	t.Cleanup(func() {
		_ = hostInput.Close()
		_ = hostOutput.Close()
		_ = providerOutput.Close()
	})
	conv := newConversation(providerConfig{}, &persistenthost.Transport{
		Stdin: providerInput, Stdout: providerOutput,
	}, slog.New(slog.DiscardHandler), nil)

	if err := json.NewEncoder(hostOutput).Encode(frame{Version: protocolVersion + 1, Type: "ready"}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	readyErr := conv.waitReady(ctx)
	if readyErr == nil || !strings.Contains(readyErr.Error(), "protocol version") {
		t.Fatalf("waitReady error = %v, want protocol version mismatch", readyErr)
	}

	select {
	case event := <-conv.Events():
		if event.Kind != ports.ChatEventControllerState || event.ControllerState != ports.ChatControllerStopped ||
			event.Err == nil || !strings.Contains(event.Err.Error(), "protocol version") {
			t.Fatalf("stopped event = %#v", event)
		}
	case <-ctx.Done():
		t.Fatal("protocol mismatch emitted no stopped event")
	}
}

func TestInterruptIsRefusedOnlyBeforeTheTurnStops(t *testing.T) {
	for name, tc := range map[string]struct {
		turn    string
		refused bool
	}{
		"another turn is running":      {turn: "turn-2", refused: true},
		"cleanup fails after the stop": {turn: "turn-1"},
	} {
		t.Run(name, func(t *testing.T) {
			hostInput, providerInput := io.Pipe()
			providerOutput, hostOutput := io.Pipe()
			t.Cleanup(func() { _ = hostInput.Close(); _ = hostOutput.Close() })
			cfg := providerConfig{DataDir: t.TempDir(), AOSessionID: "ao-session", ProviderConversationID: "provider-session"}
			journal, err := newEventJournal(providerStatePath(cfg, "journals"), hostOutput)
			if err != nil {
				t.Fatal(err)
			}
			inputs, err := inbox.New(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			runtime := &providerRuntime{
				ctx: t.Context(), cfg: cfg, journal: journal, inputs: inputs, done: make(chan error, 1),
				active: activeTurnState{ProviderTurnID: "turn-1", MessageID: "turn-1"},
			}
			runtime.done <- nil
			// A directory that is not empty cannot be removed as the active turn's file.
			if err := os.MkdirAll(filepath.Join(runtime.activeTurnPath(), "busy"), 0o700); err != nil {
				t.Fatal(err)
			}
			go func() {
				var cmd command
				if json.NewDecoder(hostInput).Decode(&cmd) == nil {
					_ = journal.writeControl(resultFrame(cmd.RequestID, runtime.handleCommand(cmd)))
				}
			}()
			conv := newConversation(cfg, &persistenthost.Transport{Stdin: providerInput, Stdout: providerOutput}, slog.New(slog.DiscardHandler), nil)
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			err = conv.Interrupt(ctx, tc.turn)
			if err == nil || ctx.Err() != nil || errors.Is(err, ports.ErrChatInterruptRefused) != tc.refused {
				t.Fatalf("Interrupt = %v, want refused: %v", err, tc.refused)
			}
			if stopped := journal.hasTurnCompletion("turn-1"); stopped == tc.refused {
				t.Fatalf("turn stopped = %v, want %v", stopped, !tc.refused)
			}
		})
	}
}

func TestForegroundOnlyUnrealDoesNotAdvertiseBackgroundTasks(t *testing.T) {
	if _, ok := any(&conversation{}).(ports.ChatBackgroundTaskInspector); ok {
		t.Fatal("foreground-only Unreal conversation exposes background tasks")
	}
}

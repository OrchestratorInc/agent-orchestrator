package bridgeacp

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// TestMain lets the test binary stand in for `ao chat-host` and `ao chat-bridge`.
func TestMain(m *testing.M) {
	if dir := os.Getenv(fakePerplexityEnv); dir != "" {
		os.Exit(runFakePerplexity(dir, os.Args[1:]))
	}
	if len(os.Args) > 1 && os.Args[1] == Command {
		os.Exit(serveFromArgs(os.Args[2:]))
	}
	if len(os.Args) >= 7 && os.Args[1] == "chat-host" {
		os.Exit(runChatHost(os.Args))
	}
	os.Exit(m.Run())
}

func serveFromArgs(args []string) int {
	flags := flag.NewFlagSet(Command, flag.ContinueOnError)
	harness := flags.String("harness", "", "")
	provider := flags.String("provider", "", "")
	stateDir := flags.String("state-dir", "", "")
	model := flags.String("model", "", "")
	mode := flags.String("mode", "", "")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	recipe, err := RecipeFor(domain.AgentHarness(*harness))
	if err != nil {
		return 2
	}
	err = Serve(context.Background(), ServeConfig{
		Recipe: recipe, Provider: *provider, StateDir: *stateDir, Model: *model, Mode: ports.PermissionMode(*mode),
	}, os.Stdin, os.Stdout)
	if err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return 0
}

func runChatHost(args []string) int {
	protocol := persistenthost.ProtocolRaw
	fingerprint := ""
	separator := 5
	if args[5] == string(persistenthost.ProtocolACP) {
		protocol = persistenthost.ProtocolACP
		if len(args) > 6 {
			fingerprint = args[6]
		}
		separator = 7
	}
	if len(args) <= separator || args[separator] != "--" {
		return 2
	}
	err := persistenthost.Run(context.Background(), persistenthost.Config{
		SessionID: args[2], DataDir: args[3], Workdir: args[4],
		Env: os.Environ(), Argv: args[separator+1:], Protocol: protocol,
		OwnershipFingerprint: fingerprint,
	})
	if err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return 0
}

func waitFor(t *testing.T, events <-chan ports.ChatEvent, match func(ports.ChatEvent) bool) []ports.ChatEvent {
	t.Helper()
	var seen []ports.ChatEvent
	deadline := time.After(30 * time.Second)
	for {
		select {
		case event, ok := <-events:
			if !ok {
				t.Fatalf("event stream closed; saw %#v", seen)
			}
			seen = append(seen, event)
			if match(event) {
				return seen
			}
		case <-deadline:
			t.Fatalf("timed out; saw %#v", seen)
		}
	}
}

func deltas(events []ports.ChatEvent) string {
	var b strings.Builder
	for _, event := range events {
		if event.Kind == ports.ChatEventMessageDelta {
			b.WriteString(event.Delta)
		}
	}
	return b.String()
}

// TestAOChatTransportDrivesTheBridge runs AO's real ACP Chat driver against the
// bridge, through the persistent chat host, with a fake headless provider.
func TestAOChatTransportDrivesTheBridge(t *testing.T) {
	provider, argvLog := fakeProvider(t, streamJSONTurn)
	recipe, _ := RecipeFor(domain.HarnessAmp)
	executable := func() (string, error) { return os.Args[0], nil }
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	plugin := fakePlugin{binary: provider, auth: ports.AgentAuthStatusAuthorized}
	dataDir, workspace := t.TempDir(), t.TempDir()

	driver := newDriver(recipe, plugin, executable, log)
	if _, err := driver.Probe(context.Background()); err != nil {
		t.Fatalf("Probe: %v", err)
	}
	conv, err := driver.Start(context.Background(), ports.ChatStartConfig{
		SessionID: "bridge-e2e", DataDir: dataDir, WorkspacePath: workspace,
		Permissions: ports.PermissionModeBypassPermissions, SystemPrompt: "standing rules",
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		if terminator, ok := conv.(ports.ChatProviderTerminator); ok {
			_ = terminator.Terminate()
		}
	})
	ref, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "first"})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if starter, ok := conv.(ports.ChatDeferredTurnStarter); ok {
		if err := starter.StartDeferredTurn(ref.ProviderTurnID); err != nil {
			t.Fatalf("StartDeferredTurn: %v", err)
		}
	}
	events := waitFor(t, conv.Events(), func(e ports.ChatEvent) bool {
		return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == ref.ProviderTurnID
	})
	if got := deltas(events); !strings.Contains(got, "Hi. ") || !strings.Contains(got, "Done.") {
		t.Fatalf("assistant text = %q; events %#v", got, events)
	}
	if last := events[len(events)-1]; last.TurnState != domain.TurnStateCompleted {
		t.Fatalf("turn state = %q", last.TurnState)
	}
	providerID := conv.ProviderConversationID()
	if terminator, ok := conv.(ports.ChatProviderTerminator); ok {
		_ = terminator.Terminate()
	} else {
		_ = conv.Close()
	}

	resumed, err := newDriver(recipe, plugin, executable, log).Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "bridge-e2e-resumed", DataDir: dataDir, WorkspacePath: workspace,
		ProviderConversationID: providerID, Permissions: ports.PermissionModeBypassPermissions,
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer func() {
		if terminator, ok := resumed.(ports.ChatProviderTerminator); ok {
			_ = terminator.Terminate()
		}
	}()
	ref, err = resumed.SendTurn(context.Background(), ports.ChatUserMessage{Text: "second"})
	if err != nil {
		t.Fatalf("SendTurn after resume: %v", err)
	}
	if starter, ok := resumed.(ports.ChatDeferredTurnStarter); ok {
		if err := starter.StartDeferredTurn(ref.ProviderTurnID); err != nil {
			t.Fatalf("StartDeferredTurn: %v", err)
		}
	}
	resumedEvents := waitFor(t, resumed.Events(), func(e ports.ChatEvent) bool {
		return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == ref.ProviderTurnID
	})
	if last := resumedEvents[len(resumedEvents)-1]; last.TurnState != domain.TurnStateCompleted {
		t.Fatalf("resumed turn state = %q", last.TurnState)
	}

	argv, err := os.ReadFile(argvLog)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(argv)), "\n--turn--\n")
	if len(lines) != 2 {
		t.Fatalf("provider ran %d times: %q", len(lines), lines)
	}
	if !strings.Contains(lines[0], "--dangerously-allow-all") || !strings.Contains(lines[0], "standing rules") || !strings.HasSuffix(lines[0], "first") {
		t.Fatalf("first turn argv = %q", lines[0])
	}
	if !strings.HasPrefix(lines[1], "threads continue T-thread ") || !strings.HasSuffix(lines[1], "second") {
		t.Fatalf("resumed turn argv = %q", lines[1])
	}
}

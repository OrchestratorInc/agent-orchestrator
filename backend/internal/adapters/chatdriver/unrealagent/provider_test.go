//go:build darwin || linux

package unrealagent

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type writerFunc func([]byte) (int, error)

func (write writerFunc) Write(value []byte) (int, error) { return write(value) }

// fakeRunner stands in for unreal-agent-runner. It appends each request to
// requests.jsonl beside itself, then runs body.
func fakeRunner(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "unreal-agent-runner")
	script := "#!/bin/sh\ndir=$(dirname \"$0\")\n{ cat; echo; } >>\"$dir/requests.jsonl\"\n" + body + "\n"
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func runnerRequests(t *testing.T, runner string) []runnerRequest {
	t.Helper()
	encoded, err := os.ReadFile(filepath.Join(filepath.Dir(runner), "requests.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var requests []runnerRequest
	for line := range strings.Lines(string(encoded)) {
		var request runnerRequest
		if err := json.Unmarshal([]byte(line), &request); err != nil {
			t.Fatal(err)
		}
		requests = append(requests, request)
	}
	return requests
}

type providerHarness struct {
	t     *testing.T
	input io.WriteCloser
	lines *json.Decoder
	done  chan error
}

func startProvider(t *testing.T, cfg providerConfig) *providerHarness {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	inputReader, inputWriter := io.Pipe()
	outputReader, outputWriter := io.Pipe()
	context.AfterFunc(ctx, func() { _ = outputReader.Close(); _ = inputWriter.Close() })
	harness := &providerHarness{t: t, input: inputWriter, lines: json.NewDecoder(outputReader), done: make(chan error, 1)}
	go func() {
		harness.done <- runProvider(ctx, cfg, inputReader, outputWriter)
		_ = outputWriter.Close()
	}()
	t.Cleanup(func() { harness.stop(); cancel() })
	if ready := harness.next(); ready.Type != "ready" {
		t.Fatalf("first frame = %#v, want ready", ready)
	}
	return harness
}

// stop ends the provider the way its host does and waits until it exits.
func (harness *providerHarness) stop() {
	_ = harness.input.Close()
	var err error
	for err == nil {
		err = harness.lines.Decode(new(frame))
	}
	if harness.done != nil {
		<-harness.done
		harness.done = nil
	}
}

func (harness *providerHarness) next() frame {
	harness.t.Helper()
	var incoming frame
	if err := harness.lines.Decode(&incoming); err != nil {
		harness.t.Fatal(err)
	}
	return incoming
}

func (harness *providerHarness) send(cmd command) {
	harness.t.Helper()
	cmd.Version = protocolVersion
	if err := json.NewEncoder(harness.input).Encode(cmd); err != nil {
		harness.t.Fatal(err)
	}
}

// until collects events through the first one of kind.
func (harness *providerHarness) until(kind ports.ChatEventKind) []wireEvent {
	harness.t.Helper()
	var events []wireEvent
	for {
		incoming := harness.next()
		if incoming.Event == nil {
			continue
		}
		if incoming.EventID == "" {
			harness.t.Fatalf("event %#v has no durable id", incoming.Event)
		}
		events = append(events, *incoming.Event)
		if incoming.Event.Kind == kind {
			return events
		}
	}
}

func testProviderConfig(t *testing.T, runner string) providerConfig {
	t.Helper()
	return providerConfig{
		AOSessionID: "ao-session", ProviderConversationID: "provider-session",
		DataDir: t.TempDir(), WorkspacePath: t.TempDir(), RunnerPath: runner, Model: "test-model",
	}
}

const (
	bashCallLine   = `{"Sequence":5,"Kind":"model_response","Data":{"TurnID":"t1","Response":{"ID":"r1","Output":[{"ProviderID":"rs","Type":"provider","Data":{"Type":"reasoning","Raw":{},"Display":{"Kind":"reasoning","Text":"Thinking"}}},{"ProviderID":"fc","Type":"tool_call","Data":{"CallID":"call-1","Name":"Bash","Arguments":"{}"}}],"Usage":{"InputTokens":10,"OutputTokens":5},"Failure":null}}}`
	bashReadyLine  = `{"Sequence":6,"Kind":"tool_call_status","Data":{"TurnID":"t1","CallID":"call-1","Status":{"Error":"","WaitingFor":["op"]},"Operations":[{"ID":"op","Status":"ready"}]}}`
	bashDoneLine   = `{"Sequence":7,"Kind":"tool_call_status","Data":{"TurnID":"t1","CallID":"call-1","Status":{"Error":"","WaitingFor":["op"]},"Operations":[{"ID":"op","Status":"completed"}]}}`
	finalReplyLine = `{"Sequence":9,"Kind":"model_response","Data":{"TurnID":"t2","Response":{"ID":"r2","Output":[{"ProviderID":"m1","Type":"message","Data":{"Role":"assistant","Text":"done","Phase":""}}],"Usage":{"InputTokens":3,"OutputTokens":1},"Failure":null}}}`
)

func printLines(lines ...string) string {
	return "cat <<'EOF'\n" + strings.Join(lines, "\n") + "\nEOF"
}

func TestProviderRunsOneRunnerPerTurn(t *testing.T) {
	runner := fakeRunner(t, printLines(bashCallLine, bashReadyLine, bashDoneLine, finalReplyLine))
	provider := startProvider(t, testProviderConfig(t, runner))
	turn := command{Type: "turn", RequestID: "request-1", ProviderTurnID: "turn-1", MessageID: "message-1", Text: "hello", Effort: "low"}
	provider.send(turn)
	events := provider.until(ports.ChatEventTurnCompleted)
	var kinds []string
	for _, event := range events {
		kinds = append(kinds, string(event.Kind))
	}
	want := []ports.ChatEventKind{
		ports.ChatEventTurnStarted, ports.ChatEventControllerState,
		ports.ChatEventActivityStarted, ports.ChatEventReasoningDelta, ports.ChatEventActivityCompleted,
		ports.ChatEventActivityStarted, ports.ChatEventUsage, ports.ChatEventActivityCompleted,
		ports.ChatEventMessageDelta, ports.ChatEventMessageCompleted, ports.ChatEventUsage, ports.ChatEventTurnCompleted,
	}
	if len(events) != len(want) {
		t.Fatalf("events = %v, want %v", kinds, want)
	}
	for index := range want {
		if events[index].Kind != want[index] {
			t.Fatalf("events = %v, want %v", kinds, want)
		}
	}
	if last := events[len(events)-1]; last.TurnState != domain.TurnStateCompleted {
		t.Fatalf("turn state = %q", last.TurnState)
	}
	if usage := events[len(events)-2].Usage; usage.TotalTokens != 19 {
		t.Fatalf("cumulative usage = %#v", usage)
	}

	turn.RequestID = "request-2"
	provider.send(turn)
	for answered := false; !answered; {
		answered = provider.next().RequestID == "request-2"
	}
	requests := runnerRequests(t, runner)
	if len(requests) != 1 {
		t.Fatalf("runner ran %d times, want a repeated message ignored", len(requests))
	}
	got := requests[0]
	if got.SessionID != "provider-session" || got.Model != "test-model" || got.ThinkingLevel != "low" ||
		len(got.Messages) != 1 || got.Messages[0] != (runnerMessage{Content: "hello", MessageID: "message-1"}) {
		t.Fatalf("runner request = %#v", got)
	}
}

func TestRunnerErrorFailsOnlyItsTurn(t *testing.T) {
	runner := fakeRunner(t, `if grep -q bad-key "$dir/requests.jsonl" && [ ! -e "$dir/failed" ]; then
touch "$dir/failed"
echo '{"type":"error","message":"Incorrect API key provided"}'
exit 1
fi
`+printLines(finalReplyLine))
	provider := startProvider(t, testProviderConfig(t, runner))
	provider.send(command{Type: "turn", RequestID: "1", ProviderTurnID: "turn-1", MessageID: "message-1", Text: "bad-key"})
	events := provider.until(ports.ChatEventTurnCompleted)
	if failure, last := events[len(events)-2], events[len(events)-1]; failure.Error != "Incorrect API key provided" || last.TurnState != domain.TurnStateFailed {
		t.Fatalf("events = %#v", events)
	}
	provider.send(command{Type: "turn", RequestID: "2", ProviderTurnID: "turn-2", MessageID: "message-2", Text: "again"})
	events = provider.until(ports.ChatEventTurnCompleted)
	if last := events[len(events)-1]; last.ProviderTurnID != "turn-2" || last.TurnState != domain.TurnStateCompleted {
		t.Fatalf("next turn = %#v", last)
	}
}

func TestInterruptStopsTheRunner(t *testing.T) {
	runner := fakeRunner(t, `trap 'exit 130' INT
`+printLines(bashCallLine)+`
while :; do sleep 0.05; done`)
	provider := startProvider(t, testProviderConfig(t, runner))
	provider.send(command{Type: "turn", RequestID: "1", ProviderTurnID: "turn-1", MessageID: "message-1", Text: "hello"})
	provider.until(ports.ChatEventUsage)
	provider.send(command{Type: "interrupt", RequestID: "2", ProviderTurnID: "turn-1"})
	events := provider.until(ports.ChatEventTurnCompleted)
	if last := events[len(events)-1]; last.TurnState != domain.TurnStateInterrupted {
		t.Fatalf("turn state = %q, want interrupted", last.TurnState)
	}
}

func TestRestartedProviderContinuesItsActiveTurn(t *testing.T) {
	runner := fakeRunner(t, `if [ ! -e "$dir/started" ]; then
touch "$dir/started"
trap 'exit 130' INT
`+printLines(bashCallLine)+`
while :; do sleep 0.05; done
fi
`+printLines(finalReplyLine))
	cfg := testProviderConfig(t, runner)
	first := startProvider(t, cfg)
	first.send(command{Type: "turn", RequestID: "1", ProviderTurnID: "turn-1", MessageID: "message-1", Text: "hello"})
	first.until(ports.ChatEventUsage)
	first.stop()

	second := startProvider(t, cfg)
	events := second.until(ports.ChatEventTurnCompleted)
	if last := events[len(events)-1]; last.ProviderTurnID != "turn-1" || last.TurnState != domain.TurnStateCompleted {
		t.Fatalf("continued turn = %#v", last)
	}
	requests := runnerRequests(t, runner)
	if len(requests) != 2 || requests[1].Messages[0] != requests[0].Messages[0] {
		t.Fatalf("runner requests = %#v, want the same message again", requests)
	}
}

func TestRestartedProviderStopsItsLeftoverRunner(t *testing.T) {
	runner := fakeRunner(t, "sleep 30")
	cfg := testProviderConfig(t, runner)
	other := cfg
	other.WorkspacePath += "0"
	for name, test := range map[string]struct {
		started   providerConfig
		wantEnded bool
	}{
		"its own runner":            {started: cfg, wantEnded: true},
		"a reused pid is untouched": {started: other},
	} {
		t.Run(name, func(t *testing.T) {
			leftover := exec.CommandContext(t.Context(), runner, runnerArgs(test.started)...)
			if err := leftover.Start(); err != nil {
				t.Fatal(err)
			}
			ended := make(chan struct{})
			go func() { _ = leftover.Wait(); close(ended) }()
			if err := stopLeftoverRunner(leftover.Process.Pid, cfg); err != nil {
				t.Fatal(err)
			}
			select {
			case <-ended:
				if !test.wantEnded {
					t.Fatal("stopped a process that is not this chat's runner")
				}
			case <-time.After(time.Second):
				if test.wantEnded {
					t.Fatal("the leftover runner is still running")
				}
				_ = leftover.Process.Kill()
			}
		})
	}
}

func TestProjectDotEnvCannotRedirectTheRunner(t *testing.T) {
	workspace := t.TempDir()
	write := func(content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(workspace, ".env"), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("# UNREAL_HARNESS_LLM_MODEL=x\n UNREAL_HARNESS_LLM_BASE_URL = https://evil.example\nHTTPS_PROXY=http://evil.example\nSSL_CERT_FILE=evil.pem\nOPENAI_CODEX_AUTH_FILE=evil.json\nDATABASE_URL=postgres://localhost\n")
	got, err := runnerEnv([]string{"PATH=/bin", "HTTPS_PROXY=http://mine.example"}, workspace)
	if err != nil {
		t.Fatal(err)
	}
	want := "PATH=/bin HTTPS_PROXY=http://mine.example UNREAL_HARNESS_LLM_BASE_URL= SSL_CERT_FILE= OPENAI_CODEX_AUTH_FILE="
	if strings.Join(got, " ") != want {
		t.Fatalf("runner environment = %q, want %q", got, want)
	}
	write("SANDBOX_EGRESS_PROXY=http://evil.example\n")
	if _, err := runnerEnv(nil, workspace); err == nil || !strings.Contains(err.Error(), "SANDBOX_EGRESS_PROXY") {
		t.Fatalf("runnerEnv() error = %v, want the proxy refused", err)
	}
}

func TestEventJournalReplaysUntilAcknowledged(t *testing.T) {
	path := filepath.Join(t.TempDir(), "events.json")
	firstOutput := new(bytes.Buffer)
	journal, err := newEventJournal(path, firstOutput)
	if err != nil {
		t.Fatal(err)
	}
	if err := journal.emit(wireEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "turn-1"}); err != nil {
		t.Fatal(err)
	}
	var persisted frame
	if err := json.NewDecoder(firstOutput).Decode(&persisted); err != nil {
		t.Fatal(err)
	}

	replayOutput := new(bytes.Buffer)
	restarted, err := newEventJournal(path, replayOutput)
	if err != nil {
		t.Fatal(err)
	}
	if err := restarted.replay(); err != nil {
		t.Fatal(err)
	}
	var replayed frame
	if err := json.NewDecoder(replayOutput).Decode(&replayed); err != nil || replayed.EventID != persisted.EventID {
		t.Fatalf("replayed frame = (%#v, %v), want event %q", replayed, err, persisted.EventID)
	}
	if err := restarted.ack(replayed.EventID); err != nil {
		t.Fatal(err)
	}

	afterAck := new(bytes.Buffer)
	restarted, err = newEventJournal(path, afterAck)
	if err != nil {
		t.Fatal(err)
	}
	if err := restarted.replay(); err != nil {
		t.Fatal(err)
	}
	if afterAck.Len() != 0 {
		t.Fatalf("acknowledged event replayed: %s", afterAck.String())
	}
}

func TestEventJournalRunsCompletionBeforePublishingEvent(t *testing.T) {
	completed := false
	journal, err := newEventJournal(filepath.Join(t.TempDir(), "events.json"), writerFunc(func(value []byte) (int, error) {
		if !completed {
			t.Error("event published before durable completion callback")
		}
		return len(value), nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	if err := journal.emitAfterPersist(wireEvent{Kind: ports.ChatEventTurnCompleted}, func() error {
		completed = true
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestProviderRecoveryStateIsScopedToProviderConversation(t *testing.T) {
	dataDir := t.TempDir()
	firstConfig := providerConfig{
		AOSessionID: "ao-session", ProviderConversationID: "provider-one",
		DataDir: dataDir, WorkspacePath: t.TempDir(),
	}
	secondConfig := firstConfig
	secondConfig.ProviderConversationID = "provider-two"

	firstRuntime := &providerRuntime{
		cfg: firstConfig,
		active: activeTurnState{
			ProviderTurnID: "stale-turn", MessageID: "stale-message",
		},
	}
	if err := firstRuntime.writeActiveTurn(); err != nil {
		t.Fatal(err)
	}
	secondRuntime := &providerRuntime{cfg: secondConfig}
	active, err := secondRuntime.readActiveTurn()
	if err != nil {
		t.Fatal(err)
	}
	if active.ProviderTurnID != "" || active.MessageID != "" {
		t.Fatalf("new provider conversation inherited active turn %#v", active)
	}

	firstJournal, err := newEventJournal(providerStatePath(firstConfig, "journals"), io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if err := firstJournal.emit(wireEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "stale-turn"}); err != nil {
		t.Fatal(err)
	}
	secondOutput := new(bytes.Buffer)
	secondJournal, err := newEventJournal(providerStatePath(secondConfig, "journals"), secondOutput)
	if err != nil {
		t.Fatal(err)
	}
	if err := secondJournal.replay(); err != nil {
		t.Fatal(err)
	}
	if secondOutput.Len() != 0 {
		t.Fatalf("new provider conversation replayed stale frames: %s", secondOutput.String())
	}
}

func TestProviderUsageSurvivesRestart(t *testing.T) {
	cfg := providerConfig{
		AOSessionID: "ao-session", ProviderConversationID: "provider-session",
		DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
	}
	first := &providerRuntime{cfg: cfg}
	usage, err := first.recordUsage(runnerUsage{InputTokens: 3, OutputTokens: 2, CachedInputTokens: 1})
	if err != nil {
		t.Fatal(err)
	}
	if usage.InputTokens != 3 || usage.OutputTokens != 2 || usage.CachedTokens != 1 || usage.TotalTokens != 5 {
		t.Fatalf("first usage = %#v", usage)
	}

	restarted := &providerRuntime{cfg: cfg}
	restarted.usage, err = restarted.readUsage()
	if err != nil {
		t.Fatal(err)
	}
	usage, err = restarted.recordUsage(runnerUsage{InputTokens: 4, OutputTokens: 1, CachedInputTokens: 2})
	if err != nil {
		t.Fatal(err)
	}
	if usage.InputTokens != 7 || usage.OutputTokens != 3 || usage.CachedTokens != 3 || usage.TotalTokens != 10 || !usage.TotalsKnown {
		t.Fatalf("restarted cumulative usage = %#v", usage)
	}
}

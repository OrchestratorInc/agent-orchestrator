package acp

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// queuedJournal hands out what was queued, once.
type queuedJournal struct {
	mu      sync.Mutex
	pending []acpsdk.SessionUpdate
	opened  string
}

func (q *queuedJournal) Read(context.Context) []acpsdk.SessionUpdate {
	q.mu.Lock()
	defer q.mu.Unlock()
	out := q.pending
	q.pending = nil
	return out
}

func journalMeta(launch, toolName string) map[string]any {
	claude := map[string]any{"parentToolUseId": launch}
	if toolName != "" {
		claude["toolName"] = toolName
	}
	return map[string]any{"claudeCode": claude}
}

func TestJournaledChildFilesUnderItsLaunchBeforeTheTurnSettles(t *testing.T) {
	journal := &queuedJournal{}
	agent := &fakeAgent{}
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		send := func(update acpsdk.SessionUpdate) {
			if err := agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update}); err != nil {
				t.Errorf("session/update: %v", err)
			}
		}
		send(acpsdk.StartToolCall("0:call_2", "Agent", acpsdk.WithStartStatus(acpsdk.ToolCallStatusPending)))
		// The child works and reports while the call runs; the agent records it
		// only in its own store.
		step := acpsdk.StartToolCall("subagent-tool:agent-0:call_4", "List files",
			acpsdk.WithStartKind(acpsdk.ToolKindExecute), acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted),
			acpsdk.WithStartRawInput(map[string]any{"command": "ls"}))
		step.ToolCall.Meta = journalMeta("0:call_2", "Bash")
		said := acpsdk.UpdateAgentMessageText("Only README.md.")
		messageID := "subagent-message:agent-0:s2"
		said.AgentMessageChunk.MessageId, said.AgentMessageChunk.Meta = &messageID, journalMeta("0:call_2", "")
		report := acpsdk.StartToolCall("subagent-handback:agent-0:1", "SubagentHandback",
			acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted), acpsdk.WithStartRawInput(map[string]any{"message": "Only README.md."}))
		report.ToolCall.Meta = journalMeta("0:call_2", "SubagentHandback")
		journal.mu.Lock()
		journal.pending = []acpsdk.SessionUpdate{step, said, report}
		journal.mu.Unlock()
		send(acpsdk.UpdateToolCall("0:call_2", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
			acpsdk.WithUpdateRawOutput("agent_id: agent-0\nstatus: completed")))
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	driver := New(Config{
		Harness:      domain.HarnessKimi,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityTools: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		SubagentJournal: &SubagentJournal{
			Launch: func(title string, _ any) (string, bool) { return "Agent", title == "Agent" },
			Open: func(_ LaunchConfig, session string) SubagentJournalReader {
				journal.opened = session
				return journal
			},
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	conv := opened.(*conversation)

	startTurn(t, opened, "List the files with a subagent.")
	seen := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool { return e.Kind == ports.ChatEventTurnCompleted })
	turn := seen[len(seen)-1].ProviderTurnID
	if journal.opened == "" {
		t.Fatal("the journal must be opened for the conversation's session")
	}
	launch := conv.providerItemID("0:call_2")
	detailOf := func(e ports.ChatEvent) map[string]any {
		var detail map[string]any
		_ = json.Unmarshal(e.Detail, &detail)
		return detail
	}
	var launchDetail map[string]any
	found := map[string]ports.ChatEvent{}
	for _, e := range seen {
		switch {
		case e.ProviderItemID == launch:
			launchDetail = detailOf(e)
		case e.Summary == "List files", e.Summary == "Subagent response", e.Summary == "SubagentHandback":
			found[e.Summary] = e
		}
	}
	if launchDetail["providerToolName"] != "Agent" {
		t.Fatalf("launch detail = %v; want it listed as an Agent launch", launchDetail)
	}
	for _, summary := range []string{"List files", "Subagent response", "SubagentHandback"} {
		e, ok := found[summary]
		if !ok {
			t.Fatalf("%s never filed before the turn completed", summary)
		}
		if detail := detailOf(e); detail["parentProviderItemId"] != launch || e.ProviderTurnID != turn {
			t.Fatalf("%s = %+v %v; want it under the launch, on its turn", summary, e, detail)
		}
	}
	if detail := detailOf(found["SubagentHandback"]); detail["providerToolName"] != "SubagentHandback" {
		t.Fatalf("hand-back detail = %v", detail)
	}
}

func TestJournalPollNotStartedOnceTheTurnSettles(t *testing.T) {
	conv := newTestConversation()
	conv.activeTurn, conv.sessionID = "turn-1", "s"
	conv.subagentJournal = &SubagentJournal{
		Launch: func(title string, _ any) (string, bool) { return "Agent", title == "Agent" },
		Open:   func(LaunchConfig, string) SubagentJournalReader { return &queuedJournal{} },
	}
	conv.settlingTurn = "turn-1"
	conv.observeJournalLaunch(&toolState{id: "1", title: "Agent"})
	if conv.journal != nil && conv.journal.stop != nil {
		t.Fatal("a launch seen while the turn settles must not start a poll")
	}
	// The next turn polls again.
	conv.activeTurn = "turn-2"
	conv.observeJournalLaunch(&toolState{id: "2", title: "Agent"})
	if conv.journal == nil || conv.journal.stop == nil {
		t.Fatal("a launch on the next turn must start the poll")
	}
	conv.drainSubagentJournal()
}

func TestJournalNotReadWithoutALaunch(t *testing.T) {
	conv := newTestConversation()
	conv.activeTurn, conv.sessionID = "turn-1", "s"
	opened := false
	conv.subagentJournal = &SubagentJournal{
		Launch: func(title string, _ any) (string, bool) { return "Agent", title == "Agent" },
		Open: func(LaunchConfig, string) SubagentJournalReader {
			opened = true
			return &queuedJournal{}
		},
	}
	conv.observeJournalLaunch(&toolState{id: "1", title: "Bash"})
	conv.drainSubagentJournal()
	if opened || conv.journal != nil {
		t.Fatal("a turn that launches nothing must not read the store")
	}
}

// countingJournal counts its reads; block makes each wait for its context.
type countingJournal struct {
	mu      sync.Mutex
	reads   int
	block   bool
	started chan struct{}
	ended   chan error
}

func (j *countingJournal) Read(ctx context.Context) []acpsdk.SessionUpdate {
	j.mu.Lock()
	j.reads++
	block := j.block
	j.mu.Unlock()
	if block {
		j.started <- struct{}{}
		<-ctx.Done()
		j.ended <- ctx.Err()
	}
	return nil
}

func journalTestConversation(reader SubagentJournalReader) *conversation {
	conv := newTestConversation()
	conv.sessionID = "s"
	conv.closing = make(chan struct{})
	conv.subagentJournal = &SubagentJournal{
		Launch: func(title string, _ any) (string, bool) { return "Agent", title == "Agent" },
		Open:   func(LaunchConfig, string) SubagentJournalReader { return reader },
	}
	return conv
}

func TestJournalDrainSkipsATurnThatLaunchedNothing(t *testing.T) {
	journal := &countingJournal{}
	conv := journalTestConversation(journal)
	conv.activeTurn = "turn-1"
	conv.observeJournalLaunch(&toolState{id: "1", title: "Agent"})
	conv.drainSubagentJournal()
	journal.mu.Lock()
	launchedReads := journal.reads
	journal.reads = 0
	journal.mu.Unlock()
	if launchedReads == 0 {
		t.Fatal("the turn that launched a child must drain the store")
	}
	follower := conv.journal
	// The next turn launches nothing: its end neither reads nor waits.
	conv.activeTurn = "turn-2"
	began := time.Now()
	conv.drainSubagentJournal()
	if journal.reads != 0 || time.Since(began) > 100*time.Millisecond {
		t.Fatalf("a turn that launched nothing read %d times in %v", journal.reads, time.Since(began))
	}
	if conv.journal != follower {
		t.Fatal("the follower, and its reader's offsets, must outlive the turn")
	}
}

func TestJournalDrainDeadlineCoversThePollsReadInFlight(t *testing.T) {
	saved, savedPoll := subagentJournalDrainFor, subagentJournalPollEvery
	subagentJournalDrainFor, subagentJournalPollEvery = 200*time.Millisecond, 5*time.Millisecond
	t.Cleanup(func() { subagentJournalDrainFor, subagentJournalPollEvery = saved, savedPoll })
	journal := &countingJournal{block: true, started: make(chan struct{}, 8), ended: make(chan error, 8)}
	conv := journalTestConversation(journal)
	conv.activeTurn = "turn-1"
	conv.observeJournalLaunch(&toolState{id: "1", title: "Agent"})
	<-journal.started // the poll's read is in flight, and never returns on its own
	began := time.Now()
	go func() {
		for range journal.started {
		}
	}()
	conv.drainSubagentJournal()
	// One bound covers both: the poll's read and the drain after it.
	if took := time.Since(began); took > subagentJournalDrainFor*3/2 {
		t.Fatalf("drain took %v; the deadline must bound the poll's read too", took)
	}
	if err := <-journal.ended; err == nil {
		t.Fatal("the poll's read must see its context end")
	}
}

package hookprocess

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

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/lifecycle"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// The session's tmux panes lead pids 10 and 11. Its terminal Claude is 20; the
// agent started an interactive claude, 40, from a tool (via a shell, 30); the
// user started another claude, 50, in the second pane; 70 runs outside the
// session.
const processTable = `
   10     1  1000 0:00.01 -zsh
   20    10  1000 0:01.00 claude --session-id 511e68be
   30    20  1000 0:00.01 /bin/zsh -c claude
   40    30  1000 0:00.50 claude
   11     1  1000 0:00.01 -zsh
   50    11  1000 0:00.50 claude
   70     1  1000 0:00.50 claude
`

type fakeApplier struct{ applied []ports.ActivitySignal }

func (f *fakeApplier) ApplyActivitySignal(_ context.Context, _ domain.SessionID, s ports.ActivitySignal) error {
	f.applied = append(f.applied, s)
	return nil
}

type fakeSessions map[domain.SessionID]domain.SessionRecord

func (f fakeSessions) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	rec, ok := f[id]
	return rec, ok, nil
}

type fakeRuntime struct {
	roots []int
	err   error
}

func (f *fakeRuntime) ProcessRootPIDs(context.Context, ports.RuntimeHandle) ([]int, error) {
	return f.roots, f.err
}

type gateHarness struct {
	gate     *Gate
	next     *fakeApplier
	sessions fakeSessions
	runtime  *fakeRuntime
	table    string
	tableErr error
	now      time.Time
}

func newGateHarness() *gateHarness {
	h := &gateHarness{
		next: &fakeApplier{},
		sessions: fakeSessions{"ao-1": {
			ID: "ao-1", Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeTUI,
			Metadata: domain.SessionMetadata{RuntimeHandleID: "handle-1", RuntimeLaunchID: "launch-1"},
		}},
		runtime: &fakeRuntime{roots: []int{10, 11}},
		table:   processTable,
		now:     time.Unix(1_800_000_000, 0),
	}
	h.gate = New(h.next, h.sessions, h.runtime, func(context.Context) (*procmem.Table, error) {
		if h.tableErr != nil {
			return nil, h.tableErr
		}
		return procmem.Parse(h.table)
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	h.gate.now = func() time.Time { return h.now }
	return h
}

// hook reports whether a hook from pid reached the lifecycle.
func (h *gateHarness) hook(t *testing.T, pid int, mutate ...func(*ports.ActivitySignal)) bool {
	t.Helper()
	signal := ports.ActivitySignal{Valid: true, State: domain.ActivityActive, Event: "pre-tool-use", LaunchID: "launch-1", ProcessID: pid}
	for _, change := range mutate {
		change(&signal)
	}
	before := len(h.next.applied)
	if err := h.gate.ApplyActivitySignal(context.Background(), "ao-1", signal); err != nil {
		t.Fatal(err)
	}
	return len(h.next.applied) > before
}

func TestGateAppliesOnlyTheTerminalClaudeProcess(t *testing.T) {
	h := newGateHarness()
	if !h.hook(t, 20) {
		t.Fatal("the terminal's Claude was dropped")
	}
	if h.hook(t, 40) {
		t.Fatal("a claude the agent started from a tool was applied")
	}
	if h.hook(t, 50) {
		t.Fatal("a claude in another pane of the session was applied")
	}
	if h.hook(t, 70) {
		t.Fatal("a claude outside the session was applied")
	}
	// A subagent runs in the terminal's process.
	if !h.hook(t, 20, func(s *ports.ActivitySignal) { s.SubagentID = "child-1"; s.Event = "subagent-start" }) {
		t.Fatal("a subagent hook of the terminal's Claude was dropped")
	}
	// The pinned process is answered without another process table read.
	h.tableErr = errors.New("ps failed")
	if !h.hook(t, 20) || h.hook(t, 40) {
		t.Fatal("pinned and remembered processes must not need the process table")
	}
}

// After a daemon restart the first hook can come from a nested claude. The
// terminal's next hook takes over, and the nested one is dropped from then on.
func TestGateRepinsToTheOutermostClaudeProcess(t *testing.T) {
	h := newGateHarness()
	if !h.hook(t, 40) {
		t.Fatal("with nothing pinned, a claude under the session applies")
	}
	if !h.hook(t, 20) {
		t.Fatal("the terminal's Claude, an ancestor of the pinned one, was dropped")
	}
	if h.hook(t, 40) {
		t.Fatal("the nested claude still applies after the terminal's took over")
	}
}

// Once the terminal's Claude exits, a new Claude under the session is its.
func TestGatePinsANewClaudeAfterTheTerminalsExits(t *testing.T) {
	h := newGateHarness()
	h.hook(t, 20)
	if h.hook(t, 50) {
		t.Fatal("a second pane's claude applied while the terminal's runs")
	}
	h.table = strings.Replace(processTable, "   20    10", "   21    10", 1)
	h.now = h.now.Add(time.Minute)
	if !h.hook(t, 50) {
		t.Fatal("after the terminal's Claude exited, the session's next Claude was dropped")
	}
	if h.hook(t, 20) {
		t.Fatal("the exited process's late hook applied")
	}
}

func TestGatePassesHooksItCannotPlace(t *testing.T) {
	for name, change := range map[string]func(*gateHarness, *ports.ActivitySignal){
		"no process id":    func(_ *gateHarness, s *ports.ActivitySignal) { s.ProcessID = 0 },
		"chat controller":  func(_ *gateHarness, s *ports.ActivitySignal) { s.ControllerGeneration = "gen-1" },
		"other launch":     func(_ *gateHarness, s *ports.ActivitySignal) { s.LaunchID = "launch-0" },
		"no process table": func(h *gateHarness, _ *ports.ActivitySignal) { h.tableErr = errors.New("ps failed") },
		"no runtime roots": func(h *gateHarness, _ *ports.ActivitySignal) { h.runtime.roots = nil },
		"runtime error":    func(h *gateHarness, _ *ports.ActivitySignal) { h.runtime.err = errors.New("tmux down") },
		"codex session": func(h *gateHarness, _ *ports.ActivitySignal) {
			rec := h.sessions["ao-1"]
			rec.Harness = domain.HarnessCodex
			h.sessions["ao-1"] = rec
		},
		"chat session": func(h *gateHarness, _ *ports.ActivitySignal) {
			rec := h.sessions["ao-1"]
			rec.Mode = domain.SessionModeChat
			h.sessions["ao-1"] = rec
		},
	} {
		t.Run(name, func(t *testing.T) {
			h := newGateHarness()
			h.hook(t, 20)
			if !h.hook(t, 70, func(s *ports.ActivitySignal) { change(h, s) }) {
				t.Fatal("dropped a hook the gate cannot place")
			}
		})
	}
	// Nothing pinned and outside the session: as before the gate.
	if h := newGateHarness(); !h.hook(t, 70) {
		t.Fatal("dropped a hook with nothing to place it against")
	}
}

// Through the real lifecycle and store: a nested claude's hooks change
// neither the session's activity nor its transcript path.
func TestGateKeepsAnotherClaudeFromTheSession(t *testing.T) {
	ctx := context.Background()
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	at := time.Now().UTC().Add(-time.Minute).Truncate(time.Millisecond)
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "gate", Path: t.TempDir(), RegisteredAt: at}); err != nil {
		t.Fatal(err)
	}
	session, err := store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "gate", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeTUI,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: at}, CreatedAt: at, UpdatedAt: at,
	})
	if err != nil {
		t.Fatal(err)
	}
	session.Metadata.RuntimeHandleID, session.Metadata.RuntimeLaunchID = "handle-1", "launch-1"
	if err := store.UpdateSession(ctx, session); err != nil {
		t.Fatal(err)
	}
	gate := New(lifecycle.New(store, nil), store, &fakeRuntime{roots: []int{10, 11}},
		func(context.Context) (*procmem.Table, error) { return procmem.Parse(processTable) }, nil)
	dir := t.TempDir()
	terminalTranscript, nestedTranscript := filepath.Join(dir, "511e68be.jsonl"), filepath.Join(dir, "0f1e2d3c.jsonl")
	for _, path := range []string{terminalTranscript, nestedTranscript} {
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	apply := func(pid int, state domain.ActivityState, event, native, transcript string, offset time.Duration) {
		t.Helper()
		if err := gate.ApplyActivitySignal(ctx, session.ID, ports.ActivitySignal{
			Valid: true, State: state, Event: event, LaunchID: "launch-1", ProcessID: pid,
			AgentSessionID: native, TranscriptPath: transcript, Timestamp: at.Add(offset),
		}); err != nil {
			t.Fatal(err)
		}
	}
	apply(20, domain.ActivityActive, "user-prompt-submit", "511e68be", terminalTranscript, time.Second)
	apply(40, domain.ActivityIdle, "stop", "0f1e2d3c", nestedTranscript, 2*time.Second)
	got, ok, err := store.GetSession(ctx, session.ID)
	if err != nil || !ok {
		t.Fatalf("GetSession: ok=%v err=%v", ok, err)
	}
	if got.Activity.State != domain.ActivityActive || got.Metadata.NativeTranscriptPath != terminalTranscript ||
		got.Metadata.AgentSessionID != "511e68be" {
		t.Fatalf("session = %+v / transcript %q / native %q, want the terminal's turn still active on its transcript",
			got.Activity, got.Metadata.NativeTranscriptPath, got.Metadata.AgentSessionID)
	}
}

// Through the real lifecycle and store: a Stop from another Claude process,
// even a malformed one with no prompt id, never reaches the session's native
// checkpoint evidence, so it cannot invalidate a later Chat switch. The same
// promptless Stop from the terminal's own process still fails the journal
// closed: that is the terminal itself misreporting its turn.
func TestGateKeepsForeignStopsOutOfTheNativeCheckpointEvidence(t *testing.T) {
	ctx := context.Background()
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	at := time.Now().UTC().Add(-time.Minute).Truncate(time.Millisecond)
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "gate", Path: t.TempDir(), RegisteredAt: at}); err != nil {
		t.Fatal(err)
	}
	session, err := store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "gate", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeTUI,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: at}, CreatedAt: at, UpdatedAt: at,
	})
	if err != nil {
		t.Fatal(err)
	}
	session.Metadata.RuntimeHandleID, session.Metadata.RuntimeLaunchID = "handle-1", "launch-1"
	if err := store.UpdateSession(ctx, session); err != nil {
		t.Fatal(err)
	}
	gate := New(lifecycle.New(store, nil), store, &fakeRuntime{roots: []int{10, 11}},
		func(context.Context) (*procmem.Table, error) { return procmem.Parse(processTable) }, nil)
	apply := func(pid int, signal ports.ActivitySignal, offset time.Duration) {
		t.Helper()
		signal.Valid, signal.LaunchID, signal.ProcessID, signal.Timestamp = true, "launch-1", pid, at.Add(offset)
		if err := gate.ApplyActivitySignal(ctx, session.ID, signal); err != nil {
			t.Fatal(err)
		}
	}
	evidence := func() domain.NativeCheckpointEvidence {
		t.Helper()
		got, ok, err := store.GetSession(ctx, session.ID)
		if err != nil || !ok {
			t.Fatalf("GetSession: ok=%v err=%v", ok, err)
		}
		var journal domain.NativeCheckpointEvidence
		if err := json.Unmarshal([]byte(got.Metadata.NativeCheckpointEvidence), &journal); err != nil {
			t.Fatalf("evidence %q: %v", got.Metadata.NativeCheckpointEvidence, err)
		}
		return journal
	}
	apply(20, ports.ActivitySignal{
		State: domain.ActivityActive, Event: "user-prompt-submit", AgentSessionID: "511e68be",
		ProviderTurnID: "prompt-1", SubmissionID: "submission-1", LatestUserPrompt: "run it",
	}, time.Second)
	if journal := evidence(); journal.Invalid || len(journal.Events) != 1 {
		t.Fatalf("evidence after the terminal's prompt = %+v", journal)
	}
	// A nested claude, another pane's claude, one outside the session, and a
	// process gone before its hook arrived, each posting the session's launch id
	// and nothing else, as a hand-made hook does.
	for i, pid := range []int{40, 50, 70, 999} {
		apply(pid, ports.ActivitySignal{State: domain.ActivityIdle, Event: "stop"}, time.Duration(2+i)*time.Second)
	}
	if journal := evidence(); journal.Invalid || len(journal.Events) != 1 {
		t.Fatalf("a foreign Stop changed the evidence: %+v", journal)
	}
	apply(20, ports.ActivitySignal{State: domain.ActivityIdle, Event: "stop"}, 10*time.Second)
	if journal := evidence(); !journal.Invalid {
		t.Fatalf("the terminal's own promptless Stop was accepted as a checkpoint: %+v", journal)
	}
}

// Claude Code can hand off a live turn to a background child process under a
// transient daemon (writing a "continued-in" record naming the child session id)
// while the parent process stays alive and never fires Stop. The gate must
// follow only the exact continued-in successor, still reject sibling spares or
// unrelated children, keep stale parent hooks from stealing the pin back, and
// let the child's Stop mark the session idle and close its terminal turn.
func TestGateFollowsClaudeContinuedInHandoffAndCompletesTurn(t *testing.T) {
	ctx := context.Background()
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	at := time.Now().UTC().Add(-2 * time.Minute).Truncate(time.Millisecond)
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "handoff", Path: t.TempDir(), RegisteredAt: at}); err != nil {
		t.Fatal(err)
	}
	session, err := store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "handoff", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeTUI,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: at}, CreatedAt: at, UpdatedAt: at,
	})
	if err != nil {
		t.Fatal(err)
	}
	session.Metadata.RuntimeHandleID, session.Metadata.RuntimeLaunchID = "handle-1", "launch-1"
	if err := store.UpdateSession(ctx, session); err != nil {
		t.Fatal(err)
	}
	// Parent Claude (20) spawns a transient daemon (25), which spawns a warm
	// --bg-spare (35) and the handed-off background session (40).
	const handoffTable = `
   10     1  1000 0:00.01 -zsh
   20    10  1000 0:01.00 claude --resume 511e68be
   25    20  1000 0:00.20 claude daemon run --origin transient
   35    25  1000 0:00.05 claude --bg-spare
   40    25  1000 0:00.50 claude --session-id 19fd9e72 --fork-session
`
	gate := New(lifecycle.New(store, nil), store, &fakeRuntime{roots: []int{10}},
		func(context.Context) (*procmem.Table, error) { return procmem.Parse(handoffTable) },
		slog.New(slog.NewTextHandler(io.Discard, nil)))
	gateNow := at
	gate.now = func() time.Time { return gateNow }

	dir := t.TempDir()
	parentTranscript := filepath.Join(dir, "511e68be.jsonl")
	childTranscript := filepath.Join(dir, "19fd9e72.jsonl")
	if err := os.WriteFile(parentTranscript, []byte(
		`{"type":"user","timestamp":"`+at.Add(time.Second).Format(time.RFC3339Nano)+`","message":{"content":"audit user@example.com"}}`+"\n",
	), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(childTranscript, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	send := func(pid int, sig ports.ActivitySignal, offset time.Duration) {
		t.Helper()
		gateNow = at.Add(offset)
		sig.LaunchID = "launch-1"
		sig.ProcessID = pid
		sig.Timestamp = gateNow
		if err := gate.ApplyActivitySignal(ctx, session.ID, sig); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Parent submits a prompt and runs a tool; session is active and has an open turn.
	send(20, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit",
		AgentSessionID: "511e68be", TranscriptPath: parentTranscript,
		TurnUserRequest: "Check status for user@example.com", LatestUserPrompt: "Check status for user@example.com",
		ConversationCheckpointOrigin: domain.ConversationCheckpointOriginHuman,
	}, 1*time.Second)
	send(20, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Event: "post-tool-use",
		AgentSessionID: "511e68be", TranscriptPath: parentTranscript,
		ToolName: "Bash", ToolUseID: "tool-1",
	}, 3*time.Second)

	// 2. Race: child's very first session-start arrives 100ms BEFORE continued-in flushes.
	send(40, ports.ActivitySignal{
		Event: "session-start", AgentSessionID: "19fd9e72", TranscriptPath: childTranscript,
	}, 3100*time.Millisecond)
	got, _, _ := store.GetSession(ctx, session.ID)
	if got.Metadata.AgentSessionID != "511e68be" {
		t.Fatalf("child took over before continued-in was written: %q", got.Metadata.AgentSessionID)
	}

	// 3. Parent writes continued-in pointing specifically to 19fd9e72.
	f, err := os.OpenFile(parentTranscript, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(`{"type":"continued-in","timestamp":"` + at.Add(4*time.Second).Format(time.RFC3339Nano) + `","sessionId":"511e68be","continuedInSessionId":"19fd9e72"}` + "\n")
	_ = f.Close()

	// 4. Warm --bg-spare (pid 35) fires session-start with a different native id: must be dropped.
	send(35, ports.ActivitySignal{
		Event: "session-start", AgentSessionID: "spare-999", TranscriptPath: filepath.Join(dir, "spare-999.jsonl"),
	}, 4500*time.Millisecond)
	got, _, _ = store.GetSession(ctx, session.ID)
	if got.Metadata.AgentSessionID != "511e68be" {
		t.Fatalf("warm bg-spare hijacked session: %q", got.Metadata.AgentSessionID)
	}

	// 5. Handed-off child (pid 40) sends pre-tool-use (still within rejectedFor=30s):
	// gate sees continued-in, re-pins to pid 40, links 19fd9e72, and keeps session active.
	send(40, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Event: "pre-tool-use",
		AgentSessionID: "19fd9e72", TranscriptPath: childTranscript,
		ToolName: "Bash", ToolUseID: "tool-2",
	}, 5*time.Second)
	got, _, _ = store.GetSession(ctx, session.ID)
	if got.Activity.State != domain.ActivityActive || got.Metadata.AgentSessionID != "19fd9e72" ||
		got.Metadata.NativeTranscriptPath != childTranscript {
		t.Fatalf("after handoff work: state=%q native=%q transcript=%q",
			got.Activity.State, got.Metadata.AgentSessionID, got.Metadata.NativeTranscriptPath)
	}

	// 6. A stale hook from superseded parent (pid 20) must not steal the pin back.
	send(20, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Event: "post-tool-use",
		AgentSessionID: "511e68be", TranscriptPath: parentTranscript,
	}, 6*time.Second)
	got, _, _ = store.GetSession(ctx, session.ID)
	if got.Metadata.AgentSessionID != "19fd9e72" {
		t.Fatalf("superseded parent stole pin back: native=%q", got.Metadata.AgentSessionID)
	}

	// 7. Child finishes the handed-off turn with Stop: session goes idle and closes the open terminal turn.
	send(40, ports.ActivitySignal{
		Valid: true, State: domain.ActivityIdle, Event: "stop",
		AgentSessionID: "19fd9e72", TranscriptPath: childTranscript,
		FinalAssistantMessage: "Verified status for user@example.com.",
	}, 10*time.Second)
	got, _, _ = store.GetSession(ctx, session.ID)
	if got.Activity.State != domain.ActivityIdle {
		t.Fatalf("after child stop: state=%q, want idle", got.Activity.State)
	}
	turns, err := store.ListTerminalTurns(ctx, session.ID)
	if err != nil || len(turns) != 1 {
		t.Fatalf("ListTerminalTurns = (%+v, %v), want 1 turn", turns, err)
	}
	if turns[0].AgentResponse != "Verified status for user@example.com." {
		t.Fatalf("terminal turn 0 = %+v, want closed with child reply", turns[0])
	}

	// 8. A second turn in the child drives active -> idle and records a second terminal turn.
	send(40, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit",
		AgentSessionID: "19fd9e72", TranscriptPath: childTranscript,
		TurnUserRequest: "Follow up", LatestUserPrompt: "Follow up",
		ConversationCheckpointOrigin: domain.ConversationCheckpointOriginHuman,
	}, 15*time.Second)
	send(40, ports.ActivitySignal{
		Valid: true, State: domain.ActivityIdle, Event: "stop",
		AgentSessionID: "19fd9e72", TranscriptPath: childTranscript,
		FinalAssistantMessage: "Follow-up complete.",
	}, 20*time.Second)
	got, _, _ = store.GetSession(ctx, session.ID)
	if got.Activity.State != domain.ActivityIdle {
		t.Fatalf("after second child turn: state=%q, want idle", got.Activity.State)
	}
	turns, err = store.ListTerminalTurns(ctx, session.ID)
	if err != nil || len(turns) != 2 {
		t.Fatalf("ListTerminalTurns = (%d turns, %v), want 2", len(turns), err)
	}
	if turns[1].UserRequest != "Follow up" || turns[1].AgentResponse != "Follow-up complete." {
		t.Fatalf("terminal turn 1 = %+v, want second turn request and reply", turns[1])
	}
}

// If the transcript observer already updated the session row to the continued-in
// successor before the child's next hook arrives, the gate still recognizes the
// handoff from the pinned parent's sibling transcript and re-pins to the child.
func TestGateFollowsContinuedInAfterObserverAlreadyLinkedTarget(t *testing.T) {
	h := newGateHarness()
	dir := t.TempDir()
	parentTranscript := filepath.Join(dir, "511e68be.jsonl")
	childTranscript := filepath.Join(dir, "19fd9e72.jsonl")
	if err := os.WriteFile(parentTranscript, []byte(
		`{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"511e68be","continuedInSessionId":"19fd9e72"}`+"\n",
	), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(childTranscript, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	rec := h.sessions["ao-1"]
	rec.Metadata.AgentSessionID = "511e68be"
	rec.Metadata.NativeTranscriptPath = parentTranscript
	h.sessions["ao-1"] = rec

	if !h.hook(t, 20, func(s *ports.ActivitySignal) {
		s.AgentSessionID = "511e68be"
		s.TranscriptPath = parentTranscript
	}) {
		t.Fatal("parent hook should pin pid 20")
	}

	// Simulate observer having already updated the DB row to the child.
	rec.Metadata.AgentSessionID = "19fd9e72"
	rec.Metadata.NativeTranscriptPath = childTranscript
	h.sessions["ao-1"] = rec

	// While parent's transcript still ends with continued-in -> 19fd9e72, a
	// stale hook from the still-pinned parent (pid 20) for 511e68be is dropped.
	if h.hook(t, 20, func(s *ports.ActivitySignal) {
		s.AgentSessionID = "511e68be"
		s.TranscriptPath = parentTranscript
	}) {
		t.Fatal("stale parent hook should be dropped after observer linked continued-in target")
	}

	// A transcript read error on the still-pinned parent fails closed as well.
	baseFollow := h.gate.followContinuation
	h.gate.followContinuation = func(string) (claudecode.ContinuationHandoff, bool, error) {
		return claudecode.ContinuationHandoff{}, false, errors.New("read failed")
	}
	if h.hook(t, 20, func(s *ports.ActivitySignal) {
		s.AgentSessionID = "511e68be"
		s.TranscriptPath = parentTranscript
	}) {
		t.Fatal("parent hook should fail closed when parent transcript read fails after observer link")
	}
	h.gate.followContinuation = baseFollow

	if !h.hook(t, 40, func(s *ports.ActivitySignal) {
		s.AgentSessionID = "19fd9e72"
		s.TranscriptPath = childTranscript
	}) {
		t.Fatal("child hook should re-pin after observer linked continued-in target")
	}
}

// If the parent transcript genuinely resumes (writes a newer main-turn user
// record after continued-in), the same-PID check accepts the parent hook again.
func TestGateAcceptsGenuineParentResumeAfterObserverLink(t *testing.T) {
	h := newGateHarness()
	dir := t.TempDir()
	parentTranscript := filepath.Join(dir, "511e68be.jsonl")
	childTranscript := filepath.Join(dir, "19fd9e72.jsonl")
	if err := os.WriteFile(parentTranscript, []byte(
		`{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"511e68be","continuedInSessionId":"19fd9e72"}`+"\n",
	), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(childTranscript, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	rec := h.sessions["ao-1"]
	rec.Metadata.AgentSessionID = "511e68be"
	rec.Metadata.NativeTranscriptPath = parentTranscript
	h.sessions["ao-1"] = rec
	if !h.hook(t, 20, func(s *ports.ActivitySignal) { s.AgentSessionID = "511e68be"; s.TranscriptPath = parentTranscript }) {
		t.Fatal("parent hook should pin pid 20")
	}

	rec.Metadata.AgentSessionID = "19fd9e72"
	rec.Metadata.NativeTranscriptPath = childTranscript
	h.sessions["ao-1"] = rec

	// Parent resumes with a newer main-turn user message.
	f, err := os.OpenFile(parentTranscript, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(`{"type":"user","timestamp":"2026-12-05T15:30:00.000Z","message":{"content":"resumed"}}` + "\n")
	_ = f.Close()

	if !h.hook(t, 20, func(s *ports.ActivitySignal) { s.AgentSessionID = "511e68be"; s.TranscriptPath = parentTranscript }) {
		t.Fatal("genuinely resumed parent should be accepted")
	}
}

// Across chained handoffs A -> B -> C, stale hooks from earlier hops (both A
// and B) remain rejected while C runs, and after C exits while original parent
// A is still alive, a warm --bg-spare cannot take the pin; only A resuming a
// non-superseded conversation (or another verified handoff) can.
func TestGateChainedHandoffsAndSuccessorExitRejectSpares(t *testing.T) {
	const chainTable = `
   10     1  1000 0:00.01 -zsh
   20    10  1000 0:01.00 claude --resume sess-a
   25    20  1000 0:00.20 claude daemon run --origin transient
   35    25  1000 0:00.05 claude --bg-spare
   40    25  1000 0:00.50 claude --session-id sess-b
   60    40  1000 0:00.50 claude --session-id sess-c
`
	h := newGateHarness()
	h.runtime.roots = []int{10}
	h.table = chainTable

	dir := t.TempDir()
	pathA := filepath.Join(dir, "sess-a.jsonl")
	pathB := filepath.Join(dir, "sess-b.jsonl")
	pathC := filepath.Join(dir, "sess-c.jsonl")
	for _, p := range []string{pathA, pathB, pathC} {
		if err := os.WriteFile(p, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	setRec := func(nativeID, path string) {
		rec := h.sessions["ao-1"]
		rec.Metadata.AgentSessionID = nativeID
		rec.Metadata.NativeTranscriptPath = path
		h.sessions["ao-1"] = rec
	}

	// Pin A (pid 20).
	setRec("sess-a", pathA)
	if !h.hook(t, 20, func(s *ports.ActivitySignal) { s.AgentSessionID = "sess-a"; s.TranscriptPath = pathA }) {
		t.Fatal("A should pin")
	}

	// Handoff A -> B (pid 40).
	if err := os.WriteFile(pathA, []byte(`{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"sess-a","continuedInSessionId":"sess-b"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !h.hook(t, 40, func(s *ports.ActivitySignal) { s.AgentSessionID = "sess-b"; s.TranscriptPath = pathB }) {
		t.Fatal("B should take pin via continued-in")
	}
	setRec("sess-b", pathB)

	// Handoff B -> C (pid 60).
	if err := os.WriteFile(pathB, []byte(`{"type":"continued-in","timestamp":"2026-12-05T15:25:00.000Z","sessionId":"sess-b","continuedInSessionId":"sess-c"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !h.hook(t, 60, func(s *ports.ActivitySignal) { s.AgentSessionID = "sess-c"; s.TranscriptPath = pathC }) {
		t.Fatal("C should take pin via continued-in")
	}
	setRec("sess-c", pathC)

	// Stale hooks from BOTH A (earlier hop) and B must be rejected while C runs.
	if h.hook(t, 20, func(s *ports.ActivitySignal) { s.AgentSessionID = "sess-a"; s.TranscriptPath = pathA }) {
		t.Fatal("stale hook from earlier hop A must not steal pin from C")
	}
	if h.hook(t, 40, func(s *ports.ActivitySignal) { s.AgentSessionID = "sess-b"; s.TranscriptPath = pathB }) {
		t.Fatal("stale hook from B must not steal pin from C")
	}

	// C exits while original terminal parent (pid 20) and warm --bg-spare (pid 35) remain alive.
	h.table = strings.Replace(chainTable, "   60    40  1000 0:00.50 claude --session-id sess-c\n", "", 1)
	h.now = h.now.Add(time.Minute)
	if h.hook(t, 35, func(s *ports.ActivitySignal) { s.AgentSessionID = "spare-1" }) {
		t.Fatal("warm --bg-spare must not take pin after handed-off successor exits while parent lives")
	}
	// While pathA still ends with continued-in, a stale hook for sess-a stays rejected.
	if h.hook(t, 20, func(s *ports.ActivitySignal) { s.AgentSessionID = "sess-a"; s.TranscriptPath = pathA }) {
		t.Fatal("stale hook for sess-a should stay rejected while continued-in is still active")
	}
	// Once the original terminal parent genuinely resumes sess-a (appending a
	// newer main-turn user record after continued-in), pid 20 reclaims the pin
	// immediately even within the 30s rejection cache window.
	h.now = h.now.Add(time.Second)
	fA, err := os.OpenFile(pathA, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fA.WriteString(`{"type":"user","timestamp":"2026-12-05T15:35:00.000Z","message":{"content":"resumed original"}}` + "\n")
	_ = fA.Close()
	if !h.hook(t, 20, func(s *ports.ActivitySignal) { s.AgentSessionID = "sess-a"; s.TranscriptPath = pathA }) {
		t.Fatal("original terminal parent resuming sess-a after successor exit should reclaim pin")
	}
	// And a fresh conversation (sess-d) on the reclaimed original parent also passes.
	if !h.hook(t, 20, func(s *ports.ActivitySignal) { s.AgentSessionID = "sess-d" }) {
		t.Fatal("original terminal parent starting a new conversation should pass")
	}
}

// An overlapping hook for an earlier hop (A -> B) must not overwrite a newer
// hop (A -> B -> C) that pinned C while the earlier hook was checking disk.
func TestGateConcurrentEarlierHopCannotOverwriteNewerPin(t *testing.T) {
	h := newGateHarness()
	dir := t.TempDir()
	pathA := filepath.Join(dir, "sess-a.jsonl")
	pathB := filepath.Join(dir, "sess-b.jsonl")
	pathC := filepath.Join(dir, "sess-c.jsonl")
	if err := os.WriteFile(pathA, []byte(`{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"sess-a","continuedInSessionId":"sess-b"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pathB, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pathC, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	rec := h.sessions["ao-1"]
	rec.Metadata.AgentSessionID = "sess-a"
	rec.Metadata.NativeTranscriptPath = pathA
	h.sessions["ao-1"] = rec

	if !h.hook(t, 20, func(s *ports.ActivitySignal) { s.AgentSessionID = "sess-a"; s.TranscriptPath = pathA }) {
		t.Fatal("A should pin")
	}

	// Simulate an overlapping hook for C completing the pin while B's
	// followContinuation call is in flight.
	baseFollow := h.gate.followContinuation
	h.gate.followContinuation = func(path string) (claudecode.ContinuationHandoff, bool, error) {
		handoff, ok, err := baseFollow(path)
		h.gate.mu.Lock()
		h.gate.pin("ao-1", terminalProcess{
			launchID:            "launch-1",
			pid:                 60,
			rootTerminalPID:     20,
			nativeSessionID:     "sess-c",
			supersededNativeIDs: map[string]struct{}{"sess-a": {}, "sess-b": {}},
		})
		h.gate.mu.Unlock()
		return handoff, ok, err
	}

	if h.hook(t, 40, func(s *ports.ActivitySignal) { s.AgentSessionID = "sess-b"; s.TranscriptPath = pathB }) {
		t.Fatal("overlapping earlier hop B must not overwrite newer pin C")
	}
	h.gate.mu.Lock()
	pinned := h.gate.terminals["ao-1"]
	h.gate.mu.Unlock()
	if pinned.pid != 60 || pinned.nativeSessionID != "sess-c" {
		t.Fatalf("pin = %+v, want C (pid 60) preserved", pinned)
	}
}

// Transcript read errors fail closed on root reclaim (never mistaken for
// resumed activity), and a concurrent newer successor pin established while a
// root reclaim decision is in flight cannot be overwritten by the stale reclaim.
func TestGateRootReclaimFailsClosedOnReadErrorAndConcurrentSuccessorPin(t *testing.T) {
	const tableWithOnlyParent = `
   10     1  1000 0:00.01 -zsh
   20    10  1000 0:01.00 claude --resume sess-a
`
	dir := t.TempDir()
	pathA := filepath.Join(dir, "sess-a.jsonl")
	pathB := filepath.Join(dir, "sess-b.jsonl")
	if err := os.WriteFile(pathA, []byte(`{"type":"continued-in","timestamp":"2026-12-05T15:22:30.000Z","sessionId":"sess-a","continuedInSessionId":"sess-b"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pathB, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("read error does not reclaim", func(t *testing.T) {
		h := newGateHarness()
		h.runtime.roots = []int{10}
		h.table = tableWithOnlyParent
		rec := h.sessions["ao-1"]
		rec.Metadata.AgentSessionID = "sess-b"
		rec.Metadata.NativeTranscriptPath = pathB
		h.sessions["ao-1"] = rec
		h.gate.pin("ao-1", terminalProcess{
			launchID:            "launch-1",
			pid:                 40, // exited
			rootTerminalPID:     20,
			nativeSessionID:     "sess-b",
			supersededNativeIDs: map[string]struct{}{"sess-a": {}},
		})
		h.gate.followContinuation = func(string) (claudecode.ContinuationHandoff, bool, error) {
			return claudecode.ContinuationHandoff{}, false, errors.New("read failed")
		}
		if h.hook(t, 20, func(s *ports.ActivitySignal) { s.AgentSessionID = "sess-a"; s.TranscriptPath = pathA }) {
			t.Fatal("transcript read error must not be treated as resumed parent activity")
		}
	})

	t.Run("concurrent successor pin is not overwritten by root reclaim", func(t *testing.T) {
		h := newGateHarness()
		h.runtime.roots = []int{10}
		h.table = tableWithOnlyParent
		rec := h.sessions["ao-1"]
		rec.Metadata.AgentSessionID = "sess-b"
		rec.Metadata.NativeTranscriptPath = pathB
		h.sessions["ao-1"] = rec
		h.gate.pin("ao-1", terminalProcess{
			launchID:            "launch-1",
			pid:                 40, // exited
			rootTerminalPID:     20,
			nativeSessionID:     "sess-b",
			supersededNativeIDs: map[string]struct{}{"sess-a": {}},
		})
		h.gate.followContinuation = func(path string) (claudecode.ContinuationHandoff, bool, error) {
			if path == pathA {
				// Simulate a newer successor (pid 60, sess-c) taking the pin
				// while the root reclaim check is in flight.
				h.gate.mu.Lock()
				h.gate.pin("ao-1", terminalProcess{
					launchID:            "launch-1",
					pid:                 60,
					rootTerminalPID:     20,
					nativeSessionID:     "sess-c",
					supersededNativeIDs: map[string]struct{}{"sess-a": {}, "sess-b": {}},
				})
				h.gate.mu.Unlock()
			}
			return claudecode.ContinuationHandoff{}, false, nil
		}
		if h.hook(t, 20, func(s *ports.ActivitySignal) { s.AgentSessionID = "sess-a"; s.TranscriptPath = pathA }) {
			t.Fatal("stale root reclaim must not overwrite newer successor pin C")
		}
		h.gate.mu.Lock()
		pinned := h.gate.terminals["ao-1"]
		h.gate.mu.Unlock()
		if pinned.pid != 60 || pinned.nativeSessionID != "sess-c" {
			t.Fatalf("pin = %+v, want C (pid 60) preserved", pinned)
		}
	})
}

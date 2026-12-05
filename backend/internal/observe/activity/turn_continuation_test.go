package activity

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/lifecycle"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type claudeContinuationHarness struct {
	ctx        context.Context
	store      *sqlite.Store
	manager    *lifecycle.Manager
	observer   *TurnFailureObserver
	session    domain.SessionRecord
	dir        string
	parentPath string
	now        time.Time
}

func newClaudeContinuationHarness(t *testing.T, promptAt time.Time) *claudeContinuationHarness {
	t.Helper()
	ctx := context.Background()
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	workspace := t.TempDir()
	createdAt := promptAt.Add(-time.Minute)
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "cont", Path: workspace, RegisteredAt: createdAt}); err != nil {
		t.Fatal(err)
	}
	session, err := store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "cont",
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessClaudeCode,
		Mode:      domain.SessionModeTUI,
		Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: createdAt},
		CreatedAt: createdAt,
		UpdatedAt: createdAt,
	})
	if err != nil {
		t.Fatal(err)
	}
	session.Metadata.RuntimeHandleID = "handle-1"
	session.Metadata.RuntimeLaunchID = "launch-1"
	if err := store.UpdateSession(ctx, session); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	parentPath := filepath.Join(dir, "parent-1.jsonl")
	appendLines(t, parentPath, `{"type":"user","timestamp":"`+promptAt.UTC().Format(time.RFC3339Nano)+`","message":{"content":"Check account for user@example.com"}}`)

	manager := lifecycle.New(store, nil)
	h := &claudeContinuationHarness{
		ctx: ctx, store: store, manager: manager, session: session, dir: dir, parentPath: parentPath, now: promptAt.Add(5 * time.Second),
	}
	h.observer = NewTurnFailureObserver(store, manager, fakeAgents{domain.HarnessClaudeCode: claudecode.New()}, TurnFailureConfig{
		Logger:                    testLogger(),
		Clock:                     func() time.Time { return h.now },
		ContinuationEndTurnSettle: 35 * time.Second,
		ContinuationMissingGrace:  2 * time.Minute,
	})
	if err := manager.ApplyActivitySignal(ctx, session.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Timestamp: promptAt, Event: "user-prompt-submit",
		LaunchID: "launch-1", AgentSessionID: "parent-1", TranscriptPath: parentPath,
		TurnUserRequest: "Check account for user@example.com", LatestUserPrompt: "Check account for user@example.com",
		ConversationCheckpointOrigin: domain.ConversationCheckpointOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	return h
}

func appendLines(t *testing.T, path string, lines ...string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	for _, line := range lines {
		if _, err := f.WriteString(line + "\n"); err != nil {
			t.Fatal(err)
		}
	}
}

func (h *claudeContinuationHarness) poll(t *testing.T) domain.SessionRecord {
	t.Helper()
	if err := h.observer.Poll(h.ctx); err != nil {
		t.Fatal(err)
	}
	got, ok, err := h.store.GetSession(h.ctx, h.session.ID)
	if err != nil || !ok {
		t.Fatalf("GetSession: ok=%v err=%v", ok, err)
	}
	return got
}

// Handoff with NO child hooks: while the child transcript is still running
// tools or blocked by a Stop hook (preventedContinuation), the session stays
// active; once the child transcript records Stop/turn_duration, the observer
// marks the session idle, links the child's native session id and transcript,
// and closes the open terminal turn with the child's final reply.
func TestTurnFailureObserverFollowsContinuedInWithoutChildHooks(t *testing.T) {
	promptAt := time.Date(2026, 12, 5, 15, 22, 2, 0, time.UTC)
	h := newClaudeContinuationHarness(t, promptAt)

	handoffAt := promptAt.Add(28 * time.Second)
	appendLines(t, h.parentPath,
		`{"type":"continued-in","timestamp":"`+handoffAt.Format(time.RFC3339Nano)+`","sessionId":"parent-1","continuedInSessionId":"child-1"}`,
	)
	childPath := filepath.Join(h.dir, "child-1.jsonl")
	appendLines(t, childPath,
		`{"type":"user","timestamp":"`+promptAt.Format(time.RFC3339Nano)+`","message":{"content":"Check account for user@example.com"}}`,
		`{"type":"assistant","timestamp":"`+handoffAt.Add(10*time.Second).Format(time.RFC3339Nano)+`","message":{"stop_reason":"tool_use","content":[{"type":"tool_use","id":"t1","name":"Bash"}]}}`,
	)
	h.now = handoffAt.Add(15 * time.Second)
	if got := h.poll(t); got.Activity.State != domain.ActivityActive {
		t.Fatalf("child running tool: state=%q, want active", got.Activity.State)
	}

	// Even after a long tool run (well past 2m), an in-flight tool must stay active.
	h.now = handoffAt.Add(10 * time.Minute)
	if got := h.poll(t); got.Activity.State != domain.ActivityActive {
		t.Fatalf("long running tool in child: state=%q, want active", got.Activity.State)
	}

	// Stop hook with preventedContinuation=true must keep the session active.
	appendLines(t, childPath,
		`{"type":"assistant","timestamp":"`+handoffAt.Add(11*time.Minute).Format(time.RFC3339Nano)+`","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"draft"}]}}`,
		`{"type":"system","subtype":"stop_hook_summary","timestamp":"`+handoffAt.Add(11*time.Minute+time.Second).Format(time.RFC3339Nano)+`","preventedContinuation":true}`,
	)
	h.now = handoffAt.Add(12 * time.Minute)
	if got := h.poll(t); got.Activity.State != domain.ActivityActive {
		t.Fatalf("preventedContinuation: state=%q, want active", got.Activity.State)
	}

	// Child finishes its turn with stop_hook_summary + turn_duration + bookkeeping.
	doneAt := handoffAt.Add(13 * time.Minute)
	appendLines(t, childPath,
		`{"type":"assistant","timestamp":"`+doneAt.Add(-time.Second).Format(time.RFC3339Nano)+`","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"All clear for user@example.com."}]}}`,
		`{"type":"system","subtype":"stop_hook_summary","timestamp":"`+doneAt.Add(-100*time.Millisecond).Format(time.RFC3339Nano)+`","preventedContinuation":false}`,
		`{"type":"system","subtype":"turn_duration","timestamp":"`+doneAt.Format(time.RFC3339Nano)+`","durationMs":12000}`,
		`{"type":"last-prompt","sessionId":"child-1","lastPrompt":"Check account for user@example.com"}`,
	)
	h.now = doneAt.Add(2 * time.Second)
	got := h.poll(t)
	if got.Activity.State != domain.ActivityIdle {
		t.Fatalf("after child turn_duration: state=%q, want idle", got.Activity.State)
	}
	if !got.Activity.LastActivityAt.Equal(doneAt) {
		t.Fatalf("LastActivityAt = %v, want %v", got.Activity.LastActivityAt, doneAt)
	}
	if got.Metadata.AgentSessionID != "child-1" || got.Metadata.NativeTranscriptPath != childPath {
		t.Fatalf("linked metadata = (%q, %q), want (child-1, %q)", got.Metadata.AgentSessionID, got.Metadata.NativeTranscriptPath, childPath)
	}
	// Observer completion must not write a promptless Stop into Claude's native
	// checkpoint evidence journal (which would invalidate TUI-to-Chat replay).
	if got.Metadata.NativeCheckpointEvidence != "" {
		t.Fatalf("NativeCheckpointEvidence = %q, want empty (not poisoned invalid)", got.Metadata.NativeCheckpointEvidence)
	}
	turns, err := h.store.ListTerminalTurns(h.ctx, h.session.ID)
	if err != nil || len(turns) != 1 {
		t.Fatalf("ListTerminalTurns = (%+v, %v), want 1", turns, err)
	}
	if turns[0].AgentResponse != "All clear for user@example.com." {
		t.Fatalf("terminal turn = %+v, want closed with child reply", turns[0])
	}
}

// Handoff with NO child hooks and a child transcript that never writes
// stop_hook_summary/turn_duration still settles after the end_turn settle window.
func TestTurnFailureObserverSettlesBareEndTurnAfterContinuedIn(t *testing.T) {
	promptAt := time.Date(2026, 12, 5, 15, 22, 2, 0, time.UTC)
	h := newClaudeContinuationHarness(t, promptAt)

	handoffAt := promptAt.Add(20 * time.Second)
	endTurnAt := handoffAt.Add(10 * time.Second)
	appendLines(t, h.parentPath,
		`{"type":"continued-in","timestamp":"`+handoffAt.Format(time.RFC3339Nano)+`","sessionId":"parent-1","continuedInSessionId":"child-quiet"}`,
	)
	childPath := filepath.Join(h.dir, "child-quiet.jsonl")
	appendLines(t, childPath,
		`{"type":"assistant","timestamp":"`+endTurnAt.Format(time.RFC3339Nano)+`","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"Quiet completion."}]}}`,
	)

	h.now = endTurnAt.Add(10 * time.Second)
	if got := h.poll(t); got.Activity.State != domain.ActivityActive {
		t.Fatalf("before settle window: state=%q, want active", got.Activity.State)
	}
	h.now = endTurnAt.Add(36 * time.Second)
	got := h.poll(t)
	if got.Activity.State != domain.ActivityIdle || got.Metadata.AgentSessionID != "child-quiet" {
		t.Fatalf("after settle window: state=%q native=%q, want idle + child-quiet", got.Activity.State, got.Metadata.AgentSessionID)
	}
}

// Bounded fallback: if the original transcript wrote continued-in and no child
// hooks or child transcript ever materialize, the observer waits the grace
// window (so a slow child startup isn't prematurely idled) and then closes the
// stuck turn without overwriting AgentSessionID with a nonexistent transcript.
func TestTurnFailureObserverBoundedFallbackWhenContinuedInTargetNeverAppears(t *testing.T) {
	promptAt := time.Date(2026, 12, 5, 15, 22, 2, 0, time.UTC)
	h := newClaudeContinuationHarness(t, promptAt)

	// Simulate a parent post-tool-use with slight clock skew past continued-in
	// so we also verify claude_activity_facts.parentState is cleared cleanly.
	handoffAt := promptAt.Add(28 * time.Second)
	if err := h.manager.ApplyActivitySignal(h.ctx, h.session.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Timestamp: handoffAt.Add(500 * time.Millisecond),
		Event: "post-tool-use", LaunchID: "launch-1", AgentSessionID: "parent-1", TranscriptPath: h.parentPath,
		ToolName: "Bash", ToolUseID: "tool-1",
	}); err != nil {
		t.Fatal(err)
	}
	appendLines(t, h.parentPath,
		`{"type":"continued-in","timestamp":"`+handoffAt.Format(time.RFC3339Nano)+`","sessionId":"parent-1","continuedInSessionId":"child-missing"}`,
	)

	h.now = handoffAt.Add(30 * time.Second)
	if got := h.poll(t); got.Activity.State != domain.ActivityActive {
		t.Fatalf("within missing grace: state=%q, want active", got.Activity.State)
	}

	h.now = handoffAt.Add(2*time.Minute + time.Second)
	got := h.poll(t)
	if got.Activity.State != domain.ActivityIdle {
		t.Fatalf("past missing grace: state=%q, want idle", got.Activity.State)
	}
	if got.Metadata.AgentSessionID != "parent-1" {
		t.Fatalf("missing child must not overwrite AgentSessionID: got %q, want parent-1", got.Metadata.AgentSessionID)
	}
	// A retry prompt starts a separate terminal turn row, proving the fallback
	// closed the handed-off turn instead of leaving responded_at NULL.
	if err := h.manager.ApplyActivitySignal(h.ctx, h.session.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Timestamp: h.now.Add(time.Second), Event: "user-prompt-submit",
		LaunchID: "launch-1", AgentSessionID: "parent-1", TranscriptPath: h.parentPath,
		TurnUserRequest: "Retry check", LatestUserPrompt: "Retry check",
		ConversationCheckpointOrigin: domain.ConversationCheckpointOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	turns, err := h.store.ListTerminalTurns(h.ctx, h.session.ID)
	if err != nil || len(turns) != 2 {
		t.Fatalf("fallback should have closed prior turn before retry: turns=%+v err=%v", turns, err)
	}
}

// No-handoff control: a normal Claude transcript with no continued-in and no
// Esc interrupt is left to Claude's normal Stop hook and is unchanged by the
// continuation observer.
func TestTurnFailureObserverLeavesNormalClaudeTurnUnchanged(t *testing.T) {
	promptAt := time.Date(2026, 12, 5, 15, 22, 2, 0, time.UTC)
	h := newClaudeContinuationHarness(t, promptAt)
	appendLines(t, h.parentPath,
		`{"type":"assistant","timestamp":"`+promptAt.Add(5*time.Second).Format(time.RFC3339Nano)+`","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"normal reply"}]}}`,
		`{"type":"system","subtype":"stop_hook_summary","timestamp":"`+promptAt.Add(6*time.Second).Format(time.RFC3339Nano)+`","preventedContinuation":false}`,
	)
	h.now = promptAt.Add(5 * time.Minute)
	if got := h.poll(t); got.Activity.State != domain.ActivityActive {
		t.Fatalf("no-handoff session should remain untouched by continuation observer: state=%q", got.Activity.State)
	}
}

// If the session was blocked on a permission dialog when the conversation
// handed off and the successor transcript completed its turn, continuation-stop
// is a turn boundary and must clear blocked to idle rather than being
// suppressed by tool-flight precedence.
func TestTurnFailureObserverContinuationStopClearsBlockedSession(t *testing.T) {
	promptAt := time.Date(2026, 12, 5, 15, 22, 2, 0, time.UTC)
	h := newClaudeContinuationHarness(t, promptAt)

	blockedAt := promptAt.Add(5 * time.Second)
	if err := h.manager.ApplyActivitySignal(h.ctx, h.session.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityBlocked, Timestamp: blockedAt, Event: "permission-request",
		LaunchID: "launch-1", AgentSessionID: "parent-1", TranscriptPath: h.parentPath,
		ToolName: "Bash", ToolUseID: "tool-1",
	}); err != nil {
		t.Fatal(err)
	}
	handoffAt := blockedAt.Add(5 * time.Second)
	doneAt := handoffAt.Add(20 * time.Second)
	appendLines(t, h.parentPath,
		`{"type":"continued-in","timestamp":"`+handoffAt.Format(time.RFC3339Nano)+`","sessionId":"parent-1","continuedInSessionId":"child-unblock"}`,
	)
	childPath := filepath.Join(h.dir, "child-unblock.jsonl")
	appendLines(t, childPath,
		`{"type":"assistant","timestamp":"`+doneAt.Add(-time.Second).Format(time.RFC3339Nano)+`","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"Resolved."}]}}`,
		`{"type":"system","subtype":"stop_hook_summary","timestamp":"`+doneAt.Format(time.RFC3339Nano)+`","preventedContinuation":false}`,
	)
	h.now = doneAt.Add(2 * time.Second)
	got := h.poll(t)
	if got.Activity.State != domain.ActivityIdle {
		t.Fatalf("blocked session after continuation completion: state=%q, want idle", got.Activity.State)
	}
	if got.Metadata.AgentSessionID != "child-unblock" || got.Metadata.NativeCheckpointEvidence != "" {
		t.Fatalf("metadata = (native=%q evidence=%q), want child-unblock and clean evidence",
			got.Metadata.AgentSessionID, got.Metadata.NativeCheckpointEvidence)
	}
}

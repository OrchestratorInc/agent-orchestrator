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

type recordingAgentEvents struct {
	turnEnds []bool
}

func (r *recordingAgentEvents) TurnEnded(_ domain.SessionRecord, failed bool) {
	r.turnEnds = append(r.turnEnds, failed)
}

func (r *recordingAgentEvents) SessionStopped(domain.SessionRecord) {}
func (r *recordingAgentEvents) SessionDied(domain.SessionRecord)    {}

type claudeContinuationHarness struct {
	ctx        context.Context
	store      *sqlite.Store
	manager    *lifecycle.Manager
	events     *recordingAgentEvents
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
	createdAt := promptAt.Add(-time.Minute)
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "cont", Path: t.TempDir(), RegisteredAt: createdAt}); err != nil {
		t.Fatal(err)
	}
	session, err := store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "cont", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeTUI,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: createdAt}, CreatedAt: createdAt, UpdatedAt: createdAt,
	})
	if err != nil {
		t.Fatal(err)
	}
	session.Metadata.RuntimeHandleID, session.Metadata.RuntimeLaunchID = "handle-1", "launch-1"
	if err := store.UpdateSession(ctx, session); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	parentPath := filepath.Join(dir, "parent-1.jsonl")
	appendLines(t, parentPath, `{"type":"user","timestamp":"`+promptAt.UTC().Format(time.RFC3339Nano)+`","message":{"content":"Check account for user@example.com"}}`)

	events := &recordingAgentEvents{}
	manager := lifecycle.New(store, nil, lifecycle.WithAgentEvents(events))
	h := &claudeContinuationHarness{
		ctx: ctx, store: store, manager: manager, events: events, session: session, dir: dir, parentPath: parentPath, now: promptAt.Add(5 * time.Second),
	}
	h.observer = NewTurnFailureObserver(store, manager, fakeAgents{domain.HarnessClaudeCode: claudecode.New()}, TurnFailureConfig{
		Logger:                   testLogger(),
		Clock:                    func() time.Time { return h.now },
		ContinuationMissingGrace: 2 * time.Minute,
	})
	if err := manager.ApplyActivitySignal(ctx, session.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Timestamp: promptAt, Event: "user-prompt-submit",
		LaunchID: "launch-1", AgentSessionID: "parent-1", TranscriptPath: parentPath, ProviderTurnID: "turn-1",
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

// Handoff with no child hooks: stays active while the child transcript shows
// running tools or preventedContinuation, then idles once the child finishes
// (including clearing a blocked permission state) without poisoning native
// checkpoint evidence.
func TestTurnFailureObserverRecoversContinuedInWithoutChildHooks(t *testing.T) {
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
	// Long-running tool in the child must never be prematurely idled.
	h.now = handoffAt.Add(10 * time.Minute)
	if got := h.poll(t); got.Activity.State != domain.ActivityActive {
		t.Fatalf("running tool in child: state=%q, want active", got.Activity.State)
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

	// A sticky blocked permission state must be cleared by continuation-stop.
	if err := h.manager.ApplyActivitySignal(h.ctx, h.session.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityBlocked, Timestamp: handoffAt.Add(12*time.Minute + 30*time.Second),
		Event: "permission-request", LaunchID: "launch-1", AgentSessionID: "parent-1", ToolUseID: "perm-1",
	}); err != nil {
		t.Fatal(err)
	}

	// Child finishes with stop_hook_summary + turn_duration + bookkeeping.
	doneAt := handoffAt.Add(13 * time.Minute)
	appendLines(t, childPath,
		`{"type":"assistant","timestamp":"`+doneAt.Add(-time.Second).Format(time.RFC3339Nano)+`","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"All clear for user@example.com."}]}}`,
		`{"type":"system","subtype":"stop_hook_summary","timestamp":"`+doneAt.Add(-100*time.Millisecond).Format(time.RFC3339Nano)+`","preventedContinuation":false}`,
		`{"type":"system","subtype":"turn_duration","timestamp":"`+doneAt.Format(time.RFC3339Nano)+`","durationMs":12000}`,
		`{"type":"last-prompt","sessionId":"child-1","lastPrompt":"Check account for user@example.com"}`,
	)
	beforeCompletion, ok, err := h.store.GetSession(h.ctx, h.session.ID)
	if err != nil || !ok {
		t.Fatalf("GetSession before completion: ok=%v err=%v", ok, err)
	}
	h.now = doneAt.Add(2 * time.Second)
	got := h.poll(t)
	if got.Activity.State != domain.ActivityIdle || !got.Activity.LastActivityAt.Equal(doneAt) {
		t.Fatalf("after child completion: activity=%+v, want idle at %v", got.Activity, doneAt)
	}
	if len(h.events.turnEnds) != 1 || h.events.turnEnds[0] {
		t.Fatalf("TurnEnded events = %v, want [false] (success, not failure)", h.events.turnEnds)
	}
	if got.Metadata.NativeCheckpointEvidence != beforeCompletion.Metadata.NativeCheckpointEvidence {
		t.Fatalf("NativeCheckpointEvidence changed on continuation-stop: got %q, want %q", got.Metadata.NativeCheckpointEvidence, beforeCompletion.Metadata.NativeCheckpointEvidence)
	}
	// Terminal turn closes with the child's final assistant reply, and a retry
	// prompt opens a separate turn.
	if err := h.manager.ApplyActivitySignal(h.ctx, h.session.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Timestamp: doneAt.Add(5 * time.Second), Event: "user-prompt-submit",
		LaunchID: "launch-1", AgentSessionID: "parent-1", TranscriptPath: h.parentPath,
		TurnUserRequest: "Follow up", LatestUserPrompt: "Follow up",
		ConversationCheckpointOrigin: domain.ConversationCheckpointOriginHuman,
	}); err != nil {
		t.Fatal(err)
	}
	turns, err := h.store.ListTerminalTurns(h.ctx, h.session.ID)
	if err != nil || len(turns) != 2 {
		t.Fatalf("ListTerminalTurns = (%d, %v), want 2", len(turns), err)
	}
	if turns[0].AgentResponse != "All clear for user@example.com." {
		t.Fatalf("turns[0].AgentResponse = %q, want child final reply", turns[0].AgentResponse)
	}
}

// Bounded fallback: if the original transcript wrote continued-in and no child
// transcript ever appears, wait the grace window and then idle the stuck turn.
func TestTurnFailureObserverBoundedFallbackAndNoHandoffUnchanged(t *testing.T) {
	t.Run("missing child transcript recovers after grace window", func(t *testing.T) {
		promptAt := time.Date(2026, 12, 5, 15, 22, 2, 0, time.UTC)
		h := newClaudeContinuationHarness(t, promptAt)
		handoffAt := promptAt.Add(28 * time.Second)
		appendLines(t, h.parentPath,
			`{"type":"continued-in","timestamp":"`+handoffAt.Format(time.RFC3339Nano)+`","sessionId":"parent-1","continuedInSessionId":"child-missing"}`,
		)
		h.now = handoffAt.Add(30 * time.Second)
		if got := h.poll(t); got.Activity.State != domain.ActivityActive {
			t.Fatalf("within missing grace: state=%q, want active", got.Activity.State)
		}
		h.now = handoffAt.Add(2*time.Minute + time.Second)
		if got := h.poll(t); got.Activity.State != domain.ActivityIdle {
			t.Fatalf("past missing grace: state=%q, want idle", got.Activity.State)
		}
		if len(h.events.turnEnds) != 1 || !h.events.turnEnds[0] {
			t.Fatalf("missing-transcript TurnEnded events = %v, want [true]", h.events.turnEnds)
		}
	})

	t.Run("no-handoff session stays unchanged", func(t *testing.T) {
		promptAt := time.Date(2026, 12, 5, 15, 22, 2, 0, time.UTC)
		h := newClaudeContinuationHarness(t, promptAt)
		appendLines(t, h.parentPath,
			`{"type":"assistant","timestamp":"`+promptAt.Add(5*time.Second).Format(time.RFC3339Nano)+`","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"normal reply"}]}}`,
			`{"type":"system","subtype":"stop_hook_summary","timestamp":"`+promptAt.Add(6*time.Second).Format(time.RFC3339Nano)+`","preventedContinuation":false}`,
		)
		h.now = promptAt.Add(5 * time.Minute)
		if got := h.poll(t); got.Activity.State != domain.ActivityActive {
			t.Fatalf("no-handoff session should stay active: state=%q", got.Activity.State)
		}
	})
}

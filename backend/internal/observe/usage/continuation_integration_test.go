package usage

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	usagesvc "github.com/aoagents/agent-orchestrator/backend/internal/service/usage"
)

// TestPipelineIngestsDiscoveredClaudeContinuation reproduces the #5745 shape:
// a claude session resumes into a new transcript uuid in the same project
// directory without emitting any hook. Reconcile must register the continuation
// (cwd matches the session workspace) and the pipeline must ingest both files,
// with the write-once event key keeping replays clean.
func TestPipelineIngestsDiscoveredClaudeContinuation(t *testing.T) {
	ctx := context.Background()
	now := time.Unix(1700000000, 0).UTC()
	store, session := seedUsageTestSession(
		t, t.TempDir(), "usage", domain.HarnessClaudeCode, domain.ActivityIdle, "old-root", now,
	)
	session.Metadata.WorkspacePath = filepath.Join(t.TempDir(), "worktree")
	mustNoError(t, store.UpdateSession(ctx, session))
	binding := seedUsageTestBinding(t, store, session, "old-root", domain.UsageBindingActive, now)

	claudeRoot := t.TempDir()
	projectDir := filepath.Join(claudeRoot, "encoded-worktree")
	assistantLine := func(msgID string, in, out int) string {
		return `{"type":"assistant","uuid":"` + msgID + `","message":{"id":"` + msgID + `","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":` +
			strconv.Itoa(in) + `,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":` + strconv.Itoa(out) + `}}}` + "\n"
	}
	writeLine(t, filepath.Join(projectDir, "old-root.jsonl"), assistantLine("msg-1", 8, 2))
	writeLine(t, filepath.Join(projectDir, "continuation-root.jsonl"),
		`{"type":"last-prompt","sessionId":"continuation-root"}`+"\n"+
			`{"type":"user","sessionId":"continuation-root","cwd":"`+session.Metadata.WorkspacePath+`"}`+"\n"+
			assistantLine("msg-1", 8, 2)+
			assistantLine("msg-2", 30, 10))

	collector := usagesvc.NewCollector(store, usagesvc.SourceRoots{ClaudeProjects: claudeRoot}, nil)
	mustNoError(t, collector.ReconcileSources(ctx, -1))

	continuation, ok, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "continuation-root")
	if err != nil || !ok {
		t.Fatalf("continuation binding ok=%v err=%v", ok, err)
	}
	if continuation.State != domain.UsageBindingActive {
		t.Fatalf("continuation binding state=%s, want active", continuation.State)
	}
	sources, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
	mustNoError(t, err)
	if len(sources) != 1 {
		t.Fatalf("old binding sources = %d, want 1", len(sources))
	}

	ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return now }})
	ingestAllWatchable(ctx, t, store, ingestor)
	// old-root: 8+2; continuation-root: 30+10.
	assertTokenAggregate(t, store, session.ID, 50)

	// A reconcile replay must not double count.
	mustNoError(t, collector.ReconcileSources(ctx, -1))
	ingestAllWatchable(ctx, t, store, ingestor)
	assertTokenAggregate(t, store, session.ID, 50)
}

func writeLine(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestCollectorCountsBackgroundTasksWithoutFinalizingTheWorker(t *testing.T) {
	ctx := context.Background()
	now := time.Unix(1700000000, 0).UTC()
	store, session := seedUsageTestSession(
		t, t.TempDir(), "my.app", domain.HarnessClaudeCode, domain.ActivityIdle, "worker-root", now,
	)
	worker, err := store.UpsertUsageBinding(ctx, domain.UsageBindingRecord{
		SessionID: session.ID, Harness: session.Harness, NativeRootID: "worker-root",
		ProviderHint: "anthropic", State: domain.UsageBindingActive, UpdatedAt: now,
	})
	mustNoError(t, err)

	collector := usagesvc.NewCollector(store, usagesvc.SourceRoots{
		ClaudeProjects: t.TempDir(), ClaudeBackground: filepath.Join(t.TempDir(), "background"),
	}, nil)
	ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return now }})
	record := func(input, output int64) {
		t.Helper()
		mustNoError(t, collector.RecordBackgroundTask(ctx, session.ID, session.Harness, []ports.ChatModelUsage{
			{Model: "claude-x[1m]", InputTokens: input, OutputTokens: output},
		}))
	}
	assertSettled := func(tokens int64) {
		t.Helper()
		for range 3 {
			ingestAllWatchable(ctx, t, store, ingestor)
			mustNoError(t, collector.ReconcileSources(ctx, -1))
			now = now.Add(time.Minute)
		}
		assertTokenAggregate(t, store, session.ID, tokens)
		calls, ok, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "background-"+string(session.ID))
		if err != nil || !ok || calls.State != domain.UsageBindingComplete || calls.LastErrorCode != "" || calls.ProviderHint != "anthropic" {
			t.Fatalf("background binding = %+v ok=%v err=%v, want complete on the worker's route", calls, ok, err)
		}
	}

	workerRoute := func(provider string) {
		t.Helper()
		worker.ProviderHint, worker.UpdatedAt = provider, now
		_, err := store.UpsertUsageBinding(ctx, worker)
		mustNoError(t, err)
	}

	record(40, 6)
	assertSettled(46)
	workerRoute("bedrock")
	record(10, 1)
	workerRoute("anthropic")
	record(20, 2)
	assertSettled(79)
	events, err := store.ListUsageReportEvents(ctx, time.Time{}, time.Now().Add(time.Hour))
	mustNoError(t, err)
	routes := map[string]int{}
	for _, event := range events {
		routes[event.BillingProviderID]++
	}
	if routes["bedrock"] != 1 || routes["anthropic"] != 2 {
		t.Fatalf("calls per billing route = %v, want each call kept on its own", routes)
	}

	models, err := store.ListUsageModelAggregates(ctx, session.ID)
	mustNoError(t, err)
	if len(models) != 1 || models[0].ModelID != "claude-x" {
		t.Fatalf("models = %+v, want claude-x alone", models)
	}
	if err := collector.RecordBackgroundTask(ctx, "../../escape", session.Harness, []ports.ChatModelUsage{{Model: "claude-x"}}); err == nil {
		t.Fatal("a session id that leaves the usage folder was accepted")
	}
	after, _, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "worker-root")
	mustNoError(t, err)
	if after.State != worker.State {
		t.Fatalf("worker binding state = %s, want %s", after.State, worker.State)
	}
}

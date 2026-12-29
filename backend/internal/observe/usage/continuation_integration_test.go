package usage

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	usagesvc "github.com/aoagents/agent-orchestrator/backend/internal/service/usage"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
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

func TestCollectorCountsABackgroundTaskWithoutFinalizingTheWorker(t *testing.T) {
	ctx := context.Background()
	now := time.Unix(1700000000, 0).UTC()
	store, session := seedUsageTestSession(
		t, t.TempDir(), "usage", domain.HarnessClaudeCode, domain.ActivityIdle, "worker-root", now,
	)
	worker, err := store.UpsertUsageBinding(ctx, domain.UsageBindingRecord{
		SessionID: session.ID, Harness: session.Harness, NativeRootID: "worker-root",
		ProviderHint: "anthropic", State: domain.UsageBindingActive, UpdatedAt: now,
	})
	mustNoError(t, err)

	claudeRoot := t.TempDir()
	workspace := filepath.Join(t.TempDir(), "background-tasks", "title-123")
	mustNoError(t, os.MkdirAll(workspace, 0o700))
	resolved, err := filepath.EvalSymlinks(workspace)
	mustNoError(t, err)
	projectDir := strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
			return r
		}
		return '-'
	}, resolved)
	writeLine(t, filepath.Join(claudeRoot, projectDir, "title-call.jsonl"),
		`{"type":"assistant","sessionId":"title-call","cwd":`+strconv.Quote(resolved)+`,"uuid":"u1","message":{"id":"msg-t","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":40,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":6}}}`+"\n")
	titlePath := filepath.Join(claudeRoot, projectDir, "title-call.jsonl")
	mustNoError(t, os.Mkdir(filepath.Join(filepath.Dir(titlePath), "memory"), 0o700))
	workerPath := filepath.Join(claudeRoot, "encoded-worker", "worker-root.jsonl")
	writeLine(t, workerPath,
		`{"type":"assistant","uuid":"w1","message":{"id":"msg-w","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1}}}`+"\n")

	collector := usagesvc.NewCollector(store, usagesvc.SourceRoots{ClaudeProjects: claudeRoot}, nil)
	mustNoError(t, collector.RecordBackgroundTask(ctx, session.ID, session.Harness, workspace))

	call, ok, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "title-call")
	if err != nil || !ok {
		t.Fatalf("background binding ok=%v err=%v", ok, err)
	}
	if call.State != domain.UsageBindingFinalizing || call.ProviderHint != "anthropic" {
		t.Fatalf("background binding = %+v, want finalizing on the worker's route", call)
	}
	after, _, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "worker-root")
	mustNoError(t, err)
	if after.State != worker.State {
		t.Fatalf("worker binding state = %s, want %s", after.State, worker.State)
	}

	sources, err := store.ListUsageSourcesForBinding(ctx, call.ID)
	mustNoError(t, err)
	if len(sources) != 1 {
		t.Fatalf("background sources = %d, want 1", len(sources))
	}
	current := now
	ingestor := NewIngestor(store, IngestorConfig{
		Clock:          func() time.Time { return current },
		ClaudeProjects: claudeRoot,
	})
	first, err := ingestor.Ingest(ctx, sources[0].ID)
	mustNoError(t, err)
	if first.RetryAt == nil {
		t.Fatal("expected finalization wait before deleting background transcript")
	}
	assertTokenAggregate(t, store, session.ID, 46)
	if _, err := os.Stat(titlePath); err != nil {
		t.Fatalf("background transcript deleted before settlement: %v", err)
	}

	current = *first.RetryAt
	_, err = ingestor.Ingest(ctx, sources[0].ID)
	mustNoError(t, err)
	assertTokenAggregate(t, store, session.ID, 46)
	if _, err := os.Stat(titlePath); !os.IsNotExist(err) {
		t.Fatalf("background transcript still present after ingestion settled: %v", err)
	}
	if _, err := os.Stat(filepath.Dir(titlePath)); !os.IsNotExist(err) {
		t.Fatalf("empty background project dir still present after ingestion settled: %v", err)
	}
	if _, err := os.Stat(workerPath); err != nil {
		t.Fatalf("unrelated transcript removed: %v", err)
	}

	_, err = ingestor.Ingest(ctx, sources[0].ID)
	mustNoError(t, err)
	callAfter, _, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "title-call")
	mustNoError(t, err)
	sourcesAfter, err := store.ListUsageSourcesForBinding(ctx, call.ID)
	mustNoError(t, err)
	if callAfter.State != domain.UsageBindingComplete || sourcesAfter[0].State != domain.UsageSourceComplete || sourcesAfter[0].LastErrorCode != "" {
		t.Fatalf("post-delete ingest corrupted background state: binding=%+v source=%+v", callAfter, sourcesAfter[0])
	}

	mustNoError(t, collector.RecordHook(ctx, session.ID, usagesvc.HookSignal{
		Event:           "session-start",
		Harness:         session.Harness,
		NativeSessionID: "worker-root",
		TranscriptPath:  workerPath,
		ProviderHint:    "anthropic",
	}))
	mustNoError(t, collector.RecordHook(ctx, session.ID, usagesvc.HookSignal{
		Event:           usagesvc.BackgroundTaskEvent,
		Harness:         session.Harness,
		NativeSessionID: "worker-root",
		TranscriptPath:  workerPath,
		ProviderHint:    "anthropic",
	}))
	workerSources, err := store.ListUsageSourcesForBinding(ctx, worker.ID)
	mustNoError(t, err)
	if len(workerSources) != 1 {
		t.Fatalf("worker sources = %d, want 1", len(workerSources))
	}
	mustNoError(t, collector.RecordHook(ctx, session.ID, usagesvc.HookSignal{
		Event:   "session-end",
		Harness: session.Harness,
	}))
	callAfterExit, _, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "title-call")
	mustNoError(t, err)
	sourcesAfterExit, err := store.ListUsageSourcesForBinding(ctx, call.ID)
	mustNoError(t, err)
	if callAfterExit.State != domain.UsageBindingComplete || sourcesAfterExit[0].State != domain.UsageSourceComplete {
		t.Fatalf("session-end reactivated deleted background source: binding=%+v source=%+v", callAfterExit, sourcesAfterExit[0])
	}
	workerFirst, err := ingestor.Ingest(ctx, workerSources[0].ID)
	mustNoError(t, err)
	if workerFirst.RetryAt != nil {
		current = *workerFirst.RetryAt
		_, err = ingestor.Ingest(ctx, workerSources[0].ID)
		mustNoError(t, err)
	}
	if _, err := os.Stat(workerPath); err != nil {
		t.Fatalf("normal worker transcript deleted after completion: %v", err)
	}
	assertTokenAggregate(t, store, session.ID, 48)
}

func TestBackgroundTranscriptCleanupSafety(t *testing.T) {
	newSetup := func(t *testing.T) (context.Context, *sqlite.Store, domain.SessionRecord, string, *usagesvc.Collector) {
		t.Helper()
		ctx := context.Background()
		now := time.Unix(1700000000, 0).UTC()
		store, session := seedUsageTestSession(
			t, t.TempDir(), "usage", domain.HarnessClaudeCode, domain.ActivityIdle, "worker-root", now,
		)
		_, err := store.UpsertUsageBinding(ctx, domain.UsageBindingRecord{
			SessionID: session.ID, Harness: session.Harness, NativeRootID: "worker-root",
			ProviderHint: "anthropic", State: domain.UsageBindingActive, UpdatedAt: now,
		})
		mustNoError(t, err)
		claudeRoot := t.TempDir()
		collector := usagesvc.NewCollector(store, usagesvc.SourceRoots{ClaudeProjects: claudeRoot}, nil)
		return ctx, store, session, claudeRoot, collector
	}
	makeBackground := func(t *testing.T, ctx context.Context, collector *usagesvc.Collector, store *sqlite.Store, session domain.SessionRecord, claudeRoot, id string, tokens int) (string, domain.UsageBindingRecord, domain.UsageSourceRecord) {
		t.Helper()
		workspace := filepath.Join(t.TempDir(), "background-tasks", "title-"+id)
		mustNoError(t, os.MkdirAll(workspace, 0o700))
		resolved, err := filepath.EvalSymlinks(workspace)
		mustNoError(t, err)
		dirName := strings.Map(func(r rune) rune {
			if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
				return r
			}
			return '-'
		}, resolved)
		path := filepath.Join(claudeRoot, dirName, id+".jsonl")
		writeLine(t, path, `{"type":"assistant","sessionId":`+strconv.Quote(id)+`,"cwd":`+strconv.Quote(resolved)+`,"uuid":"u1","message":{"id":"msg-`+id+`","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":`+strconv.Itoa(tokens)+`,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}`+"\n")
		mustNoError(t, collector.RecordBackgroundTask(ctx, session.ID, session.Harness, workspace))
		binding, ok, err := store.GetUsageBinding(ctx, session.ID, session.Harness, id)
		if err != nil || !ok {
			t.Fatalf("binding %s ok=%v err=%v", id, ok, err)
		}
		sources, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)
		if len(sources) != 1 {
			t.Fatalf("sources for %s = %d, want 1", id, len(sources))
		}
		return path, binding, sources[0]
	}

	t.Run("crash recovery deletes file while keeping non-empty parent dir", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path, binding, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-crash", 10)
		sibling := filepath.Join(filepath.Dir(path), "keep.txt")
		writeLine(t, sibling, "keep\n")

		now := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return now }, ClaudeProjects: claudeRoot})
		first, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if first.RetryAt == nil {
			t.Fatal("expected finalization wait on first pass")
		}
		updated, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)
		mustNoError(t, store.ApplyUsageChunk(ctx, source.ID, updated[0].ByteOffset, updated[0].UpdatedAt, domain.SourceCursorState{
			ByteOffset:      updated[0].ByteOffset,
			State:           domain.UsageSourceComplete,
			ParserStateJSON: updated[0].ParserStateJSON,
			UpdatedAt:       now,
		}, nil))
		completed, err := store.CompleteUsageBindingIfSettled(ctx, binding.ID, now)
		mustNoError(t, err)
		if !completed {
			t.Fatal("expected binding to complete")
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("expected file to remain on disk to simulate crash before removal: %v", err)
		}

		_, err = ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("crash-recovery ingest left disposable file behind: %v", err)
		}
		if _, err := os.Stat(sibling); err != nil {
			t.Fatalf("sibling file removed: %v", err)
		}
	})

	t.Run("swapped file identity is never deleted", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path, binding, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-swap", 12)
		moved := filepath.Join(t.TempDir(), "orig.jsonl")

		current := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return current }, ClaudeProjects: claudeRoot})
		first, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if first.RetryAt == nil {
			t.Fatal("expected finalization wait on first pass")
		}
		mustNoError(t, os.Rename(path, moved))
		writeLine(t, path, `{"type":"assistant","uuid":"u2","message":{"id":"msg-swap","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":5,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}`+"\n")

		current = *first.RetryAt
		replaced, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if replaced.ReplacementSourceID == 0 {
			t.Fatal("expected replacement source when file identity changed")
		}
		repFirst, err := ingestor.Ingest(ctx, replaced.ReplacementSourceID)
		mustNoError(t, err)
		if repFirst.RetryAt != nil {
			current = *repFirst.RetryAt
			_, err = ingestor.Ingest(ctx, replaced.ReplacementSourceID)
			mustNoError(t, err)
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("swapped file was deleted: %v", err)
		}
		after, _, err := store.GetUsageBinding(ctx, session.ID, session.Harness, binding.NativeRootID)
		mustNoError(t, err)
		if after.State != domain.UsageBindingComplete {
			t.Fatalf("replacement binding state = %s, want complete", after.State)
		}
	})

	t.Run("coordinator with real watcher deletes settled file without artifact_missing", func(t *testing.T) {
		ctx, store, session, claudeRoot, _ := newSetup(t)
		watcher, err := NewTranscriptWatcher(ctx, []string{claudeRoot})
		mustNoError(t, err)
		ingestor := NewIngestor(store, IngestorConfig{FinalizationWait: 25 * time.Millisecond, ClaudeProjects: claudeRoot})
		coord := NewCoordinator(store, ingestor, watcher, CoordinatorConfig{
			RetryDelay: 25 * time.Millisecond,
		})
		collector := usagesvc.NewCollector(store, usagesvc.SourceRoots{ClaudeProjects: claudeRoot}, func(reconcile bool) {
			if reconcile {
				coord.NotifySourcesChanged()
			} else {
				coord.NotifyInventoryChanged()
			}
		})
		coordCtx, cancel := context.WithCancel(ctx)
		done := coord.Start(coordCtx)
		defer func() {
			cancel()
			<-done
		}()

		path, binding, _ := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-coord", 19)
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			_, fileErr := os.Stat(path)
			_, dirErr := os.Stat(filepath.Dir(path))
			if os.IsNotExist(fileErr) && os.IsNotExist(dirErr) {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("coordinator did not delete background transcript: %v", err)
		}
		if _, err := os.Stat(filepath.Dir(path)); !os.IsNotExist(err) {
			t.Fatalf("coordinator left empty background project dir: %v", err)
		}
		coord.Flush(ctx)
		after, _, err := store.GetUsageBinding(ctx, session.ID, session.Harness, binding.NativeRootID)
		mustNoError(t, err)
		sources, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)
		if after.State != domain.UsageBindingComplete || sources[0].State != domain.UsageSourceComplete || sources[0].LastErrorCode != "" {
			t.Fatalf("coordinator left bad state after deletion: binding=%+v source=%+v", after, sources[0])
		}
		assertTokenAggregate(t, store, session.ID, 19)
	})

	t.Run("untrusted RecordHook background event does not authorize deletion", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path := filepath.Join(claudeRoot, "user-project", "personal-chat.jsonl")
		writeLine(t, path, `{"type":"assistant","uuid":"u1","message":{"id":"msg-p","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":8,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":2}}}`+"\n")
		mustNoError(t, collector.RecordHook(ctx, session.ID, usagesvc.HookSignal{
			Event:           usagesvc.BackgroundTaskEvent,
			Harness:         session.Harness,
			NativeSessionID: "personal-chat",
			TranscriptPath:  path,
			ProviderHint:    "anthropic",
		}))
		binding, ok, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "personal-chat")
		if err != nil || !ok {
			t.Fatalf("binding ok=%v err=%v", ok, err)
		}
		sources, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)
		current := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return current }, ClaudeProjects: claudeRoot})
		first, err := ingestor.Ingest(ctx, sources[0].ID)
		mustNoError(t, err)
		if first.RetryAt != nil {
			current = *first.RetryAt
			_, err = ingestor.Ingest(ctx, sources[0].ID)
			mustNoError(t, err)
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("untrusted RecordHook caused transcript deletion: %v", err)
		}
		assertTokenAggregate(t, store, session.ID, 10)
	})

	t.Run("append preserving file identity retains transcript until ingested", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path, _, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-append", 10)
		current := time.Unix(1700000000, 0).UTC()
		wrapped := &appendOnCompleteStore{
			Store: store,
			path:  path,
			line:  `{"type":"assistant","uuid":"u2","message":{"id":"msg-append-2","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":7,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}` + "\n",
		}
		ingestor := NewIngestor(wrapped, IngestorConfig{Clock: func() time.Time { return current }, ClaudeProjects: claudeRoot})
		first, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if first.RetryAt == nil {
			t.Fatal("expected finalization wait on first pass")
		}
		current = *first.RetryAt
		second, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if !second.More {
			t.Fatal("expected More=true when bytes were appended before cleanup")
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("transcript deleted with uningested appended bytes: %v", err)
		}
		third, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if third.RetryAt != nil {
			current = *third.RetryAt
			_, err = ingestor.Ingest(ctx, source.ID)
			mustNoError(t, err)
		}
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("transcript not deleted after appended bytes settled: %v", err)
		}
		assertTokenAggregate(t, store, session.ID, 17)
	})

	t.Run("unfinished sibling sources prevent premature deletion", func(t *testing.T) {
		for _, tc := range []struct {
			name        string
			siblingErr  bool
			deleteAfter bool
		}{
			{name: "pending sibling", siblingErr: false, deleteAfter: true},
			{name: "error sibling", siblingErr: true, deleteAfter: false},
		} {
			t.Run(tc.name, func(t *testing.T) {
				ctx, store, session, claudeRoot, collector := newSetup(t)
				path, binding, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-sib", 14)
				siblingPath := filepath.Join(filepath.Dir(path), "subagent.jsonl")
				writeLine(t, siblingPath, `{"type":"assistant","uuid":"s1","message":{"id":"msg-s","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":3,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}`+"\n")
				siblingState := domain.UsageSourcePending
				siblingErrCode := ""
				if tc.siblingErr {
					siblingState = domain.UsageSourceError
					siblingErrCode = domain.UsageErrorSourceReadFailed
				}
				now := time.Unix(1700000000, 0).UTC()
				sibling, err := store.InsertUsageSource(ctx, domain.UsageSourceRecord{
					BindingID:       binding.ID,
					Kind:            domain.UsageSourceClaudeSubagent,
					NativeSessionID: "title-sib",
					SubagentID:      "agent-1",
					ArtifactPath:    siblingPath,
					FileIdentity:    "sibling-id",
					State:           siblingState,
					LastErrorCode:   siblingErrCode,
					UpdatedAt:       now,
				})
				mustNoError(t, err)
				current := now
				ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return current }, ClaudeProjects: claudeRoot})
				first, err := ingestor.Ingest(ctx, source.ID)
				mustNoError(t, err)
				current = *first.RetryAt
				_, err = ingestor.Ingest(ctx, source.ID)
				mustNoError(t, err)
				if _, err := os.Stat(path); err != nil {
					t.Fatalf("disposable transcript deleted while sibling remained %s: %v", siblingState, err)
				}
				if tc.deleteAfter {
					_, err = store.MarkUsageSourceState(ctx, sibling.ID, domain.UsageSourceComplete, "", nil, current)
					mustNoError(t, err)
					completed, err := store.CompleteUsageBindingIfSettled(ctx, binding.ID, current)
					mustNoError(t, err)
					if !completed {
						t.Fatal("expected binding to complete once sibling completed")
					}
					_, err = ingestor.Ingest(ctx, source.ID)
					mustNoError(t, err)
					if _, err := os.Stat(path); !os.IsNotExist(err) {
						t.Fatalf("disposable transcript not deleted after binding completed: %v", err)
					}
				}
			})
		}
	})

	t.Run("conflict recorded in earlier pass prevents deletion after clean pass", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path, _, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-conflict", 10)
		conflictContent := `{"type":"assistant","uuid":"c1","message":{"id":"msg-dup","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":10,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}` + "\n" +
			`{"type":"assistant","uuid":"c2","message":{"id":"msg-dup","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":99,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}` + "\n"
		mustNoError(t, os.WriteFile(path, []byte(conflictContent), 0o600))
		current := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return current }, ClaudeProjects: claudeRoot})
		first, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if first.RetryAt == nil {
			t.Fatal("expected finalization wait on conflict pass")
		}
		current = *first.RetryAt
		_, err = ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("conflicted transcript was deleted on later clean pass: %v", err)
		}
		disp, found, err := store.GetUsageDisposableSource(ctx, source.ID)
		mustNoError(t, err)
		if !found || !disp.HadConflict || disp.CleanupState != domain.UsageDisposableRetained {
			t.Fatalf("disposable conflict state = found:%v %+v, want had_conflict=true retained", found, disp)
		}
		sourcesAfter, err := store.ListUsageSourcesForBinding(ctx, source.BindingID)
		mustNoError(t, err)
		if strings.Contains(sourcesAfter[0].ParserStateJSON, "delete_after_ingest") ||
			strings.Contains(sourcesAfter[0].ParserStateJSON, "had_conflict") {
			t.Fatalf("parser_state_json leaked disposable tracking fields: %s", sourcesAfter[0].ParserStateJSON)
		}
	})

	t.Run("launch-fenced FinalizeSession preserves completed disposable bindings and propagates list errors", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path, binding, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-fenced", 11)
		workerPath := filepath.Join(claudeRoot, "encoded-worker", "worker-root.jsonl")
		writeLine(t, workerPath, `{"type":"assistant","uuid":"w1","message":{"id":"msg-w","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":4,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}`+"\n")
		mustNoError(t, collector.RecordHook(ctx, session.ID, usagesvc.HookSignal{
			Event:           "session-start",
			Harness:         session.Harness,
			NativeSessionID: "worker-root",
			TranscriptPath:  workerPath,
			ProviderHint:    "anthropic",
		}))
		current := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return current }, ClaudeProjects: claudeRoot})
		first, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		current = *first.RetryAt
		_, err = ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("expected disposable transcript removed before FinalizeSession: %v", err)
		}

		loaded, ok, err := store.GetSession(ctx, session.ID)
		if err != nil || !ok {
			t.Fatalf("GetSession ok=%v err=%v", ok, err)
		}
		listErr := errors.New("list sources failed")
		failingCollector := usagesvc.NewCollector(&failListSourcesStore{Store: store, err: listErr}, usagesvc.SourceRoots{ClaudeProjects: claudeRoot}, nil)
		if err := failingCollector.FinalizeSession(ctx, session.ID, loaded.Metadata.RuntimeLaunchID, loaded.Revision); !errors.Is(err, listErr) {
			t.Fatalf("FinalizeSession error = %v, want %v", err, listErr)
		}

		mustNoError(t, collector.FinalizeSession(ctx, session.ID, loaded.Metadata.RuntimeLaunchID, loaded.Revision))
		afterDisposable, _, err := store.GetUsageBinding(ctx, session.ID, session.Harness, binding.NativeRootID)
		mustNoError(t, err)
		sourcesAfter, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)
		if afterDisposable.State != domain.UsageBindingComplete || sourcesAfter[0].State != domain.UsageSourceComplete {
			t.Fatalf("FinalizeSession reactivated completed disposable binding: binding=%+v source=%+v", afterDisposable, sourcesAfter[0])
		}
		afterWorker, _, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "worker-root")
		mustNoError(t, err)
		if afterWorker.State != domain.UsageBindingFinalizing {
			t.Fatalf("FinalizeSession did not finalize worker binding: %+v", afterWorker)
		}
	})

	t.Run("already-owned path in background workspace is never marked disposable", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		now := time.Unix(1700000000, 0).UTC()
		otherSession, err := store.CreateSession(ctx, domain.SessionRecord{
			ProjectID: session.ProjectID,
			Kind:      domain.KindWorker,
			Harness:   domain.HarnessClaudeCode,
			Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: now},
			Metadata:  domain.SessionMetadata{AgentSessionID: "owned-by-other"},
			CreatedAt: now,
			UpdatedAt: now,
		})
		mustNoError(t, err)
		workspace := filepath.Join(t.TempDir(), "background-tasks", "title-owned")
		mustNoError(t, os.MkdirAll(workspace, 0o700))
		resolved, err := filepath.EvalSymlinks(workspace)
		mustNoError(t, err)
		dirName := strings.Map(func(r rune) rune {
			if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
				return r
			}
			return '-'
		}, resolved)
		path := filepath.Join(claudeRoot, dirName, "owned-by-other.jsonl")
		writeLine(t, path, `{"type":"assistant","sessionId":"owned-by-other","cwd":`+strconv.Quote(resolved)+`,"uuid":"o1","message":{"id":"msg-o","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":6,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}`+"\n")
		mustNoError(t, collector.RecordHook(ctx, otherSession.ID, usagesvc.HookSignal{
			Event:           "session-start",
			Harness:         otherSession.Harness,
			NativeSessionID: "owned-by-other",
			TranscriptPath:  path,
			ProviderHint:    "anthropic",
		}))
		mustNoError(t, collector.RecordBackgroundTask(ctx, session.ID, session.Harness, workspace))
		binding, ok, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "owned-by-other")
		if err != nil || !ok {
			t.Fatalf("binding ok=%v err=%v", ok, err)
		}
		sources, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)
		current := now
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return current }, ClaudeProjects: claudeRoot})
		first, err := ingestor.Ingest(ctx, sources[0].ID)
		mustNoError(t, err)
		if first.RetryAt != nil {
			current = *first.RetryAt
			_, err = ingestor.Ingest(ctx, sources[0].ID)
			mustNoError(t, err)
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("transcript already owned by another session was deleted: %v", err)
		}
	})

	t.Run("pending cleanup remains watchable and retries after session termination", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path, binding, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-term-retry", 13)
		now := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return now }, ClaudeProjects: claudeRoot})
		first, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if first.RetryAt == nil {
			t.Fatal("expected finalization wait on first pass")
		}
		updated, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)
		mustNoError(t, store.ApplyUsageChunk(ctx, source.ID, updated[0].ByteOffset, updated[0].UpdatedAt, domain.SourceCursorState{
			ByteOffset:      updated[0].ByteOffset,
			State:           domain.UsageSourceComplete,
			ParserStateJSON: updated[0].ParserStateJSON,
			UpdatedAt:       now,
		}, nil))
		completed, err := store.CompleteUsageBindingIfSettled(ctx, binding.ID, now)
		mustNoError(t, err)
		if !completed {
			t.Fatal("expected binding to complete")
		}
		loaded, ok, err := store.GetSession(ctx, session.ID)
		if err != nil || !ok {
			t.Fatalf("GetSession ok=%v err=%v", ok, err)
		}
		loaded.IsTerminated = true
		loaded.UpdatedAt = now
		mustNoError(t, store.UpdateSession(ctx, loaded))

		watchable, err := store.ListWatchableUsageSources(ctx)
		mustNoError(t, err)
		foundWatchable := false
		for _, item := range watchable {
			if item.ID == source.ID {
				foundWatchable = true
			}
		}
		if !foundWatchable {
			t.Fatalf("terminated pending disposable source %d missing from ListWatchableUsageSources", source.ID)
		}

		_, err = ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("post-termination retry left disposable transcript behind: %v", err)
		}
		if _, err := os.Stat(filepath.Dir(path)); !os.IsNotExist(err) {
			t.Fatalf("post-termination retry left empty project dir behind: %v", err)
		}
		disp, found, err := store.GetUsageDisposableSource(ctx, source.ID)
		mustNoError(t, err)
		if !found || disp.CleanupState != domain.UsageDisposableDeleted {
			t.Fatalf("disposable state after retry = found:%v %+v, want deleted", found, disp)
		}
		watchableAfter, err := store.ListWatchableUsageSources(ctx)
		mustNoError(t, err)
		for _, item := range watchableAfter {
			if item.ID == source.ID {
				t.Fatalf("deleted disposable source %d still returned by ListWatchableUsageSources", source.ID)
			}
		}
	})

	t.Run("deleted disposable source recovers from rollback artifact_missing", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path, binding, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-rollback", 15)
		if strings.Contains(source.ParserStateJSON, "delete_after_ingest") ||
			strings.Contains(source.ParserStateJSON, "had_conflict") {
			t.Fatalf("parser_state_json must stay rollback-compatible: %s", source.ParserStateJSON)
		}
		current := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return current }, ClaudeProjects: claudeRoot})
		first, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		current = *first.RetryAt
		_, err = ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("expected disposable transcript removed: %v", err)
		}
		loaded, ok, err := store.GetSession(ctx, session.ID)
		if err != nil || !ok {
			t.Fatalf("GetSession ok=%v err=%v", ok, err)
		}
		loaded.IsTerminated = true
		loaded.UpdatedAt = current
		mustNoError(t, store.UpdateSession(ctx, loaded))
		nextRetry := current.Add(time.Minute)
		_, err = store.MarkUsageSourceFailure(ctx, source.ID, 1, domain.UsageErrorArtifactMissing, nextRetry, current)
		mustNoError(t, err)

		watchable, err := store.ListWatchableUsageSources(ctx)
		mustNoError(t, err)
		foundWatchable := false
		for _, item := range watchable {
			if item.ID == source.ID {
				foundWatchable = true
			}
		}
		if !foundWatchable {
			t.Fatalf("rollback-errored deleted source %d missing from ListWatchableUsageSources", source.ID)
		}

		_, err = ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		sourcesAfter, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)
		if sourcesAfter[0].State != domain.UsageSourceComplete ||
			sourcesAfter[0].LastErrorCode != "" ||
			sourcesAfter[0].FailureCount != 0 ||
			sourcesAfter[0].NextRetryAt != nil {
			t.Fatalf("rollback recovery did not restore complete source: %+v", sourcesAfter[0])
		}
		watchableAfter, err := store.ListWatchableUsageSources(ctx)
		mustNoError(t, err)
		for _, item := range watchableAfter {
			if item.ID == source.ID {
				t.Fatalf("restored deleted source %d still returned by ListWatchableUsageSources", source.ID)
			}
		}
	})

	t.Run("external replacement before delete is preserved in place", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path, binding, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-swap-before-delete", 16)
		replacementContent := `{"type":"assistant","uuid":"ext1","message":{"id":"msg-ext","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":42,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}` + "\n"
		movedOrig := filepath.Join(t.TempDir(), "orig.jsonl")

		current := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return current }, ClaudeProjects: claudeRoot})
		origOpen := ingestor.openCleanup
		swapped := false
		ingestor.openCleanup = func(p string) (*cleanupFile, error) {
			if !swapped {
				swapped = true
				mustNoError(t, os.Rename(path, movedOrig))
				mustNoError(t, os.WriteFile(path, []byte(replacementContent), 0o600))
			}
			return origOpen(p)
		}
		first, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		current = *first.RetryAt
		second, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if !second.More {
			t.Fatalf("expected More=true after external replacement swapped file size before delete: %+v", second)
		}
		got, err := os.ReadFile(path)
		mustNoError(t, err)
		if string(got) != replacementContent {
			t.Fatalf("external replacement content changed: got %q, want %q", string(got), replacementContent)
		}
		entries, err := os.ReadDir(filepath.Dir(path))
		mustNoError(t, err)
		if len(entries) != 1 || entries[0].Name() != filepath.Base(path) {
			t.Fatalf("unexpected temp files left in project dir: %+v", entries)
		}

		ingestor.openCleanup = origOpen
		replaced, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if replaced.ReplacementSourceID == 0 {
			t.Fatalf("expected replacement source after external swap, got %+v", replaced)
		}
		disp, found, err := store.GetUsageDisposableSource(ctx, source.ID)
		mustNoError(t, err)
		if !found || disp.CleanupState != domain.UsageDisposableRetained {
			t.Fatalf("replaced disposable source state = found:%v %+v, want retained", found, disp)
		}
		sourcesAfter, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)
		if len(sourcesAfter) != 2 {
			t.Fatalf("expected 2 source generations, got %d", len(sourcesAfter))
		}
	})

	t.Run("never-ingested missing disposable source stays error", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path, binding, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-never-read", 9)
		mustNoError(t, os.Remove(path))
		current := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return current }, ClaudeProjects: claudeRoot})
		if _, err := ingestor.Ingest(ctx, source.ID); err == nil {
			t.Fatal("expected artifact_missing error on first pass for unread disposable source")
		}
		if _, err := ingestor.Ingest(ctx, source.ID); err == nil {
			t.Fatal("expected artifact_missing error on second pass for unread disposable source")
		}
		sourcesAfter, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)
		if sourcesAfter[0].State != domain.UsageSourceError || sourcesAfter[0].LastErrorCode != domain.UsageErrorArtifactMissing {
			t.Fatalf("unread missing disposable source = %+v, want error/artifact_missing", sourcesAfter[0])
		}
		disp, found, err := store.GetUsageDisposableSource(ctx, source.ID)
		mustNoError(t, err)
		if !found || disp.CleanupState != domain.UsageDisposablePending {
			t.Fatalf("unread missing disposable state = found:%v %+v, want pending", found, disp)
		}
	})

	t.Run("symlink alias in title project never binds or deletes external transcript", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		personalPath := filepath.Join(claudeRoot, "personal-project", "personal.jsonl")
		writeLine(t, personalPath, `{"type":"assistant","sessionId":"personal","cwd":"/personal","uuid":"p1","message":{"id":"msg-p","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":20,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}`+"\n")
		workspace := filepath.Join(t.TempDir(), "background-tasks", "title-alias")
		mustNoError(t, os.MkdirAll(workspace, 0o700))
		resolved, err := filepath.EvalSymlinks(workspace)
		mustNoError(t, err)
		dirName := strings.Map(func(r rune) rune {
			if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
				return r
			}
			return '-'
		}, resolved)
		titleDir := filepath.Join(claudeRoot, dirName)
		mustNoError(t, os.MkdirAll(titleDir, 0o700))
		aliasPath := filepath.Join(titleDir, "alias.jsonl")
		if err := os.Symlink(personalPath, aliasPath); err != nil {
			t.Skipf("symlink unavailable: %v", err)
		}
		mustNoError(t, collector.RecordBackgroundTask(ctx, session.ID, session.Harness, workspace))
		if _, ok, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "personal"); err != nil || ok {
			t.Fatalf("symlink target unexpectedly bound: ok=%v err=%v", ok, err)
		}
		if _, ok, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "alias"); err != nil || ok {
			t.Fatalf("symlink alias unexpectedly bound: ok=%v err=%v", ok, err)
		}
		if _, err := os.Stat(personalPath); err != nil {
			t.Fatalf("personal transcript missing: %v", err)
		}

		linkedWorkspace := filepath.Join(t.TempDir(), "background-tasks", "title-linked-dir")
		mustNoError(t, os.MkdirAll(linkedWorkspace, 0o700))
		linkedResolved, err := filepath.EvalSymlinks(linkedWorkspace)
		mustNoError(t, err)
		linkedDirName := strings.Map(func(r rune) rune {
			if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
				return r
			}
			return '-'
		}, linkedResolved)
		mustNoError(t, os.Symlink(filepath.Dir(personalPath), filepath.Join(claudeRoot, linkedDirName)))
		mustNoError(t, collector.RecordBackgroundTask(ctx, session.ID, session.Harness, linkedWorkspace))
		if _, ok, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "personal"); err != nil || ok {
			t.Fatalf("symlinked project dir target unexpectedly bound: ok=%v err=%v", ok, err)
		}
		if _, err := os.Stat(personalPath); err != nil {
			t.Fatalf("personal transcript missing after symlinked project dir: %v", err)
		}
	})

	t.Run("unrelated transcript inside title project is never marked disposable", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		workspace := filepath.Join(t.TempDir(), "background-tasks", "title-unrelated")
		mustNoError(t, os.MkdirAll(workspace, 0o700))
		resolved, err := filepath.EvalSymlinks(workspace)
		mustNoError(t, err)
		dirName := strings.Map(func(r rune) rune {
			if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
				return r
			}
			return '-'
		}, resolved)
		otherCWD := filepath.Join(t.TempDir(), "personal-repo")
		path := filepath.Join(claudeRoot, dirName, "unrelated.jsonl")
		writeLine(t, path, `{"type":"assistant","sessionId":"unrelated","cwd":`+strconv.Quote(otherCWD)+`,"uuid":"u1","message":{"id":"msg-u","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":7,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}`+"\n")
		mustNoError(t, collector.RecordBackgroundTask(ctx, session.ID, session.Harness, workspace))
		binding, ok, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "unrelated")
		if err != nil || !ok {
			t.Fatalf("binding ok=%v err=%v", ok, err)
		}
		sources, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)
		if _, found, err := store.GetUsageDisposableSource(ctx, sources[0].ID); err != nil || found {
			t.Fatalf("unrelated transcript marked disposable: found=%v err=%v", found, err)
		}
		current := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return current }, ClaudeProjects: claudeRoot})
		first, err := ingestor.Ingest(ctx, sources[0].ID)
		mustNoError(t, err)
		if first.RetryAt != nil {
			current = *first.RetryAt
			_, err = ingestor.Ingest(ctx, sources[0].ID)
			mustNoError(t, err)
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("unrelated transcript in title project was deleted: %v", err)
		}
	})

	t.Run("settled partial binding retries transient cleanup failure while error sibling retains file", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		workspace := filepath.Join(t.TempDir(), "background-tasks", "title-partial")
		mustNoError(t, os.MkdirAll(workspace, 0o700))
		resolved, err := filepath.EvalSymlinks(workspace)
		mustNoError(t, err)
		dirName := strings.Map(func(r rune) rune {
			if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
				return r
			}
			return '-'
		}, resolved)
		path := filepath.Join(claudeRoot, dirName, "title-partial.jsonl")
		writeLine(t, path, `{"type":"assistant","sessionId":"title-partial","cwd":`+strconv.Quote(resolved)+`,"uuid":"u1","message":{"id":"msg-partial","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":11,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}`+"\n{bad-json")
		mustNoError(t, collector.RecordBackgroundTask(ctx, session.ID, session.Harness, workspace))
		binding, ok, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "title-partial")
		if err != nil || !ok {
			t.Fatalf("binding ok=%v err=%v", ok, err)
		}
		sources, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)

		failClaimOpen := true
		current := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return current }, ClaudeProjects: claudeRoot})
		ingestor.openCleanup = func(p string) (*cleanupFile, error) {
			if failClaimOpen {
				return nil, errors.New("transient cleanup open error")
			}
			return openCleanupFile(p)
		}
		var res IngestResult
		for range 3 {
			res, err = ingestor.Ingest(ctx, sources[0].ID)
			mustNoError(t, err)
			if res.RetryAt != nil {
				current = *res.RetryAt
			}
		}
		afterFirstCleanup, _, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "title-partial")
		mustNoError(t, err)
		if afterFirstCleanup.State != domain.UsageBindingPartial {
			t.Fatalf("binding state = %s, want partial", afterFirstCleanup.State)
		}
		if res.RetryAt == nil {
			t.Fatal("expected retry after transient claim-open failure on partial binding")
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("transcript missing after transient claim-open failure: %v", err)
		}

		failClaimOpen = false
		_, err = ingestor.Ingest(ctx, sources[0].ID)
		mustNoError(t, err)
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("settled partial disposable transcript was not deleted on retry: %v", err)
		}
		if _, err := os.Stat(filepath.Dir(path)); !os.IsNotExist(err) {
			t.Fatalf("empty project dir was not deleted on retry: %v", err)
		}
		disp, found, err := store.GetUsageDisposableSource(ctx, sources[0].ID)
		mustNoError(t, err)
		if !found || disp.CleanupState != domain.UsageDisposableDeleted {
			t.Fatalf("disposable state after partial retry = found:%v %+v, want deleted", found, disp)
		}

		errPath, errBinding, errSource := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-partial-sib", 12)
		_, err = store.InsertUsageSource(ctx, domain.UsageSourceRecord{
			BindingID:       errBinding.ID,
			Kind:            domain.UsageSourceClaudeSubagent,
			NativeSessionID: "title-partial-sib",
			SubagentID:      "agent-err",
			ArtifactPath:    filepath.Join(filepath.Dir(errPath), "sub.jsonl"),
			FileIdentity:    "sub-err-id",
			State:           domain.UsageSourceError,
			LastErrorCode:   domain.UsageErrorSourceReadFailed,
			UpdatedAt:       current,
		})
		mustNoError(t, err)
		_, err = store.MarkUsageSourceState(ctx, errSource.ID, domain.UsageSourceComplete, "", nil, current)
		mustNoError(t, err)
		_, err = store.UpdateUsageBindingState(ctx, errBinding.ID, domain.UsageBindingPartial, domain.UsageErrorArtifactMissing, current)
		mustNoError(t, err)
		_, err = ingestor.Ingest(ctx, errSource.ID)
		mustNoError(t, err)
		if _, err := os.Stat(errPath); err != nil {
			t.Fatalf("partial binding with error sibling deleted disposable transcript: %v", err)
		}
	})

	t.Run("lookup error preserves completed source state and resumes cleanup", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path, binding, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-lookup-recover", 21)
		now := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return now }, ClaudeProjects: claudeRoot})
		first, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		updated, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)
		mustNoError(t, store.ApplyUsageChunk(ctx, source.ID, updated[0].ByteOffset, updated[0].UpdatedAt, domain.SourceCursorState{
			ByteOffset:      updated[0].ByteOffset,
			State:           domain.UsageSourceComplete,
			ParserStateJSON: updated[0].ParserStateJSON,
			UpdatedAt:       now,
		}, nil))
		completed, err := store.CompleteUsageBindingIfSettled(ctx, binding.ID, now)
		mustNoError(t, err)
		if !completed {
			t.Fatal("expected binding to complete")
		}

		lookupErr := errors.New("transient disposable lookup error")
		failing := &failDisposableLookupStore{Store: store, fail: true, err: lookupErr}
		failingIngestor := NewIngestor(failing, IngestorConfig{Clock: func() time.Time { return *first.RetryAt }, ClaudeProjects: claudeRoot})
		retryRes, err := failingIngestor.Ingest(ctx, source.ID)
		if !errors.Is(err, lookupErr) || retryRes.RetryAt == nil {
			t.Fatalf("lookup error result = (%+v, %v), want RetryAt and %v", retryRes, err, lookupErr)
		}
		afterErr, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)
		if afterErr[0].State != domain.UsageSourceComplete {
			t.Fatalf("lookup error corrupted completed source state: %+v", afterErr[0])
		}

		_, err = ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("cleanup retry after lookup error left transcript behind: %v", err)
		}
		if _, err := os.Stat(filepath.Dir(path)); !os.IsNotExist(err) {
			t.Fatalf("cleanup retry after lookup error left empty project dir behind: %v", err)
		}
		disp, found, err := store.GetUsageDisposableSource(ctx, source.ID)
		mustNoError(t, err)
		if !found || disp.CleanupState != domain.UsageDisposableDeleted {
			t.Fatalf("disposable state after lookup recovery = found:%v %+v, want deleted", found, disp)
		}
	})

	t.Run("unexpected directory at transcript path is retained in place", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path, _, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-dir-swap", 18)
		current := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return current }, ClaudeProjects: claudeRoot})
		movedOrig := filepath.Join(t.TempDir(), "orig.jsonl")
		origOpen := ingestor.openCleanup
		swapped := false
		ingestor.openCleanup = func(p string) (*cleanupFile, error) {
			if !swapped {
				swapped = true
				mustNoError(t, os.Rename(path, movedOrig))
				mustNoError(t, os.Mkdir(path, 0o700))
			}
			return origOpen(p)
		}
		first, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		current = *first.RetryAt
		_, err = ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsDir() {
			t.Fatalf("unexpected directory was modified or moved: info=%v err=%v", info, err)
		}
		entries, err := os.ReadDir(filepath.Dir(path))
		mustNoError(t, err)
		if len(entries) != 1 || entries[0].Name() != filepath.Base(path) {
			t.Fatalf("unexpected temp entries left in project dir: %+v", entries)
		}
		disp, found, err := store.GetUsageDisposableSource(ctx, source.ID)
		mustNoError(t, err)
		if !found || disp.CleanupState != domain.UsageDisposableRetained {
			t.Fatalf("disposable state after directory swap = found:%v %+v, want retained", found, disp)
		}
	})

	t.Run("active writer or append before delete preserves transcript", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path, _, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-write-race", 18)
		extra := `{"type":"assistant","sessionId":"title-write-race","uuid":"u2","message":{"id":"msg-w2","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":5,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}` + "\n"
		current := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return current }, ClaudeProjects: claudeRoot})
		appendBlocked := false
		ingestor.beforeCleanupDelete = func() {
			f, openErr := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
			if openErr != nil {
				// On Windows, openCleanupFile omits FILE_SHARE_WRITE so writers are blocked outright.
				appendBlocked = true
				return
			}
			_, writeErr := f.WriteString(extra)
			mustNoError(t, writeErr)
			mustNoError(t, f.Close())
		}
		first, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		current = *first.RetryAt
		second, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if appendBlocked {
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Fatalf("locked delete did not remove verified transcript: %v", err)
			}
			return
		}
		if !second.More {
			t.Fatalf("expected More=true when bytes were appended before delete: %+v", second)
		}
		data, err := os.ReadFile(path)
		mustNoError(t, err)
		if !strings.Contains(string(data), "msg-w2") {
			t.Fatalf("appended record lost before ingestion: %s", string(data))
		}
	})

	t.Run("regular session opening disposable transcript revokes cleanup permission", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path, binding, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-resumed", 14)
		now := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return now }, ClaudeProjects: claudeRoot})
		first, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if first.RetryAt == nil {
			t.Fatal("expected finalization wait before cleanup")
		}

		resumedSession, err := store.CreateSession(ctx, domain.SessionRecord{
			ProjectID: session.ProjectID,
			Kind:      domain.KindWorker,
			Harness:   domain.HarnessClaudeCode,
			Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: now},
			Metadata:  domain.SessionMetadata{AgentSessionID: "title-resumed"},
			CreatedAt: now,
			UpdatedAt: now,
		})
		mustNoError(t, err)
		mustNoError(t, collector.RecordHook(ctx, resumedSession.ID, usagesvc.HookSignal{
			Event:           "session-start",
			Harness:         domain.HarnessClaudeCode,
			NativeSessionID: "title-resumed",
			TranscriptPath:  path,
			ProviderHint:    "anthropic",
		}))
		disp, found, err := store.GetUsageDisposableSource(ctx, source.ID)
		mustNoError(t, err)
		if !found || disp.CleanupState != domain.UsageDisposableRetained {
			t.Fatalf("regular session-start did not revoke cleanup: found=%v %+v", found, disp)
		}

		now = *first.RetryAt
		_, err = ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		afterBinding, _, err := store.GetUsageBinding(ctx, session.ID, session.Harness, binding.NativeRootID)
		mustNoError(t, err)
		if afterBinding.State != domain.UsageBindingComplete {
			t.Fatalf("original background binding = %+v, want complete", afterBinding)
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("resumed transcript deleted after regular session opened it: %v", err)
		}

		racePath, _, raceSource := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-revoke-race", 14)
		raceNow := time.Unix(1700000000, 0).UTC()
		raceIngestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return raceNow }, ClaudeProjects: claudeRoot})
		raceFirst, err := raceIngestor.Ingest(ctx, raceSource.ID)
		mustNoError(t, err)
		raceIngestor.beforeCleanupDelete = func() {
			resolvedRacePath, resolveErr := filepath.EvalSymlinks(racePath)
			mustNoError(t, resolveErr)
			mustNoError(t, store.RetainDisposableUsageSourcesByPath(ctx, resolvedRacePath, raceNow))
		}
		raceNow = *raceFirst.RetryAt
		_, err = raceIngestor.Ingest(ctx, raceSource.ID)
		mustNoError(t, err)
		if _, err := os.Stat(racePath); err != nil {
			t.Fatalf("transcript deleted despite revocation right before delete: %v", err)
		}

		queuedPath, _, queuedSource := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-queued-resume", 14)
		queuedNow := time.Unix(1700000000, 0).UTC()
		queuedIngestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return queuedNow }, ClaudeProjects: claudeRoot})
		queuedFirst, err := queuedIngestor.Ingest(ctx, queuedSource.ID)
		mustNoError(t, err)
		queue := usagesvc.NewHookQueue(collector, nil)
		mustNoError(t, queue.RecordHook(ctx, resumedSession.ID, usagesvc.HookSignal{
			Event:           "session-start",
			Harness:         domain.HarnessClaudeCode,
			NativeSessionID: "mismatched-native-id",
			TranscriptPath:  queuedPath,
			ProviderHint:    "anthropic",
		}))
		dispMismatch, _, err := store.GetUsageDisposableSource(ctx, queuedSource.ID)
		mustNoError(t, err)
		if dispMismatch.CleanupState != domain.UsageDisposablePending {
			t.Fatalf("mismatched attribution hook revoked cleanup before rejection: %+v", dispMismatch)
		}
		mustNoError(t, queue.RecordHook(ctx, resumedSession.ID, usagesvc.HookSignal{
			Event:           "session-start",
			Harness:         domain.HarnessClaudeCode,
			NativeSessionID: "title-queued-resume",
			TranscriptPath:  queuedPath,
			ProviderHint:    "anthropic",
		}))
		dispQueued, _, err := store.GetUsageDisposableSource(ctx, queuedSource.ID)
		mustNoError(t, err)
		if dispQueued.CleanupState != domain.UsageDisposableRetained {
			t.Fatalf("HookQueue.RecordHook acknowledged session-start without revoking cleanup: %+v", dispQueued)
		}
		queuedNow = *queuedFirst.RetryAt
		_, err = queuedIngestor.Ingest(ctx, queuedSource.ID)
		mustNoError(t, err)
		if _, err := os.Stat(queuedPath); err != nil {
			t.Fatalf("queued session-start transcript was deleted before queue drained: %v", err)
		}

		reservedWorkspace := filepath.Join(t.TempDir(), "background-tasks", "title-pre-reserved")
		mustNoError(t, os.MkdirAll(reservedWorkspace, 0o700))
		reservedResolved, err := filepath.EvalSymlinks(reservedWorkspace)
		mustNoError(t, err)
		reservedDir := strings.Map(func(r rune) rune {
			if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
				return r
			}
			return '-'
		}, reservedResolved)
		reservedPath := filepath.Join(claudeRoot, reservedDir, "title-pre-reserved.jsonl")
		writeLine(t, reservedPath, `{"type":"assistant","sessionId":"title-pre-reserved","cwd":`+strconv.Quote(reservedResolved)+`,"uuid":"u1","message":{"id":"msg-pr","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":8,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}`+"\n")
		resolvedReservedPath, err := filepath.EvalSymlinks(reservedPath)
		mustNoError(t, err)
		mustNoError(t, store.RetainDisposableUsageSourcesByPath(ctx, resolvedReservedPath, time.Unix(1700000000, 0).UTC()))
		mustNoError(t, collector.RecordBackgroundTask(ctx, session.ID, session.Harness, reservedWorkspace))
		reservedBinding, _, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "title-pre-reserved")
		mustNoError(t, err)
		reservedSources, err := store.ListUsageSourcesForBinding(ctx, reservedBinding.ID)
		mustNoError(t, err)
		if _, found, err := store.GetUsageDisposableSource(ctx, reservedSources[0].ID); err != nil || found {
			t.Fatalf("pre-reserved path was marked disposable: found=%v err=%v", found, err)
		}

		nativeWorkspace := filepath.Join(t.TempDir(), "background-tasks", "title-native-owned")
		mustNoError(t, os.MkdirAll(nativeWorkspace, 0o700))
		nativeResolved, err := filepath.EvalSymlinks(nativeWorkspace)
		mustNoError(t, err)
		nativeDir := strings.Map(func(r rune) rune {
			if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
				return r
			}
			return '-'
		}, nativeResolved)
		nativePath := filepath.Join(claudeRoot, nativeDir, "title-native-owned.jsonl")
		writeLine(t, nativePath, `{"type":"assistant","sessionId":"title-native-owned","cwd":`+strconv.Quote(nativeResolved)+`,"uuid":"u1","message":{"id":"msg-no","model":"claude-x","stop_reason":"end_turn","usage":{"input_tokens":8,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}`+"\n")
		mustNoError(t, collector.RecordHook(ctx, resumedSession.ID, usagesvc.HookSignal{
			Event:           "session-start",
			Harness:         domain.HarnessClaudeCode,
			NativeSessionID: "title-native-owned",
			ProviderHint:    "anthropic",
		}))
		mustNoError(t, collector.RecordBackgroundTask(ctx, session.ID, session.Harness, nativeWorkspace))
		nativeBinding, _, err := store.GetUsageBinding(ctx, session.ID, session.Harness, "title-native-owned")
		mustNoError(t, err)
		nativeSources, err := store.ListUsageSourcesForBinding(ctx, nativeBinding.ID)
		mustNoError(t, err)
		if _, found, err := store.GetUsageDisposableSource(ctx, nativeSources[0].ID); err != nil || found {
			t.Fatalf("native session owned by regular hook was marked disposable: found=%v err=%v", found, err)
		}

		retainErr := errors.New("db locked")
		failingQueue := usagesvc.NewHookQueue(&failRetainHookRecorder{Store: store, claudeRoot: claudeRoot, err: retainErr}, nil)
		gotErr := failingQueue.RecordHook(ctx, resumedSession.ID, usagesvc.HookSignal{
			Event:           "session-start",
			Harness:         domain.HarnessClaudeCode,
			NativeSessionID: "title-fail",
			ProviderHint:    "anthropic",
		})
		if !errors.Is(gotErr, usagesvc.ErrDisposableRetentionFailed) || !errors.Is(gotErr, retainErr) {
			t.Fatalf("HookQueue retention error = %v, want ErrDisposableRetentionFailed wrapping %v", gotErr, retainErr)
		}
	})

	t.Run("non-ErrNotExist open failure preserves completed source state and resumes cleanup", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path, binding, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-perm-retry", 17)
		now := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return now }, ClaudeProjects: claudeRoot})
		first, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		updated, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)
		mustNoError(t, store.ApplyUsageChunk(ctx, source.ID, updated[0].ByteOffset, updated[0].UpdatedAt, domain.SourceCursorState{
			ByteOffset:      updated[0].ByteOffset,
			State:           domain.UsageSourceComplete,
			ParserStateJSON: updated[0].ParserStateJSON,
			UpdatedAt:       now,
		}, nil))
		completed, err := store.CompleteUsageBindingIfSettled(ctx, binding.ID, now)
		mustNoError(t, err)
		if !completed {
			t.Fatal("expected binding to complete")
		}

		failOpen := true
		ingestor.openTranscript = func(p string) (*os.File, error) {
			if failOpen {
				return nil, os.ErrPermission
			}
			return os.Open(p)
		}
		now = *first.RetryAt
		retryRes, err := ingestor.Ingest(ctx, source.ID)
		if !errors.Is(err, os.ErrPermission) || retryRes.RetryAt == nil {
			t.Fatalf("permission open result = (%+v, %v), want RetryAt and ErrPermission", retryRes, err)
		}
		afterErr, err := store.ListUsageSourcesForBinding(ctx, binding.ID)
		mustNoError(t, err)
		if afterErr[0].State != domain.UsageSourceComplete {
			t.Fatalf("permission error downgraded completed source state: %+v", afterErr[0])
		}

		failOpen = false
		_, err = ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("cleanup did not resume after permission recovered: %v", err)
		}
		if _, err := os.Stat(filepath.Dir(path)); !os.IsNotExist(err) {
			t.Fatalf("empty project dir remained after permission recovered: %v", err)
		}
		disp, found, err := store.GetUsageDisposableSource(ctx, source.ID)
		mustNoError(t, err)
		if !found || disp.CleanupState != domain.UsageDisposableDeleted {
			t.Fatalf("disposable state after permission recovery = found:%v %+v, want deleted", found, disp)
		}
	})

	t.Run("non-empty memory directory keeps title project folder", func(t *testing.T) {
		ctx, store, session, claudeRoot, collector := newSetup(t)
		path, _, source := makeBackground(t, ctx, collector, store, session, claudeRoot, "title-nonempty-memory", 11)
		memoryNote := filepath.Join(filepath.Dir(path), "memory", "keep.md")
		writeLine(t, memoryNote, "keep\n")
		now := time.Unix(1700000000, 0).UTC()
		ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return now }, ClaudeProjects: claudeRoot})
		first, err := ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		now = *first.RetryAt
		_, err = ingestor.Ingest(ctx, source.ID)
		mustNoError(t, err)
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("title transcript remained: %v", err)
		}
		if _, err := os.Stat(memoryNote); err != nil {
			t.Fatalf("non-empty memory file removed: %v", err)
		}
	})
}

type failDisposableLookupStore struct {
	*sqlite.Store
	fail bool
	err  error
}

func (s *failDisposableLookupStore) GetUsageDisposableSource(ctx context.Context, sourceID int64) (domain.UsageDisposableSource, bool, error) {
	if s.fail {
		return domain.UsageDisposableSource{}, false, s.err
	}
	return s.Store.GetUsageDisposableSource(ctx, sourceID)
}

type failRetainHookRecorder struct {
	*sqlite.Store
	claudeRoot string
	err        error
}

func (f *failRetainHookRecorder) RecordHook(context.Context, domain.SessionID, usagesvc.HookSignal) error {
	return nil
}

func (f *failRetainHookRecorder) FinalizeSession(context.Context, domain.SessionID, string, int64) error {
	return nil
}

func (f *failRetainHookRecorder) ReactivateSession(context.Context, domain.SessionID, string) error {
	return nil
}

func (f *failRetainHookRecorder) RetainDisposableHook(context.Context, domain.SessionID, usagesvc.HookSignal) error {
	return f.err
}

type appendOnCompleteStore struct {
	*sqlite.Store
	path   string
	line   string
	didRun bool
}

func (s *appendOnCompleteStore) CompleteUsageBindingIfSettled(ctx context.Context, bindingID int64, at time.Time) (bool, error) {
	completed, err := s.Store.CompleteUsageBindingIfSettled(ctx, bindingID, at)
	if completed && !s.didRun {
		s.didRun = true
		f, openErr := os.OpenFile(s.path, os.O_APPEND|os.O_WRONLY, 0o600)
		if openErr != nil {
			return completed, openErr
		}
		_, writeErr := f.WriteString(s.line)
		closeErr := f.Close()
		if writeErr != nil {
			return completed, writeErr
		}
		if closeErr != nil {
			return completed, closeErr
		}
	}
	return completed, err
}

type failListSourcesStore struct {
	*sqlite.Store
	err error
}

func (s *failListSourcesStore) ListUsageSourcesForBinding(context.Context, int64) ([]domain.UsageSourceRecord, error) {
	return nil, s.err
}

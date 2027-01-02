package store_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func newTestStore(t *testing.T) *sqlite.Store {
	t.Helper()
	return sqlitetest.MustOpen(t)
}

func seedProject(t *testing.T, s *sqlite.Store, id string) {
	t.Helper()
	if err := s.UpsertProject(context.Background(), domain.ProjectRecord{
		ID: id, Path: "/tmp/" + id, RegisteredAt: time.Now().UTC().Truncate(time.Second),
	}); err != nil {
		t.Fatalf("seed project %s: %v", id, err)
	}
}

func sampleRecord(project string) domain.SessionRecord {
	now := time.Now().UTC().Truncate(time.Second)
	return domain.SessionRecord{
		ProjectID:           domain.ProjectID(project),
		Kind:                domain.KindWorker,
		Harness:             domain.HarnessClaudeCode,
		Activity:            domain.Activity{State: domain.ActivityActive, LastActivityAt: now},
		Metadata:            domain.SessionMetadata{Branch: "feat/x", WorkspacePath: "/ws"},
		AutoInjectReview:    true,
		AutoInjectCI:        true,
		AutoInjectConflicts: true,
		CreatedAt:           now,
		UpdatedAt:           now,
	}
}

// Regression: the sessions.harness CHECK must allow the 'fake' harness (added
// in migration 0024) so fake-driven e2e sessions can be created.
func TestSessionCreateAllowsFakeHarness(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.Harness = domain.HarnessFake
	if _, err := s.CreateSession(ctx, rec); err != nil {
		t.Fatalf("create fake-harness session: %v", err)
	}
}

func TestSubagentFactsPersistWithActivityProjection(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.Metadata.RuntimeLaunchID = "launch-1"
	created, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	created.Metadata.ClaudeActivityFacts = `{"launchId":"launch-1","parentState":"idle","children":{"child-1":{"running":true,"at":1}}}`
	created.Metadata.CodexActivityFacts = `{"launchId":"launch-2","parentState":"idle","children":{"child-2":{"running":true,"at":2}}}`
	if applied, err := s.UpdateSessionFromActivitySignal(ctx, created, created.Revision); err != nil || !applied {
		t.Fatalf("project facts: applied=%v err=%v", applied, err)
	}
	got, found, err := s.GetSession(ctx, created.ID)
	if err != nil || !found || got.Metadata.ClaudeActivityFacts != created.Metadata.ClaudeActivityFacts {
		t.Fatalf("persisted facts=%q found=%v err=%v", got.Metadata.ClaudeActivityFacts, found, err)
	}
	if got.Metadata.CodexActivityFacts != created.Metadata.CodexActivityFacts {
		t.Fatalf("Codex facts=%q, want %q", got.Metadata.CodexActivityFacts, created.Metadata.CodexActivityFacts)
	}
}

func TestClientRequestSessionBindsOneWorkerAndPreparedPromotionCannotStealKey(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.ClientRequestID, rec.ClientRequestHash = "draft-1", "v1:payload"
	var wg sync.WaitGroup
	var ids [2]domain.SessionID
	var fresh [2]bool
	var errs [2]error
	for i := range ids {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			created, inserted, err := s.CreateClientRequestSession(ctx, rec)
			ids[i], fresh[i], errs[i] = created.ID, inserted, err
		}(i)
	}
	wg.Wait()
	if errs[0] != nil || errs[1] != nil || ids[0] != ids[1] || fresh[0] == fresh[1] {
		t.Fatalf("concurrent create: ids=%v fresh=%v errors=%v", ids, fresh, errs)
	}
	if err := s.CommitClientRequestSession(ctx, ids[0]); err != nil {
		t.Fatal(err)
	}
	bound, found, err := s.GetSessionByClientRequestID(ctx, "draft-1")
	if err != nil || !found || bound.ID != ids[0] || bound.ClientRequestHash != "v1:payload" || !bound.ClientRequestCommitted {
		t.Fatalf("binding = %+v, found=%v, err=%v", bound, found, err)
	}
	prep := sampleRecord("mer")
	prep.IsTaskPreparation = true
	prep, err = s.CreateSession(ctx, prep)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.PromoteTaskPreparation(ctx, prep.ID, rec); err == nil {
		t.Fatal("prepared promotion stole an existing request key")
	}
	still, found, err := s.GetSessionByClientRequestID(ctx, "draft-1")
	if err != nil || !found || still.ID != ids[0] {
		t.Fatalf("binding after rejected promotion = %+v, found=%v, err=%v", still, found, err)
	}
}

func TestSessionStoreErrorsCarryOriginStack(t *testing.T) {
	s := newTestStore(t)
	seedProject(t, s, "mer")
	_, _, err := s.CreateClientRequestSession(context.Background(), sampleRecord("mer"))
	errorstest.RequireOriginStack(t, err, "storage/sqlite/store")
}

func TestClientRequestIdentitySurvivesNormalSessionReads(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.ClientRequestID, rec.ClientRequestHash = "retry-key", "v1:payload"
	created, _, err := s.CreateClientRequestSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	for _, committed := range []bool{false, true} {
		if committed {
			if err := s.CommitClientRequestSession(ctx, created.ID); err != nil {
				t.Fatal(err)
			}
		}
		got, found, err := s.GetSession(ctx, created.ID)
		if err != nil || !found {
			t.Fatalf("get session: found=%v err=%v", found, err)
		}
		project, err := s.ListSessions(ctx, "mer")
		if err != nil {
			t.Fatal(err)
		}
		all, err := s.ListAllSessions(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(project) != 1 || len(all) != 1 {
			t.Fatalf("session counts: project=%d all=%d", len(project), len(all))
		}
		for _, read := range []domain.SessionRecord{got, project[0], all[0]} {
			if read.ID != created.ID || read.ClientRequestID != rec.ClientRequestID ||
				read.ClientRequestHash != rec.ClientRequestHash || read.ClientRequestCommitted != committed {
				t.Fatalf("request identity lost: got %+v, committed=%v", read, committed)
			}
		}
	}
}

func TestSessionCreateAllowsPrimeAgentHarness(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.Harness = domain.HarnessPrimeAgent
	if _, err := s.CreateSession(ctx, rec); err != nil {
		t.Fatalf("create prime-agent-harness session: %v", err)
	}
}

func TestSessionCreateAndReadFXHarness(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "fx-project")
	rec := sampleRecord("fx-project")
	rec.Harness = domain.HarnessFX
	created, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatalf("create fx session: %v", err)
	}
	got, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok || got.Harness != domain.HarnessFX {
		t.Fatalf("read fx session = %+v, %v, %v", got, ok, err)
	}
}

func TestSessionRoundTripsOpenCodeHarnessVersions(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "opencode-project")

	for index, harness := range []domain.AgentHarness{"opencode", "opencode-v2"} {
		rec := sampleRecord("opencode-project")
		rec.Harness = harness
		created, err := s.CreateSession(ctx, rec)
		if err != nil {
			t.Fatalf("create %q session: %v", harness, err)
		}
		got, ok, err := s.GetSession(ctx, created.ID)
		if err != nil || !ok {
			t.Fatalf("read %q session: exists=%v err=%v", harness, ok, err)
		}
		if got.Harness != harness {
			t.Fatalf("session %d harness = %q, want %q", index, got.Harness, harness)
		}
	}
}

func TestTaskPreparationPromotionPreservesWorkspace(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	prepared := sampleRecord("mer")
	prepared.IsTaskPreparation = true
	prepared.ProvisionState = domain.SessionProvisionProvisioning
	prepared.Metadata.WorkspacePath = ""
	created, err := s.CreateSession(ctx, prepared)
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := s.SetSessionProvisionedWorkspace(ctx, created.ID, "ao/mer-1/root", "/prepared", "/repo", created.UpdatedAt); err != nil || !ok {
		t.Fatalf("publish prepared workspace = %v, %v", ok, err)
	}

	visible := sampleRecord("mer")
	visible.Harness = domain.HarnessCodex
	visible.Metadata.Effort = "high"
	visible.StartedByUser = true
	visible.Metadata.ArtifactDir = "/data/artifacts/mer-1"
	visible.OutputType = domain.SessionOutputArtifact
	visible.Metadata.Prompt = "implement feature"
	visible.BranchNaming = true
	if ok, err := s.PromoteTaskPreparation(ctx, created.ID, visible); err != nil || !ok {
		t.Fatalf("promote preparation = %v, %v", ok, err)
	}
	got, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("get promoted session = %v, %v", ok, err)
	}
	if !got.StartedByUser || got.IsTaskPreparation || got.Harness != domain.HarnessCodex || got.Metadata.Effort != "high" ||
		got.Metadata.Branch != "ao/mer-1/root" || got.Metadata.WorkspacePath != "/prepared" ||
		got.Metadata.ArtifactDir != "/data/artifacts/mer-1" || got.OutputType != domain.SessionOutputArtifact ||
		got.Metadata.Prompt != "implement feature" || !got.BranchNaming {
		t.Fatalf("promoted session = %+v", got)
	}
}

func TestTaskPreparationBaseWriteCannotOverwritePromotedSession(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	prepared := sampleRecord("mer")
	prepared.IsTaskPreparation = true
	prepared.ProvisionState = domain.SessionProvisionProvisioning
	prepared.Metadata.WorkspacePath = ""
	created, err := s.CreateSession(ctx, prepared)
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := s.SetTaskPreparationBase(ctx, created.ID, "base-sha", "refs/heads/main"); err != nil || !ok {
		t.Fatalf("record hidden preparation base = %v, %v", ok, err)
	}
	visible := sampleRecord("mer")
	visible.Harness = domain.HarnessCodex
	visible.DisplayName = "Visible task"
	visible.Metadata.Model = "codex-model"
	if ok, err := s.PromoteTaskPreparation(ctx, created.ID, visible); err != nil || !ok {
		t.Fatalf("promote preparation = %v, %v", ok, err)
	}
	if ok, err := s.SetTaskPreparationBase(ctx, created.ID, "late-sha", "refs/heads/old"); err != nil || ok {
		t.Fatalf("late preparation base write = %v, %v, want fenced no-op", ok, err)
	}
	got, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("read promoted session = %v, %v", ok, err)
	}
	if got.Harness != visible.Harness || got.DisplayName != visible.DisplayName || got.Metadata.Model != visible.Metadata.Model || got.Metadata.DiffBaseSHA != "base-sha" || got.Metadata.DiffBaseRef != "refs/heads/main" {
		t.Fatalf("late preparation write changed promoted session: %+v", got)
	}
}

func TestTaskPreparationPromotionPersistsTerminateOnPRMerge(t *testing.T) {
	for _, tc := range []struct {
		name      string
		prepVal   bool
		launchVal bool
	}{
		{name: "prep false promoted to true", prepVal: false, launchVal: true},
		{name: "prep true promoted to false", prepVal: true, launchVal: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newTestStore(t)
			ctx := context.Background()
			seedProject(t, s, "mer")

			prepared := sampleRecord("mer")
			prepared.IsTaskPreparation = true
			prepared.ProvisionState = domain.SessionProvisionProvisioning
			prepared.TerminateOnPRMerge = tc.prepVal
			created, err := s.CreateSession(ctx, prepared)
			if err != nil {
				t.Fatal(err)
			}

			visible := sampleRecord("mer")
			visible.TerminateOnPRMerge = tc.launchVal
			if ok, err := s.PromoteTaskPreparation(ctx, created.ID, visible); err != nil || !ok {
				t.Fatalf("promote preparation = %v, %v", ok, err)
			}

			got, ok, err := s.GetSession(ctx, created.ID)
			if err != nil || !ok {
				t.Fatalf("get promoted session = %v, %v", ok, err)
			}
			if got.TerminateOnPRMerge != tc.launchVal {
				t.Fatalf("promoted TerminateOnPRMerge = %v, want %v", got.TerminateOnPRMerge, tc.launchVal)
			}
		})
	}
}

func TestProvisionedWorkspaceRejectsTerminatedSession(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.ProvisionState = domain.SessionProvisionProvisioning
	created, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	created.IsTerminated = true
	if err := s.UpdateSession(ctx, created); err != nil {
		t.Fatal(err)
	}
	updated, err := s.SetSessionProvisionedWorkspace(ctx, created.ID, "ao/mer-1/root", "/late", "/repo", created.UpdatedAt)
	if err != nil {
		t.Fatal(err)
	}
	if updated {
		t.Fatal("terminated session accepted a late workspace publication")
	}
}

func TestProvisionedWorkspaceRetainsLateFailedWorktree(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.ProvisionState = domain.SessionProvisionFailed
	rec.IsTerminated = true
	rec.Metadata.WorkspacePath = ""
	created, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	updated, err := s.SetSessionProvisionedWorkspace(ctx, created.ID, "ao/mer-1/root", "/dirty-partial", "/repo", created.UpdatedAt)
	if err != nil || !updated {
		t.Fatalf("retain late failed worktree = (%v, %v)", updated, err)
	}
	stored, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok || stored.Metadata.WorkspacePath != "/dirty-partial" || !stored.IsTerminated {
		t.Fatalf("failed session lost dirty worktree: %+v, exists=%v, err=%v", stored, ok, err)
	}
	updated, err = s.SetSessionProvisionedWorkspace(ctx, created.ID, "ao/other", "/other", "/repo", created.UpdatedAt)
	if err != nil || updated {
		t.Fatalf("late worktree replaced retained path = (%v, %v)", updated, err)
	}
}

func TestUpdateSessionPreservesConcurrentProvisionState(t *testing.T) {
	for _, tc := range []struct {
		state domain.SessionProvisionState
		cause string
	}{
		{state: domain.SessionProvisionReady},
		{state: domain.SessionProvisionFailed, cause: "agent start failed"},
	} {
		t.Run(string(tc.state), func(t *testing.T) {
			s := newTestStore(t)
			ctx := context.Background()
			seedProject(t, s, "mer")
			rec := sampleRecord("mer")
			rec.ProvisionState = domain.SessionProvisionProvisioning
			created, err := s.CreateSession(ctx, rec)
			if err != nil {
				t.Fatal(err)
			}
			stale, ok, err := s.GetSession(ctx, created.ID)
			if err != nil || !ok {
				t.Fatalf("get session: %v, %v", ok, err)
			}
			if applied, err := s.SetSessionProvisionState(ctx, created.ID, tc.state, tc.cause, created.UpdatedAt.Add(time.Second)); err != nil || !applied {
				t.Fatalf("publish provision state: %v, %v", applied, err)
			}
			published, ok, err := s.GetSession(ctx, created.ID)
			if err != nil || !ok || published.ProvisionState != tc.state || published.ProvisionError != tc.cause {
				t.Fatalf("published provision state: session=%+v ok=%v err=%v", published, ok, err)
			}
			stale.Metadata.Model = "lifecycle update"
			if err := s.UpdateSession(ctx, stale); err != nil {
				t.Fatal(err)
			}
			got, ok, err := s.GetSession(ctx, created.ID)
			if err != nil || !ok {
				t.Fatalf("get updated session: %v, %v", ok, err)
			}
			if got.Metadata.Model != stale.Metadata.Model || got.ProvisionState != tc.state || got.ProvisionError != tc.cause {
				t.Fatalf("stale lifecycle update overwrote provisioning facts: model=%q state=%q error=%q", got.Metadata.Model, got.ProvisionState, got.ProvisionError)
			}
		})
	}
}

func TestDeleteTaskPreparationRemovesItsCDC(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	prepared := sampleRecord("mer")
	prepared.IsTaskPreparation = true
	created, err := s.CreateSession(ctx, prepared)
	if err != nil {
		t.Fatal(err)
	}
	before, err := s.LatestSeq(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if deleted, err := s.DeleteTaskPreparation(ctx, created.ID); err != nil || !deleted {
		t.Fatalf("delete preparation = %v, %v", deleted, err)
	}
	if _, ok, err := s.GetSession(ctx, created.ID); err != nil || ok {
		t.Fatalf("get deleted preparation = %v, %v", ok, err)
	}
	// A preparation is never listed, so its delete asks no client to refetch.
	if events, err := s.EventsAfter(ctx, before, 10); err != nil || len(events) != 0 {
		t.Fatalf("events after deleting a preparation = %+v, %v; want none", events, err)
	}
}

func TestClearTaskPreparationChatOnlyTouchesAnUnclaimedRow(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	for _, hidden := range []bool{true, false} {
		seed := sampleRecord("mer")
		seed.IsTaskPreparation, seed.Mode = hidden, domain.SessionModeChat
		rec, err := s.CreateSession(ctx, seed)
		if err != nil {
			t.Fatal(err)
		}
		rec.Metadata.ProviderConversationID, rec.Metadata.ControllerGeneration = "thread-1", "gen-1"
		if err := s.UpdateSession(ctx, rec); err != nil {
			t.Fatal(err)
		}
		conversationID := "conversation-" + string(rec.ID)
		if _, err := s.CreateConversation(ctx, conversationID, domain.ConversationScopeSession, "mer", rec.ID, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
		if err := s.ClearTaskPreparationChat(ctx, rec.ID); err != nil {
			t.Fatal(err)
		}
		got, _, err := s.GetSession(ctx, rec.ID)
		if err != nil {
			t.Fatal(err)
		}
		_, _, err = s.ConversationFindSource(ctx, conversationID)
		kept := err == nil
		if cleared := got.Metadata.ControllerGeneration == "" && got.Metadata.ProviderConversationID == ""; cleared != hidden || kept == hidden {
			t.Fatalf("hidden=%v: cleared=%v conversation kept=%v", hidden, cleared, kept)
		}
	}
}

func TestDeleteTaskPreparationAfterAnEarlyAgent(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	seed := sampleRecord("mer")
	seed.IsTaskPreparation, seed.Mode = true, domain.SessionModeChat
	rec, err := s.CreateSession(ctx, seed)
	if err != nil {
		t.Fatal(err)
	}
	rec.Metadata.AgentSessionID, rec.Metadata.ControllerGeneration = "claude-session-1", "gen-1"
	if err := s.UpdateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}
	if deleted, err := s.DeleteTaskPreparation(ctx, rec.ID); err != nil || !deleted {
		t.Fatalf("delete preparation = %v, %v", deleted, err)
	}
}

func TestSessionPersistsReviewerHarness(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := s.SetSessionReviewerConfig(ctx, rec.ID, domain.ReviewerCodex, domain.AgentConfig{}, time.Now().UTC()); err != nil || !ok {
		t.Fatalf("set reviewer config = %v, %v", ok, err)
	}
	got, ok, err := s.GetSession(ctx, rec.ID)
	if err != nil || !ok {
		t.Fatalf("get session = %v, %v", ok, err)
	}
	if got.ReviewerHarness != domain.ReviewerCodex {
		t.Fatalf("reviewer harness = %q, want %q", got.ReviewerHarness, domain.ReviewerCodex)
	}
}

func TestSessionPersistsResolvedEffort(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.BrowserTemporary = true
	created, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	created.Metadata.Effort = "high"
	if err := s.UpdateSession(ctx, created); err != nil {
		t.Fatal(err)
	}
	got, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("get session = %v, %v", ok, err)
	}
	if got.Metadata.Effort != "high" {
		t.Fatalf("effort = %q, want high", got.Metadata.Effort)
	}
	if !got.BrowserTemporary {
		t.Fatal("the session lost its temporary browser")
	}
}

func TestSessionPersistsDiffBaseMetadata(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.Metadata.DiffBaseSHA = "base-sha-1"
	rec.Metadata.DiffBaseRef = "main"

	created, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	got, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("get session: ok=%v err=%v", ok, err)
	}
	if got.Metadata.DiffBaseSHA != "base-sha-1" || got.Metadata.DiffBaseRef != "main" {
		t.Fatalf("created diff base = sha:%q ref:%q", got.Metadata.DiffBaseSHA, got.Metadata.DiffBaseRef)
	}

	got.Metadata.DiffBaseSHA = "base-sha-2"
	got.Metadata.DiffBaseRef = "develop"
	if err := s.UpdateSession(ctx, got); err != nil {
		t.Fatalf("update session: %v", err)
	}
	updated, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("get updated session: ok=%v err=%v", ok, err)
	}
	if updated.Metadata.DiffBaseSHA != "base-sha-2" || updated.Metadata.DiffBaseRef != "develop" {
		t.Fatalf("updated diff base = sha:%q ref:%q", updated.Metadata.DiffBaseSHA, updated.Metadata.DiffBaseRef)
	}
}

func TestSessionPersistsDeterministicHandoffInputs(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "handoff-inputs")
	rec := sampleRecord("handoff-inputs")
	rec.Metadata.LatestUserPrompt = "Please finish the duplicate-listener test."
	rec.Metadata.LatestUserPromptAt = rec.CreatedAt.Add(time.Minute)
	rec.Metadata.LatestAssistantUpdate = "The generation fence is implemented; the test is unfinished."
	rec.Metadata.LatestAssistantUpdateAt = rec.CreatedAt.Add(2 * time.Minute)
	rec.Metadata.NativeIdentityObservedAt = rec.CreatedAt.Add(3 * time.Minute)
	rec.Metadata.NativeTranscriptPath = "/ao/transcripts/claude/session.jsonl"
	rec.Metadata.AgentSessionID = "native-session-1"
	rec.Metadata.AgentSessionIDLaunchID = "launch-1"
	rec.Metadata.ConversationCheckpointState = domain.ConversationCheckpointComplete
	rec.Metadata.ConversationCheckpointGeneration = "launch-1"
	rec.Metadata.ConversationCheckpointNativeID = "native-session-1"
	rec.Metadata.ConversationCheckpointUnsettled = true

	created, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	got, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("get session: ok=%v err=%v", ok, err)
	}
	if got.Metadata.LatestUserPrompt != rec.Metadata.LatestUserPrompt ||
		!got.Metadata.LatestUserPromptAt.Equal(rec.Metadata.LatestUserPromptAt) ||
		got.Metadata.LatestAssistantUpdate != rec.Metadata.LatestAssistantUpdate ||
		!got.Metadata.LatestAssistantUpdateAt.Equal(rec.Metadata.LatestAssistantUpdateAt) ||
		!got.Metadata.NativeIdentityObservedAt.Equal(rec.Metadata.NativeIdentityObservedAt) ||
		got.Metadata.NativeTranscriptPath != rec.Metadata.NativeTranscriptPath ||
		got.Metadata.AgentSessionIDLaunchID != rec.Metadata.AgentSessionIDLaunchID ||
		got.Metadata.ConversationCheckpointState != rec.Metadata.ConversationCheckpointState ||
		got.Metadata.ConversationCheckpointGeneration != rec.Metadata.ConversationCheckpointGeneration ||
		got.Metadata.ConversationCheckpointNativeID != rec.Metadata.ConversationCheckpointNativeID ||
		got.Metadata.ConversationCheckpointUnsettled != rec.Metadata.ConversationCheckpointUnsettled {
		t.Fatalf("handoff inputs after create = %+v", got.Metadata)
	}

	got.Metadata.LatestUserPrompt = "Now run the focused tests."
	got.Metadata.LatestUserPromptAt = got.Metadata.LatestUserPromptAt.Add(time.Minute)
	got.Metadata.LatestAssistantUpdate = "The regression test has been added."
	got.Metadata.LatestAssistantUpdateAt = got.Metadata.LatestAssistantUpdateAt.Add(time.Minute)
	got.Metadata.NativeIdentityObservedAt = got.Metadata.NativeIdentityObservedAt.Add(time.Minute)
	got.Metadata.NativeTranscriptPath = "/ao/transcripts/codex/session.jsonl"
	got.Metadata.AgentSessionIDLaunchID = "launch-2"
	got.Metadata.ConversationCheckpointState = domain.ConversationCheckpointPrompt
	got.Metadata.ConversationCheckpointGeneration = "launch-2"
	got.Metadata.ConversationCheckpointNativeID = "native-session-1"
	got.Metadata.ConversationCheckpointUnsettled = false
	got.UpdatedAt = got.UpdatedAt.Add(time.Second)
	if err := s.UpdateSession(ctx, got); err != nil {
		t.Fatalf("update session: %v", err)
	}
	updated, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("get updated session: ok=%v err=%v", ok, err)
	}
	if updated.Metadata.LatestUserPrompt != got.Metadata.LatestUserPrompt ||
		!updated.Metadata.LatestUserPromptAt.Equal(got.Metadata.LatestUserPromptAt) ||
		updated.Metadata.LatestAssistantUpdate != got.Metadata.LatestAssistantUpdate ||
		!updated.Metadata.LatestAssistantUpdateAt.Equal(got.Metadata.LatestAssistantUpdateAt) ||
		!updated.Metadata.NativeIdentityObservedAt.Equal(got.Metadata.NativeIdentityObservedAt) ||
		updated.Metadata.NativeTranscriptPath != got.Metadata.NativeTranscriptPath ||
		updated.Metadata.AgentSessionIDLaunchID != got.Metadata.AgentSessionIDLaunchID ||
		updated.Metadata.ConversationCheckpointState != got.Metadata.ConversationCheckpointState ||
		updated.Metadata.ConversationCheckpointGeneration != got.Metadata.ConversationCheckpointGeneration ||
		updated.Metadata.ConversationCheckpointNativeID != got.Metadata.ConversationCheckpointNativeID ||
		updated.Metadata.ConversationCheckpointUnsettled != got.Metadata.ConversationCheckpointUnsettled {
		t.Fatalf("handoff inputs after update = %+v", updated.Metadata)
	}
	listed, err := s.ListSessions(ctx, created.ProjectID)
	if err != nil || len(listed) != 1 || listed[0].Metadata.LatestUserPrompt != got.Metadata.LatestUserPrompt ||
		!listed[0].Metadata.LatestUserPromptAt.Equal(got.Metadata.LatestUserPromptAt) ||
		listed[0].Metadata.AgentSessionIDLaunchID != got.Metadata.AgentSessionIDLaunchID ||
		listed[0].Metadata.ConversationCheckpointState != got.Metadata.ConversationCheckpointState {
		t.Fatalf("listed handoff inputs = %+v err=%v", listed, err)
	}
}

func TestSessionPersistsArtifactMetadata(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "artifacts")

	rec := sampleRecord("artifacts")
	rec.Metadata.ArtifactDir = "/tmp/ao/artifacts/artifacts-1"
	rec.OutputType = domain.SessionOutputArtifact

	created, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	got, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("get session: ok=%v err=%v", ok, err)
	}
	if got.Metadata.ArtifactDir != rec.Metadata.ArtifactDir {
		t.Fatalf("artifactDir = %q, want %q", got.Metadata.ArtifactDir, rec.Metadata.ArtifactDir)
	}
	if got.OutputType != domain.SessionOutputArtifact {
		t.Fatalf("outputType = %q, want %q", got.OutputType, domain.SessionOutputArtifact)
	}

	got.UpdatedAt = got.UpdatedAt.Add(time.Second)
	if err := s.UpdateSession(ctx, got); err != nil {
		t.Fatalf("update session: %v", err)
	}
	if applied, err := s.UpdateSessionArtifactOutput(ctx, created.ID, "/tmp/ao/artifacts/artifacts-1/final", domain.SessionOutputPR); err != nil || !applied {
		t.Fatalf("update artifact output: applied=%v err=%v", applied, err)
	}
	updated, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("get updated session: ok=%v err=%v", ok, err)
	}
	if updated.Metadata.ArtifactDir != "/tmp/ao/artifacts/artifacts-1/final" {
		t.Fatalf("updated artifactDir = %q, want the narrow write's value", updated.Metadata.ArtifactDir)
	}
	if updated.OutputType != domain.SessionOutputPR {
		t.Fatalf("updated outputType = %q, want %q", updated.OutputType, domain.SessionOutputPR)
	}
}

func TestRecordSessionLatestUserPromptIsNarrowAndMonotonic(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "prompt-fence")
	created, err := s.CreateSession(ctx, sampleRecord("prompt-fence"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}

	ownerAt := created.UpdatedAt.Add(2 * time.Second)
	created.Harness = domain.HarnessCodex
	created.Metadata.RuntimeLaunchID = "target-generation"
	created.Metadata.LatestAssistantUpdate = "target already owns this row"
	created.Metadata.ConversationCheckpointState = domain.ConversationCheckpointComplete
	created.Metadata.ConversationCheckpointGeneration = "target-generation"
	created.Metadata.ConversationCheckpointNativeID = "target-native"
	created.Metadata.ConversationCheckpointUnsettled = true
	created.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: ownerAt}
	created.UpdatedAt = ownerAt
	if err := s.UpdateSession(ctx, created); err != nil {
		t.Fatalf("record newer target owner: %v", err)
	}

	if changed, err := s.RecordSessionLatestUserPrompt(ctx, created.ID, "stale source prompt", ownerAt.Add(-time.Second)); err != nil || changed {
		t.Fatalf("stale prompt write = changed %v, err %v", changed, err)
	}
	current, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("get after stale write: ok=%v err=%v", ok, err)
	}
	if current.Harness != domain.HarnessCodex || current.Metadata.RuntimeLaunchID != "target-generation" || current.Metadata.LatestUserPrompt != "" {
		t.Fatalf("stale prompt changed durable owner: %+v", current)
	}

	promptAt := ownerAt.Add(time.Second)
	if changed, err := s.RecordSessionLatestUserPrompt(ctx, created.ID, "continue the target work", promptAt); err != nil || !changed {
		t.Fatalf("fresh prompt write = changed %v, err %v", changed, err)
	}
	current, _, _ = s.GetSession(ctx, created.ID)
	if current.Metadata.LatestUserPrompt != "continue the target work" || !current.Metadata.LatestUserPromptAt.Equal(promptAt) || current.Harness != domain.HarnessCodex ||
		current.Metadata.RuntimeLaunchID != "target-generation" || current.Metadata.LatestAssistantUpdate != "" ||
		current.Metadata.ConversationCheckpointState != domain.ConversationCheckpointLegacy ||
		current.Metadata.ConversationCheckpointGeneration != "" ||
		current.Metadata.ConversationCheckpointNativeID != "" ||
		!current.Metadata.ConversationCheckpointUnsettled {
		t.Fatalf("pane prompt checkpoint or owner facts = %+v", current)
	}

	current.IsTerminated = true
	current.UpdatedAt = promptAt.Add(time.Second)
	if err := s.UpdateSession(ctx, current); err != nil {
		t.Fatalf("terminate session: %v", err)
	}
	if changed, err := s.RecordSessionLatestUserPrompt(ctx, created.ID, "must not resurrect", promptAt.Add(2*time.Second)); err != nil || changed {
		t.Fatalf("terminated prompt write = changed %v, err %v", changed, err)
	}
}

// Regression: the sessions.harness CHECK must allow the 'kimchi' harness (added
// in migration 0054) so Kimchi sessions can be created.
func TestSessionCreateAllowsKimchiHarness(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.Harness = domain.HarnessKimchi
	if _, err := s.CreateSession(ctx, rec); err != nil {
		t.Fatalf("create kimchi-harness session: %v", err)
	}
}

func TestSessionPersistsBrowserCapabilityVerifier(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.Metadata.BrowserCapabilityVerifier = "one-way-verifier"

	created, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	got, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("get session: ok=%v err=%v", ok, err)
	}
	if got.Metadata.BrowserCapabilityVerifier != "one-way-verifier" {
		t.Fatalf("created verifier = %q", got.Metadata.BrowserCapabilityVerifier)
	}

	got.Metadata.BrowserCapabilityVerifier = "rotated-verifier"
	if err := s.UpdateSession(ctx, got); err != nil {
		t.Fatalf("update session: %v", err)
	}
	updated, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("get updated session: ok=%v err=%v", ok, err)
	}
	if updated.Metadata.BrowserCapabilityVerifier != "rotated-verifier" {
		t.Fatalf("updated verifier = %q", updated.Metadata.BrowserCapabilityVerifier)
	}
}

func TestBrowserCapabilityRotationIsNarrowAndControllerOwnerFenced(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.Mode = domain.SessionModeChat
	rec.Metadata.ProviderConversationID = "thread-1"
	rec.Metadata.ControllerGeneration = "generation-1"
	created, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	expected := created.ControllerOwner()

	concurrent := created
	concurrent.Metadata.Model = "newer model"
	concurrent.Activity = domain.Activity{State: domain.ActivityActive, LastActivityAt: created.UpdatedAt.Add(2 * time.Second)}
	concurrent.UpdatedAt = created.UpdatedAt.Add(2 * time.Second)
	if err := s.UpdateSession(ctx, concurrent); err != nil {
		t.Fatalf("UpdateSession concurrent facts: %v", err)
	}
	applied, err := s.UpdateBrowserCapabilityVerifier(
		ctx, created.ID, expected, "verifier-2",
	)
	if err != nil || !applied {
		t.Fatalf("UpdateBrowserCapabilityVerifier: applied=%v err=%v", applied, err)
	}
	updated, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("GetSession: ok=%v err=%v", ok, err)
	}
	if updated.Metadata.BrowserCapabilityVerifier != "verifier-2" ||
		updated.Metadata.Model != concurrent.Metadata.Model || updated.Activity != concurrent.Activity ||
		!updated.UpdatedAt.Equal(concurrent.UpdatedAt) {
		t.Fatalf("narrow verifier update changed unrelated facts: got=%+v", updated)
	}

	if err := s.ClaimChatControllerGeneration(
		ctx, created.ID, "generation-2"); err != nil {
		t.Fatalf("ClaimChatControllerGeneration: %v", err)
	}
	applied, err = s.UpdateBrowserCapabilityVerifier(
		ctx, created.ID, expected, "stale-verifier",
	)
	if err != nil || applied {
		t.Fatalf("stale owner verifier update: applied=%v err=%v", applied, err)
	}
	updated, _, err = s.GetSession(ctx, created.ID)
	if err != nil {
		t.Fatalf("GetSession after stale update: %v", err)
	}
	if updated.Metadata.BrowserCapabilityVerifier != "verifier-2" {
		t.Fatalf("stale owner replaced verifier with %q", updated.Metadata.BrowserCapabilityVerifier)
	}
}

func TestProjectCRUDAndArchive(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")

	got, ok, err := s.GetProject(ctx, "mer")
	if err != nil || !ok {
		t.Fatalf("get: ok=%v err=%v", ok, err)
	}
	if got.ID != "mer" || got.Path != "/tmp/mer" {
		t.Fatalf("project = %+v", got)
	}
	if list, _ := s.ListProjects(ctx); len(list) != 1 {
		t.Fatalf("active list = %d, want 1", len(list))
	}
	// archive hides from the active list but still resolves by id.
	if ok, err := s.ArchiveProject(ctx, "mer", time.Now().UTC()); err != nil || !ok {
		t.Fatalf("archive: ok=%v err=%v", ok, err)
	}
	if list, _ := s.ListProjects(ctx); len(list) != 0 {
		t.Fatalf("after archive, active list = %d, want 0", len(list))
	}
	if _, ok, _ := s.GetProject(ctx, "mer"); !ok {
		t.Fatal("archived project must still resolve by id")
	}
}

func TestImportWorkspaceProjectConflictsWithArchivedSameID(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	archivedAt := time.Now().UTC().Truncate(time.Second)
	if err := s.UpsertWorkspaceProject(ctx, domain.ProjectRecord{
		ID: "alpha", Path: "/tmp/target", RegisteredAt: time.Now().UTC().Truncate(time.Second),
	}, nil); err != nil {
		t.Fatalf("seed project: %v", err)
	}
	if ok, err := s.ArchiveProject(ctx, "alpha", archivedAt); err != nil || !ok {
		t.Fatalf("archive: ok=%v err=%v", ok, err)
	}

	err := s.ImportWorkspaceProject(ctx, domain.ProjectRecord{
		ID: "alpha", Path: "/tmp/source", RegisteredAt: time.Now().UTC().Truncate(time.Second),
	}, nil)
	var conflict *domain.ProjectImportConflictError
	if !errors.As(err, &conflict) {
		t.Fatalf("err = %v, want project import conflict", err)
	}
	if conflict.Conflict.Reason != domain.ProjectImportConflictSameIDArchivedTarget || conflict.Conflict.TargetPath != "/tmp/target" {
		t.Fatalf("conflict = %#v", conflict.Conflict)
	}
	got, ok, err := s.GetProject(ctx, "alpha")
	if err != nil || !ok {
		t.Fatalf("get project: ok=%v err=%v", ok, err)
	}
	if got.ArchivedAt.IsZero() || got.Path != "/tmp/target" {
		t.Fatalf("project = %+v, want archived target preserved", got)
	}
}

func TestProjectScratchKindAndArchivedCount(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	count, err := s.CountProjectsIncludingArchived(ctx)
	if err != nil {
		t.Fatalf("count initial: %v", err)
	}
	if count != 0 {
		t.Fatalf("initial project count = %d, want 0", count)
	}

	now := time.Now().UTC().Truncate(time.Second)
	if err := s.UpsertProject(ctx, domain.ProjectRecord{
		ID:           "scratch",
		DisplayName:  "Scratch",
		Path:         "/ao/scratch/default",
		Kind:         domain.ProjectKindScratch,
		RegisteredAt: now,
	}); err != nil {
		t.Fatalf("upsert scratch: %v", err)
	}

	got, ok, err := s.GetProject(ctx, "scratch")
	if err != nil || !ok {
		t.Fatalf("get scratch: ok=%v err=%v", ok, err)
	}
	if got.Kind != domain.ProjectKindScratch {
		t.Fatalf("kind = %q, want scratch", got.Kind)
	}

	if ok, err := s.ArchiveProject(ctx, "scratch", now.Add(time.Minute)); err != nil || !ok {
		t.Fatalf("archive scratch: ok=%v err=%v", ok, err)
	}
	if list, err := s.ListProjects(ctx); err != nil || len(list) != 0 {
		t.Fatalf("active projects = %#v, %v; want empty", list, err)
	}
	count, err = s.CountProjectsIncludingArchived(ctx)
	if err != nil {
		t.Fatalf("count after archive: %v", err)
	}
	if count != 1 {
		t.Fatalf("project count including archived = %d, want 1", count)
	}
}

func TestProjectConfigRoundTrips(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)

	// A config with mixed field kinds (scalar, map, list, nested) survives the
	// JSON round trip.
	cfg := domain.ProjectConfig{
		DefaultBranch:     "develop",
		Env:               map[string]string{"FOO": "bar"},
		Symlinks:          []string{".env"},
		PostCreate:        []string{"echo hi"},
		AgentRules:        "Run focused tests.",
		AgentRulesFile:    "docs/agent-rules.md",
		OrchestratorRules: "Keep workers unblocked.",
		AgentConfig:       domain.AgentConfig{Model: "claude-opus-4-5", Permissions: domain.PermissionModeAcceptEdits},
		Worker:            domain.RoleOverride{Harness: domain.HarnessCodex},
	}
	if err := s.UpsertProject(ctx, domain.ProjectRecord{
		ID: "cfg", Path: "/tmp/cfg", RegisteredAt: now, Config: cfg,
	}); err != nil {
		t.Fatalf("upsert with config: %v", err)
	}
	got, ok, err := s.GetProject(ctx, "cfg")
	if err != nil || !ok {
		t.Fatalf("get: ok=%v err=%v", ok, err)
	}
	if !reflect.DeepEqual(got.Config, cfg) {
		t.Fatalf("config = %#v, want %#v", got.Config, cfg)
	}

	// An unset config round-trips back to a zero value rather than an empty object.
	seedProject(t, s, "nocfg")
	got, _, _ = s.GetProject(ctx, "nocfg")
	if !got.Config.IsZero() {
		t.Fatalf("unset config = %#v, want zero", got.Config)
	}

	// Clearing replaces a previously-set config with a zero value.
	if err := s.UpsertProject(ctx, domain.ProjectRecord{
		ID: "cfg", Path: "/tmp/cfg", RegisteredAt: now, Config: domain.ProjectConfig{},
	}); err != nil {
		t.Fatalf("clear config: %v", err)
	}
	if got, _, _ := s.GetProject(ctx, "cfg"); !got.Config.IsZero() {
		t.Fatalf("cleared config = %#v, want zero", got.Config)
	}
}

func TestSessionCreateAssignsPerProjectID(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	seedProject(t, s, "ao")

	r1, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	r2, _ := s.CreateSession(ctx, sampleRecord("mer"))
	r3, _ := s.CreateSession(ctx, sampleRecord("ao"))
	if r1.ID != "mer-1" || r2.ID != "mer-2" || r3.ID != "ao-1" {
		t.Fatalf("ids = %s, %s, %s; want mer-1, mer-2, ao-1", r1.ID, r2.ID, r3.ID)
	}
	got, ok, err := s.GetSession(ctx, "mer-1")
	if err != nil || !ok {
		t.Fatalf("get: ok=%v err=%v", ok, err)
	}
	if got.Activity.State != domain.ActivityActive || got.IsTerminated ||
		got.Harness != domain.HarnessClaudeCode || got.Metadata.Branch != "feat/x" {
		t.Fatalf("round-trip mismatch: %+v", got)
	}
	if list, _ := s.ListSessions(ctx, "mer"); len(list) != 2 {
		t.Fatalf("list mer = %d, want 2", len(list))
	}
	if all, _ := s.ListAllSessions(ctx); len(all) != 3 {
		t.Fatalf("list all = %d, want 3", len(all))
	}
}

func TestHarnessSessionUsageMatchesRetainedSessions(t *testing.T) {
	s := newTestStore(t)
	ctx := t.Context()
	seedProject(t, s, "mer")
	newest := time.Date(2026, 12, 12, 3, 0, 0, 123456789, time.UTC)
	for i, at := range []time.Time{newest.Add(-time.Nanosecond), newest, newest.Add(-time.Hour).In(time.FixedZone("east", 5*3600)), newest.Add(time.Hour)} {
		rec := sampleRecord("mer")
		rec.CreatedAt = at
		rec.IsTerminated = i == 1
		if i == 2 {
			rec.ProjectID = ""
		}
		if i == 3 {
			rec.Harness = domain.HarnessCodex
		}
		if _, err := s.CreateSession(ctx, rec); err != nil {
			t.Fatal(err)
		}
	}
	usage, err := s.ListHarnessSessionUsage(ctx, []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessGoose})
	got := usage[domain.HarnessClaudeCode]
	if err != nil || len(usage) != 1 || got.Count != 3 || !got.LastUsedAt.Equal(newest) {
		t.Fatalf("usage = %+v, %v", usage, err)
	}
}

func TestListLiveSessionsMatchesTheLiveRowsOfListAllSessions(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	seedProject(t, s, "ao")
	for i, project := range []string{"mer", "ao", "", "mer", "ao", "mer"} {
		rec := sampleRecord(project)
		rec.Metadata.Prompt = fmt.Sprintf("prompt %d", i)
		rec.IsTerminated = i == 1 || i == 3
		switch i {
		case 1:
			rec.Harness = domain.HarnessCodex
		case 2:
			rec.Harness, rec.Activity.State = domain.HarnessPrimeAgent, domain.ActivityIdle
		case 5:
			rec.Harness, rec.Activity.State = domain.HarnessGoose, domain.ActivityExited
		}
		if _, err := s.CreateSession(ctx, rec); err != nil {
			t.Fatal(err)
		}
	}
	all, err := s.ListAllSessions(ctx)
	if err != nil {
		t.Fatal(err)
	}
	want := slices.DeleteFunc(all, func(rec domain.SessionRecord) bool { return rec.IsTerminated })
	live, err := s.ListLiveSessions(ctx)
	if err != nil || len(live) != 4 || !reflect.DeepEqual(live, want) {
		t.Fatalf("live = %+v, %v; want %+v", live, err, want)
	}
	harnesses, err := s.ListRunningHarnesses(ctx)
	slices.Sort(harnesses)
	if err != nil || !slices.Equal(harnesses, []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessPrimeAgent}) {
		t.Fatalf("running harnesses = %v, %v", harnesses, err)
	}
}

func TestSessionCreateAssignsStandaloneIDsWithoutProject(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	first, err := s.CreateSession(ctx, sampleRecord(""))
	if err != nil {
		t.Fatal(err)
	}
	second, err := s.CreateSession(ctx, sampleRecord(""))
	if err != nil {
		t.Fatal(err)
	}
	if first.ID != "standalone-1" || second.ID != "standalone-2" {
		t.Fatalf("standalone ids = %q, %q", first.ID, second.ID)
	}
	if first.ProjectID != "" || !first.IsStandalone() {
		t.Fatalf("standalone project = %q", first.ProjectID)
	}
	conversation, err := s.CreateConversation(
		ctx,
		"conversation-standalone-1",
		domain.ConversationScopeSession,
		"",
		first.ID,
		time.Now().UTC(),
	)
	if err != nil {
		t.Fatalf("create standalone conversation: %v", err)
	}
	if conversation.ProjectID != "" {
		t.Fatalf("standalone conversation project = %q", conversation.ProjectID)
	}
	notification, inserted, err := s.CreateNotification(ctx, domain.NotificationRecord{
		ID:        "notification-standalone-1",
		SessionID: first.ID,
		Type:      domain.NotificationNeedsInput,
		Title:     "Input needed",
		Status:    domain.NotificationUnread,
		CreatedAt: time.Now().UTC(),
	})
	if err != nil || !inserted {
		t.Fatalf("create standalone notification: inserted=%v err=%v", inserted, err)
	}
	if notification.ProjectID != "" {
		t.Fatalf("standalone notification project = %q", notification.ProjectID)
	}
	events, err := s.EventsAfter(ctx, 0, 10)
	if err != nil {
		t.Fatalf("read standalone change log: %v", err)
	}
	if len(events) < 2 {
		t.Fatalf("standalone change log has %d events, want session creates", len(events))
	}
	for _, event := range events {
		if event.ProjectID != "" {
			t.Fatalf("standalone change event project = %q", event.ProjectID)
		}
	}
	rows, err := s.ListSessions(ctx, "")
	if err != nil || len(rows) != 2 {
		t.Fatalf("ListSessions(empty) = %d rows, err=%v", len(rows), err)
	}
}

func TestSessionCreateAvoidsStandaloneProjectCollisionAfterProjectSession(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "standalone")

	projectSession, err := s.CreateSession(ctx, sampleRecord("standalone"))
	if err != nil {
		t.Fatalf("create project session: %v", err)
	}
	standaloneSession, err := s.CreateSession(ctx, sampleRecord(""))
	if err != nil {
		t.Fatalf("create standalone session: %v", err)
	}
	if projectSession.ID != "standalone-1" {
		t.Fatalf("project session id = %q, want standalone-1", projectSession.ID)
	}
	if standaloneSession.ID != "standalone-2" {
		t.Fatalf("standalone session id = %q, want standalone-2", standaloneSession.ID)
	}
	if standaloneSession.ProjectID != "" || !standaloneSession.IsStandalone() {
		t.Fatalf("standalone project = %q", standaloneSession.ProjectID)
	}
}

func TestSessionCreateAvoidsStandaloneProjectCollisionAfterStandaloneSession(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "standalone")

	standaloneSession, err := s.CreateSession(ctx, sampleRecord(""))
	if err != nil {
		t.Fatalf("create standalone session: %v", err)
	}
	projectSession, err := s.CreateSession(ctx, sampleRecord("standalone"))
	if err != nil {
		t.Fatalf("create project session: %v", err)
	}
	if standaloneSession.ID != "standalone-1" {
		t.Fatalf("standalone session id = %q, want standalone-1", standaloneSession.ID)
	}
	if projectSession.ID != "standalone-2" {
		t.Fatalf("project session id = %q, want standalone-2", projectSession.ID)
	}
	if projectSession.ProjectID != "standalone" || projectSession.IsStandalone() {
		t.Fatalf("project session project = %q", projectSession.ProjectID)
	}
}

// TestDeleteSessionOnlyRemovesSeedRows covers Bug 4's storage-layer guarantee:
// DeleteSession removes a session row only when the row is still in seed state
// (no workspace, no runtime handle, no agent session id, no prompt, not
// terminated). Rows that already carry spawn output are immutable so the
// no-resurrection guarantee for live sessions still holds.
func TestDeleteSessionOnlyRemovesSeedRows(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")

	now := time.Now().UTC().Truncate(time.Second)
	seed := domain.SessionRecord{
		ProjectID: "mer",
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessClaudeCode,
		Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: now},
		CreatedAt: now,
		UpdatedAt: now,
	}
	tests := []struct {
		name        string
		record      domain.SessionRecord
		prepare     func(*domain.SessionRecord)
		wantDeleted bool
		wantPresent bool
	}{
		{
			name:        "seed row",
			record:      seed,
			wantDeleted: true,
		},
		{
			name:        "spawn output",
			record:      sampleRecord("mer"),
			wantPresent: true,
		},
		{
			name:   "terminated row",
			record: seed,
			prepare: func(rec *domain.SessionRecord) {
				rec.IsTerminated = true
			},
			wantPresent: true,
		},
		{
			name:   "recorded user interaction",
			record: sampleRecord("mer"),
			prepare: func(rec *domain.SessionRecord) {
				// Keep the legacy seed predicates empty; the durable interaction
				// fact alone is observable progress and must prevent deletion.
				rec.Metadata.WorkspacePath = ""
				rec.Metadata.LatestUserPrompt = "Continue the task."
			},
			wantPresent: true,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			created, err := s.CreateSession(ctx, tt.record)
			if err != nil {
				t.Fatalf("create session: %v", err)
			}
			if tt.prepare != nil {
				tt.prepare(&created)
				if err := s.UpdateSession(ctx, created); err != nil {
					t.Fatalf("prepare session: %v", err)
				}
			}
			deleted, err := s.DeleteSession(ctx, created.ID)
			if err != nil {
				t.Fatalf("delete session: %v", err)
			}
			if deleted != tt.wantDeleted {
				t.Fatalf("DeleteSession deleted=%v, want %v", deleted, tt.wantDeleted)
			}
			if _, ok, err := s.GetSession(ctx, created.ID); err != nil || ok != tt.wantPresent {
				t.Fatalf("session after DeleteSession: ok=%v err=%v, want present=%v", ok, err, tt.wantPresent)
			}
		})
	}
}

func TestSessionRenameUpdatesDisplayName(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))

	renamedAt := r.UpdatedAt.Add(time.Minute)
	ok, err := s.RenameSession(ctx, r.ID, "Fix flaky tests", renamedAt)
	if err != nil || !ok {
		t.Fatalf("rename: ok=%v err=%v", ok, err)
	}
	got, _, _ := s.GetSession(ctx, r.ID)
	if got.DisplayName != "Fix flaky tests" || !got.UpdatedAt.Equal(renamedAt) {
		t.Fatalf("rename not persisted: %+v", got)
	}

	if changed, err := s.RenameSessionIfDisplayName(ctx, r.ID, "stale name", "Generated title", renamedAt.Add(time.Minute)); err != nil || changed {
		t.Fatalf("conditional stale rename: changed=%v err=%v", changed, err)
	}
	if changed, err := s.RenameSessionIfDisplayName(ctx, r.ID, "Fix flaky tests", "Generated title", renamedAt.Add(time.Minute)); err != nil || !changed {
		t.Fatalf("conditional rename: changed=%v err=%v", changed, err)
	}
	got, _, _ = s.GetSession(ctx, r.ID)
	if got.DisplayName != "Generated title" {
		t.Fatalf("conditional rename not persisted: %+v", got)
	}
	got.IsTerminated = true
	if err := s.UpdateSession(ctx, got); err != nil {
		t.Fatalf("terminate session: %v", err)
	}
	if changed, err := s.RenameSessionIfDisplayName(ctx, r.ID, "Generated title", "Too late", renamedAt.Add(2*time.Minute)); err != nil || changed {
		t.Fatalf("conditional terminated rename: changed=%v err=%v", changed, err)
	}

	ok, err = s.RenameSession(ctx, "mer-missing", "Missing", renamedAt)
	if err != nil {
		t.Fatalf("rename missing: %v", err)
	}
	if ok {
		t.Fatal("rename missing ok=true, want false")
	}
}

func TestSessionTerminateOnPRMergePolicyRoundTripAndCDC(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))

	base, _ := s.LatestSeq(ctx)
	updatedAt := r.UpdatedAt.Add(time.Minute)
	ok, err := s.SetSessionTerminateOnPRMerge(ctx, r.ID, true, updatedAt)
	if err != nil || !ok {
		t.Fatalf("enable terminate-on-merge: ok=%v err=%v", ok, err)
	}
	got, found, err := s.GetSession(ctx, r.ID)
	if err != nil || !found {
		t.Fatalf("get session: found=%v err=%v", found, err)
	}
	if !got.TerminateOnPRMerge || !got.UpdatedAt.Equal(updatedAt) {
		t.Fatalf("policy not persisted: %+v", got)
	}

	evs, err := s.EventsAfter(ctx, base, 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(evs) != 1 || string(evs[0].Type) != "session_updated" {
		t.Fatalf("policy change events = %+v, want one session_updated", evs)
	}
	var payload map[string]any
	if err := json.Unmarshal(evs[0].Payload, &payload); err != nil {
		t.Fatal(err)
	}
	if enabled, ok := payload["terminateOnPrMerge"].(bool); !ok || !enabled {
		t.Fatalf("terminateOnPrMerge payload = %#v, want true", payload["terminateOnPrMerge"])
	}

	ok, err = s.SetSessionTerminateOnPRMerge(ctx, "mer-missing", true, updatedAt)
	if err != nil || ok {
		t.Fatalf("missing policy update: ok=%v err=%v", ok, err)
	}
}

func TestSessionAutoInjectReviewPolicyRoundTripAndCDC(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))

	base, _ := s.LatestSeq(ctx)
	updatedAt := r.UpdatedAt.Add(time.Minute)
	ok, err := s.SetSessionAutoInjectReview(ctx, r.ID, false, updatedAt)
	if err != nil || !ok {
		t.Fatalf("disable automatic review injection: ok=%v err=%v", ok, err)
	}
	got, found, err := s.GetSession(ctx, r.ID)
	if err != nil || !found {
		t.Fatalf("get session: found=%v err=%v", found, err)
	}
	if got.AutoInjectReview || !got.UpdatedAt.Equal(updatedAt) {
		t.Fatalf("policy not persisted: %+v", got)
	}

	evs, err := s.EventsAfter(ctx, base, 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(evs) != 1 || string(evs[0].Type) != "session_updated" {
		t.Fatalf("policy change events = %+v, want one session_updated", evs)
	}
	var payload map[string]any
	if err := json.Unmarshal(evs[0].Payload, &payload); err != nil {
		t.Fatal(err)
	}
	if enabled, ok := payload["autoInjectReview"].(bool); !ok || enabled {
		t.Fatalf("autoInjectReview payload = %#v, want false", payload["autoInjectReview"])
	}

	ok, err = s.SetSessionAutoInjectReview(ctx, "mer-missing", false, updatedAt)
	if err != nil || ok {
		t.Fatalf("missing policy update: ok=%v err=%v", ok, err)
	}
}

func TestSessionAutoReviewPolicyRoundTripAndCDC(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))

	base, _ := s.LatestSeq(ctx)
	updatedAt := r.UpdatedAt.Add(time.Minute)
	ok, err := s.SetSessionAutoReview(ctx, r.ID, true, updatedAt)
	if err != nil || !ok {
		t.Fatalf("enable auto review: ok=%v err=%v", ok, err)
	}
	got, found, err := s.GetSession(ctx, r.ID)
	if err != nil || !found {
		t.Fatalf("get session: found=%v err=%v", found, err)
	}
	if !got.AutoReviewEnabled || !got.UpdatedAt.Equal(updatedAt) {
		t.Fatalf("auto review policy not persisted: %+v", got)
	}

	evs, err := s.EventsAfter(ctx, base, 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(evs) != 1 || string(evs[0].Type) != "session_updated" {
		t.Fatalf("auto review policy events = %+v, want one session_updated", evs)
	}
	var payload map[string]any
	if err := json.Unmarshal(evs[0].Payload, &payload); err != nil {
		t.Fatal(err)
	}
	if enabled, ok := payload["autoReviewEnabled"].(bool); !ok || !enabled {
		t.Fatalf("autoReviewEnabled payload = %#v, want true", payload["autoReviewEnabled"])
	}
}

func TestSessionRuntimeLaunchIDRoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec := sampleRecord("mer")
	rec.Metadata.RuntimeHandleID = "pane-1"
	rec.Metadata.RuntimeLaunchID = "launch-1"

	created, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	if created.Metadata.RuntimeLaunchID != "launch-1" {
		t.Fatalf("created launch id = %q", created.Metadata.RuntimeLaunchID)
	}
	created.Metadata.RuntimeLaunchID = "launch-2"
	if err := s.UpdateSession(ctx, created); err != nil {
		t.Fatal(err)
	}
	got, found, err := s.GetSession(ctx, created.ID)
	if err != nil || !found {
		t.Fatalf("get: found=%v err=%v", found, err)
	}
	if got.Metadata.RuntimeLaunchID != "launch-2" {
		t.Fatalf("updated launch id = %q", got.Metadata.RuntimeLaunchID)
	}
	listed, err := s.ListSessions(ctx, "mer")
	if err != nil || len(listed) != 1 || listed[0].Metadata.RuntimeLaunchID != "launch-2" {
		t.Fatalf("listed sessions = %+v err=%v", listed, err)
	}
}

func TestSessionUpdateActivityAndTermination(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))

	r.Activity = domain.Activity{State: domain.ActivityWaitingInput, LastActivityAt: r.CreatedAt}
	r.IsTerminated = true
	if err := s.UpdateSession(ctx, r); err != nil {
		t.Fatal(err)
	}
	got, _, _ := s.GetSession(ctx, r.ID)
	if got.Activity.State != domain.ActivityWaitingInput || !got.IsTerminated {
		t.Fatalf("update not persisted: %+v", got)
	}

	got.IsTerminated = false
	got.Activity.State = domain.ActivityActive
	_ = s.UpdateSession(ctx, got)
	again, _, _ := s.GetSession(ctx, r.ID)
	if again.IsTerminated || again.Activity.State != domain.ActivityActive {
		t.Fatalf("activity/termination should update, got %+v", again)
	}
}

func TestSessionFirstSignalRoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))

	// Fresh sessions have no signal receipt: NULL round-trips as zero time.
	got, _, _ := s.GetSession(ctx, r.ID)
	if !got.FirstSignalAt.IsZero() {
		t.Fatalf("fresh session has receipt: %v", got.FirstSignalAt)
	}

	stamp := time.Now().UTC().Truncate(time.Second)
	got.FirstSignalAt = stamp
	if err := s.UpdateSession(ctx, got); err != nil {
		t.Fatal(err)
	}
	again, _, _ := s.GetSession(ctx, r.ID)
	if !again.FirstSignalAt.Equal(stamp) {
		t.Fatalf("receipt not persisted: got %v want %v", again.FirstSignalAt, stamp)
	}

	// Clearing it (spawn/restore re-proves the hook pipeline) round-trips too.
	again.FirstSignalAt = time.Time{}
	if err := s.UpdateSession(ctx, again); err != nil {
		t.Fatal(err)
	}
	final, _, _ := s.GetSession(ctx, r.ID)
	if !final.FirstSignalAt.IsZero() {
		t.Fatalf("receipt not cleared: %v", final.FirstSignalAt)
	}
}

func TestPRCRUD(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	pr := domain.PullRequest{
		URL: "https://gh/pr/1", SessionID: r.ID, Number: 1,
		Review: domain.ReviewRequired, CI: domain.CIFailing, Mergeability: domain.MergeBlocked, UpdatedAt: now, StateChangedAt: now,
		AutoInjectCI: true, AutoInjectConflicts: true,
	}
	if err := s.WritePR(ctx, pr, nil, nil); err != nil {
		t.Fatal(err)
	}
	got, ok, err := s.GetPR(ctx, pr.URL)
	if err != nil || !ok || got != pr {
		t.Fatalf("get pr: ok=%v err=%v got=%+v", ok, err, got)
	}
	if list, _ := s.ListPRsBySession(ctx, r.ID); len(list) != 1 {
		t.Fatalf("list prs = %d, want 1", len(list))
	}
}

func TestMarkPRMergedPreservesObservedFactsAndEmitsCDC(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	pr := domain.PullRequest{
		URL: "https://github.com/acme/repo/pull/7", SessionID: r.ID, Number: 7,
		CI: domain.CIPassing, Review: domain.ReviewApproved, Mergeability: domain.MergeMergeable,
		Provider: "github", Host: "github.com", Repo: "acme/repo", ProviderID: "provider-pr-7",
		SourceBranch: "feature", TargetBranch: "main", HeadSHA: "head-sha", Title: "keep this title",
		MetadataHash: "metadata-v1", CIHash: "ci-v1", ReviewHash: "review-v1",
		UpdatedAt: now, StateChangedAt: now, ObservedAt: now,
	}
	if err := s.WriteSCMObservation(ctx, pr, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		t.Fatal(err)
	}
	base, err := s.LatestSeq(ctx)
	if err != nil {
		t.Fatal(err)
	}

	mergedAt := now.Add(time.Minute)
	if err := s.MarkPRMerged(ctx, pr.URL, "merge-sha", mergedAt); err != nil {
		t.Fatal(err)
	}

	got, found, err := s.GetPR(ctx, pr.URL)
	if err != nil || !found {
		t.Fatalf("get merged pr: found=%v err=%v", found, err)
	}
	if !got.Merged || got.Draft || got.Closed || got.MergeCommitSHA != "merge-sha" {
		t.Fatalf("merge state = merged:%v draft:%v closed:%v sha:%q", got.Merged, got.Draft, got.Closed, got.MergeCommitSHA)
	}
	if !got.StateChangedAt.Equal(mergedAt) || !got.UpdatedAt.Equal(mergedAt) || !got.ObservedAt.Equal(mergedAt) {
		t.Fatalf("merge timestamps = state:%s updated:%s observed:%s, want %s", got.StateChangedAt, got.UpdatedAt, got.ObservedAt, mergedAt)
	}
	if got.Title != pr.Title || got.HeadSHA != pr.HeadSHA || got.CI != pr.CI || got.Review != pr.Review || got.Mergeability != pr.Mergeability ||
		got.MetadataHash != pr.MetadataHash || got.CIHash != pr.CIHash || got.ReviewHash != pr.ReviewHash {
		t.Fatalf("mark merged replaced observed facts: got=%+v want preserved=%+v", got, pr)
	}

	events, err := s.EventsAfter(ctx, base, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 1 || string(events[0].Type) != "pr_updated" {
		t.Fatalf("merge events = %+v, want one pr_updated", events)
	}
	var payload map[string]any
	if err := json.Unmarshal(events[0].Payload, &payload); err != nil {
		t.Fatal(err)
	}
	if payload["url"] != pr.URL || payload["state"] != "merged" {
		t.Fatalf("merge event payload = %#v", payload)
	}

	// A provider poll may have fetched the old open state before the merge
	// completed and reach SQLite afterward. That stale observation must not
	// regress the authoritative merge result.
	if err := s.WriteSCMObservation(ctx, pr, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		t.Fatal(err)
	}
	got, found, err = s.GetPR(ctx, pr.URL)
	if err != nil || !found {
		t.Fatalf("get merged pr after stale observation: found=%v err=%v", found, err)
	}
	if !got.Merged || got.Draft || got.Closed || got.MergeCommitSHA != "merge-sha" || !got.StateChangedAt.Equal(mergedAt) || !got.UpdatedAt.Equal(mergedAt) || !got.ObservedAt.Equal(mergedAt) {
		t.Fatalf("stale observation regressed merged state: %+v", got)
	}
}

func TestGetPRByNumberPrefersActiveRow(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	closed := domain.PullRequest{
		URL: "https://github.com/acme/closed/pull/7", SessionID: r.ID, Number: 7,
		Closed: true, UpdatedAt: now.Add(time.Minute), StateChangedAt: now.Add(time.Minute),
	}
	active := domain.PullRequest{
		URL: "https://github.com/acme/active/pull/7", SessionID: r.ID, Number: 7,
		UpdatedAt: now, StateChangedAt: now,
	}
	if err := s.WritePR(ctx, closed, nil, nil); err != nil {
		t.Fatal(err)
	}
	if err := s.WritePR(ctx, active, nil, nil); err != nil {
		t.Fatal(err)
	}
	got, ok, err := s.GetPRByNumber(ctx, 7)
	if err != nil || !ok {
		t.Fatalf("GetPRByNumber: ok=%v err=%v", ok, err)
	}
	if got.URL != active.URL {
		t.Fatalf("selected %q, want active %q", got.URL, active.URL)
	}
}

func TestWriteSCMObservationPersistsAuthorAvatarURL(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	pr := domain.PullRequest{
		URL:             "https://github.com/o/r/pull/1",
		SessionID:       r.ID,
		Number:          1,
		Author:          "octocat",
		AuthorAvatarURL: "https://avatars.githubusercontent.com/u/583231?v=4",
		UpdatedAt:       time.Now().UTC().Truncate(time.Second),
	}

	if err := s.WriteSCMObservation(ctx, pr, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		t.Fatal(err)
	}
	got, ok, err := s.GetPR(ctx, pr.URL)
	if err != nil || !ok {
		t.Fatalf("get pr: ok=%v err=%v", ok, err)
	}
	if got.Author != pr.Author || got.AuthorAvatarURL != pr.AuthorAvatarURL {
		t.Fatalf("author = %q avatar = %q", got.Author, got.AuthorAvatarURL)
	}
}

func TestPRAutoInjectCITracksSessionPolicyChanges(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	owner, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	first := domain.PullRequest{URL: "https://github.com/o/r/pull/1", SessionID: owner.ID, Number: 1, CI: domain.CIFailing, UpdatedAt: now}

	if err := s.WritePR(ctx, first, nil, nil); err != nil {
		t.Fatal(err)
	}
	got, found, err := s.GetPR(ctx, first.URL)
	if err != nil || !found || !got.AutoInjectCI {
		t.Fatalf("new PR policy = found:%v err:%v value:%v, want enabled", found, err, got.AutoInjectCI)
	}

	base, _ := s.LatestSeq(ctx)
	changedAt := now.Add(time.Minute)
	ok, err := s.SetSessionAutoInjectCI(ctx, owner.ID, false, changedAt)
	if err != nil || !ok {
		t.Fatalf("disable session CI policy: ok=%v err=%v", ok, err)
	}
	session, found, err := s.GetSession(ctx, owner.ID)
	if err != nil || !found || session.AutoInjectCI || session.AutoInjectConflicts {
		t.Fatalf("disabled session policy = found:%v err:%v session:%+v", found, err, session)
	}

	events, err := s.EventsAfter(ctx, base, 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 2 {
		t.Fatalf("policy change events = %+v, want session and PR updates", events)
	}
	var sessionPayload []byte
	for i := range events {
		if string(events[i].Type) == "session_updated" {
			sessionPayload = events[i].Payload
			break
		}
	}
	if sessionPayload == nil {
		t.Fatalf("policy change events = %+v, want session_updated", events)
	}
	var payload map[string]any
	if err := json.Unmarshal(sessionPayload, &payload); err != nil {
		t.Fatal(err)
	}
	if enabled, ok := payload["autoInjectCI"].(bool); !ok || enabled {
		t.Fatalf("autoInjectCI payload = %#v, want false", payload["autoInjectCI"])
	}

	// Re-observing the first PR after changing the session policy must preserve
	// the currently selected policy.
	first.UpdatedAt = changedAt.Add(time.Minute)
	if err := s.WritePR(ctx, first, nil, nil); err != nil {
		t.Fatal(err)
	}
	got, _, _ = s.GetPR(ctx, first.URL)
	if got.AutoInjectCI {
		t.Fatal("session toggle did not rewrite the first PR's enabled policy")
	}

	second := domain.PullRequest{URL: "https://github.com/o/r/pull/2", SessionID: owner.ID, Number: 2, UpdatedAt: changedAt}
	if err := s.WritePR(ctx, second, nil, nil); err != nil {
		t.Fatal(err)
	}
	got, _, _ = s.GetPR(ctx, second.URL)
	if got.AutoInjectCI {
		t.Fatal("PR created while disabled did not inherit the disabled session policy")
	}

	if ok, err := s.SetSessionAutoInjectCI(ctx, owner.ID, true, changedAt.Add(time.Minute)); err != nil || !ok {
		t.Fatalf("enable session CI policy: ok=%v err=%v", ok, err)
	}
	second.UpdatedAt = changedAt.Add(2 * time.Minute)
	if err := s.WritePR(ctx, second, nil, nil); err != nil {
		t.Fatal(err)
	}
	got, _, _ = s.GetPR(ctx, second.URL)
	if !got.AutoInjectCI {
		t.Fatal("later session enable did not rewrite the second PR's disabled policy")
	}

	off := false
	if ok, err := s.SetSessionAutoFix(ctx, owner.ID, domain.AutoFixSwitches{Conflicts: &off}, changedAt.Add(3*time.Minute)); err != nil || !ok {
		t.Fatalf("disable merge-conflict fixing: ok=%v err=%v", ok, err)
	}
	session, _, _ = s.GetSession(ctx, owner.ID)
	got, _, _ = s.GetPR(ctx, second.URL)
	if session.AutoInjectConflicts || !session.AutoInjectCI || !session.AutoInjectReview || got.AutoInjectConflicts || !got.AutoInjectCI {
		t.Fatalf("only merge-conflict fixing should be off: session=%+v pr=%+v", session, got)
	}
}

func TestWritePRRejectsSessionReassignment(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	first, _ := s.CreateSession(ctx, sampleRecord("mer"))
	second, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	pr := domain.PullRequest{URL: "https://gh/pr/1", SessionID: first.ID, Number: 1, UpdatedAt: now}
	if err := s.WritePR(ctx, pr, nil, nil); err != nil {
		t.Fatal(err)
	}
	pr.SessionID = second.ID
	if err := s.WritePR(ctx, pr, nil, nil); err == nil {
		t.Fatal("expected reassignment to fail")
	}
	got, ok, err := s.GetPR(ctx, pr.URL)
	if err != nil || !ok {
		t.Fatalf("get pr: ok=%v err=%v", ok, err)
	}
	if got.SessionID != first.ID {
		t.Fatalf("pr moved to %s, want %s", got.SessionID, first.ID)
	}
}

func TestDisplayPRFactsPrefersActivePR(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	if err := s.WritePR(ctx, domain.PullRequest{URL: "closed", SessionID: r.ID, Number: 1, Closed: true, UpdatedAt: now.Add(time.Minute)}, nil, nil); err != nil {
		t.Fatal(err)
	}
	if err := s.WritePR(ctx, domain.PullRequest{URL: "open", SessionID: r.ID, Number: 2, CI: domain.CIFailing, UpdatedAt: now}, nil, nil); err != nil {
		t.Fatal(err)
	}
	got, ok, err := s.GetDisplayPRFactsForSession(ctx, r.ID)
	if err != nil || !ok {
		t.Fatalf("display pr: ok=%v err=%v", ok, err)
	}
	if got.URL != "open" || got.CI != domain.CIFailing {
		t.Fatalf("display pr = %+v", got)
	}
}

func TestPRCommentsReplace(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	_ = s.WritePR(ctx, domain.PullRequest{URL: "pr1", SessionID: r.ID, UpdatedAt: now}, nil, []domain.PullRequestComment{
		{ID: "c1", Author: "a", File: "a.go", Line: 1, Body: "nit", CreatedAt: now},
		{ID: "c2", Author: "b", File: "b.go", Line: 2, Body: "bug", Resolved: true, CreatedAt: now.Add(time.Second)},
	})
	if list, _ := s.ListPRComments(ctx, "pr1"); len(list) != 2 {
		t.Fatalf("comments = %d, want 2", len(list))
	}
	// replace with a smaller set drops the rest.
	_ = s.WritePR(ctx, domain.PullRequest{URL: "pr1", SessionID: r.ID, UpdatedAt: now}, nil, []domain.PullRequestComment{{ID: "c1", Body: "x", CreatedAt: now}})
	if list, _ := s.ListPRComments(ctx, "pr1"); len(list) != 1 {
		t.Fatalf("after replace, comments = %d, want 1", len(list))
	}
}

func TestMarkPRReviewThreadResolved(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	pr := domain.PullRequest{URL: "https://github.com/o/r/pull/1", SessionID: r.ID, Number: 1, UpdatedAt: now}
	if err := s.WriteSCMObservation(ctx, pr, nil, nil,
		[]domain.PullRequestReviewThread{
			{ThreadID: "thread-1", UpdatedAt: now},
			{ThreadID: "thread-2", UpdatedAt: now},
		},
		[]domain.PullRequestComment{
			{ID: "comment-1", ThreadID: "thread-1", Body: "fix", CreatedAt: now},
			{ID: "comment-2", ThreadID: "thread-2", Body: "keep", CreatedAt: now},
		}, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}

	if err := s.MarkPRReviewThreadResolved(ctx, pr.URL, "thread-1"); err != nil {
		t.Fatal(err)
	}
	threads, err := s.ListPRReviewThreads(ctx, pr.URL)
	if err != nil {
		t.Fatal(err)
	}
	comments, err := s.ListPRComments(ctx, pr.URL)
	if err != nil {
		t.Fatal(err)
	}
	if len(threads) != 2 || !threads[0].Resolved || threads[1].Resolved {
		t.Fatalf("threads = %+v, want only thread-1 resolved", threads)
	}
	if len(comments) != 2 || !comments[0].Resolved || comments[1].Resolved {
		t.Fatalf("comments = %+v, want only comment-1 resolved", comments)
	}
}

func TestWriteSCMObservationPersistsMetadataChecksReviewsAndComments(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	pr := domain.PullRequest{
		URL: "https://github.com/o/r/pull/1", SessionID: r.ID, Number: 1,
		Provider: "github", Host: "github.com", Repo: "o/r",
		SourceBranch: "feat/75", TargetBranch: "main", HeadSHA: "h1",
		Title: "SCM observer", Additions: 10, Deletions: 2, ChangedFiles: 3,
		Author: "dev", BaseSHA: "b1", MergeCommitSHA: "m1",
		ProviderState: "OPEN", ProviderMergeable: "MERGEABLE", ProviderMergeStateStatus: "CLEAN",
		HTMLURL: "https://github.com/o/r/pull/1",
		CI:      domain.CIFailing, Review: domain.ReviewChangesRequest, Mergeability: domain.MergeBlocked,
		MetadataHash: "mh", CIHash: "ch", ReviewHash: "rh",
		UpdatedAt: now, ObservedAt: now, CIObservedAt: now, ReviewObservedAt: now,
	}
	checks := []domain.PullRequestCheck{{Name: "build", CommitHash: "h1", Status: domain.PRCheckFailed, Conclusion: "failure", URL: "ci", Details: "99", LogTail: "boom", CreatedAt: now}}
	reviews := []domain.PullRequestReview{{ID: "review-1", Author: "reviewer", State: domain.ReviewChangesRequest, URL: "https://github.com/o/r/pull/1#pullrequestreview-1", Body: "please fix the nil check", TargetSHA: "h1", SubmittedAt: now, AutoInjectReview: false}}
	threads := []domain.PullRequestReviewThread{{ThreadID: "t1", Path: "main.go", Line: 7, SemanticHash: "th", UpdatedAt: now}}
	comments := []domain.PullRequestComment{{ThreadID: "t1", ReviewID: "4876751117", ID: "c1", Author: "reviewer", File: "main.go", Line: 7, Body: "fix", URL: "comment", CreatedAt: now, AutoInjectReview: false}}

	if err := s.WriteSCMObservation(ctx, pr, checks, reviews, threads, comments, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}
	got, ok, err := s.GetPR(ctx, pr.URL)
	if err != nil || !ok {
		t.Fatalf("get pr: ok=%v err=%v", ok, err)
	}
	if got.Provider != "github" || got.HeadSHA != "h1" || got.MetadataHash != "mh" || got.CIHash != "ch" || got.ReviewHash != "rh" {
		t.Fatalf("SCM metadata not persisted: %+v", got)
	}
	gotChecks, _ := s.ListChecks(ctx, pr.URL)
	if len(gotChecks) != 1 || gotChecks[0].Conclusion != "failure" || gotChecks[0].Details != "99" || gotChecks[0].LogTail != "boom" {
		t.Fatalf("checks not persisted: %+v", gotChecks)
	}
	gotThreads, _ := s.ListPRReviewThreads(ctx, pr.URL)
	if len(gotThreads) != 1 || gotThreads[0].ThreadID != "t1" || gotThreads[0].SemanticHash != "th" {
		t.Fatalf("threads not persisted: %+v", gotThreads)
	}
	gotReviews, _ := s.ListPRReviews(ctx, pr.URL)
	if len(gotReviews) != 1 || gotReviews[0].ID != "review-1" || gotReviews[0].URL != "https://github.com/o/r/pull/1#pullrequestreview-1" || gotReviews[0].Body != "please fix the nil check" || gotReviews[0].TargetSHA != "h1" || gotReviews[0].AutoInjectReview {
		t.Fatalf("reviews not persisted: %+v", gotReviews)
	}
	gotComments, _ := s.ListPRComments(ctx, pr.URL)
	if len(gotComments) != 1 || gotComments[0].ThreadID != "t1" || gotComments[0].ReviewID != "4876751117" || gotComments[0].URL != "comment" || gotComments[0].AutoInjectReview {
		t.Fatalf("comments not persisted: %+v", gotComments)
	}
}

func TestUpsertPRReviewUpdatesBody(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)

	pr := domain.PullRequest{
		URL: "https://github.com/o/r/pull/9", SessionID: r.ID, Number: 9,
		Provider: "github", Host: "github.com", Repo: "o/r",
		SourceBranch: "feat/body", TargetBranch: "main", HeadSHA: "h1",
		Title: "review body", UpdatedAt: now, ObservedAt: now,
	}
	review := domain.PullRequestReview{ID: "review-1", Author: "reviewer", State: domain.ReviewChangesRequest, URL: "https://github.com/o/r/pull/9#pullrequestreview-1", Body: "first pass", SubmittedAt: now, AutoInjectReview: false}

	if err := s.WriteSCMObservation(ctx, pr, nil, []domain.PullRequestReview{review}, nil, nil, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.ListPRReviews(ctx, pr.URL); len(got) != 1 || got[0].Body != "first pass" {
		t.Fatalf("initial body not persisted: %+v", got)
	}

	// A re-observation of the same review id must overwrite the stored body.
	review.State = domain.ReviewApproved
	review.Body = "resolved, approving"
	review.AutoInjectReview = true
	if err := s.WriteSCMObservation(ctx, pr, nil, []domain.PullRequestReview{review}, nil, nil, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}
	got, _ := s.ListPRReviews(ctx, pr.URL)
	if len(got) != 1 || got[0].Body != "resolved, approving" || got[0].State != domain.ReviewApproved || got[0].AutoInjectReview {
		t.Fatalf("body/state not updated on upsert: %+v", got)
	}
}

func TestUpsertPRCommentPreservesOriginalInjectionDecisionPerComment(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	pr := domain.PullRequest{URL: "https://github.com/o/r/pull/10", SessionID: r.ID, Number: 10, UpdatedAt: now}
	threads := []domain.PullRequestReviewThread{{ThreadID: "t1", UpdatedAt: now}}

	first := domain.PullRequestComment{ThreadID: "t1", ID: "c1", Author: "alice", Body: "first", CreatedAt: now, AutoInjectReview: false}
	if err := s.WriteSCMObservation(ctx, pr, nil, nil, threads, []domain.PullRequestComment{first}, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}

	first.Body = "edited"
	first.AutoInjectReview = true
	second := domain.PullRequestComment{ThreadID: "t1", ID: "c2", Author: "alice", Body: "second", CreatedAt: now.Add(time.Second), AutoInjectReview: true}
	if err := s.WriteSCMObservation(ctx, pr, nil, nil, threads, []domain.PullRequestComment{first, second}, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}

	comments, err := s.ListPRComments(ctx, pr.URL)
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string]domain.PullRequestComment{}
	for _, comment := range comments {
		byID[comment.ID] = comment
	}
	if len(comments) != 2 || byID["c1"].AutoInjectReview || !byID["c2"].AutoInjectReview {
		t.Fatalf("comments = %+v, want c1=false preserved and c2=true", comments)
	}
	if byID["c1"].Body != "edited" {
		t.Fatalf("existing comment body was not refreshed: %+v", byID["c1"])
	}
}

func TestWriteSCMObservationMergeUpdatesFetchedReviewWindow(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	pr := domain.PullRequest{URL: "https://github.com/o/r/pull/1", SessionID: r.ID, Number: 1, UpdatedAt: now}

	initialThreads := []domain.PullRequestReviewThread{
		{ThreadID: "older", Path: "old.go", Line: 1, Resolved: false, SemanticHash: "old", UpdatedAt: now},
		{ThreadID: "latest", Path: "main.go", Line: 7, Resolved: false, SemanticHash: "latest-v1", UpdatedAt: now},
	}
	initialComments := []domain.PullRequestComment{
		{ThreadID: "older", ID: "older-c1", Author: "ann", Body: "old", CreatedAt: now},
		{ThreadID: "latest", ID: "latest-c1", Author: "bob", Body: "before", CreatedAt: now},
	}
	if err := s.WriteSCMObservation(ctx, pr, nil, nil, initialThreads, initialComments, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}

	mergedThreads := []domain.PullRequestReviewThread{
		{ThreadID: "latest", Path: "main.go", Line: 8, Resolved: true, SemanticHash: "latest-v2", UpdatedAt: now.Add(time.Second)},
		{ThreadID: "new", Path: "new.go", Line: 2, Resolved: false, SemanticHash: "new", UpdatedAt: now.Add(time.Second)},
	}
	mergedComments := []domain.PullRequestComment{
		{ThreadID: "latest", ID: "latest-c2", Author: "bob", Body: "after", CreatedAt: now.Add(time.Second)},
		{ThreadID: "new", ID: "new-c1", Author: "cat", Body: "new", CreatedAt: now.Add(time.Second)},
	}
	if err := s.WriteSCMObservation(ctx, pr, nil, nil, mergedThreads, mergedComments, ports.ReviewWriteMerge); err != nil {
		t.Fatal(err)
	}

	gotThreads, err := s.ListPRReviewThreads(ctx, pr.URL)
	if err != nil {
		t.Fatal(err)
	}
	if len(gotThreads) != 3 {
		t.Fatalf("threads = %#v, want older preserved plus latest/new", gotThreads)
	}
	byThread := map[string]domain.PullRequestReviewThread{}
	for _, th := range gotThreads {
		byThread[th.ThreadID] = th
	}
	if byThread["older"].SemanticHash != "old" {
		t.Fatalf("older thread not preserved: %#v", byThread["older"])
	}
	if byThread["latest"].SemanticHash != "latest-v2" || !byThread["latest"].Resolved || byThread["latest"].Line != 8 {
		t.Fatalf("latest thread not updated: %#v", byThread["latest"])
	}
	if byThread["new"].SemanticHash != "new" {
		t.Fatalf("new thread not inserted: %#v", byThread["new"])
	}

	gotComments, err := s.ListPRComments(ctx, pr.URL)
	if err != nil {
		t.Fatal(err)
	}
	ids := map[string]bool{}
	for _, c := range gotComments {
		ids[c.ID] = true
	}
	if !ids["older-c1"] || !ids["latest-c2"] || !ids["new-c1"] {
		t.Fatalf("comments after merge = %#v, want older preserved and fetched threads replaced", gotComments)
	}
	if ids["latest-c1"] {
		t.Fatalf("stale fetched-thread comment was preserved: %#v", gotComments)
	}
}

func TestWritePRPreservesSCMReviewThreads(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	observedAt := now.Add(-time.Minute)
	pr := domain.PullRequest{
		URL: "https://github.com/o/r/pull/1", SessionID: r.ID, Number: 1, UpdatedAt: now,
		Provider: "github", Host: "github.com", Repo: "o/r", HeadSHA: "head-1",
		MetadataHash: "metadata-v1", CIHash: "ci-v1", ReviewHash: "review-v1",
		ObservedAt: observedAt, CIObservedAt: observedAt, ReviewObservedAt: observedAt,
	}
	threads := []domain.PullRequestReviewThread{{ThreadID: "t1", Path: "main.go", Line: 7, SemanticHash: "thread-v1", UpdatedAt: now}}
	comments := []domain.PullRequestComment{{ThreadID: "t1", ID: "c1", Author: "reviewer", Body: "scm", URL: "https://example/comment/c1", CreatedAt: now}}

	if err := s.WriteSCMObservation(ctx, pr, nil, nil, threads, comments, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}
	legacyComments := []domain.PullRequestComment{
		{ID: "c1", Author: "legacy", Body: "duplicate legacy row must not clear thread metadata", CreatedAt: now.Add(time.Second)},
		{ID: "legacy-only", Author: "legacy", Body: "legacy", CreatedAt: now.Add(time.Second)},
	}
	if err := s.WritePR(ctx, domain.PullRequest{URL: pr.URL, SessionID: r.ID, Number: 1, CI: domain.CIPassing, UpdatedAt: now.Add(time.Second)}, nil, legacyComments); err != nil {
		t.Fatal(err)
	}

	gotPR, ok, err := s.GetPR(ctx, pr.URL)
	if err != nil || !ok {
		t.Fatalf("get pr: ok=%v err=%v", ok, err)
	}
	if gotPR.Provider != "github" || gotPR.Host != "github.com" || gotPR.Repo != "o/r" || gotPR.HeadSHA != "head-1" ||
		gotPR.MetadataHash != "metadata-v1" || gotPR.CIHash != "ci-v1" || gotPR.ReviewHash != "review-v1" {
		t.Fatalf("legacy WritePR must preserve SCM-owned metadata and hashes, got %+v", gotPR)
	}
	if !gotPR.ObservedAt.Equal(observedAt) || !gotPR.CIObservedAt.Equal(observedAt) || !gotPR.ReviewObservedAt.Equal(observedAt) {
		t.Fatalf("legacy WritePR must preserve SCM observation timestamps, got observed=%s ci=%s review=%s", gotPR.ObservedAt, gotPR.CIObservedAt, gotPR.ReviewObservedAt)
	}
	if gotPR.CI != domain.CIPassing {
		t.Fatalf("legacy WritePR should still update legacy scalar CI state, got %s", gotPR.CI)
	}
	gotThreads, err := s.ListPRReviewThreads(ctx, pr.URL)
	if err != nil {
		t.Fatal(err)
	}
	if len(gotThreads) != 1 || gotThreads[0].ThreadID != "t1" || gotThreads[0].SemanticHash != "thread-v1" {
		t.Fatalf("legacy WritePR must preserve SCM-owned review threads, got %+v", gotThreads)
	}
	gotComments, err := s.ListPRComments(ctx, pr.URL)
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string]domain.PullRequestComment{}
	for _, c := range gotComments {
		byID[c.ID] = c
	}
	scmComment, ok := byID["c1"]
	if !ok || scmComment.ThreadID != "t1" || scmComment.URL != "https://example/comment/c1" || scmComment.Body != "scm" {
		t.Fatalf("legacy WritePR must not clear SCM comment metadata, got %+v", scmComment)
	}
	legacyOnly, ok := byID["legacy-only"]
	if !ok || legacyOnly.ThreadID != "" {
		t.Fatalf("legacy-only comment should remain unthreaded, got %+v", legacyOnly)
	}

	mergedThreads := []domain.PullRequestReviewThread{{ThreadID: "t1", Path: "main.go", Line: 8, Resolved: true, SemanticHash: "thread-v2", UpdatedAt: now.Add(2 * time.Second)}}
	mergedComments := []domain.PullRequestComment{{ThreadID: "t1", ID: "c2", Author: "reviewer", Body: "updated", URL: "https://example/comment/c2", CreatedAt: now.Add(2 * time.Second)}}
	if err := s.WriteSCMObservation(ctx, pr, nil, nil, mergedThreads, mergedComments, ports.ReviewWriteMerge); err != nil {
		t.Fatal(err)
	}
	gotComments, err = s.ListPRComments(ctx, pr.URL)
	if err != nil {
		t.Fatal(err)
	}
	byID = map[string]domain.PullRequestComment{}
	for _, c := range gotComments {
		byID[c.ID] = c
	}
	if _, ok := byID["c1"]; ok {
		t.Fatalf("SCM merge should delete stale fetched-thread comment c1, comments=%+v", gotComments)
	}
	replacement, ok := byID["c2"]
	if !ok || replacement.ThreadID != "t1" {
		t.Fatalf("SCM merge did not insert replacement threaded comment, comments=%+v", gotComments)
	}
}

func TestWritePRReplacesLegacyCommentBodies(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	pr := domain.PullRequest{URL: "https://github.com/o/r/pull/2", SessionID: r.ID, Number: 2, UpdatedAt: now}

	if err := s.WritePR(ctx, pr, nil, []domain.PullRequestComment{{ID: "legacy", Author: "reviewer", Body: "before", CreatedAt: now}}); err != nil {
		t.Fatal(err)
	}
	if err := s.WritePR(ctx, pr, nil, []domain.PullRequestComment{{ID: "legacy", Author: "reviewer", Body: "after edit", CreatedAt: now.Add(time.Second)}}); err != nil {
		t.Fatal(err)
	}
	got, err := s.ListPRComments(ctx, pr.URL)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].Body != "after edit" || !got[0].CreatedAt.Equal(now.Add(time.Second)) {
		t.Fatalf("legacy comment replacement did not persist edited row: %+v", got)
	}
}

func TestCDCTriggersPopulateChangeLog(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")

	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	// a real state change logs; a metadata-only change does not (WHEN guard).
	r.Activity.State = domain.ActivityIdle
	_ = s.UpdateSession(ctx, r)
	r.Metadata.Prompt = "only metadata changed"
	_ = s.UpdateSession(ctx, r)
	// a PR insert logs too.
	_ = s.WritePR(ctx, domain.PullRequest{URL: "pr1", SessionID: r.ID, UpdatedAt: r.UpdatedAt}, nil, nil)

	evs, err := s.EventsAfter(ctx, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	var types []string
	for _, e := range evs {
		if e.ProjectID != "mer" {
			t.Fatalf("event project = %s, want mer", e.ProjectID)
		}
		types = append(types, string(e.Type))
	}
	want := []string{"session_created", "session_updated", "pr_created"}
	if len(types) != 3 || types[0] != want[0] || types[1] != want[1] || types[2] != want[2] {
		t.Fatalf("change_log event types = %v, want %v (metadata-only update suppressed)", types, want)
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(evs[0].Payload), &payload); err != nil {
		t.Fatalf("session payload JSON: %v", err)
	}
	if _, ok := payload["isTerminated"].(bool); !ok {
		t.Fatalf("isTerminated payload type = %T, want bool", payload["isTerminated"])
	}
	maxSeq, _ := s.LatestSeq(ctx)
	if maxSeq != int64(len(evs)) {
		t.Fatalf("max seq = %d, want %d", maxSeq, len(evs))
	}
}

func TestSetSessionPreviewURLBumpsRevisionAndFiresCDCOnSameURL(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))

	base, _ := s.LatestSeq(ctx)
	now := time.Now().UTC()
	for i := 0; i < 2; i++ {
		ok, err := s.SetSessionPreviewURL(ctx, r.ID, "http://localhost:5173/", now.Add(time.Duration(i)*time.Second))
		if err != nil || !ok {
			t.Fatalf("set preview url (call %d): ok=%v err=%v", i, ok, err)
		}
	}

	got, found, err := s.GetSession(ctx, r.ID)
	if err != nil || !found {
		t.Fatalf("get session: found=%v err=%v", found, err)
	}
	if got.Metadata.PreviewURL != "http://localhost:5173/" {
		t.Fatalf("preview url = %q, want persisted target", got.Metadata.PreviewURL)
	}
	if got.Metadata.PreviewRevision != 2 {
		t.Fatalf("preview revision = %d, want 2 after two sets", got.Metadata.PreviewRevision)
	}

	// Both sets fire session_updated even though the URL never changed — the
	// revision bump is what trips the trigger, so a same-URL `ao preview` re-run
	// still reaches the browser panel.
	evs, err := s.EventsAfter(ctx, base, 100)
	if err != nil {
		t.Fatal(err)
	}
	updates := 0
	for _, e := range evs {
		if string(e.Type) == "session_updated" {
			updates++
		}
	}
	if updates != 2 {
		t.Fatalf("session_updated events = %d, want 2 (one per same-URL set)", updates)
	}
}

func TestRenameSessionFiresCDCEvent(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))

	base, _ := s.LatestSeq(ctx)
	renamedAt := r.UpdatedAt.Add(time.Minute)
	if ok, err := s.RenameSession(ctx, r.ID, "Fix flaky tests", renamedAt); err != nil || !ok {
		t.Fatalf("rename: ok=%v err=%v", ok, err)
	}

	// A rename must reach the live SSE stream: display_name is in the
	// sessions_cdc_update WHEN guard, so the rename writes exactly one
	// session_updated row. The event is an invalidation-only nudge (renderer
	// consumers refetch the workspace and read the new name from durable
	// state), so we assert the fan-out fired, not the payload contents — the
	// payload carries the shared {id,activity,isTerminated,preview*} shape
	// common to every session_updated emitter.
	evs, err := s.EventsAfter(ctx, base, 100)
	if err != nil {
		t.Fatal(err)
	}
	var payloads []json.RawMessage
	for _, e := range evs {
		if string(e.Type) == "session_updated" {
			payloads = append(payloads, e.Payload)
		}
	}
	if len(payloads) != 1 {
		t.Fatalf("session_updated events = %d, want 1 after rename", len(payloads))
	}
	var payload map[string]any
	if err := json.Unmarshal(payloads[0], &payload); err != nil {
		t.Fatalf("session_updated payload JSON: %v", err)
	}
	if payload["id"] != string(r.ID) {
		t.Fatalf("payload id = %v, want %q", payload["id"], r.ID)
	}
	if _, carried := payload["displayName"]; carried {
		t.Fatalf("session_updated must stay invalidation-only; payload should not carry displayName: %v", payload)
	}
}

func TestSessionPinFiresCDCEvent(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))

	base, _ := s.LatestSeq(ctx)
	pinnedAt := r.UpdatedAt.Add(time.Minute)
	if ok, err := s.SetSessionPinned(ctx, r.ID, true, &pinnedAt, pinnedAt); err != nil || !ok {
		t.Fatalf("pin: ok=%v err=%v", ok, err)
	}

	evs, err := s.EventsAfter(ctx, base, 100)
	if err != nil {
		t.Fatal(err)
	}
	var payloads []json.RawMessage
	for _, e := range evs {
		if string(e.Type) == "session_updated" {
			payloads = append(payloads, e.Payload)
		}
	}
	if len(payloads) != 1 {
		t.Fatalf("session_updated events = %d, want 1 after pin", len(payloads))
	}
	var payload map[string]any
	if err := json.Unmarshal(payloads[0], &payload); err != nil {
		t.Fatalf("session_updated payload JSON: %v", err)
	}
	if payload["id"] != string(r.ID) {
		t.Fatalf("payload id = %v, want %q", payload["id"], r.ID)
	}
	if isPinned, ok := payload["isPinned"].(bool); !ok || !isPinned {
		t.Fatalf("payload isPinned = %v, want true", payload["isPinned"])
	}
}

func TestWorkerLimitCountsConcurrentSeedsAndSurvivesRestart(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	s, err := sqlitetest.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	s.SetWorkerLimit(2)
	seedProject(t, s, "demo")
	request := sampleRecord("demo")
	request.ClientRequestID, request.ClientRequestHash = "draft", "v1:brief"
	first, fresh, err := s.CreateClientRequestSession(ctx, request)
	if err != nil || !fresh {
		t.Fatalf("first worker: fresh=%v err=%v", fresh, err)
	}

	const attempts = 16
	start := make(chan struct{})
	results := make(chan error, attempts)
	for i := range attempts {
		go func() {
			seed := sampleRecord([]string{"demo", ""}[i%2])
			seed.ProvisionState = domain.SessionProvisionProvisioning
			<-start
			_, err := s.CreateSession(ctx, seed)
			results <- err
		}()
	}
	close(start)
	admitted := 0
	for range attempts {
		var full *domain.WorkerLimitError
		if err := <-results; err == nil {
			admitted++
		} else if !errors.As(err, &full) || full.Limit != 2 {
			t.Errorf("unexpected refusal: %v", err)
		}
	}
	all, err := s.ListAllSessions(ctx)
	if err != nil || admitted != 1 || len(all) != 2 {
		t.Fatalf("admitted=%d rows=%d err=%v", admitted, len(all), err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := sqlite.OpenPreMigrated(dir)
	if err != nil {
		t.Fatal(err)
	}
	s = reopened
	s.SetWorkerLimit(2)
	var full *domain.WorkerLimitError
	if _, err := s.CreateSession(ctx, sampleRecord("")); !errors.As(err, &full) {
		t.Fatalf("restart lost a worker slot: %v", err)
	}
	if replay, fresh, err := s.CreateClientRequestSession(ctx, request); err != nil || fresh || replay.ID != first.ID {
		t.Fatalf("replay at capacity: id=%s fresh=%v err=%v", replay.ID, fresh, err)
	}
	orch := sampleRecord("demo")
	orch.Kind = domain.KindOrchestrator
	if _, err := s.CreateSession(ctx, orch); err != nil {
		t.Fatalf("orchestrator at capacity: %v", err)
	}
	for _, rec := range all {
		if rec.ID == first.ID {
			continue
		}
		if ok, err := s.SetSessionProvisionState(ctx, rec.ID, domain.SessionProvisionFailed, "setup failed", time.Now()); err != nil || !ok {
			t.Fatalf("record failed start: ok=%v err=%v", ok, err)
		}
	}
	if _, err := s.CreateSession(ctx, sampleRecord("")); err != nil {
		t.Fatalf("failed start held a slot: %v", err)
	}
	if _, err := s.CreateSession(ctx, sampleRecord("demo")); !errors.As(err, &full) {
		t.Fatalf("retry released more than one slot: %v", err)
	}
}

func TestConcurrentSessionCreateAssignsUniqueNums(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")

	const n = 20
	var wg sync.WaitGroup
	ids := make([]string, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			r, err := s.CreateSession(ctx, sampleRecord("mer"))
			if err != nil {
				t.Errorf("create: %v", err)
				return
			}
			ids[i] = string(r.ID)
		}(i)
	}
	wg.Wait()

	seen := map[string]bool{}
	for _, id := range ids {
		if id == "" || seen[id] {
			t.Fatalf("duplicate or empty id: %q in %v", id, ids)
		}
		seen[id] = true
	}
	if all, _ := s.ListAllSessions(ctx); len(all) != n {
		t.Fatalf("created %d sessions, want %d", len(all), n)
	}
}

func TestSessionWorktreesRoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "ws")
	rec, err := s.CreateSession(ctx, sampleRecord("ws"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	rows := []domain.SessionWorktreeRecord{
		{SessionID: rec.ID, RepoName: domain.RootWorkspaceRepoName, Branch: "ao/ws-1", BaseSHA: "root-base", BaseRef: "refs/remotes/origin/trunk", CreationSHA: "root-created", WorktreePath: "/managed/ws/ws-1", State: "active"},
		{SessionID: rec.ID, RepoName: "api", Branch: "ao/ws-1", BaseSHA: "api-base", BaseRef: "refs/remotes/origin/dev", CreationSHA: "api-created", WorktreePath: "/managed/ws/ws-1/api", PreservedRef: "refs/ao/preserved/ws-1", State: "removed"},
	}
	for _, row := range rows {
		if err := s.UpsertSessionWorktree(ctx, row); err != nil {
			t.Fatalf("upsert worktree %s: %v", row.RepoName, err)
		}
	}
	got, err := s.ListSessionWorktrees(ctx, rec.ID)
	if err != nil {
		t.Fatalf("list worktrees: %v", err)
	}
	if !reflect.DeepEqual(got, rows) {
		t.Fatalf("worktrees = %#v, want %#v", got, rows)
	}
	one, ok, err := s.GetSessionWorktree(ctx, rec.ID, "api")
	if err != nil || !ok || one.PreservedRef != "refs/ao/preserved/ws-1" {
		t.Fatalf("get api = %#v ok=%v err=%v", one, ok, err)
	}
	rows[1].State = "active"
	rows[1].PreservedRef = ""
	if err := s.UpsertSessionWorktree(ctx, rows[1]); err != nil {
		t.Fatalf("update api worktree: %v", err)
	}
	one, ok, err = s.GetSessionWorktree(ctx, rec.ID, "api")
	if err != nil || !ok || one.State != "active" || one.PreservedRef != "" {
		t.Fatalf("updated api = %#v ok=%v err=%v", one, ok, err)
	}
	if err := s.DeleteSessionWorktrees(ctx, rec.ID); err != nil {
		t.Fatalf("delete worktrees: %v", err)
	}
	got, err = s.ListSessionWorktrees(ctx, rec.ID)
	if err != nil || len(got) != 0 {
		t.Fatalf("after delete = %#v err=%v", got, err)
	}
}

// TestUpsertSessionWorktreeEmptyStateDefaultsToActive exercises the guard in
// UpsertSessionWorktree: when State is left at its zero value "", the store
// must default it to "active" so the SQLite CHECK constraint is satisfied.
// Without the guard, the generated upsert would insert "" and the CHECK would
// reject it. This test catches any regression that removes that guard.
func TestUpsertSessionWorktreeEmptyStateDefaultsToActive(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "sw")
	rec, err := s.CreateSession(ctx, sampleRecord("sw"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}

	// State is intentionally left at zero value "" to exercise the guard.
	row := domain.SessionWorktreeRecord{
		SessionID:    rec.ID,
		RepoName:     domain.RootWorkspaceRepoName,
		Branch:       "ao/sw-1",
		BaseSHA:      "abc123",
		WorktreePath: "/managed/sw/sw-1",
	}
	if err := s.UpsertSessionWorktree(ctx, row); err != nil {
		t.Fatalf("upsert with empty State: %v", err)
	}

	got, ok, err := s.GetSessionWorktree(ctx, rec.ID, domain.RootWorkspaceRepoName)
	if err != nil {
		t.Fatalf("get worktree: %v", err)
	}
	if !ok {
		t.Fatal("worktree row not found after upsert")
	}
	if got.State != "active" {
		t.Fatalf("State = %q, want %q", got.State, "active")
	}
}

func TestRememberProjectPermissionsPinsExistingSessions(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "permissions")
	cfg := domain.ProjectConfig{Worker: domain.RoleOverride{AgentConfig: domain.AgentConfig{Permissions: domain.PermissionModeAcceptEdits}}}
	if err := s.UpsertProject(ctx, domain.ProjectRecord{ID: "permissions", Path: "/tmp/permissions", Config: cfg}); err != nil {
		t.Fatal(err)
	}
	var rows []domain.SessionRecord
	for _, tc := range []struct {
		kind  domain.SessionKind
		saved domain.PermissionMode
		want  domain.PermissionMode
	}{{domain.KindWorker, "", domain.PermissionModeAcceptEdits}, {domain.KindOrchestrator, "", domain.PermissionModeDefault}, {domain.KindWorker, domain.PermissionModeAuto, domain.PermissionModeAuto}} {
		rec := sampleRecord("permissions")
		rec.Kind = tc.kind
		rec.Metadata.Permissions = tc.saved
		row, err := s.CreateSession(ctx, rec)
		if err != nil {
			t.Fatal(err)
		}
		row.Mode = domain.NormalizeSessionMode(row.Mode)
		row.ProvisionState = domain.SessionProvisionReady
		row.Metadata.ConversationCheckpointState = domain.ConversationCheckpointEmpty
		row.OutputType = domain.SessionOutputNone
		row.Metadata.Permissions = tc.want
		if tc.saved == "" {
			row.Revision++ // Pinning permissions writes even without changing updated_at.
		}
		rows = append(rows, row)
	}
	if _, ok, err := s.SetProjectPermissions(ctx, "permissions", domain.PermissionModeBypassPermissions); err != nil || !ok {
		t.Fatalf("remember: %v %v", ok, err)
	}
	for _, want := range rows {
		got, ok, err := s.GetSession(ctx, want.ID)
		if err != nil || !ok {
			t.Fatalf("load: %v %v", ok, err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("session mutated beyond permission pin: got %#v want %#v", got, want)
		}
	}
	if _, ok, err := s.SetProjectPermissions(ctx, "permissions", domain.PermissionModeDefault); err != nil || !ok {
		t.Fatalf("second remember: %v %v", ok, err)
	}
	for _, want := range rows {
		got, _, err := s.GetSession(ctx, want.ID)
		if err != nil {
			t.Fatal(err)
		}
		if got.Metadata.Permissions != want.Metadata.Permissions {
			t.Fatalf("repinned existing session: %q", got.Metadata.Permissions)
		}
	}
}

func TestSessionRequestedOutputRoundTripsAndSurvivesUpdate(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "outputs")
	rec := sampleRecord("outputs")
	rec.RequestedOutput = domain.RequestedOutputArtifact
	created, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	got, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("load: %v %v", ok, err)
	}
	if got.RequestedOutput != domain.RequestedOutputArtifact {
		t.Fatalf("RequestedOutput = %q, want artifact", got.RequestedOutput)
	}
	// A generic update from a record without the field must not clear it.
	got.RequestedOutput = ""
	got.DisplayName = "renamed"
	if err := s.UpdateSession(ctx, got); err != nil {
		t.Fatal(err)
	}
	reloaded, _, err := s.GetSession(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.RequestedOutput != domain.RequestedOutputArtifact {
		t.Fatalf("RequestedOutput after update = %q, want artifact", reloaded.RequestedOutput)
	}
	plain, err := s.CreateSession(ctx, sampleRecord("outputs"))
	if err != nil {
		t.Fatal(err)
	}
	if plain.RequestedOutput != "" {
		t.Fatalf("default RequestedOutput = %q, want empty", plain.RequestedOutput)
	}
}

func TestClaimChatControllerGenerationPreservesRecency(t *testing.T) {
	st := newTestStore(t)
	seedProject(t, st, "restart")
	rec := sampleRecord("restart")
	rec.Mode = domain.SessionModeChat
	rec.Metadata.ControllerGeneration = "before"
	before, err := st.CreateSession(context.Background(), rec)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.ClaimChatControllerGeneration(context.Background(), before.ID, "after"); err != nil {
		t.Fatal(err)
	}
	after, _, err := st.GetSession(context.Background(), before.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after.Metadata.ControllerGeneration != "after" || !after.UpdatedAt.Equal(before.UpdatedAt) || after.Activity != before.Activity {
		t.Fatalf("claim changed user-visible facts: before=%+v after=%+v", before, after)
	}
}

// The chat surface refetches a session on session_updated, so publishing a
// start's checklist must persist it and fire that event exactly when it changes.
func TestSessionProvisionStepsRoundTripAndCDC(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	if len(r.ProvisionSteps) != 0 {
		t.Fatalf("new session steps = %+v, want none", r.ProvisionSteps)
	}

	base, _ := s.LatestSeq(ctx)
	at := r.UpdatedAt.Add(time.Second)
	steps := []domain.SessionProvisionStep{
		{ID: domain.SessionProvisionStepWorktree, Status: domain.SessionProvisionStepDone, StartedAt: &at, EndedAt: &at},
		{ID: domain.SessionProvisionStepAgent, Status: domain.SessionProvisionStepRunning, StartedAt: &at},
	}
	if err := s.SetSessionProvisionSteps(ctx, r.ID, steps, at); err != nil {
		t.Fatal(err)
	}
	got, found, err := s.GetSession(ctx, r.ID)
	if err != nil || !found {
		t.Fatalf("get session: found=%v err=%v", found, err)
	}
	if len(got.ProvisionSteps) != 2 ||
		got.ProvisionSteps[0].ID != domain.SessionProvisionStepWorktree || got.ProvisionSteps[0].Status != domain.SessionProvisionStepDone ||
		got.ProvisionSteps[0].EndedAt == nil || !got.ProvisionSteps[0].EndedAt.Equal(at) ||
		got.ProvisionSteps[1].ID != domain.SessionProvisionStepAgent || got.ProvisionSteps[1].Status != domain.SessionProvisionStepRunning ||
		got.ProvisionSteps[1].EndedAt != nil {
		t.Fatalf("steps did not round-trip: %+v", got.ProvisionSteps)
	}
	evs, err := s.EventsAfter(ctx, base, 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(evs) != 1 || string(evs[0].Type) != "session_updated" {
		t.Fatalf("checklist events = %+v, want one session_updated", evs)
	}

	base, _ = s.LatestSeq(ctx)
	if err := s.SetSessionProvisionSteps(ctx, r.ID, steps, at.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if evs, err := s.EventsAfter(ctx, base, 100); err != nil || len(evs) != 0 {
		t.Fatalf("unchanged checklist events = %+v err=%v, want none", evs, err)
	}
}

func TestSessionArtifacts(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	seedProject(t, st, "p1")
	sess, err := st.CreateSession(ctx, sampleRecord("p1"))
	if err != nil {
		t.Fatal(err)
	}
	read := func() []string {
		t.Helper()
		rows, err := st.ListSessionArtifactsForSessions(ctx, []domain.SessionID{sess.ID})
		if err != nil {
			t.Fatal(err)
		}
		return registeredPaths(rows[sess.ID])
	}
	if got := read(); len(got) != 0 {
		t.Fatalf("new session paths = %v, want none", got)
	}
	first := time.Date(2026, 11, 6, 10, 0, 0, 0, time.UTC)
	got, found, err := st.AddSessionArtifacts(ctx, sess.ID, artifactRegistrations("z.html", "b.md", "z.html"), first)
	if err != nil || !found || !slices.Equal(got, []string{"b.md", "z.html"}) {
		t.Fatalf("add = %v, %v, %v", got, found, err)
	}
	// Adding a path again keeps its row, and so its place: oldest first.
	got, _, err = st.AddSessionArtifacts(ctx, sess.ID, artifactRegistrations("a.md", "b.md"), first.Add(time.Minute))
	if err != nil || !slices.Equal(got, []string{"b.md", "z.html", "a.md"}) {
		t.Fatalf("add again = %v, %v", got, err)
	}
	if err := st.RemoveSessionArtifact(ctx, sess.ID, "z.html"); err != nil {
		t.Fatal(err)
	}
	if got := read(); !slices.Equal(got, []string{"a.md", "b.md"}) {
		t.Fatalf("after remove = %v", got)
	}
	if err := st.ClearSessionArtifacts(ctx, sess.ID); err != nil {
		t.Fatal(err)
	}
	if got := read(); len(got) != 0 {
		t.Fatalf("after clear = %v", got)
	}
	if _, found, err := st.AddSessionArtifacts(ctx, "missing", artifactRegistrations("a.md"), first); err != nil || found {
		t.Fatalf("add for an unknown session: found=%v err=%v", found, err)
	}
}

func TestSessionArtifactsAreReadPerSessionAndGoWithTheSession(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	seedProject(t, st, "p1")
	one := terminalSession(t, st, "p1", 0)
	two, err := st.CreateSession(ctx, sampleRecord("p1"))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.AddSessionArtifacts(ctx, one.ID, artifactRegistrations("a.md"), time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.AddSessionArtifacts(ctx, two.ID, artifactRegistrations("b.md"), time.Now()); err != nil {
		t.Fatal(err)
	}
	got, err := st.ListSessionArtifactsForSessions(ctx, []domain.SessionID{one.ID, two.ID, "missing"})
	if err != nil || len(got) != 2 || !slices.Equal(registeredPaths(got[one.ID]), []string{"a.md"}) || !slices.Equal(registeredPaths(got[two.ID]), []string{"b.md"}) {
		t.Fatalf("rows = %v, %v", got, err)
	}
	if deleted, err := st.DeleteTerminatedSession(ctx, one.ID); err != nil || !deleted {
		t.Fatalf("delete session = %v, %v", deleted, err)
	}
	got, err = st.ListSessionArtifactsForSessions(ctx, []domain.SessionID{one.ID})
	if err != nil || len(got) != 0 {
		t.Fatalf("rows after deleting the session = %v, %v", got, err)
	}
}

func registeredPaths(rows []domain.SessionArtifactRecord) []string {
	var paths []string
	for _, row := range rows {
		if row.RegisteredAt != nil {
			paths = append(paths, row.Path)
		}
	}
	return paths
}

// Registration is one row per path, so nothing bounds how many files a session
// can register in total.
func TestSessionArtifactsHaveNoSessionLimit(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	seedProject(t, st, "p1")
	sess, err := st.CreateSession(ctx, sampleRecord("p1"))
	if err != nil {
		t.Fatal(err)
	}
	paths := make([]string, 3*domain.MaxArtifactRegistrationPaths)
	for i := range paths {
		paths[i] = fmt.Sprintf("f%d.md", i)
	}
	got, _, err := st.AddSessionArtifacts(ctx, sess.ID, artifactRegistrations(paths...), time.Now())
	if err != nil || len(got) != len(paths) {
		t.Fatalf("registered %d of %d, %v", len(got), len(paths), err)
	}
}

func TestRegisteringAnArtifactRegistersTheSessionsSavedFiles(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	seedProject(t, st, "p1")
	now := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	var ids []domain.SessionID
	for range 2 {
		sess, err := st.CreateSession(ctx, sampleRecord("p1"))
		if err != nil {
			t.Fatal(err)
		}
		if err := st.ApplySessionArtifactChanges(ctx, sess.ID, domain.SessionArtifactChanges{Insert: []domain.SessionArtifactRecord{
			{ID: string(sess.ID) + "-notes", Path: "notes.md", CreatedAt: now},
		}}); err != nil {
			t.Fatal(err)
		}
		if err := st.MarkSessionArtifactSaved(ctx, sess.ID, domain.SessionArtifactRegistration{Path: "shot.png"}, now); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, sess.ID)
	}
	got, _, err := st.AddSessionArtifacts(ctx, ids[0], artifactRegistrations("report.md"), now)
	if err != nil || !slices.Equal(got, []string{"report.md", "shot.png"}) {
		t.Fatalf("registered = %v, %v", got, err)
	}
	other, err := st.ListSessionArtifacts(ctx, ids[1])
	if err != nil || len(other) != 2 {
		t.Fatalf("other session = %+v, %v", other, err)
	}
	for _, row := range other {
		if row.RegisteredAt != nil || (row.SavedAt != nil) != (row.Path == "shot.png") {
			t.Fatalf("other session = %+v", other)
		}
	}
}

// A rename moves an artifact's row and its versions to the new path, keeping
// its ID; artifacts that take each other's paths do not collide on one.
func TestApplySessionArtifactChangesMovesRowsAndVersions(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	seedProject(t, st, "p1")
	sess, err := st.CreateSession(ctx, sampleRecord("p1"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 11, 9, 10, 0, 0, 0, time.UTC)
	file := func(n uint64) domain.FileIdentity { return domain.FileIdentity{Dev: 1, Ino: n, Birth: int64(n)} }
	if err := st.ApplySessionArtifactChanges(ctx, sess.ID, domain.SessionArtifactChanges{Insert: []domain.SessionArtifactRecord{
		{ID: "id-a", Path: "a.html", File: file(1), CreatedAt: now},
		{ID: "id-b", Path: "b.html", File: file(2), CreatedAt: now},
		{ID: "id-gone", Path: "gone.html", CreatedAt: now},
	}}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.AddSessionArtifacts(ctx, sess.ID, artifactRegistrations("a.html"), now); err != nil {
		t.Fatal(err)
	}
	version := func(path, sha string) {
		t.Helper()
		if _, _, err := st.AppendSessionArtifactVersion(ctx, domain.SessionArtifactVersion{
			SessionID: sess.ID, Path: path, SHA256: sha, ContentType: "text/html", ModTime: now, CreatedAt: now,
		}, 50); err != nil {
			t.Fatal(err)
		}
	}
	version("a.html", "sha-a1")
	version("a.html", "sha-a2")
	version("b.html", "sha-b1")
	version("gone.html", "sha-gone")

	// a and b swap paths, and c.html, once a file that is gone, takes nothing.
	if err := st.ApplySessionArtifactChanges(ctx, sess.ID, domain.SessionArtifactChanges{Move: []domain.SessionArtifactMove{
		{ID: "id-a", From: "a.html", To: "b.html", File: file(1), PreviousPaths: []string{"a.html"}},
		{ID: "id-b", From: "b.html", To: "a.html", File: file(2), PreviousPaths: []string{"b.html"}},
	}}); err != nil {
		t.Fatalf("swap: %v", err)
	}
	rows, err := st.ListSessionArtifacts(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string]domain.SessionArtifactRecord{}
	for _, row := range rows {
		byID[row.ID] = row
	}
	if a := byID["id-a"]; a.Path != "b.html" || a.RegisteredAt == nil || !slices.Equal(a.PreviousPaths, []string{"a.html"}) {
		t.Fatalf("a after the swap = %+v", a)
	}
	if b := byID["id-b"]; b.Path != "a.html" || b.RegisteredAt != nil {
		t.Fatalf("b after the swap = %+v", b)
	}
	shas := func(path string) []string {
		t.Helper()
		vs, err := st.ListSessionArtifactVersions(ctx, sess.ID, path)
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, v := range vs {
			out = append(out, v.SHA256)
		}
		return out
	}
	if got := shas("b.html"); !slices.Equal(got, []string{"sha-a2", "sha-a1"}) {
		t.Fatalf("versions at b.html = %v, want a's", got)
	}
	if got := shas("a.html"); !slices.Equal(got, []string{"sha-b1"}) {
		t.Fatalf("versions at a.html = %v, want b's", got)
	}

	// A drop planned before a version was saved at its path applies nothing.
	err = st.ApplySessionArtifactChanges(ctx, sess.ID, domain.SessionArtifactChanges{
		Drop: []domain.SessionArtifactFileUpdate{{ID: "id-gone", Path: "gone.html"}},
		Move: []domain.SessionArtifactMove{{ID: "id-a", From: "b.html", To: "gone.html", File: file(1), PreviousPaths: []string{"a.html", "b.html"}}},
	})
	if !errors.Is(err, domain.ErrSessionArtifactsChanged) {
		t.Fatalf("stale drop err = %v", err)
	}
	if got, unmoved := shas("gone.html"), shas("b.html"); !slices.Equal(got, []string{"sha-gone"}) || !slices.Equal(unmoved, []string{"sha-a2", "sha-a1"}) {
		t.Fatalf("versions after a refused drop: gone.html = %v, b.html = %v", got, unmoved)
	}

	// Changes planned from rows that have changed since apply nothing.
	err = st.ApplySessionArtifactChanges(ctx, sess.ID, domain.SessionArtifactChanges{
		Insert: []domain.SessionArtifactRecord{{ID: "id-new", Path: "new.html", CreatedAt: now}},
		Move:   []domain.SessionArtifactMove{{ID: "id-a", From: "a.html", To: "c.html"}},
	})
	if !errors.Is(err, domain.ErrSessionArtifactsChanged) {
		t.Fatalf("stale move err = %v", err)
	}
	if rows, _ := st.ListSessionArtifacts(ctx, sess.ID); len(rows) != 3 {
		t.Fatalf("rows after a stale move = %+v", rows)
	}

	// Nor does a move onto a path a save has given an artifact since.
	version("saved.html", "sha-saved")
	err = st.ApplySessionArtifactChanges(ctx, sess.ID, domain.SessionArtifactChanges{
		Move: []domain.SessionArtifactMove{{ID: "id-a", From: "b.html", To: "saved.html", File: file(1)}},
	})
	if !errors.Is(err, domain.ErrSessionArtifactsChanged) {
		t.Fatalf("move onto a saved path err = %v", err)
	}
	if got, moved := shas("saved.html"), shas("b.html"); !slices.Equal(got, []string{"sha-saved"}) || !slices.Equal(moved, []string{"sha-a2", "sha-a1"}) {
		t.Fatalf("versions after a refused move: saved.html = %v, b.html = %v", got, moved)
	}
}

// A move onto a gone registered artifact's path takes its registration, and a
// gone file is forgotten only when it was never registered nor versioned.
func TestApplySessionArtifactChangesMovesOntoADroppedPathAndForgets(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	seedProject(t, st, "p1")
	sess, err := st.CreateSession(ctx, sampleRecord("p1"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 11, 9, 10, 0, 0, 0, time.UTC)
	if err := st.ApplySessionArtifactChanges(ctx, sess.ID, domain.SessionArtifactChanges{Insert: []domain.SessionArtifactRecord{
		{ID: "id-draft", Path: "draft.html", CreatedAt: now},
		{ID: "id-report", Path: "report.html", CreatedAt: now},
		{ID: "id-tmp", Path: "page.tmp", CreatedAt: now},
		{ID: "id-kept", Path: "kept.md", CreatedAt: now},
	}}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.AppendSessionArtifactVersion(ctx, domain.SessionArtifactVersion{
		SessionID: sess.ID, Path: "kept.md", SHA256: "sha-kept", ContentType: "text/markdown", ModTime: now, CreatedAt: now,
	}, 50); err != nil {
		t.Fatal(err)
	}
	if err := st.ApplySessionArtifactChanges(ctx, sess.ID, domain.SessionArtifactChanges{
		Drop:   []domain.SessionArtifactFileUpdate{{ID: "id-report", Path: "report.html"}},
		Move:   []domain.SessionArtifactMove{{ID: "id-draft", From: "draft.html", To: "report.html", PreviousPaths: []string{"draft.html"}}},
		Forget: []domain.SessionArtifactFileUpdate{{ID: "id-tmp", Path: "page.tmp"}, {ID: "id-kept", Path: "kept.md"}},
	}); err != nil {
		t.Fatal(err)
	}
	rows, err := st.ListSessionArtifacts(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	byPath := map[string]domain.SessionArtifactRecord{}
	for _, row := range rows {
		byPath[row.Path] = row
	}
	if report := byPath["report.html"]; report.ID != "id-draft" || report.RegisteredAt != nil || report.HasVersions {
		t.Fatalf("report.html = %+v, want draft's artifact, unregistered and with no history", report)
	}
	if _, ok := byPath["page.tmp"]; ok {
		t.Fatal("an unregistered file with no history was kept")
	}
	// A scan reads which rows have history, so it can keep them at their path.
	if kept, ok := byPath["kept.md"]; !ok || kept.ID != "id-kept" || !kept.HasVersions {
		t.Fatalf("a file with history was forgotten or not marked: %+v", rows)
	}
}

func TestUpdateSessionDoesNotOverwriteArtifactOutputColumns(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	created, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	stale, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("get session: %v, %v", ok, err)
	}
	if applied, err := s.UpdateSessionArtifactOutput(ctx, created.ID, "/data/artifacts/x", domain.SessionOutputArtifact); err != nil || !applied {
		t.Fatalf("narrow write: %v, %v", applied, err)
	}
	stale.Metadata.Model = "stale full-row write"
	if err := s.UpdateSession(ctx, stale); err != nil {
		t.Fatal(err)
	}
	got, ok, err := s.GetSession(ctx, created.ID)
	if err != nil || !ok {
		t.Fatalf("get session: %v, %v", ok, err)
	}
	if got.Metadata.Model != stale.Metadata.Model {
		t.Fatalf("model = %q, want the full-row write applied", got.Metadata.Model)
	}
	if got.OutputType != domain.SessionOutputArtifact || got.Metadata.ArtifactDir != "/data/artifacts/x" {
		t.Fatalf("stale UpdateSession clobbered output columns: type=%q dir=%q", got.OutputType, got.Metadata.ArtifactDir)
	}
}

func artifactRegistrations(paths ...string) []domain.SessionArtifactRegistration {
	out := make([]domain.SessionArtifactRegistration, 0, len(paths))
	for _, path := range paths {
		out = append(out, domain.SessionArtifactRegistration{Path: path})
	}
	return out
}

func TestFillProjectRoleAgentsFillsOnlyEmptyRoles(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	worker := domain.RoleOverride{
		Harness:     domain.HarnessCodex,
		AgentConfig: domain.AgentConfig{Model: "gpt-5.2", Effort: "xhigh"},
	}
	orchestrator := domain.RoleOverride{
		Harness:     domain.HarnessClaudeCode,
		AgentConfig: domain.AgentConfig{Permissions: domain.PermissionModeAcceptEdits},
	}
	if err := s.UpsertProject(ctx, domain.ProjectRecord{
		ID: "half", DisplayName: "Half", Path: "/tmp/half", RegisteredAt: now,
		Config: domain.ProjectConfig{
			DefaultBranch: "develop",
			Worker:        worker,
			Orchestrator: domain.RoleOverride{AgentConfig: domain.AgentConfig{
				Model: "gpt-5.2", Mode: "high", Effort: "xhigh", Permissions: domain.PermissionModeAcceptEdits,
			}},
		},
	}); err != nil {
		t.Fatalf("seed half: %v", err)
	}

	row, changed, err := s.FillProjectRoleAgents(ctx, "half", domain.HarnessClaudeCode)
	if err != nil || !changed {
		t.Fatalf("fill half: changed=%v err=%v", changed, err)
	}
	if row.Config.Worker != worker || row.Config.Orchestrator != orchestrator {
		t.Fatalf("returned roles = worker %+v orchestrator %+v", row.Config.Worker, row.Config.Orchestrator)
	}
	got, _, err := s.GetProject(ctx, "half")
	if err != nil {
		t.Fatalf("get half: %v", err)
	}
	// The chosen worker, approval setting, and unrelated project details survive.
	if got.Config.Worker != worker || got.Config.Orchestrator != orchestrator ||
		got.Config.DefaultBranch != "develop" || got.DisplayName != "Half" {
		t.Fatalf("stored project = %+v", got)
	}

	// Both roles named: nothing to change.
	if _, changed, err := s.FillProjectRoleAgents(ctx, "half", domain.HarnessCursor); err != nil || changed {
		t.Fatalf("second fill: changed=%v err=%v", changed, err)
	}
}

func TestFillProjectRoleAgentsSkipsArchivedAndMissingProjects(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	seedProject(t, s, "gone")
	if ok, err := s.ArchiveProject(ctx, "gone", now); err != nil || !ok {
		t.Fatalf("archive: ok=%v err=%v", ok, err)
	}
	if _, changed, err := s.FillProjectRoleAgents(ctx, "gone", domain.HarnessClaudeCode); err != nil || changed {
		t.Fatalf("archived fill: changed=%v err=%v", changed, err)
	}
	if row, changed, err := s.FillProjectRoleAgents(ctx, "nope", domain.HarnessClaudeCode); err != nil || changed || row.ID != "" {
		t.Fatalf("missing fill: row=%+v changed=%v err=%v", row, changed, err)
	}
}

func TestReviewThreadSideRoundTrips(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	r, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	pr := domain.PullRequest{URL: "https://github.com/o/r/pull/1", SessionID: r.ID, Number: 1, UpdatedAt: now}
	write := func(side string) string {
		t.Helper()
		if err := s.WriteSCMObservation(ctx, pr, nil, nil,
			[]domain.PullRequestReviewThread{{ThreadID: "thread-1", Path: "a.go", Line: 3, Side: side, UpdatedAt: now}}, nil, ports.ReviewWriteReplace); err != nil {
			t.Fatal(err)
		}
		threads, err := s.ListPRReviewThreads(ctx, pr.URL)
		if err != nil || len(threads) != 1 {
			t.Fatalf("threads = %+v, %v", threads, err)
		}
		return threads[0].Side
	}
	if got := write("LEFT"); got != "LEFT" {
		t.Errorf("side = %q, want LEFT", got)
	}
	if got := write(""); got != "" {
		t.Errorf("side after the next write = %q, want none", got)
	}
}

func TestAppSettingsErrorsCarryOriginStack(t *testing.T) {
	s := newTestStore(t)
	err := s.SetDefaultSessionMode(context.Background(), "bogus", time.Now())
	errorstest.RequireOriginStack(t, err, "storage/sqlite/store")
}

func TestSessionOwnerSkipsTaskPreparationRows(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "own")
	r, _ := s.CreateSession(ctx, sampleRecord("own"))
	if ok, err := s.SetSessionOwner(ctx, r.ID, "key-1", "Grok Bot", r.UpdatedAt); err != nil || !ok {
		t.Fatalf("owner on a session: ok=%v err=%v", ok, err)
	}
	if got, _, _ := s.GetSession(ctx, r.ID); got.OwnerID != "key-1" || got.OwnerName != "Grok Bot" {
		t.Fatalf("owner = %q %q", got.OwnerID, got.OwnerName)
	}
	preparation := sampleRecord("own")
	preparation.IsTaskPreparation = true
	p, err := s.CreateSession(ctx, preparation)
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := s.SetSessionOwner(ctx, p.ID, "key-1", "Grok Bot", p.UpdatedAt); err != nil || ok {
		t.Fatalf("owner on a task preparation: ok=%v err=%v", ok, err)
	}
}

func TestWorkspaceReimportKeepsAddedRepos(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	project := domain.ProjectRecord{ID: "web", Path: "/tmp/web", Kind: domain.ProjectKindWorkspace, RegisteredAt: now}
	scanned := []domain.WorkspaceRepoRecord{
		{Name: "api", RelativePath: "api", RegisteredAt: now},
		{Name: "ui", RelativePath: "ui", RegisteredAt: now},
	}
	if err := s.UpsertWorkspaceProject(ctx, project, scanned); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}
	added := domain.WorkspaceRepoRecord{
		Name: "landing", RelativePath: "landing", SourcePath: "/src/landing", RegisteredAt: now,
		Origin: domain.WorkspaceRepoOriginAdded,
		Setup:  domain.WorkspaceRepoSetup{Env: map[string]string{"PORT": "3000"}, PostCreate: []string{"npm ci"}},
	}
	project.RootManaged = true
	if err := s.UpsertWorkspaceProject(ctx, project, append(scanned, added)); err != nil {
		t.Fatalf("add repo: %v", err)
	}

	project.RootManaged = false
	rescan := []domain.WorkspaceRepoRecord{
		{Name: "api", RelativePath: "api", RegisteredAt: now},
		{Name: "landing", RelativePath: "landing", RegisteredAt: now},
	}
	if err := s.ImportWorkspaceProject(ctx, project, rescan); err != nil {
		t.Fatalf("re-import: %v", err)
	}

	repos, err := s.ListWorkspaceRepos(ctx, "web")
	if err != nil {
		t.Fatalf("list repos: %v", err)
	}
	if len(repos) != 2 || repos[0].Name != "api" || repos[1].Name != "landing" {
		t.Fatalf("repos = %+v, want api (scan) and landing (added)", repos)
	}
	if repos[0].Origin != domain.WorkspaceRepoOriginScan || repos[0].SourcePath != "" {
		t.Fatalf("api = %+v, want an unchanged scanned row", repos[0])
	}
	got := repos[1]
	if got.Origin != domain.WorkspaceRepoOriginAdded || got.SourcePath != "/src/landing" ||
		got.Setup.Env["PORT"] != "3000" || len(got.Setup.PostCreate) != 1 {
		t.Fatalf("landing = %+v, want the added row untouched by the rescan", got)
	}
	stored, ok, err := s.GetProject(ctx, "web")
	if err != nil || !ok {
		t.Fatalf("get project: ok=%v err=%v", ok, err)
	}
	if !stored.RootManaged {
		t.Fatal("re-import at the same path cleared root_managed")
	}
}

func TestNewSessionsRecordWorkspaceLayout(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	seedProject(t, s, "single")
	if err := s.UpsertWorkspaceProject(ctx, domain.ProjectRecord{
		ID: "multi", Path: "/tmp/multi", Kind: domain.ProjectKindWorkspace, RegisteredAt: now,
	}, nil); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}
	for project, want := range map[string]domain.SessionWorkspaceLayout{
		"single": domain.SessionWorkspaceLayoutSingle,
		"multi":  domain.SessionWorkspaceLayoutNested,
		"":       domain.SessionWorkspaceLayoutScratch,
	} {
		rec, err := s.CreateSession(ctx, sampleRecord(project))
		if err != nil {
			t.Fatalf("create session in %q: %v", project, err)
		}
		got, ok, err := s.GetSession(ctx, rec.ID)
		if err != nil || !ok {
			t.Fatalf("get session %s: ok=%v err=%v", rec.ID, ok, err)
		}
		if got.WorkspaceLayout != want {
			t.Fatalf("session in %q layout = %q, want %q", project, got.WorkspaceLayout, want)
		}
	}
}

// A settings or config save made from an older read keeps the bot, and a
// config replace never moves the project off the root it is on.
func TestProjectConfigWritesKeepBotAndRoot(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	if err := s.UpsertWorkspaceProject(ctx, domain.ProjectRecord{ID: "ao", Path: "/data/projects/ao", Kind: domain.ProjectKindWorkspace, RootManaged: true, RegisteredAt: now}, nil); err != nil {
		t.Fatal(err)
	}
	stale, _, _ := s.GetProject(ctx, "ao")
	if ok, err := s.SetProjectIdentity(ctx, "ao", domain.OrchestratorIdentityEdit{Name: new("Ops"), Color: new("green")}); err != nil || !ok {
		t.Fatalf("set bot: ok=%v err=%v", ok, err)
	}
	staleConfig := stale.Config
	staleConfig.AgentRules = "be brief"
	if _, err := s.UpdateProjectSettings(ctx, "ao", "ao", staleConfig); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ReplaceProjectConfig(ctx, "ao", staleConfig); err != nil {
		t.Fatal(err)
	}
	got, _, err := s.GetProject(ctx, "ao")
	if err != nil {
		t.Fatal(err)
	}
	if got.Config.Identity == nil || got.Config.Identity.Name != "Ops" || got.Config.AgentRules != "be brief" {
		t.Fatalf("config = %+v, want the bot kept and the new rules saved", got.Config)
	}
	if got.Path != "/data/projects/ao" || got.Kind != domain.ProjectKindWorkspace || !got.RootManaged {
		t.Fatalf("project = %+v, want its owned root untouched", got)
	}
	if _, err := s.SetProjectOrchestratorAgent(ctx, "ao", domain.HarnessCodex); err != nil {
		t.Fatal(err)
	}
	got, _, _ = s.GetProject(ctx, "ao")
	if got.Config.Orchestrator.Harness != domain.HarnessCodex || got.Config.AgentRules != "be brief" || got.Config.Identity == nil {
		t.Fatalf("config = %+v, want only the orchestrator agent changed", got.Config)
	}
	if ok, err := s.MarkProjectOrchestratorV2(ctx, "ao"); err != nil || !ok {
		t.Fatalf("mark v2: ok=%v err=%v", ok, err)
	}
	got, _, _ = s.GetProject(ctx, "ao")
	if got.Config.Identity == nil || !got.Config.Identity.V2Marked || got.Config.Identity.Name != "Ops" || got.Config.Identity.Color != "green" || got.Config.Orchestrator.Harness != domain.HarnessCodex {
		t.Fatalf("config = %+v, want only the bot's V2 mark set", got.Config)
	}
	if ok, err := s.UnmarkProjectOrchestratorV2(ctx, "ao"); err != nil || !ok {
		t.Fatalf("unmark v2: ok=%v err=%v", ok, err)
	}
	got, _, _ = s.GetProject(ctx, "ao")
	if got.Config.Identity == nil || got.Config.Identity.V2Marked || got.Config.Identity.Name != "Ops" || got.Config.Identity.Color != "green" {
		t.Fatalf("config = %+v, want only the bot's V2 mark cleared", got.Config)
	}
	stopped := domain.StoppedOrchestratorWork{SessionID: "ao-1", StoppedAt: time.Now().UTC()}
	if err := s.SetProjectStoppedWork(ctx, "ao", stopped); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetProjectIdentity(ctx, "ao", domain.OrchestratorIdentityEdit{Name: new("Ops"), Color: new("red")}); err != nil {
		t.Fatal(err)
	}
	if err := s.ClearProjectStoppedWork(ctx, "ao", "ao-2"); err != nil {
		t.Fatal(err)
	}
	if got, _, _ = s.GetProject(ctx, "ao"); got.Config.Identity.StoppedWork == nil || *got.Config.Identity.StoppedWork != stopped {
		t.Fatalf("a save of the identity lost the stopped work: %+v", got.Config.Identity)
	}
	if err := s.ClearProjectStoppedWork(ctx, "ao", "ao-1"); err != nil {
		t.Fatal(err)
	}
	if got, _, _ = s.GetProject(ctx, "ao"); got.Config.Identity.StoppedWork != nil {
		t.Fatalf("stopped work = %+v, want none", got.Config.Identity.StoppedWork)
	}
}

// A worktree row keeps the source repo it recorded when a later write (a
// shutdown save, say) does not name one.
func TestSessionWorktreeKeepsItsRecordedSource(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	row := domain.SessionWorktreeRecord{SessionID: rec.ID, RepoName: "api", WorktreePath: "/ws/api", RepoPath: "/src/api"}
	if err := s.UpsertSessionWorktree(ctx, row); err != nil {
		t.Fatal(err)
	}
	row.RepoPath, row.PreservedRef = "", "refs/ao/saved"
	if err := s.UpsertSessionWorktree(ctx, row); err != nil {
		t.Fatal(err)
	}
	rows, err := s.ListSessionWorktrees(ctx, rec.ID)
	if err != nil || len(rows) != 1 || rows[0].RepoPath != "/src/api" || rows[0].PreservedRef != "refs/ao/saved" {
		t.Fatalf("rows = %+v, %v; want the recorded source kept", rows, err)
	}
}

// Moving a project onto an owned root takes the root's setup from the config
// stored when the change is written, so an edit made while the root was being
// built is neither lost nor left behind.
func TestOwnProjectRootMovesTheCurrentSetup(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	if err := s.UpsertWorkspaceProject(ctx, domain.ProjectRecord{ID: "ao", Path: "/code/ao", Kind: domain.ProjectKindWorkspace, RegisteredAt: now,
		Config: domain.ProjectConfig{PostCreate: []string{"npm ci"}, DefaultBranch: "main"}}, nil); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.SetProjectInstructions(ctx, "ao", ptrString("be brief"), nil); err != nil {
		t.Fatal(err)
	}
	repos := []domain.WorkspaceRepoRecord{
		{ProjectID: "ao", Name: "ao", RelativePath: "ao", SourcePath: "/code/ao", RegisteredAt: now, Origin: domain.WorkspaceRepoOriginAdded},
	}
	if err := s.OwnProjectRoot(ctx, domain.OwnedRootChange{ProjectID: "ao", Path: "/data/projects/ao", PriorLayout: domain.SessionWorkspaceLayoutNested, SetupRepo: "ao", Repos: repos}); err != nil {
		t.Fatalf("own root: %v", err)
	}
	got, _, err := s.GetProject(ctx, "ao")
	if err != nil {
		t.Fatal(err)
	}
	if got.Config.AgentRules != "be brief" || len(got.Config.PostCreate) != 0 || got.Config.DefaultBranch != "" {
		t.Fatalf("config = %+v, want the rules kept and the root setup moved off", got.Config)
	}
	rows, err := s.ListWorkspaceRepos(ctx, "ao")
	if err != nil || len(rows) != 1 || len(rows[0].Setup.PostCreate) != 1 || rows[0].DefaultBranch != "main" {
		t.Fatalf("repos = %+v, %v; want the root's setup and branch on its repo", rows, err)
	}
}

func ptrString(s string) *string { return &s }

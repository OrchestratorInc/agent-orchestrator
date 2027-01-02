package store_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

func TestCreateReviewConversationClaimsChatMode(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	review := domain.Review{
		ID: "rev-chat", SessionID: rec.ID, ProjectID: rec.ProjectID,
		Harness: domain.ReviewerCodex, CreatedAt: now, UpdatedAt: now,
	}
	if err := s.UpsertReview(ctx, review); err != nil {
		t.Fatalf("upsert review: %v", err)
	}

	conversation, err := s.CreateReviewConversation(ctx, "conv-review", review.ID, rec.ProjectID, rec.ID, now)
	if err != nil {
		t.Fatalf("create reviewer conversation: %v", err)
	}
	if conversation.ReviewID != review.ID || conversation.SessionID != rec.ID {
		t.Fatalf("reviewer conversation = %+v", conversation)
	}

	got, ok, err := s.GetReviewByID(ctx, review.ID)
	if err != nil || !ok {
		t.Fatalf("get review after chat claim: ok=%v err=%v", ok, err)
	}
	if got.InterfaceMode != domain.ReviewerInterfaceChat {
		t.Fatalf("interface mode = %q, want chat", got.InterfaceMode)
	}

	// Engine refreshes omit the mode; they must not demote an established Chat
	// reviewer back to the legacy TUI surface.
	review.UpdatedAt = now.Add(time.Second)
	if err := s.UpsertReview(ctx, review); err != nil {
		t.Fatalf("refresh review: %v", err)
	}
	got, _, err = s.GetReviewByID(ctx, review.ID)
	if err != nil {
		t.Fatalf("get refreshed review: %v", err)
	}
	if got.InterfaceMode != domain.ReviewerInterfaceChat {
		t.Fatalf("refreshed interface mode = %q, want chat", got.InterfaceMode)
	}
	if claimed, err := s.ClaimReviewChatController(ctx, review.ID, "provider-1", "generation-1", now.Add(2*time.Second)); err != nil || !claimed {
		t.Fatalf("claim reviewer controller: claimed=%v err=%v", claimed, err)
	}
}

func TestRestoreReviewLaunchStateRecoversIdentifiersClearedForModeSwitch(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "review-rollback")
	session, err := s.CreateSession(ctx, sampleRecord("review-rollback"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	review := domain.Review{ID: "review-rollback", SessionID: session.ID, ProjectID: session.ProjectID,
		Harness: domain.ReviewerCodex, InterfaceMode: domain.ReviewerInterfaceChat,
		ReviewerHandleID: "review-chat:review-rollback", AgentSessionID: "provider-1",
		ReviewerLaunchID: "launch-1", WorkspaceCheckoutRunID: "run-1", ProviderConversationID: "provider-1", ControllerGeneration: "generation-1",
		ReviewerActivityState: domain.ActivityActive, CreatedAt: now, UpdatedAt: now}
	if err := s.UpsertReview(ctx, review); err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	if ok, err := s.SetReviewInterfaceMode(ctx, review.ID, domain.ReviewerInterfaceTUI, now.Add(time.Second)); err != nil || !ok {
		t.Fatalf("switch to terminal: ok=%v err=%v", ok, err)
	}
	replacement := review
	replacement.InterfaceMode = domain.ReviewerInterfaceTUI
	replacement.WorkspaceCheckoutRunID = "run-2"
	if err := s.UpsertReview(ctx, replacement); err != nil {
		t.Fatalf("upsert replacement: %v", err)
	}
	if ok, err := s.RestoreReviewLaunchState(ctx, review, now.Add(2*time.Second)); err != nil || !ok {
		t.Fatalf("restore previous launch: ok=%v err=%v", ok, err)
	}
	got, ok, err := s.GetReviewByID(ctx, review.ID)
	if err != nil || !ok {
		t.Fatalf("get restored review: ok=%v err=%v", ok, err)
	}
	if got.InterfaceMode != review.InterfaceMode || got.ReviewerHandleID != review.ReviewerHandleID || got.AgentSessionID != review.AgentSessionID || got.ProviderConversationID != review.ProviderConversationID || got.ControllerGeneration != review.ControllerGeneration || got.ReviewerLaunchID != review.ReviewerLaunchID || got.WorkspaceCheckoutRunID != review.WorkspaceCheckoutRunID {
		t.Fatalf("restored launch = %+v, want %+v", got, review)
	}
	handles, err := s.ListLiveReviewerHandles(ctx)
	if err != nil || len(handles) != 1 || handles[0].HandleID != review.ReviewerHandleID || handles[0].LaunchID != review.ReviewerLaunchID {
		t.Fatalf("restored handle and launch = %+v, err=%v", handles, err)
	}
	recoverable, err := s.ListRecoverableChatReviews(ctx)
	if err != nil || len(recoverable) != 1 || recoverable[0].ID != review.ID || recoverable[0].WorkspaceCheckoutRunID != review.WorkspaceCheckoutRunID {
		t.Fatalf("recoverable chats = %+v, err=%v", recoverable, err)
	}
}

func TestCreateAndActivateReviewConversationBranchClaimsReview(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "review-branch")
	session, err := s.CreateSession(ctx, sampleRecord("review-branch"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	review := domain.Review{ID: "review-branch", SessionID: session.ID, ProjectID: session.ProjectID,
		Harness: domain.ReviewerCodex, CreatedAt: now, UpdatedAt: now}
	if err := s.UpsertReview(ctx, review); err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	conversation, err := s.CreateReviewConversation(ctx, "review-branch-conversation", review.ID, session.ProjectID, session.ID, now)
	if err != nil {
		t.Fatalf("create conversation: %v", err)
	}
	branch := domain.ConversationBranch{
		ID: "fresh-review-branch", ConversationID: conversation.ID, SessionID: session.ID,
		ParentBranchID: conversation.ActiveBranchID, ProviderConversationID: "fresh-provider",
		ProviderScopeID: "fresh-review-branch", ProviderIDsScoped: true, CreatedAt: now,
	}
	if err := s.CreateAndActivateReviewConversationBranch(ctx, review.ID, branch, "review-generation", now.Add(time.Second)); err != nil {
		t.Fatalf("activate review branch: %v", err)
	}
	got, ok, err := s.GetReviewByID(ctx, review.ID)
	if err != nil || !ok || got.ProviderConversationID != "fresh-provider" || got.ControllerGeneration != "review-generation" {
		t.Fatalf("review controller = %+v, ok=%v err=%v", got, ok, err)
	}
	active, err := s.ConversationBranch(ctx, conversation.ID, branch.ID)
	if err != nil || active.ProviderConversationID != "fresh-provider" {
		t.Fatalf("active branch = %+v, err=%v", active, err)
	}
}

func TestReviewProviderEventsUseReviewControllerFence(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "review-events")
	session, err := s.CreateSession(ctx, sampleRecord("review-events"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	review := domain.Review{ID: "review-events", SessionID: session.ID, ProjectID: session.ProjectID,
		Harness: domain.ReviewerCodex, CreatedAt: now, UpdatedAt: now}
	if err := s.UpsertReview(ctx, review); err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	conversation, err := s.CreateReviewConversation(ctx, "review-events-conversation", review.ID, session.ProjectID, session.ID, now)
	if err != nil {
		t.Fatalf("create conversation: %v", err)
	}
	if claimed, err := s.ClaimReviewChatController(ctx, review.ID, "provider-1", "review-generation", now); err != nil || !claimed {
		t.Fatalf("claim reviewer controller: claimed=%v err=%v", claimed, err)
	}
	projected := 0
	project := func(context.Context) error { projected++; return nil }
	applied, err := s.ProjectReviewProviderEvent(ctx, conversation.ID, session.ID, review.ID,
		"review-generation", "event-1", "message.delta", `{}`, now, project)
	if err != nil || !applied || projected != 1 {
		t.Fatalf("review event: applied=%v projected=%d err=%v", applied, projected, err)
	}
	applied, err = s.ProjectReviewProviderEvent(ctx, conversation.ID, session.ID, review.ID,
		"stale-generation", "event-2", "message.delta", `{}`, now, project)
	if err != nil || applied || projected != 1 {
		t.Fatalf("stale review event: applied=%v projected=%d err=%v", applied, projected, err)
	}
	events, err := s.ProviderEventsSince(ctx, conversation.ID, 0, 10)
	if err != nil || len(events) != 1 {
		t.Fatalf("review event archive = %+v, err=%v", events, err)
	}
	if events[0].BranchID != conversation.ActiveBranchID {
		t.Fatalf("review event archived on branch %q, want the reviewer conversation's %q",
			events[0].BranchID, conversation.ActiveBranchID)
	}
}

func TestCleanupOwnedReviewControllerWorkSettlesItsTurn(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "review-cleanup")
	session, err := s.CreateSession(ctx, sampleRecord("review-cleanup"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	review := domain.Review{
		ID: "review-cleanup", SessionID: session.ID, ProjectID: session.ProjectID,
		Harness: domain.ReviewerCodex, CreatedAt: now, UpdatedAt: now,
	}
	if err := s.UpsertReview(ctx, review); err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	conversation, err := s.CreateReviewConversation(ctx, "review-cleanup-conversation", review.ID, session.ProjectID, session.ID, now)
	if err != nil {
		t.Fatalf("create conversation: %v", err)
	}
	if claimed, err := s.ClaimReviewChatController(ctx, review.ID, "provider-1", "review-generation", now); err != nil || !claimed {
		t.Fatalf("claim reviewer controller: claimed=%v err=%v", claimed, err)
	}
	if ok, err := s.SetReviewInterfaceMode(ctx, review.ID, domain.ReviewerInterfaceTUI, now.Add(time.Second)); err != nil || !ok {
		t.Fatalf("switch reviewer to terminal: ok=%v err=%v", ok, err)
	}
	switched, ok, err := s.GetReviewByID(ctx, review.ID)
	if err != nil || !ok || switched.ControllerGeneration != "review-generation" {
		t.Fatalf("switch cleared the old controller fence: review=%+v ok=%v err=%v", switched, ok, err)
	}
	created, err := s.AppendReviewUserMessage(ctx, conversation.ID, session.ID, review.ID, "review-generation", domain.ConversationMessage{
		ID: "review-message", Text: "Review the change", Origin: domain.MessageOriginHuman,
	}, "review-turn", now)
	if err != nil || !created {
		t.Fatalf("append review message: created=%v err=%v", created, err)
	}
	if err := s.BindTurnToProvider(ctx, "review-turn", "provider-turn", now); err != nil {
		t.Fatalf("bind turn: %v", err)
	}
	if err := s.UpsertActivity(ctx, conversation.ID, "provider-turn", domain.ConversationActivity{
		ID: "review-approval", Kind: domain.ActivityKindApproval, Status: domain.ActivityStatusPending,
		Summary: "Approve", RequestID: "request-1", ProviderItemID: "item-1",
	}, now); err != nil {
		t.Fatalf("upsert approval: %v", err)
	}

	owned, err := s.CleanupOwnedReviewControllerWork(ctx, review.ID, conversation.ID, "stale-generation", now.Add(time.Minute))
	if err != nil || owned {
		t.Fatalf("stale cleanup: owned=%v err=%v", owned, err)
	}
	owned, err = s.CleanupOwnedReviewControllerWork(ctx, review.ID, conversation.ID, "review-generation", now.Add(2*time.Minute))
	if err != nil || !owned {
		t.Fatalf("owned cleanup: owned=%v err=%v", owned, err)
	}
	snapshot, err := s.LoadConversationSnapshot(ctx, conversation.ID)
	if err != nil {
		t.Fatalf("load conversation: %v", err)
	}
	if len(snapshot.Turns) != 1 || snapshot.Turns[0].State != domain.TurnStateFailed {
		t.Fatalf("reviewer turns = %+v, want one failed turn", snapshot.Turns)
	}
	if len(snapshot.Activities) != 1 || snapshot.Activities[0].Status != domain.ActivityStatusFailed {
		t.Fatalf("reviewer activities = %+v, want one failed approval", snapshot.Activities)
	}
}

func TestInsertReviewRunDuplicatePRSHAMapsToSentinel(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	if err := s.UpsertReview(ctx, domain.Review{
		ID: "rev-1", SessionID: rec.ID, ProjectID: rec.ProjectID,
		Harness: domain.ReviewerClaudeCode, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	run := domain.ReviewRun{
		ID: "run-1", ReviewID: "rev-1", SessionID: rec.ID, Harness: domain.ReviewerClaudeCode,
		PRURL: "https://example/pr/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning, Verdict: domain.VerdictNone, CreatedAt: now,
	}
	if err := s.InsertReviewRun(ctx, run); err != nil {
		t.Fatalf("first insert: %v", err)
	}

	// A second run for the same (session_id, pr_url, target_sha, harness) hits the
	// partial unique index (migration 0041) and must surface as the sentinel so
	// the engine can fall back to the existing run.
	dup := run
	dup.ID = "run-2"
	if err := s.InsertReviewRun(ctx, dup); !errors.Is(err, domain.ErrDuplicateReviewRun) {
		t.Fatalf("duplicate insert err = %v, want ErrDuplicateReviewRun", err)
	}

	otherPR := run
	otherPR.ID = "run-other-pr"
	otherPR.PRURL = "https://example/pr/2"
	if err := s.InsertReviewRun(ctx, otherPR); err != nil {
		t.Fatalf("same sha on different PR should insert: %v", err)
	}

	if ok, err := finishReviewRun(ctx, s, "run-1", domain.ReviewRunFailed, domain.VerdictNone, "claude: not found", "", true); err != nil {
		t.Fatalf("mark failed: %v", err)
	} else if !ok {
		t.Fatal("mark failed: got ok=false")
	}
	if err := s.InsertReviewRun(ctx, dup); err != nil {
		t.Fatalf("retry after failed insert: %v", err)
	}

	// An empty target_sha is excluded from the index, so two are allowed.
	for _, id := range []string{"run-empty-1", "run-empty-2"} {
		r := run
		r.ID, r.TargetSHA = id, ""
		if err := s.InsertReviewRun(ctx, r); err != nil {
			t.Fatalf("empty-sha insert %s: %v", id, err)
		}
	}
}

// Harness is part of the idempotency key, so a different reviewer on the same
// commit is a second opinion rather than a duplicate. Without this the reviewer
// picker is inert on an already-reviewed commit.
func TestInsertReviewRunAllowsADifferentHarnessForTheSameCommit(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	if err := s.UpsertReview(ctx, domain.Review{
		ID: "rev-1", SessionID: rec.ID, ProjectID: rec.ProjectID,
		Harness: domain.ReviewerClaudeCode, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	first := domain.ReviewRun{
		ID: "run-1", ReviewID: "rev-1", SessionID: rec.ID, Harness: domain.ReviewerClaudeCode,
		PRURL: "https://example/pr/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning, Verdict: domain.VerdictNone, CreatedAt: now,
	}
	if err := s.InsertReviewRun(ctx, first); err != nil {
		t.Fatalf("first insert: %v", err)
	}

	other := first
	other.ID = "run-other-harness"
	other.Harness = domain.ReviewerCodex
	if err := s.InsertReviewRun(ctx, other); err != nil {
		t.Fatalf("a different harness on the same commit should insert: %v", err)
	}

	// ...but the same harness twice is still a duplicate.
	same := first
	same.ID = "run-same-harness"
	if err := s.InsertReviewRun(ctx, same); !errors.Is(err, domain.ErrDuplicateReviewRun) {
		t.Fatalf("same harness duplicate err = %v, want ErrDuplicateReviewRun", err)
	}
}

func TestInsertReviewRunAllowsRerunAfterChangesRequested(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	if err := s.UpsertReview(ctx, domain.Review{
		ID: "rev-1", SessionID: rec.ID, ProjectID: rec.ProjectID,
		Harness: domain.ReviewerClaudeCode, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	run := domain.ReviewRun{
		ID: "run-1", ReviewID: "rev-1", SessionID: rec.ID, Harness: domain.ReviewerClaudeCode,
		PRURL: "https://example/pr/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning, Verdict: domain.VerdictNone, CreatedAt: now,
	}
	if err := s.InsertReviewRun(ctx, run); err != nil {
		t.Fatalf("first insert: %v", err)
	}
	if ok, err := finishReviewRun(ctx, s, "run-1", domain.ReviewRunCompleted, domain.VerdictChangesRequested, "please fix", "rev-1", true); err != nil {
		t.Fatalf("mark changes requested: %v", err)
	} else if !ok {
		t.Fatal("mark changes requested: got ok=false")
	}

	rerun := run
	rerun.ID = "run-2"
	rerun.CreatedAt = now.Add(time.Second)
	if err := s.InsertReviewRun(ctx, rerun); err != nil {
		t.Fatalf("rerun after changes_requested insert: %v", err)
	}
}

func TestInsertReviewRunAllowsRerunAfterTerminalEmptyVerdict(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	if err := s.UpsertReview(ctx, domain.Review{
		ID: "rev-1", SessionID: rec.ID, ProjectID: rec.ProjectID,
		Harness: domain.ReviewerClaudeCode, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	run := domain.ReviewRun{
		ID: "run-1", ReviewID: "rev-1", SessionID: rec.ID, Harness: domain.ReviewerClaudeCode,
		PRURL: "https://example/pr/1", TargetSHA: "sha1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictNone, CreatedAt: now,
	}
	if err := s.InsertReviewRun(ctx, run); err != nil {
		t.Fatalf("first insert: %v", err)
	}

	rerun := run
	rerun.ID = "run-2"
	rerun.Status = domain.ReviewRunRunning
	rerun.CreatedAt = now.Add(time.Second)
	if err := s.InsertReviewRun(ctx, rerun); err != nil {
		t.Fatalf("rerun after terminal empty-verdict insert: %v", err)
	}
}

func TestReviewUpsertReusesRowAndRunRoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)

	// First upsert creates the review row.
	if err := s.UpsertReview(ctx, domain.Review{
		ID: "rev-1", SessionID: rec.ID, ProjectID: rec.ProjectID,
		Harness: domain.ReviewerClaudeCode, PRURL: "https://example/pr/1",
		ReviewerHandleID: "review-mer-1",
		CreatedAt:        now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	// A different harness gets its own row for the same worker session.
	if err := s.UpsertReview(ctx, domain.Review{
		ID: "rev-2", SessionID: rec.ID, ProjectID: rec.ProjectID,
		Harness: domain.ReviewerHarness("greptile"), PRURL: "https://example/pr/2",
		ReviewerHandleID: "review-mer-1b",
		ReviewerLaunchID: "launch-2",
		CreatedAt:        now, UpdatedAt: now.Add(time.Second),
	}); err != nil {
		t.Fatalf("upsert review (second harness): %v", err)
	}
	got, ok, err := s.GetReviewBySessionAndHarness(ctx, rec.ID, domain.ReviewerClaudeCode)
	if err != nil || !ok {
		t.Fatalf("get claude review: ok=%v err=%v", ok, err)
	}
	if got.ID != "rev-1" {
		t.Fatalf("claude review id = %q, want rev-1", got.ID)
	}
	got, ok, err = s.GetReviewBySessionAndHarness(ctx, rec.ID, domain.ReviewerHarness("greptile"))
	if err != nil || !ok {
		t.Fatalf("get greptile review: ok=%v err=%v", ok, err)
	}
	if got.ID != "rev-2" {
		t.Fatalf("greptile review id = %q, want rev-2", got.ID)
	}
	if got.Harness != domain.ReviewerHarness("greptile") || got.PRURL != "https://example/pr/2" || got.ReviewerHandleID != "review-mer-1b" {
		t.Fatalf("second harness fields: %+v", got)
	}
	// A same-harness upsert reuses that row and records the native session id.
	if err := s.UpsertReview(ctx, domain.Review{
		ID: "rev-3", SessionID: rec.ID, ProjectID: rec.ProjectID,
		Harness: domain.ReviewerHarness("greptile"), PRURL: "https://example/pr/2",
		ReviewerHandleID: "review-mer-1b",
		AgentSessionID:   "reviewer-native-1",
		CreatedAt:        now, UpdatedAt: now.Add(2 * time.Second),
	}); err != nil {
		t.Fatalf("upsert review (agent session): %v", err)
	}
	got, ok, err = s.GetReviewBySessionAndHarness(ctx, rec.ID, domain.ReviewerHarness("greptile"))
	if err != nil || !ok {
		t.Fatalf("get review after agent session update: ok=%v err=%v", ok, err)
	}
	if got.ID != "rev-2" {
		t.Fatalf("same-harness upsert changed row id = %q, want rev-2", got.ID)
	}
	if got.AgentSessionID != "reviewer-native-1" {
		t.Fatalf("agent session id = %q, want reviewer-native-1", got.AgentSessionID)
	}
	updated, err := s.UpdateReviewActivity(ctx, "rev-1", domain.ActivityIdle, "claude-native-1", "")
	if err != nil || !updated {
		t.Fatalf("update claude activity/native session: updated=%v err=%v", updated, err)
	}
	got, ok, err = s.GetReviewBySessionAndHarness(ctx, rec.ID, domain.ReviewerClaudeCode)
	if err != nil || !ok {
		t.Fatalf("get claude review after native update: ok=%v err=%v", ok, err)
	}
	if got.AgentSessionID != "claude-native-1" {
		t.Fatalf("claude agent session id = %q, want claude-native-1", got.AgentSessionID)
	}
	if got.ReviewerActivityState != domain.ActivityIdle {
		t.Fatalf("claude reviewer activity state = %q, want idle", got.ReviewerActivityState)
	}
	got, ok, err = s.GetReviewBySessionAndHarness(ctx, rec.ID, domain.ReviewerHarness("greptile"))
	if err != nil || !ok {
		t.Fatalf("get greptile review after claude update: ok=%v err=%v", ok, err)
	}
	if got.AgentSessionID != "reviewer-native-1" {
		t.Fatalf("greptile agent session id = %q, want reviewer-native-1", got.AgentSessionID)
	}
	if got.ReviewerLaunchID != "launch-2" {
		t.Fatalf("greptile reviewer launch id = %q, want launch-2", got.ReviewerLaunchID)
	}
	updated, err = s.UpdateReviewActivity(ctx, "rev-2", domain.ActivityIdle, "", "stale-launch")
	if err != nil {
		t.Fatalf("stale launch update: %v", err)
	}
	if updated {
		t.Fatal("stale launch update unexpectedly succeeded")
	}
	got, ok, err = s.GetReviewBySessionAndHarness(ctx, rec.ID, domain.ReviewerHarness("greptile"))
	if err != nil || !ok {
		t.Fatalf("get greptile review after stale launch update: ok=%v err=%v", ok, err)
	}
	if got.ReviewerActivityState != "" {
		t.Fatalf("stale launch update changed activity state = %q, want empty", got.ReviewerActivityState)
	}
	updated, err = s.UpdateReviewActivity(ctx, "rev-2", domain.ActivityBlocked, "legacy-native", "")
	if err != nil {
		t.Fatalf("empty launch update against claimed generation: %v", err)
	}
	if updated {
		t.Fatal("empty launch update unexpectedly succeeded against claimed generation")
	}
	got, ok, err = s.GetReviewBySessionAndHarness(ctx, rec.ID, domain.ReviewerHarness("greptile"))
	if err != nil || !ok {
		t.Fatalf("get greptile review after empty launch update: ok=%v err=%v", ok, err)
	}
	if got.ReviewerActivityState != "" || got.AgentSessionID != "reviewer-native-1" {
		t.Fatalf("empty launch update changed review = %+v", got)
	}
	updated, err = s.UpdateReviewActivity(ctx, "rev-2", domain.ActivityIdle, "", "launch-2")
	if err != nil || !updated {
		t.Fatalf("matching launch update: updated=%v err=%v", updated, err)
	}
	got, ok, err = s.GetReviewBySessionAndHarness(ctx, rec.ID, domain.ReviewerHarness("greptile"))
	if err != nil || !ok {
		t.Fatalf("get greptile review after matching launch update: ok=%v err=%v", ok, err)
	}
	if got.ReviewerActivityState != domain.ActivityIdle {
		t.Fatalf("matching launch update changed activity state = %q, want idle", got.ReviewerActivityState)
	}
	if err := s.ClearReviewerHandle(ctx, rec.ID); err != nil {
		t.Fatalf("clear reviewer handle: %v", err)
	}
	got, ok, err = s.GetReviewBySessionAndHarness(ctx, rec.ID, domain.ReviewerHarness("greptile"))
	if err != nil || !ok {
		t.Fatalf("get review after clear: ok=%v err=%v", ok, err)
	}
	if got.ReviewerHandleID != "" {
		t.Fatalf("reviewer handle after clear = %q, want empty", got.ReviewerHandleID)
	}

	// A run inserts running and updates to complete/changes_requested.
	if err := s.InsertReviewRun(ctx, domain.ReviewRun{
		ID: "run-1", ReviewID: got.ID, SessionID: rec.ID, BatchID: "batch-1", Harness: domain.ReviewerHarness("greptile"),
		PRURL: got.PRURL, TargetSHA: "sha1", Status: domain.ReviewRunRunning, Verdict: domain.VerdictNone,
		CreatedAt: now,
	}); err != nil {
		t.Fatalf("insert run: %v", err)
	}
	if ok, err := finishReviewRun(ctx, s, "run-1", domain.ReviewRunCompleted, domain.VerdictChangesRequested, "please fix", "rev-987", false); err != nil {
		t.Fatalf("update run: %v", err)
	} else if !ok {
		t.Fatal("update run: got ok=false")
	}

	gotRun, ok, err := s.GetReviewRun(ctx, "run-1")
	if err != nil || !ok {
		t.Fatalf("get run: ok=%v err=%v", ok, err)
	}
	if gotRun.ID != "run-1" || gotRun.SessionID != rec.ID || gotRun.BatchID != "batch-1" || gotRun.TargetSHA != "sha1" {
		t.Fatalf("get run = %+v", gotRun)
	}

	bySHA, ok, err := s.GetReviewRunBySessionPRAndSHA(ctx, rec.ID, got.PRURL, "sha1")
	if err != nil || !ok {
		t.Fatalf("by sha: ok=%v err=%v", ok, err)
	}
	if bySHA.Status != domain.ReviewRunCompleted || bySHA.Verdict != domain.VerdictChangesRequested || bySHA.Body != "please fix" || bySHA.GithubReviewID != "rev-987" {
		t.Fatalf("run result not persisted: %+v", bySHA)
	}
	byHarness, ok, err := s.GetReviewRunBySessionPRSHAAndHarness(ctx, rec.ID, got.PRURL, "sha1", domain.ReviewerHarness("greptile"))
	if err != nil || !ok {
		t.Fatalf("by harness: ok=%v err=%v", ok, err)
	}
	if byHarness.ID != "run-1" {
		t.Fatalf("by harness = %+v, want run-1", byHarness)
	}
	if _, ok, _ := s.GetReviewRunBySessionPRSHAAndHarness(ctx, rec.ID, got.PRURL, "sha1", domain.ReviewerCodex); ok {
		t.Fatal("unexpected run for a different harness")
	}
	if _, ok, _ := s.GetReviewRunBySessionPRAndSHA(ctx, rec.ID, got.PRURL, "other"); ok {
		t.Fatal("unexpected run for a different sha")
	}

	runs, err := s.ListReviewRunsBySession(ctx, rec.ID)
	if err != nil {
		t.Fatalf("list runs: %v", err)
	}
	if len(runs) != 1 || runs[0].ID != "run-1" || runs[0].AutoInjectReview {
		t.Fatalf("list runs = %+v", runs)
	}
	batchRuns, err := s.ListReviewRunsByBatch(ctx, rec.ID, "batch-1")
	if err != nil {
		t.Fatalf("list batch runs: %v", err)
	}
	if len(batchRuns) != 1 || batchRuns[0].ID != "run-1" || batchRuns[0].BatchID != "batch-1" {
		t.Fatalf("batch runs = %+v", batchRuns)
	}

	if ok, err := finishReviewRun(ctx, s, "run-1", domain.ReviewRunCompleted, domain.VerdictApproved, "again", "", true); err != nil {
		t.Fatalf("second update: %v", err)
	} else if ok {
		t.Fatal("second update completed an already-complete run")
	}
}

// Every write is guarded by its allowed from-states, and the first final
// state wins: a late writer sees false and changes nothing.
func TestTransitionReviewRunIsGuardedByFromStates(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	if err := s.UpsertReview(ctx, domain.Review{ID: "rev-1", SessionID: rec.ID, ProjectID: rec.ProjectID, Harness: domain.ReviewerCodex, CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	if err := s.InsertReviewRun(ctx, domain.ReviewRun{ID: "run-1", ReviewID: "rev-1", SessionID: rec.ID, Harness: domain.ReviewerCodex, PRURL: "https://example/pr/1", TargetSHA: "sha1", Status: domain.ReviewRunQueued, CreatedAt: now}); err != nil {
		t.Fatalf("insert: %v", err)
	}
	get := func() domain.ReviewRun {
		t.Helper()
		run, ok, err := s.GetReviewRun(ctx, "run-1")
		if err != nil || !ok {
			t.Fatalf("get run ok=%v err=%v", ok, err)
		}
		return run
	}
	launching := now.Add(time.Second)
	if ok, err := s.TransitionReviewRun(ctx, "run-1", []domain.ReviewRunStatus{domain.ReviewRunRunning}, domain.ReviewRunCompleted, domain.ReviewRunPatch{}); err != nil || ok {
		t.Fatalf("queued -> completed from running only: ok=%v err=%v", ok, err)
	}
	if ok, err := s.TransitionReviewRun(ctx, "run-1", []domain.ReviewRunStatus{domain.ReviewRunQueued}, domain.ReviewRunLaunching, domain.ReviewRunPatch{LaunchID: "launch-1", LaunchingAt: &launching}); err != nil || !ok {
		t.Fatalf("queued -> launching: ok=%v err=%v", ok, err)
	}
	started := now.Add(2 * time.Second)
	if ok, err := s.TransitionReviewRun(ctx, "run-1", []domain.ReviewRunStatus{domain.ReviewRunLaunching}, domain.ReviewRunRunning, domain.ReviewRunPatch{StartedAt: &started}); err != nil || !ok {
		t.Fatalf("launching -> running: ok=%v err=%v", ok, err)
	}
	if n, err := s.MarkReviewRunsFirstActivity(ctx, "rev-1", "launch-other", started); err != nil || n != 0 {
		t.Fatalf("activity from another launch counted: n=%d err=%v", n, err)
	}
	if n, err := s.MarkReviewRunsFirstActivity(ctx, "rev-1", "launch-1", started); err != nil || n != 1 {
		t.Fatalf("activity from the serving launch: n=%d err=%v", n, err)
	}
	if n, err := s.MarkReviewRunsFirstActivity(ctx, "rev-1", "launch-1", started.Add(time.Second)); err != nil || n != 0 {
		t.Fatalf("first activity recorded twice: n=%d err=%v", n, err)
	}
	failedAt := now.Add(3 * time.Second)
	if ok, err := s.TransitionReviewRun(ctx, "run-1", []domain.ReviewRunStatus{domain.ReviewRunRunning}, domain.ReviewRunFailed, domain.ReviewRunPatch{FailureReason: domain.ReviewFailureTimedOut, EndedAt: &failedAt}); err != nil || !ok {
		t.Fatalf("running -> failed: ok=%v err=%v", ok, err)
	}
	if ok, err := finishReviewRun(ctx, s, "run-1", domain.ReviewRunCompleted, domain.VerdictApproved, "late", "gh-1", true); err != nil || ok {
		t.Fatalf("late submit overwrote a final run: ok=%v err=%v", ok, err)
	}
	run := get()
	if run.Status != domain.ReviewRunFailed || run.FailureReason != domain.ReviewFailureTimedOut || run.Verdict != domain.VerdictNone || run.Body != "" {
		t.Fatalf("final run = %+v", run)
	}
	if run.LaunchID != "launch-1" || run.LaunchingAt == nil || !run.LaunchingAt.Equal(launching) || run.StartedAt == nil || !run.StartedAt.Equal(started) || run.EndedAt == nil || !run.EndedAt.Equal(failedAt) {
		t.Fatalf("timestamps = %+v", run)
	}
	active, err := s.ListActiveReviewRuns(ctx)
	if err != nil || len(active) != 0 {
		t.Fatalf("active runs after final = %+v err=%v", active, err)
	}
}

func TestReviewGettersMissing(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, ok, err := s.GetReviewBySession(ctx, "mer-1"); err != nil || ok {
		t.Fatalf("missing review: ok=%v err=%v", ok, err)
	}
	if _, ok, err := s.GetReviewRunBySessionPRAndSHA(ctx, "mer-1", "pr1", "sha1"); err != nil || ok {
		t.Fatalf("missing run: ok=%v err=%v", ok, err)
	}
	if _, ok, err := s.GetReviewRun(ctx, "run-missing"); err != nil || ok {
		t.Fatalf("missing run by id: ok=%v err=%v", ok, err)
	}
}

func TestSettleReviewChatWorkClearsOrphanedEpoch(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "review-cleanup")
	session, err := s.CreateSession(ctx, sampleRecord("review-cleanup"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	review := domain.Review{
		ID: "review-cleanup", SessionID: session.ID, ProjectID: session.ProjectID,
		Harness: domain.ReviewerCodex, CreatedAt: now, UpdatedAt: now,
	}
	if err := s.UpsertReview(ctx, review); err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	conversation, err := s.CreateReviewConversation(ctx, "review-cleanup-conversation", review.ID, session.ProjectID, session.ID, now)
	if err != nil {
		t.Fatalf("create conversation: %v", err)
	}
	if claimed, err := s.ClaimReviewChatController(ctx, review.ID, "provider-1", "review-generation", now); err != nil || !claimed {
		t.Fatalf("claim reviewer controller: claimed=%v err=%v", claimed, err)
	}
	created, err := s.AppendReviewUserMessage(ctx, conversation.ID, session.ID, review.ID, "review-generation", domain.ConversationMessage{
		ID: "review-message", Text: "Review the change", Origin: domain.MessageOriginHuman,
	}, "review-turn", now)
	if err != nil || !created {
		t.Fatalf("append review message: created=%v err=%v", created, err)
	}
	if err := s.BindTurnToProvider(ctx, "review-turn", "provider-turn", now); err != nil {
		t.Fatalf("bind turn: %v", err)
	}
	if err := s.UpsertActivity(ctx, conversation.ID, "provider-turn", domain.ConversationActivity{
		ID: "review-approval", Kind: domain.ActivityKindApproval, Status: domain.ActivityStatusPending,
		Summary: "Approve", RequestID: "request-1", ProviderItemID: "item-1",
	}, now); err != nil {
		t.Fatalf("upsert approval: %v", err)
	}

	if err := s.SettleReviewChatWork(ctx, review.ID, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	got, ok, err := s.GetReviewByID(ctx, review.ID)
	if err != nil || !ok || got.ControllerGeneration != "" {
		t.Fatalf("old epoch remained: review=%+v err=%v", got, err)
	}
	snapshot, err := s.LoadConversationSnapshot(ctx, conversation.ID)
	if err != nil {
		t.Fatalf("load conversation: %v", err)
	}
	if len(snapshot.Turns) != 1 || snapshot.Turns[0].State != domain.TurnStateFailed {
		t.Fatalf("reviewer turns = %+v, want one failed turn", snapshot.Turns)
	}
	if len(snapshot.Activities) != 1 || snapshot.Activities[0].Status != domain.ActivityStatusFailed {
		t.Fatalf("reviewer activities = %+v, want one failed approval", snapshot.Activities)
	}
}

func TestReviewerChatCompletionSettlesOnlyItsUnsubmittedBatch(t *testing.T) {
	for _, tc := range []struct {
		name           string
		state          domain.TurnState
		errMessage     string
		assistant      string
		newerAssistant string
		newerCount     int
		wantBody       string
		stale          bool
		human          bool
	}{
		{name: "completed", state: domain.TurnStateCompleted},
		{name: "failed", state: domain.TurnStateFailed},
		{name: "failed with message", state: domain.TurnStateFailed, errMessage: "rate limit exceeded: tokens per minute"},
		{name: "failed with long multi-line message", state: domain.TurnStateFailed,
			errMessage: "{\"error\":{\"message\":\"" + strings.Repeat("API Error: 400 model overloaded; retry after backoff. ", 600) + "\\r\\n" + strings.Repeat("x", 20000) + "\"}}",
			wantBody: domain.CapSingleLine(
				"{\"error\":{\"message\":\""+strings.Repeat("API Error: 400 model overloaded; retry after backoff. ", 600)+"\\r\\n"+strings.Repeat("x", 20000)+"\"}}",
				store.ReviewBodyDetailLimit)},
		{name: "completed with assistant message", state: domain.TurnStateCompleted,
			assistant: "The task needs shell access that you declined",
			wantBody:  `reviewer's last message: "The task needs shell access that you declined"`},
		{name: "completed with multi-line assistant message", state: domain.TurnStateCompleted,
			assistant: "I could not complete the review of PR #1, so I have not posted a review.\r\nTwo read-only commands were declined by the permission prompt.",
			wantBody:  `reviewer's last message: "I could not complete the review of PR #1, so I have not posted a review. Two read-only commands were declined by the permission prompt."`},
		{name: "completed with a finding past the summary", state: domain.TurnStateCompleted,
			assistant: "changes requested (one P2)\n\n" + strings.Repeat("context. ", 40) + "\n\nP2: retry.go:42 overflows",
			wantBody:  domain.CapSingleLine(`reviewer's last message: "changes requested (one P2)  `+strings.Repeat("context. ", 40), store.ReviewBodyDetailLimit-1) + `"`},
		{name: "failed with message and assistant message", state: domain.TurnStateFailed,
			errMessage: "API Error: 529 overloaded", assistant: "Notes before the error:\n- config.go:88 (P2)"},
		{name: "completed with blank newest assistant message", state: domain.TurnStateCompleted,
			assistant:      "The task needs shell access that you declined",
			newerAssistant: "  \r\n\t",
			wantBody:       `reviewer's last message: "The task needs shell access that you declined"`},
		{name: "completed with ten blank newest messages", state: domain.TurnStateCompleted,
			assistant: "P2: retry.go:42 overflows", newerAssistant: " \r\n\t", newerCount: 10},
		{name: "interrupted", state: domain.TurnStateInterrupted},
		{name: "interrupted with message", state: domain.TurnStateInterrupted, errMessage: "interrupted by provider error: server overload"},
		{name: "obsolete controller", state: domain.TurnStateCompleted, stale: true},
		{name: "human chat", state: domain.TurnStateCompleted, human: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newTestStore(t)
			ctx := context.Background()
			seedProject(t, s, "batch-review")
			session, err := s.CreateSession(ctx, sampleRecord("batch-review"))
			if err != nil {
				t.Fatal(err)
			}
			now := time.Now().UTC().Truncate(time.Second)
			review := domain.Review{ID: "batch-review", SessionID: session.ID, ProjectID: session.ProjectID, Harness: domain.ReviewerCodex, CreatedAt: now, UpdatedAt: now}
			if err := s.UpsertReview(ctx, review); err != nil {
				t.Fatal(err)
			}
			conversation, err := s.CreateReviewConversation(ctx, "batch-conversation", review.ID, session.ProjectID, session.ID, now)
			if err != nil {
				t.Fatal(err)
			}
			if ok, err := s.ClaimReviewChatController(ctx, review.ID, "provider", "generation", now); err != nil || !ok {
				t.Fatalf("claim: %v %v", ok, err)
			}
			for _, run := range []domain.ReviewRun{
				{ID: "missing", BatchID: "batch-1", Status: domain.ReviewRunRunning},
				{ID: "sibling", BatchID: "batch-1", PRURL: "https://github.com/o/r/pull/2", Status: domain.ReviewRunRunning},
				{ID: "submitted", BatchID: "batch-1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved, Body: "submitted result"},
				{ID: "next", BatchID: "batch-2", Status: domain.ReviewRunRunning},
			} {
				run.ReviewID, run.SessionID, run.Harness, run.CreatedAt = review.ID, session.ID, domain.ReviewerCodex, now
				if err := s.InsertReviewRun(ctx, run); err != nil {
					t.Fatal(err)
				}
			}
			origin := domain.MessageOriginDaemon
			if tc.human {
				origin = domain.MessageOriginHuman
			}
			if ok, err := s.AppendReviewUserMessage(ctx, conversation.ID, session.ID, review.ID, "generation", domain.ConversationMessage{ID: "batch-message", ClientMessageID: "review-batch:batch-1", Text: "Review this batch", Origin: origin}, "batch-turn", now); err != nil || !ok {
				t.Fatalf("append: %v %v", ok, err)
			}
			if err := s.BindTurnToProvider(ctx, "batch-turn", "provider-turn", now); err != nil {
				t.Fatal(err)
			}
			if tc.assistant != "" {
				if err := s.AppendAssistantDelta(ctx, conversation.ID, "provider-item", "provider-turn", tc.assistant, "batch-assistant", now); err != nil {
					t.Fatalf("assistant delta: %v", err)
				}
				if err := s.SettleAssistantMessage(ctx, conversation.ID, "provider-item", "provider-turn", tc.assistant, "batch-assistant", now); err != nil {
					t.Fatalf("settle assistant: %v", err)
				}
			}
			for i := range max(tc.newerCount, 1) {
				if tc.newerAssistant == "" {
					break
				}
				// A newer assistant message that is whitespace-only: it passes
				// the non-empty SQL filter but folds to nothing, so the
				// fallback must fall through to the earlier usable message.
				item := fmt.Sprint("newer-", i)
				if err := s.AppendAssistantDelta(ctx, conversation.ID, item, "provider-turn", tc.newerAssistant, item, now); err != nil {
					t.Fatalf("newer assistant delta: %v", err)
				}
				if err := s.SettleAssistantMessage(ctx, conversation.ID, item, "provider-turn", tc.newerAssistant, item, now); err != nil {
					t.Fatalf("settle newer assistant: %v", err)
				}
			}
			if tc.stale {
				if ok, err := s.ClaimReviewChatController(ctx, review.ID, "provider", "replacement-generation", now); err != nil || !ok {
					t.Fatalf("replacement: %v %v", ok, err)
				}
			}
			if err := s.SettleTurn(ctx, conversation.ID, "provider-turn", tc.state, tc.errMessage, now.Add(time.Second)); err != nil {
				t.Fatal(err)
			}
			missing, _, err := s.GetReviewRun(ctx, "missing")
			if err != nil {
				t.Fatal(err)
			}
			want := domain.ReviewRunFailed
			if tc.stale || tc.human {
				want = domain.ReviewRunRunning
			}
			if missing.Status != want {
				t.Fatalf("unsubmitted status = %s, want %s", missing.Status, want)
			}
			if want == domain.ReviewRunFailed {
				wantBody := tc.wantBody
				if wantBody == "" {
					wantBody = domain.CapSingleLine(domain.SanitizeControlChars(tc.errMessage), store.ReviewBodyDetailLimit)
				}
				if missing.FailureReason != domain.ReviewFailureTurnEndedWithoutSubmit || missing.Body != wantBody || missing.EndedAt == nil {
					t.Fatalf("failure = reason %q body %q ended %v, want body %q", missing.FailureReason, missing.Body, missing.EndedAt, wantBody)
				}
				if r := []rune(missing.Body); len(r) > store.ReviewBodyDetailLimit+1 || strings.ContainsAny(missing.Body, "\n\r") {
					t.Fatalf("stored detail not capped/folded: %d runes, %q", len(r), missing.Body)
				}
			}
			submitted, _, err := s.GetReviewRun(ctx, "submitted")
			if err != nil || submitted.Status != domain.ReviewRunCompleted || submitted.Verdict != domain.VerdictApproved || submitted.Body != "submitted result" {
				t.Fatalf("submitted result changed: %+v %v", submitted, err)
			}
			next, _, err := s.GetReviewRun(ctx, "next")
			if err != nil || next.Status != domain.ReviewRunRunning {
				t.Fatalf("new batch changed: %+v %v", next, err)
			}
			unsubmitted := func() map[string]string {
				messages, err := s.ListUnsubmittedReviewMessages(ctx, session.ID)
				if err != nil {
					t.Fatal(err)
				}
				out := map[string]string{}
				for _, m := range messages {
					out[m.RunID] = m.Message
				}
				if len(out) != len(messages) {
					t.Fatalf("duplicate rows: %+v", messages)
				}
				return out
			}
			wantMessages := map[string]string{}
			if want == domain.ReviewRunFailed && tc.assistant != "" {
				wantMessages = map[string]string{"missing": tc.assistant, "sibling": tc.assistant}
			}
			if got := unsubmitted(); !maps.Equal(got, wantMessages) {
				t.Fatalf("unsubmitted messages = %q, want %q", got, wantMessages)
			}
			if want != domain.ReviewRunFailed {
				return
			}
			if ok, err := s.AppendReviewUserMessage(ctx, conversation.ID, session.ID, review.ID, "generation", domain.ConversationMessage{ID: "next-message", ClientMessageID: "review-batch:batch-2", Text: "Review again", Origin: domain.MessageOriginDaemon}, "next-turn", now); err != nil || !ok {
				t.Fatalf("append next: %v %v", ok, err)
			}
			if err := s.BindTurnToProvider(ctx, "next-turn", "next-provider-turn", now); err != nil {
				t.Fatal(err)
			}
			if err := s.SettleAssistantMessage(ctx, conversation.ID, "next-item", "next-provider-turn", "Ready to merge", "next-assistant", now); err != nil {
				t.Fatal(err)
			}
			if err := s.SettleTurn(ctx, conversation.ID, "next-provider-turn", domain.TurnStateCompleted, "", now.Add(2*time.Second)); err != nil {
				t.Fatal(err)
			}
			if err := s.ArchiveReviewsBySession(ctx, session.ID, now.Add(3*time.Second)); err != nil {
				t.Fatal(err)
			}
			wantMessages["next"] = "Ready to merge"
			if got := unsubmitted(); !maps.Equal(got, wantMessages) {
				t.Fatalf("after a rerun and archiving = %q, want %q", got, wantMessages)
			}
		})
	}
}

func TestUnsubmittedReviewMessagesNeedTheChatTurnThatEndedTheRun(t *testing.T) {
	const queued, launching, running, failed = domain.ReviewRunQueued, domain.ReviewRunLaunching, domain.ReviewRunRunning, domain.ReviewRunFailed
	for _, tc := range []string{"terminal idle failure after a switch", "chat settles during a switch", "replayed turn keeps its first end time", "row from before end times"} {
		t.Run(tc, func(t *testing.T) {
			s := newTestStore(t)
			ctx := context.Background()
			seedProject(t, s, "switch")
			session, err := s.CreateSession(ctx, sampleRecord("switch"))
			if err != nil {
				t.Fatal(err)
			}
			now := time.Now().UTC().Truncate(time.Second)
			at := func(n int) time.Time { return now.Add(time.Duration(n) * time.Second) }
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			review := domain.Review{ID: "switch", SessionID: session.ID, ProjectID: session.ProjectID, Harness: domain.ReviewerClaudeCode, CreatedAt: now, UpdatedAt: now}
			must(s.UpsertReview(ctx, review))
			conversation, err := s.CreateReviewConversation(ctx, "switch-conversation", review.ID, session.ProjectID, session.ID, now)
			must(err)
			_, err = s.ClaimReviewChatController(ctx, review.ID, "provider", "generation", now)
			must(err)
			must(s.InsertReviewRun(ctx, domain.ReviewRun{ID: "run", BatchID: "batch", ReviewID: review.ID, SessionID: session.ID, Harness: domain.ReviewerClaudeCode, Status: queued, CreatedAt: now}))
			move := func(from, to domain.ReviewRunStatus, patch domain.ReviewRunPatch) {
				t.Helper()
				if ok, err := s.TransitionReviewRun(ctx, "run", []domain.ReviewRunStatus{from}, to, patch); err != nil || !ok {
					t.Fatalf("%s to %s: %v %v", from, to, ok, err)
				}
			}
			move(queued, launching, domain.ReviewRunPatch{})
			_, err = s.AppendReviewUserMessage(ctx, conversation.ID, session.ID, review.ID, "generation", domain.ConversationMessage{ID: "prompt", ClientMessageID: "review-batch:batch", Text: "Review this batch", Origin: domain.MessageOriginDaemon}, "turn", now)
			must(err)
			must(s.BindTurnToProvider(ctx, "turn", "provider-turn", now))
			must(s.SettleAssistantMessage(ctx, conversation.ID, "item", "provider-turn", "Partial notes", "assistant", now))
			move(launching, running, domain.ReviewRunPatch{})
			settle := func(n int) {
				must(s.SettleTurn(ctx, conversation.ID, "provider-turn", domain.TurnStateCompleted, "", at(n)))
			}
			relaunch := func() {
				relaunched := at(1)
				move(running, launching, domain.ReviewRunPatch{LaunchingAt: &relaunched})
			}
			toTerminal := func() {
				_, err := s.SetReviewInterfaceMode(ctx, review.ID, domain.ReviewerInterfaceTUI, at(3))
				must(err)
			}
			want := 1
			switch tc {
			case "terminal idle failure after a switch":
				want = 0
				relaunch()
				toTerminal()
				must(s.SettleReviewChatWork(ctx, review.ID, at(4)))
				move(launching, running, domain.ReviewRunPatch{})
				ended := at(5)
				move(running, failed, domain.ReviewRunPatch{FailureReason: domain.ReviewFailureTurnEndedWithoutSubmit, EndedAt: &ended})
			case "chat settles during a switch":
				relaunch()
				settle(2)
				toTerminal()
			case "replayed turn keeps its first end time":
				must(s.SettleReviewChatWork(ctx, review.ID, at(1)))
				_, err := s.ClaimReviewChatController(ctx, review.ID, "provider", "generation", at(1))
				must(err)
				settle(2)
			case "row from before end times":
				move(running, failed, domain.ReviewRunPatch{FailureReason: domain.ReviewFailureTurnEndedWithoutSubmit})
				settle(1)
			}
			run, _, err := s.GetReviewRun(ctx, "run")
			if err != nil || run.FailureReason != domain.ReviewFailureTurnEndedWithoutSubmit {
				t.Fatalf("run = %+v %v", run, err)
			}
			messages, err := s.ListUnsubmittedReviewMessages(ctx, session.ID)
			if err != nil || len(messages) != want {
				t.Fatalf("unsubmitted messages = %+v %v, want %d", messages, err, want)
			}
		})
	}
}
func TestInsertReviewRunAllowsRerunAfterApproval(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	if err := s.UpsertReview(ctx, domain.Review{
		ID: "rev-1", SessionID: rec.ID, ProjectID: rec.ProjectID,
		Harness: domain.ReviewerClaudeCode, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	run := domain.ReviewRun{
		ID: "run-1", ReviewID: "rev-1", SessionID: rec.ID, Harness: domain.ReviewerClaudeCode,
		PRURL: "https://example/pr/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning, Verdict: domain.VerdictNone, CreatedAt: now,
	}
	if err := s.InsertReviewRun(ctx, run); err != nil {
		t.Fatalf("first insert: %v", err)
	}
	if ok, err := finishReviewRun(ctx, s, "run-1", domain.ReviewRunCompleted, domain.VerdictApproved, "approved", "rev-1", true); err != nil {
		t.Fatalf("mark approved: %v", err)
	} else if !ok {
		t.Fatal("mark approved: got ok=false")
	}

	rerun := run
	rerun.ID = "run-2"
	rerun.CreatedAt = now.Add(time.Second)
	if err := s.InsertReviewRun(ctx, rerun); err != nil {
		t.Fatalf("rerun after approval insert: %v", err)
	}

	duplicate := rerun
	duplicate.ID = "run-3"
	if err := s.InsertReviewRun(ctx, duplicate); !errors.Is(err, domain.ErrDuplicateReviewRun) {
		t.Fatalf("concurrent rerun = %v, want duplicate", err)
	}
	if ok, err := finishReviewRun(ctx, s, rerun.ID, domain.ReviewRunCompleted, domain.VerdictApproved, "approved again", "rev-2", true); err != nil || !ok {
		t.Fatalf("finish rerun = %v, %v", ok, err)
	}
	runs, err := s.ListReviewRunsBySession(ctx, rec.ID)
	if err != nil || len(runs) != 2 || runs[0].Verdict != domain.VerdictApproved || runs[1].Verdict != domain.VerdictApproved {
		t.Fatalf("approval history = %+v, %v", runs, err)
	}
}

// A pass that ends owes its worker one "review done" message, marked on the
// final status write itself so every ending path (submit, cancel, failure)
// and a daemon restart see it. Sessions with review feedback off owe none.
func TestReviewRunFinalStatusQueuesWorkerNotice(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	on, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	offRec := sampleRecord("mer")
	offRec.AutoInjectReview = false
	off, err := s.CreateSession(ctx, offRec)
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	requester, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	for _, sess := range []domain.SessionRecord{on, off} {
		if err := s.UpsertReview(ctx, domain.Review{ID: "rev-" + string(sess.ID), SessionID: sess.ID, ProjectID: sess.ProjectID, Harness: domain.ReviewerCodex, CreatedAt: now, UpdatedAt: now}); err != nil {
			t.Fatalf("upsert review: %v", err)
		}
	}
	insert := func(id string, sess domain.SessionRecord, sha string, at time.Time) {
		t.Helper()
		run := domain.ReviewRun{ID: id, ReviewID: "rev-" + string(sess.ID), SessionID: sess.ID, Harness: domain.ReviewerCodex, ReviewerModel: "gpt-5.5", RequesterSessionID: requester.ID, TriggerSource: domain.ReviewTriggerAgent,
			PRURL: "https://example/pr/" + string(sess.ID), TargetSHA: sha, Status: domain.ReviewRunRunning, CreatedAt: at, AutoInjectReview: sess.AutoInjectReview}
		if err := s.InsertReviewRun(ctx, run); err != nil {
			t.Fatalf("insert %s: %v", id, err)
		}
	}
	notice := func(id string) domain.ReviewRun {
		t.Helper()
		run, ok, err := s.GetReviewRun(ctx, id)
		if err != nil || !ok {
			t.Fatalf("get %s: ok=%v err=%v", id, ok, err)
		}
		return run
	}

	insert("approved", on, "sha1", now)
	if got := notice("approved"); got.WorkerNotice != domain.ReviewWorkerNoticeNone || got.ReviewerModel != "gpt-5.5" {
		t.Fatalf("running pass = notice %q model %q, want no notice and the recorded model", got.WorkerNotice, got.ReviewerModel)
	}
	if ok, err := finishReviewRun(ctx, s, "approved", domain.ReviewRunCompleted, domain.VerdictApproved, "LGTM", "555", true); err != nil || !ok {
		t.Fatalf("submit: ok=%v err=%v", ok, err)
	}
	if got := notice("approved").WorkerNotice; got != domain.ReviewWorkerNoticePending {
		t.Fatalf("approved notice = %q, want pending", got)
	}
	// A rerun on the same head is its own pass with its own notice.
	insert("rerun", on, "sha1", now.Add(time.Second))
	insert("cancelled", on, "sha2", now.Add(2*time.Second))
	if n, err := s.TransitionReviewRunsBySession(ctx, on.ID, nil, domain.ActiveReviewRunStatuses, domain.ReviewRunCancelled, domain.ReviewRunPatch{CancelledBy: domain.ReviewCancelledByUser}); err != nil || len(n) != 2 {
		t.Fatalf("cancel: ids=%v err=%v", n, err)
	}
	insert("no-inject", off, "sha3", now)
	if ok, err := finishReviewRun(ctx, s, "no-inject", domain.ReviewRunCompleted, domain.VerdictApproved, "LGTM", "", false); err != nil || !ok {
		t.Fatalf("submit no-inject: ok=%v err=%v", ok, err)
	}
	if got := notice("no-inject").WorkerNotice; got != domain.ReviewWorkerNoticeNone {
		t.Fatalf("feedback-off notice = %q, want none", got)
	}

	for _, source := range []domain.ReviewTriggerSource{domain.ReviewTriggerManual, domain.ReviewTriggerAuto} {
		run := notice("approved")
		run.ID = string(source)
		run.TargetSHA = string(source)
		run.Status = domain.ReviewRunRunning
		run.Verdict = domain.VerdictNone
		run.TriggerSource = source
		if err := s.InsertReviewRun(ctx, run); err != nil {
			t.Fatal(err)
		}
		if _, err := finishReviewRun(ctx, s, run.ID, domain.ReviewRunCompleted, domain.VerdictApproved, "", "", true); err != nil {
			t.Fatal(err)
		}
		if got := notice(run.ID).WorkerNotice; got != domain.ReviewWorkerNoticeNone {
			t.Fatalf("%s queued notice %q", source, got)
		}
	}
	if notices, err := s.ListPendingReviewRunNotices(ctx, on.ID); err != nil || len(notices) != 0 {
		t.Fatalf("PR owner queue: %v, %v", notices, err)
	}
	pending, err := s.ListPendingReviewRunNotices(ctx, requester.ID)
	if err != nil {
		t.Fatalf("list pending: %v", err)
	}
	var ids []string
	for _, run := range pending {
		ids = append(ids, run.ID)
	}
	if strings.Join(ids, ",") != "approved,rerun,cancelled" {
		t.Fatalf("pending notices = %v, want oldest first", ids)
	}
	sessions, err := s.ListSessionsWithPendingReviewRunNotices(ctx)
	if err != nil || len(sessions) != 1 || sessions[0] != requester.ID {
		t.Fatalf("sessions with pending notices = %v err=%v", sessions, err)
	}

	if ok, err := s.MarkReviewRunNoticeSent(ctx, "approved"); err != nil || !ok {
		t.Fatalf("mark sent: ok=%v err=%v", ok, err)
	}
	if ok, err := s.MarkReviewRunNoticeSent(ctx, "approved"); err != nil || ok {
		t.Fatalf("second mark sent: ok=%v err=%v, want no-op", ok, err)
	}
	if got := notice("approved").WorkerNotice; got != domain.ReviewWorkerNoticeSent {
		t.Fatalf("approved notice = %q, want sent", got)
	}

	// A failed delivery stays pending and keeps its error and attempt count.
	failedAt := now.Add(time.Minute)
	if ok, err := s.RecordReviewRunNoticeFailure(ctx, "rerun", "no chat controller", failedAt); err != nil || !ok {
		t.Fatalf("record failure: ok=%v err=%v", ok, err)
	}
	if ok, err := s.RecordReviewRunNoticeFailure(ctx, "rerun", "still no controller", failedAt.Add(time.Minute)); err != nil || !ok {
		t.Fatalf("record second failure: ok=%v err=%v", ok, err)
	}
	if got := notice("rerun"); got.WorkerNotice != domain.ReviewWorkerNoticePending || got.WorkerNoticeAttempts != 2 || got.WorkerNoticeError != "still no controller" || got.WorkerNoticeAttemptedAt == nil || !got.WorkerNoticeAttemptedAt.Equal(failedAt.Add(time.Minute)) {
		t.Fatalf("after failures: %+v", got)
	}
	if ok, err := s.RecordReviewRunNoticeFailure(ctx, "approved", "late", failedAt); err != nil || ok {
		t.Fatalf("failure on a sent notice: ok=%v err=%v, want no-op", ok, err)
	}

	// After ReviewWorkerNoticeMaxAttempts failures the notice reads as failed
	// and is no longer queued for delivery.
	for i := 2; i < domain.ReviewWorkerNoticeMaxAttempts; i++ {
		if ok, err := s.RecordReviewRunNoticeFailure(ctx, "rerun", "still no controller", failedAt); err != nil || !ok {
			t.Fatalf("record failure %d: ok=%v err=%v", i+1, ok, err)
		}
	}
	if got := notice("rerun"); got.WorkerNotice != domain.ReviewWorkerNoticeFailed || got.WorkerNoticeAttempts != domain.ReviewWorkerNoticeMaxAttempts || got.WorkerNoticeError != "still no controller" {
		t.Fatalf("after the last attempt: %+v", got)
	}
	queued, err := s.ListPendingReviewRunNotices(ctx, requester.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, run := range queued {
		if run.ID == "rerun" {
			t.Fatal("a notice that gave up is still queued")
		}
	}

	// A terminated worker cannot take a message; the sweep skips it.
	rec, _, err := s.GetSession(ctx, requester.ID)
	if err != nil {
		t.Fatal(err)
	}
	rec.IsTerminated = true
	if err := s.UpdateSession(ctx, rec); err != nil {
		t.Fatalf("terminate: %v", err)
	}
	if sessions, err := s.ListSessionsWithPendingReviewRunNotices(ctx); err != nil || len(sessions) != 0 {
		t.Fatalf("sessions with pending notices after terminate = %v err=%v", sessions, err)
	}
}

// A review done notice relayed to a Chat session is found by its client
// message id in the worker's conversation, with its turn's state and error.
func TestReviewNoticeChatDeliveryReadsTheTurn(t *testing.T) {
	dataDir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dataDir)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	conversation, err := s.CreateConversation(ctx, "conv-notice", domain.ConversationScopeSession, rec.ProjectID, rec.ID, now)
	if err != nil {
		t.Fatalf("create conversation: %v", err)
	}
	if _, _, _, found, err := s.ReviewNoticeChatDelivery(ctx, rec.ID, "review-done:run-1:0"); err != nil || found {
		t.Fatalf("before the relay: found=%v err=%v", found, err)
	}
	// A relayed message starts as a queued turn until a controller runs it.
	created, err := s.AppendUserMessage(ctx, conversation.ID, rec.ID, "generation-root", domain.ConversationMessage{
		ID: "msg-1", Origin: domain.MessageOriginAutomation, Text: "AO review done: approved", ClientMessageID: "review-done:run-1:0",
	}, "turn-1", now)
	if err != nil || !created {
		t.Fatalf("append: created=%v err=%v", created, err)
	}
	state, failure, started, found, err := s.ReviewNoticeChatDelivery(ctx, rec.ID, "review-done:run-1:0")
	if err != nil || !found || started || state != domain.TurnStateQueued || failure != "" {
		t.Fatalf("queued relay: state=%q failure=%q started=%v found=%v err=%v", state, failure, started, found, err)
	}
	if err := s.SettleTurnByID(ctx, "turn-1", domain.TurnStateFailed, "could not wake the agent", now.Add(time.Minute)); err != nil {
		t.Fatalf("settle: %v", err)
	}
	state, failure, started, found, err = s.ReviewNoticeChatDelivery(ctx, rec.ID, "review-done:run-1:0")
	if err != nil || !found || started || state != domain.TurnStateFailed || failure != "could not wake the agent" {
		t.Fatalf("failed relay: state=%q failure=%q started=%v found=%v err=%v", state, failure, started, found, err)
	}
	// A provider ID must prevent replay even when the start timestamp is absent.
	db, err := sql.Open("sqlite", filepath.Join(dataDir, "ao.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.ExecContext(ctx, "UPDATE conversation_turns SET provider_turn_id = ? WHERE id = ?", "provider-turn-1", "turn-1"); err != nil {
		t.Fatal(err)
	}
	if _, _, started, found, err := s.ReviewNoticeChatDelivery(ctx, rec.ID, "review-done:run-1:0"); err != nil || !found || !started {
		t.Fatalf("provider-bound relay: started=%v found=%v err=%v", started, found, err)
	}
	if _, _, _, found, err := s.ReviewNoticeChatDelivery(ctx, "other-session", "review-done:run-1:0"); err != nil || found {
		t.Fatalf("another session's lookup: found=%v err=%v", found, err)
	}
}

func TestReviewNoticeChatDeliveryDistinguishesOrphanedTurns(t *testing.T) {
	for _, tc := range []struct {
		name       string
		providerID string
		started    bool
	}{
		{"never_started", "", false},
		{"started_at_only", "", true},
		{"provider_bound", "provider-turn-1", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, session, conversation := conversationFixture(t)
			ctx := context.Background()
			clientID := "review-done:run-1:0"
			created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
				ID: "msg-notice", Origin: domain.MessageOriginAutomation, Text: "AO review done: approved", ClientMessageID: clientID,
			}, "turn-notice", histClock)
			if err != nil || !created {
				t.Fatalf("append: created=%v err=%v", created, err)
			}
			if tc.started {
				if err := s.BindTurnToProvider(ctx, "turn-notice", tc.providerID, histClock.Add(time.Second)); err != nil {
					t.Fatal(err)
				}
			}
			if err := s.SettleOrphanedTurns(ctx, session, "", histClock.Add(time.Minute)); err != nil {
				t.Fatal(err)
			}
			state, failure, started, found, err := s.ReviewNoticeChatDelivery(ctx, session, clientID)
			if err != nil || !found || state != domain.TurnStateFailed || failure != "controller ended before the turn completed" || started != tc.started {
				t.Fatalf("orphaned relay: state=%q failure=%q started=%v want=%v found=%v err=%v", state, failure, started, tc.started, found, err)
			}
		})
	}
}

// A notice queued behind another message drains as a member of one combined
// provider input. Its own turn reads completed once the provider took the
// batch, so the notice counts as delivered and is not sent again.
func TestReviewNoticeChatDeliveryReadsABatchedTurn(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	for i, msg := range []domain.ConversationMessage{
		{ID: "msg-user", Origin: domain.MessageOriginAutomation, Text: "earlier message", ClientMessageID: "client-user"},
		{ID: "msg-notice", Origin: domain.MessageOriginAutomation, Text: "AO review done: approved", ClientMessageID: "review-done:run-1:0"},
	} {
		if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", msg, "turn-"+msg.ID, histClock.Add(time.Duration(i)*time.Second)); err != nil || !created {
			t.Fatalf("append %s: created=%v err=%v", msg.ID, created, err)
		}
	}
	batch, err := s.ClaimQueuedBatch(ctx, conversation, true, 0, histClock.Add(time.Minute))
	if err != nil || len(batch) != 2 || batch[1].ClientMessageID != "review-done:run-1:0" {
		t.Fatalf("claimed batch = %+v, %v", batch, err)
	}
	if err := s.BindTurnToProvider(ctx, batch[0].TurnID, "provider-turn-1", histClock.Add(time.Minute)); err != nil {
		t.Fatalf("bind: %v", err)
	}
	if err := s.CompleteQueuedBatch(ctx, conversation, []string{batch[1].TurnID}, "provider-turn-1", "ordinary queued work\n\nAO review done: approved", histClock.Add(time.Minute)); err != nil {
		t.Fatalf("complete batch: %v", err)
	}
	state, failure, _, found, err := s.ReviewNoticeChatDelivery(ctx, session, "review-done:run-1:0")
	if err != nil || !found || state != domain.TurnStateCompleted || failure != "" {
		t.Fatalf("batched notice: state=%q failure=%q found=%v err=%v", state, failure, found, err)
	}
}

// Only one caller can claim a run's publication, so two submits of the same
// result cannot both post a review; only a refused post becomes postable again.
func TestReviewRunPublicationIsClaimedOnce(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	if err := s.UpsertReview(ctx, domain.Review{ID: "rev-1", SessionID: rec.ID, ProjectID: rec.ProjectID, Harness: domain.ReviewerClaudeCode, CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	if err := s.InsertReviewRun(ctx, domain.ReviewRun{ID: "run-1", ReviewID: "rev-1", SessionID: rec.ID, Harness: domain.ReviewerClaudeCode, PRURL: "https://example/pr/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning, CreatedAt: now}); err != nil {
		t.Fatalf("insert: %v", err)
	}
	finding := domain.ReviewFinding{Path: "calc.py", Line: 10, Side: "RIGHT", Body: "[P2] off by one"}
	body := "Fix median."
	if ok, err := s.TransitionReviewRun(ctx, "run-1", []domain.ReviewRunStatus{domain.ReviewRunRunning}, domain.ReviewRunCompleted, domain.ReviewRunPatch{
		Verdict: domain.VerdictChangesRequested, Body: &body, Findings: []domain.ReviewFinding{finding}, PublishState: domain.ReviewPublishPending, EndedAt: &now,
	}); err != nil || !ok {
		t.Fatalf("complete: ok=%v err=%v", ok, err)
	}
	if ok, err := s.ResubmitReviewRunAfterFailedPublish(ctx, "run-1", "other", nil); err != nil || ok {
		t.Fatalf("resubmit of a pending publication: ok=%v err=%v", ok, err)
	}
	if ok, err := s.ClaimReviewRunPublication(ctx, "run-1"); err != nil || !ok {
		t.Fatalf("first claim: ok=%v err=%v", ok, err)
	}
	if ok, err := s.ClaimReviewRunPublication(ctx, "run-1"); err != nil || ok {
		t.Fatalf("second claim: ok=%v err=%v", ok, err)
	}
	if err := s.FinishReviewRunPublication(ctx, "run-1", domain.ReviewPublishFailed, "line 10 is not in the diff", ""); err != nil {
		t.Fatalf("finish: %v", err)
	}
	if ok, err := s.ResubmitReviewRunAfterFailedPublish(ctx, "run-1", body, nil); err != nil || !ok {
		t.Fatalf("resubmit after failure: ok=%v err=%v", ok, err)
	}
	if ok, err := s.ClaimReviewRunPublication(ctx, "run-1"); err != nil || !ok {
		t.Fatalf("claim after resubmit: ok=%v err=%v", ok, err)
	}
	if err := s.FinishReviewRunPublication(ctx, "run-1", domain.ReviewPublishPublished, "", "555"); err != nil {
		t.Fatalf("finish: %v", err)
	}
	run, ok, err := s.GetReviewRun(ctx, "run-1")
	if err != nil || !ok {
		t.Fatalf("get: ok=%v err=%v", ok, err)
	}
	if run.PublishState != domain.ReviewPublishPublished || run.GithubReviewID != "555" || run.PublishError != "" || run.Findings != nil {
		t.Fatalf("run = %+v, want published 555 with the resubmitted (empty) findings", run)
	}
}

func TestInterruptedReviewPublicationsBecomeUncertain(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	if err := s.UpsertReview(ctx, domain.Review{ID: "rev-1", SessionID: rec.ID, ProjectID: rec.ProjectID, Harness: domain.ReviewerCodex, CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	states := []domain.ReviewPublishState{domain.ReviewPublishNone, domain.ReviewPublishPending, domain.ReviewPublishPublishing, domain.ReviewPublishPublished, domain.ReviewPublishFailed}
	for _, state := range states {
		id := "run-" + string(state)
		if err := s.InsertReviewRun(ctx, domain.ReviewRun{ID: id, ReviewID: "rev-1", SessionID: rec.ID, Harness: domain.ReviewerCodex, PRURL: "https://example/pr/1", TargetSHA: id, Status: domain.ReviewRunRunning, CreatedAt: now}); err != nil {
			t.Fatalf("insert %s: %v", id, err)
		}
		body := "Fix median."
		if ok, err := s.TransitionReviewRun(ctx, id, []domain.ReviewRunStatus{domain.ReviewRunRunning}, domain.ReviewRunCompleted, domain.ReviewRunPatch{
			Verdict: domain.VerdictChangesRequested, Body: &body, PublishState: state, EndedAt: &now,
		}); err != nil || !ok {
			t.Fatalf("complete %s: ok=%v err=%v", id, ok, err)
		}
	}

	if n, err := s.RecoverInterruptedReviewPublications(ctx); err != nil || n != 1 {
		t.Fatalf("recovered = %d err=%v, want only the publishing run", n, err)
	}
	for _, state := range states {
		run, ok, err := s.GetReviewRun(ctx, "run-"+string(state))
		if err != nil || !ok {
			t.Fatalf("get %q: ok=%v err=%v", state, ok, err)
		}
		want := state
		if state == domain.ReviewPublishPublishing {
			want = domain.ReviewPublishUncertain
		}
		if run.PublishState != want || (run.PublishError != "") != (want == domain.ReviewPublishUncertain) {
			t.Fatalf("run left %q is now %q with error %q, want %q", state, run.PublishState, run.PublishError, want)
		}
	}
	if ok, err := s.ClaimReviewRunPublication(ctx, "run-publishing"); err != nil || ok {
		t.Fatalf("claimed an interrupted post again: ok=%v err=%v", ok, err)
	}
	if ok, err := s.ResubmitReviewRunAfterFailedPublish(ctx, "run-publishing", "again", nil); err != nil || ok {
		t.Fatalf("reopened an interrupted post: ok=%v err=%v", ok, err)
	}
}

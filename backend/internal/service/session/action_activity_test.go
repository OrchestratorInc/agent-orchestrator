package session

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/go-chi/chi/v5/middleware"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

func actionFixture(t *testing.T) (*Service, *fakeStore, *fakeCommander) {
	t.Helper()
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	st.conversations = map[domain.SessionID]domain.ConversationRecord{
		"parent": {ID: "conv-parent", SessionID: "parent"},
		"child":  {ID: "conv-child", SessionID: "child"},
		"mer-1":  {ID: "conv-mer", SessionID: "mer-1"},
	}
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", DisplayName: "Reviewer", Harness: "codex", CleanupGeneration: 3,
	}
	fc := &fakeCommander{}
	return NewWithDeps(Deps{Manager: fc, Store: st}), st, fc
}

func TestSpawnRecordsOneParentActionAndDedupsReplay(t *testing.T) {
	svc, st, fc := actionFixture(t)
	fc.spawnRecord = domain.SessionRecord{ID: "child", ProjectID: "mer", DisplayName: "Reviewer", Harness: "codex"}
	cfg := ports.SpawnConfig{
		ProjectID: "mer", Kind: domain.KindWorker, Harness: "codex",
		ParentSessionID: "parent", ClientRequestID: "req-spawn", ClientRequestHash: "hash",
	}
	if _, _, _, err := svc.Spawn(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := svc.Spawn(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	st.sessions["child"] = domain.SessionRecord{
		ID: "child", ProjectID: "mer", ClientRequestID: "req-spawn", ClientRequestHash: "hash", ClientRequestCommitted: true,
	}
	if _, _, _, err := svc.Spawn(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	if len(st.activities) != 1 {
		t.Fatalf("activities = %d, want 1", len(st.activities))
	}
	activity := st.activities[0]
	if activity.Kind != domain.ActivityKindAOAction || activity.Status != domain.ActivityStatusCompleted {
		t.Fatalf("activity = %+v", activity)
	}
	if activity.ConversationID != "conv-parent" {
		t.Fatalf("conversation = %s, want parent", activity.ConversationID)
	}
	detail := decodeAction(t, activity)
	if detail.Action != actionSessionSpawned || detail.SourceSessionID != "parent" || detail.TargetSessionID != "child" {
		t.Fatalf("detail = %+v", detail)
	}
	if detail.Href != "ao://sessions/mer/child" || detail.Harness != "codex" || detail.DisplayName != "Reviewer" {
		t.Fatalf("detail = %+v", detail)
	}
	if fc.spawnCalls != 2 {
		t.Fatalf("spawn calls = %d, want 2 before the committed replay", fc.spawnCalls)
	}
}

func TestChatOpenedInATabLeavesNothingInItsParentsChat(t *testing.T) {
	svc, st, fc := actionFixture(t)
	st.sessions["parent"] = domain.SessionRecord{ID: "parent", ProjectID: "mer"}
	fc.spawnRecord = domain.SessionRecord{ID: "child", ProjectID: "mer", Kind: domain.KindSubagent, StartedByUser: true}
	cfg := ports.SpawnConfig{Kind: domain.KindSubagent, Harness: "codex", ParentSessionID: "parent"}
	if _, _, _, err := svc.Spawn(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	if len(st.activities) != 0 {
		t.Fatalf("activities = %+v, want none", st.activities)
	}
}

func TestSpawnFailureAndCancellationStayOneAction(t *testing.T) {
	svc, st, fc := actionFixture(t)
	fc.spawnErr = context.Canceled
	cfg := ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, ParentSessionID: "parent", ClientRequestID: "spawn-1"}
	if _, _, _, err := svc.Spawn(context.Background(), cfg); err == nil {
		t.Fatal("expected cancellation")
	}
	fc.spawnErr = errors.New("workspace failed")
	if _, _, _, err := svc.Spawn(context.Background(), cfg); err == nil {
		t.Fatal("expected failure")
	}
	if len(st.activities) != 1 {
		t.Fatalf("activities = %d, want the client request to settle one row", len(st.activities))
	}
	if st.activities[0].Status != domain.ActivityStatusFailed {
		t.Fatalf("status = %s, want failed after the later failure", st.activities[0].Status)
	}
	detail := decodeAction(t, st.activities[0])
	if detail.Action != actionSessionSpawned || detail.TargetSessionID != "" {
		t.Fatalf("detail = %+v", detail)
	}

	fc.spawnErr = context.Canceled
	cfg.ClientRequestID = "spawn-2"
	_, _, _, _ = svc.Spawn(context.Background(), cfg)
	if len(st.activities) != 2 || st.activities[1].Status != domain.ActivityStatusCancelled {
		t.Fatalf("activities = %+v", st.activities)
	}
}

func TestParentlessSpawnWritesNothing(t *testing.T) {
	svc, st, fc := actionFixture(t)
	fc.spawnRecord = domain.SessionRecord{ID: "child", ProjectID: "mer", DisplayName: "Reviewer", Harness: "codex"}
	cfg := ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: "codex", ClientRequestID: "solo"}
	if _, _, _, err := svc.Spawn(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	if len(st.activities) != 0 {
		t.Fatalf("activities = %+v, want no row in the child chat", st.activities)
	}
}

func TestTerminateRecordsOnSpawnParent(t *testing.T) {
	svc, st, fc := actionFixture(t)
	fc.spawnRecord = domain.SessionRecord{ID: "child", ProjectID: "mer", DisplayName: "Reviewer", Harness: "codex"}
	cfg := ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, ParentSessionID: "parent", ClientRequestID: "req-spawn"}
	if _, _, _, err := svc.Spawn(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	st.sessions["child"] = domain.SessionRecord{ID: "child", ProjectID: "mer", DisplayName: "Reviewer", CleanupGeneration: 1}
	ctx, cancel := context.WithCancel(WithActionCaller(context.Background(), "parent"))
	cancel()
	if _, err := svc.Kill(ctx, "child"); err != nil {
		t.Fatal(err)
	}
	terminated := actionsNamed(st.activities, actionSessionTerminated)
	if len(terminated) != 1 || terminated[0].ConversationID != "conv-parent" {
		t.Fatalf("terminate = %+v, want the parent conversation", terminated)
	}
}

// A child archived by the user (or another session) is not the parent's
// action: it stays out of the parent's chat, where it would read as part of
// whatever the parent was running then.
func TestTerminateByOtherCallerStaysOutOfSpawnParent(t *testing.T) {
	for name, ctx := range map[string]context.Context{
		"user":          context.Background(),
		"other session": WithActionCaller(context.Background(), "someone-else"),
	} {
		t.Run(name, func(t *testing.T) {
			svc, st, fc := actionFixture(t)
			fc.spawnRecord = domain.SessionRecord{ID: "child", ProjectID: "mer", DisplayName: "Reviewer", Harness: "codex"}
			cfg := ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, ParentSessionID: "parent", ClientRequestID: "req-spawn"}
			if _, _, _, err := svc.Spawn(context.Background(), cfg); err != nil {
				t.Fatal(err)
			}
			st.sessions["child"] = domain.SessionRecord{ID: "child", ProjectID: "mer", DisplayName: "Reviewer", CleanupGeneration: 1}
			if _, err := svc.Kill(ctx, "child"); err != nil {
				t.Fatal(err)
			}
			for _, activity := range actionsNamed(st.activities, actionSessionTerminated) {
				if activity.ConversationID == "conv-parent" {
					t.Fatalf("terminate = %+v, want nothing in the parent conversation", activity)
				}
			}
		})
	}
}

func TestRequestKillDoesNotConfirmPendingCleanup(t *testing.T) {
	svc, st, fc := actionFixture(t)
	fc.requestKillResult = &sessionmanager.KillResult{CleanupPending: true}
	result, err := svc.RequestKill(context.Background(), "mer-1")
	if err != nil || !result.CleanupPending {
		t.Fatalf("request kill = %+v, %v; want pending cleanup", result, err)
	}
	if terminated := actionsNamed(st.activities, actionSessionTerminated); len(terminated) != 0 {
		t.Fatalf("pending cleanup recorded completed termination: %+v", terminated)
	}

	fc.requestKillResult = &sessionmanager.KillResult{Freed: true}
	if _, err := svc.RequestKill(context.Background(), "mer-1"); err != nil {
		t.Fatal(err)
	}
	terminated := actionsNamed(st.activities, actionSessionTerminated)
	if len(terminated) != 1 || terminated[0].Status != domain.ActivityStatusCompleted {
		t.Fatalf("confirmed termination = %+v, want one completed action", terminated)
	}
}

func TestTerminateRenameRestoreAndClaim(t *testing.T) {
	svc, st, fc := actionFixture(t)
	ctx := context.WithValue(context.Background(), middleware.RequestIDKey, "req-1")
	if _, err := svc.Kill(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Kill(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if len(st.activities) != 1 || decodeAction(t, st.activities[0]).Action != actionSessionTerminated {
		t.Fatalf("terminate activities = %+v", st.activities)
	}

	fc.killErr = context.Canceled
	if _, err := svc.RequestKill(ctx, "mer-1"); err == nil {
		t.Fatal("expected cancel")
	}
	if len(st.activities) != 2 || st.activities[1].Status != domain.ActivityStatusCancelled {
		t.Fatalf("cancel activities = %+v", st.activities)
	}

	agentCtx := caller.With(ctx, "mer-1")
	if err := svc.Rename(agentCtx, "mer-1", "Ship"); err != nil {
		t.Fatal(err)
	}
	if err := svc.Rename(agentCtx, "mer-1", "Ship"); err != nil {
		t.Fatal(err)
	}
	renames := actionsNamed(st.activities, actionSessionRenamed)
	if len(renames) != 1 {
		t.Fatalf("renames = %+v", renames)
	}
	renamed := decodeAction(t, renames[0])
	if renamed.PreviousDisplayName != "Reviewer" || renamed.DisplayName != "Ship" || renamed.Href != "" {
		t.Fatalf("rename detail = %+v", renamed)
	}

	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", DisplayName: "Ship", CleanupGeneration: 4,
	}
	fc.restoreResult = sessionmanager.RestoreResult{Session: domain.SessionRecord{ID: "mer-1", ProjectID: "mer", DisplayName: "Ship", CleanupGeneration: 4}}
	if _, err := svc.Restore(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Restore(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if len(actionsNamed(st.activities, actionSessionRestored)) != 1 {
		t.Fatalf("restores = %+v", st.activities)
	}

	svc.recordClaimed(ctx, "mer-1", domain.PullRequest{URL: "https://github.com/acme/repo/pull/7", Number: 7, Title: "Readable actions"}, domain.ActivityStatusCompleted, nil)
	svc.recordClaimed(ctx, "mer-1", domain.PullRequest{URL: "https://github.com/acme/repo/pull/7", Number: 7, Title: "Readable actions"}, domain.ActivityStatusCompleted, nil)
	failedCtx := context.WithValue(ctx, middleware.RequestIDKey, "req-claim-bad")
	svc.recordClaimed(failedCtx, "mer-1", domain.PullRequest{URL: "javascript:alert(1)", Number: 8, Title: "bad"}, domain.ActivityStatusFailed, errors.New("no"))
	claims := actionsNamed(st.activities, actionPullRequestClaimed)
	if len(claims) != 2 {
		t.Fatalf("claims = %d", len(claims))
	}
	safe := decodeAction(t, claims[0])
	if safe.Href != "https://github.com/acme/repo/pull/7" || safe.PRNumber != 7 {
		t.Fatalf("claim = %+v", safe)
	}
	if decodeAction(t, claims[1]).Href != "" {
		t.Fatalf("unsafe href stored: %+v", decodeAction(t, claims[1]))
	}
}

func TestFailedReclaimKeepsConfirmedClaim(t *testing.T) {
	svc, st, _ := actionFixture(t)
	ctx := context.Background()
	pr := domain.PullRequest{URL: "https://github.com/acme/repo/pull/7", Number: 7, Title: "Readable actions"}
	svc.recordClaimed(ctx, "mer-1", pr, domain.ActivityStatusCompleted, nil)
	failedCtx := context.WithValue(ctx, middleware.RequestIDKey, "req-reclaim")
	svc.recordClaimed(failedCtx, "mer-1", pr, domain.ActivityStatusFailed, ErrPRNotOpen)
	claims := actionsNamed(st.activities, actionPullRequestClaimed)
	if len(claims) != 2 {
		t.Fatalf("claims = %d, want 2", len(claims))
	}
	if claims[0].Status != domain.ActivityStatusCompleted {
		t.Fatalf("confirmed claim settled as %q", claims[0].Status)
	}
	if claims[1].Status != domain.ActivityStatusFailed {
		t.Fatalf("failed reclaim status = %q", claims[1].Status)
	}
}

func TestClaimAdmissionRejectionsWriteNoAction(t *testing.T) {
	svc, st, _ := actionFixture(t)
	rec := st.sessions["mer-1"]
	rec.Metadata.WorkspacePath = "/ws/mer-1"
	st.sessions["mer-1"] = rec
	project := st.projects["mer"]
	project.RepoOriginURL = "https://github.com/acme/repo"
	st.projects["mer"] = project
	ctx := context.WithValue(context.Background(), middleware.RequestIDKey, "req-claim-admission")

	if _, err := svc.ClaimPR(ctx, "mer-1", "https://github.com/other/repo/pull/7", ClaimPROptions{}); !errors.Is(err, ErrProjectMismatch) {
		t.Fatalf("repository mismatch = %v, want ErrProjectMismatch", err)
	}
	if _, err := svc.ClaimPR(ctx, "mer-1", "https://github.com/acme/repo/pull/7", ClaimPROptions{}); !errors.Is(err, ErrSCMUnavailable) {
		t.Fatalf("missing SCM = %v, want ErrSCMUnavailable", err)
	}
	if got := actionsNamed(st.activities, actionPullRequestClaimed); len(got) != 0 {
		t.Fatalf("preflight rejections wrote claim actions: %+v", got)
	}

	started := NewWithDeps(Deps{Store: st, SCM: fakeSCM{fetchErr: ports.ErrSCMNotFound}, PRClaimer: &fakePRClaimer{}})
	if _, err := started.ClaimPR(ctx, "mer-1", "https://github.com/acme/repo/pull/7", ClaimPROptions{}); !errors.Is(err, ErrPRNotFound) {
		t.Fatalf("attempted claim = %v, want ErrPRNotFound", err)
	}
	if got := actionsNamed(st.activities, actionPullRequestClaimed); len(got) != 1 || got[0].Status != domain.ActivityStatusFailed {
		t.Fatalf("attempted claim actions = %+v, want one failure", got)
	}
}

func TestRenameCycleKeepsEachMutation(t *testing.T) {
	svc, st, _ := actionFixture(t)
	ctx := caller.With(context.Background(), "mer-1")
	for _, name := range []string{"Ship", "Reviewer", "Ship"} {
		if err := svc.Rename(ctx, "mer-1", name); err != nil {
			t.Fatal(err)
		}
	}
	renames := actionsNamed(st.activities, actionSessionRenamed)
	if len(renames) != 3 {
		t.Fatalf("renames = %d, want 3", len(renames))
	}
	last := decodeAction(t, renames[2])
	if last.PreviousDisplayName != "Reviewer" || last.DisplayName != "Ship" {
		t.Fatalf("last rename = %+v", last)
	}
	if err := svc.Rename(ctx, "mer-1", "Ship"); err != nil {
		t.Fatal(err)
	}
	if len(actionsNamed(st.activities, actionSessionRenamed)) != 3 {
		t.Fatal("unchanged rename created another activity")
	}
}

func TestHumanRenameWritesNoAction(t *testing.T) {
	svc, st, _ := actionFixture(t)
	ctx := context.WithValue(context.Background(), middleware.RequestIDKey, "req-human-rename")
	if err := svc.Rename(ctx, "mer-1", "Rules implementation"); err != nil {
		t.Fatal(err)
	}
	if got := actionsNamed(st.activities, actionSessionRenamed); len(got) != 0 {
		t.Fatalf("human rename wrote activities: %+v", got)
	}
}

func TestAgentRenameOfSpawnedChildRecordsOnParentWithLink(t *testing.T) {
	svc, st, fc := actionFixture(t)
	fc.spawnRecord = domain.SessionRecord{ID: "child", ProjectID: "mer", DisplayName: "Reviewer", Harness: "codex"}
	cfg := ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, ParentSessionID: "parent", ClientRequestID: "req-spawn"}
	if _, _, _, err := svc.Spawn(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	st.sessions["child"] = domain.SessionRecord{ID: "child", ProjectID: "mer", DisplayName: "Reviewer"}

	// An unrelated caller cannot inject a rename activity into another session.
	if err := svc.Rename(caller.With(context.Background(), "mer-1"), "child", "Temp"); err != nil {
		t.Fatal(err)
	}
	if got := actionsNamed(st.activities, actionSessionRenamed); len(got) != 0 {
		t.Fatalf("unrelated caller wrote rename activities: %+v", got)
	}

	if err := svc.Rename(caller.With(context.Background(), "parent"), "child", "Rules implementation"); err != nil {
		t.Fatal(err)
	}
	renames := actionsNamed(st.activities, actionSessionRenamed)
	if len(renames) != 1 {
		t.Fatalf("renames = %+v, want 1", renames)
	}
	if renames[0].ConversationID != "conv-parent" {
		t.Fatalf("conversation = %s, want conv-parent", renames[0].ConversationID)
	}
	detail := decodeAction(t, renames[0])
	if detail.SourceSessionID != "parent" || detail.TargetSessionID != "child" || detail.Href != "ao://sessions/mer/child" {
		t.Fatalf("detail = %+v", detail)
	}
}

func TestActionErrorTextUsesAPIMessage(t *testing.T) {
	if got := actionErrorText(ErrPRNotOpen); got != "PR is not open" {
		t.Fatalf("error text = %q", got)
	}
	if got := actionErrorText(errors.New("plain failure")); got != "plain failure" {
		t.Fatalf("error text = %q", got)
	}
}

func TestStandaloneSessionHref(t *testing.T) {
	got := sessionActionHref("", "standalone-1")
	if got != "ao://sessions/__standalone__/standalone-1" {
		t.Fatalf("href = %q", got)
	}
	if safeActionHref(got) != got {
		t.Fatalf("href rejected: %q", got)
	}
}

func decodeAction(t *testing.T, activity domain.ConversationActivity) actionDetail {
	t.Helper()
	var detail actionDetail
	if err := json.Unmarshal(activity.Detail, &detail); err != nil {
		t.Fatal(err)
	}
	return detail
}

func actionsNamed(activities []domain.ConversationActivity, action string) []domain.ConversationActivity {
	var matched []domain.ConversationActivity
	for _, activity := range activities {
		var detail actionDetail
		if json.Unmarshal(activity.Detail, &detail) != nil {
			continue
		}
		if detail.Action == action {
			matched = append(matched, activity)
		}
	}
	return matched
}

func TestActionJoinsTheCallersRunningTurn(t *testing.T) {
	spawn := func(t *testing.T, ctx context.Context, running []string) domain.ConversationActivity {
		t.Helper()
		svc, st, fc := actionFixture(t)
		st.runningTurns = map[string][]string{"conv-parent": running}
		fc.spawnRecord = domain.SessionRecord{ID: "child", ProjectID: "mer", Harness: "codex"}
		cfg := ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, ParentSessionID: "parent", ClientRequestID: "req"}
		if _, _, _, err := svc.Spawn(ctx, cfg); err != nil {
			t.Fatal(err)
		}
		if len(st.activities) != 1 {
			t.Fatalf("activities = %+v", st.activities)
		}
		return st.activities[0]
	}
	if got := spawn(t, caller.With(context.Background(), "parent"), []string{"turn-1"}).TurnID; got != "turn-1" {
		t.Fatalf("own command: turn = %q, want turn-1", got)
	}
	// A desktop click, another session's command, or overlapping turns stay on their own.
	if got := spawn(t, context.Background(), []string{"turn-1"}).TurnID; got != "" {
		t.Fatalf("no caller: turn = %q", got)
	}
	if got := spawn(t, caller.With(context.Background(), "mer-1"), []string{"turn-1"}).TurnID; got != "" {
		t.Fatalf("other caller: turn = %q", got)
	}
	if got := spawn(t, caller.With(context.Background(), "parent"), []string{"turn-1", "turn-2"}).TurnID; got != "" {
		t.Fatalf("two running turns: turn = %q", got)
	}
	if got := spawn(t, caller.With(context.Background(), "parent"), nil).TurnID; got != "" {
		t.Fatalf("idle: turn = %q", got)
	}
}

// A PR the agent's command opened belongs to that command's turn, although the
// claim runs in the background with no caller, and whether or not the SCM
// observer or the agent itself attached the PR first. The agent claiming its
// own PR adds no row, before or after, and nor does a claim from the desktop.
// An attached PR that is older than the session, or not confirmed as the
// signed-in account's, was only named by the output, so it is not shown as
// created.
func TestCreatedPRJoinsTheTurnThatOpenedIt(t *testing.T) {
	const prURL = "https://github.com/acme/repo/pull/7"
	started := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name, author             string
		attached, older, unshown bool
		claimedFirst             domain.SessionID
	}{
		{name: "not attached", author: "operator"},
		{name: "attached by branch", author: "operator", attached: true},
		{name: "claimed by the agent first", author: "operator", attached: true, claimedFirst: "mer-1"},
		{name: "claimed on the desktop first", author: "operator", attached: true, claimedFirst: "desktop"},
		{name: "older than the session", author: "operator", attached: true, older: true, unshown: true},
		{name: "by another account", author: "someone-else", attached: true, unshown: true},
		{name: "by an unknown author", attached: true, unshown: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, st, _ := actionFixture(t)
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", RepoOriginURL: "https://github.com/acme/repo"}
			rec := st.sessions["mer-1"]
			rec.Kind, rec.Metadata.WorkspacePath, rec.CreatedAt = domain.KindWorker, "/ws/mer-1", started
			st.sessions["mer-1"] = rec
			st.runningTurns = map[string][]string{"conv-mer": {"turn-1"}}
			createdAt := started.Add(time.Hour)
			if tc.older {
				createdAt = started.Add(-time.Hour)
			}
			if tc.attached {
				st.prs = map[domain.SessionID][]domain.PullRequest{"mer-1": {{URL: prURL, SessionID: "mer-1", Number: 7, Author: tc.author, CreatedAtProvider: createdAt}}}
			}
			obs := ports.SCMObservation{Fetched: true, Provider: "github", Host: "github.com", Repo: "acme/repo", PR: ports.SCMPRObservation{URL: prURL, Number: 7, Author: tc.author, CreatedAtProvider: createdAt}}
			scm := &branchListSCM{fakeSCM: fakeSCM{obs: obs}, signedIn: &signedIn{identity: ports.SCMIdentity{Login: "operator", Human: true}}}
			svc := NewWithDeps(Deps{Store: st, PRClaimer: &fakePRClaimer{}, SCM: scm})
			claim := func(by domain.SessionID) {
				t.Helper()
				if _, err := svc.ClaimPR(caller.With(context.Background(), string(by)), "mer-1", prURL, ClaimPROptions{}); err != nil {
					t.Fatal(err)
				}
			}
			if tc.claimedFirst != "" {
				claim(tc.claimedFirst)
			}
			svc.runBackground = func(work func()) {
				// The turn can end before the claim does.
				st.runningTurns = nil
				work()
			}
			svc.ClaimCreatedPRs("mer-1", []string{prURL})
			if tc.unshown {
				if len(st.activities) != 0 {
					t.Fatalf("activities = %+v, want none", st.activities)
				}
				return
			}
			claim("mer-1")
			if len(st.activities) != 1 {
				t.Fatalf("activities = %+v, want one", st.activities)
			}
			detail := decodeAction(t, st.activities[0])
			if st.activities[0].TurnID != "turn-1" || detail.Action != actionPullRequestCreated || detail.Href != prURL || detail.PRNumber != 7 {
				t.Fatalf("turn = %q, detail = %+v", st.activities[0].TurnID, detail)
			}
		})
	}
}

// A routine's hidden worker is marked on its spawn, so the chat hides it by that flag, never by its name.
func TestSpawnMarksARoutineWorker(t *testing.T) {
	for _, tc := range []struct {
		output domain.RequestedOutput
		want   bool
	}{{domain.RequestedOutputRoutine, true}, {"", false}} {
		svc, st, fc := actionFixture(t)
		fc.spawnRecord = domain.SessionRecord{ID: "child", ProjectID: "mer", DisplayName: "Routine: dependency bump", Harness: "codex"}
		cfg := ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: "codex", ParentSessionID: "parent", ClientRequestID: "req", RequestedOutput: tc.output}
		if _, _, _, err := svc.Spawn(context.Background(), cfg); err != nil {
			t.Fatal(err)
		}
		if len(st.activities) != 1 {
			t.Fatalf("output %q: activities = %d", tc.output, len(st.activities))
		}
		if got := decodeAction(t, st.activities[0]).Routine; got != tc.want {
			t.Fatalf("output %q: routine = %v, want %v", tc.output, got, tc.want)
		}
	}
}

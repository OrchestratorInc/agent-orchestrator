package session

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/lifecycle"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

func TestSessionListDerivesKanbanColumn(t *testing.T) {
	for _, tt := range []struct {
		name    string
		record  domain.SessionRecord
		pr      *domain.PRFacts
		runs    []domain.CurrentHeadReviewRun
		want    domain.KanbanColumn
		wantPRs bool
	}{
		{
			name:   "no pr with its agent stopped needs attention",
			record: domain.SessionRecord{ID: "mer-1", ProjectID: "mer"},
			want:   domain.KanbanNeedsAttention,
		},
		{
			name:   "no pr with its agent working is working",
			record: domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Activity: domain.Activity{State: domain.ActivityActive}},
			want:   domain.KanbanBuilding,
		},
		{
			name:   "terminated archives",
			record: domain.SessionRecord{ID: "mer-1", ProjectID: "mer", IsTerminated: true},
			pr:     &domain.PRFacts{URL: "pr1", HeadSHA: "head1"},
			want:   domain.KanbanArchive,
		},
		{
			name:   "a running current-head pass is ao validation work",
			record: domain.SessionRecord{ID: "mer-1", ProjectID: "mer"},
			pr:     &domain.PRFacts{URL: "pr1", HeadSHA: "head1"},
			runs:   []domain.CurrentHeadReviewRun{{PRURL: "pr1", Status: domain.ReviewRunRunning}},
			want:   domain.KanbanValidating,
		},
		{
			name:   "a finished pass with auto review off leaves a clean pr ready to merge",
			record: domain.SessionRecord{ID: "mer-1", ProjectID: "mer"},
			pr:     &domain.PRFacts{URL: "pr1", HeadSHA: "head1"},
			runs: []domain.CurrentHeadReviewRun{
				{PRURL: "pr1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved},
			},
			want: domain.KanbanReady,
		},
		{
			name:   "auto review keeps a changes-requested head validating, even without auto-inject",
			record: domain.SessionRecord{ID: "mer-1", ProjectID: "mer", AutoReviewEnabled: true},
			pr:     &domain.PRFacts{URL: "pr1", HeadSHA: "head1"},
			runs: []domain.CurrentHeadReviewRun{
				{PRURL: "pr1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictChangesRequested},
			},
			want: domain.KanbanValidating,
		},
		{
			name:   "a failed auto review keeps a mergeable pr validating",
			record: domain.SessionRecord{ID: "mer-1", ProjectID: "mer", AutoReviewEnabled: true},
			pr: &domain.PRFacts{
				URL: "pr1", HeadSHA: "head1", Mergeability: domain.MergeMergeable,
			},
			runs: []domain.CurrentHeadReviewRun{
				{PRURL: "pr1", Status: domain.ReviewRunFailed},
			},
			want: domain.KanbanValidating,
		},
		{
			name:   "a human approval on a blocked pr is ready",
			record: domain.SessionRecord{ID: "mer-1", ProjectID: "mer"},
			pr: &domain.PRFacts{
				URL: "pr1", HeadSHA: "head1", Review: domain.ReviewApproved,
				Mergeability: domain.MergeBlocked, ExternalApproved: true,
			},
			want: domain.KanbanReady,
		},
		{
			name:   "a mergeable pr stacked on an open pr stays ready to merge, waiting on its base",
			record: domain.SessionRecord{ID: "mer-1", ProjectID: "mer"},
			pr: &domain.PRFacts{
				URL: "pr1", HeadSHA: "head1", Mergeability: domain.MergeMergeable,
				CI: domain.CIPassing, StackParent: 8277,
			},
			want: domain.KanbanReady,
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			st := newFakeStore()
			st.sessions[tt.record.ID] = tt.record
			if tt.pr != nil {
				st.pr[tt.record.ID] = *tt.pr
			}
			st.reviewRuns[tt.record.ID] = tt.runs

			list, err := (&Service{store: st}).List(context.Background(), ListFilter{ProjectID: "mer"})
			if err != nil {
				t.Fatal(err)
			}
			if len(list) != 1 || list[0].KanbanColumn != tt.want {
				t.Fatalf("kanban column = %+v, want %q", list, tt.want)
			}
		})
	}
}

// A review pass recorded against an older commit is filtered out in SQL, so the
// service must not treat it as current-head validation work.
func TestSessionKanbanIgnoresPassesForAnEarlierHead(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", AutoReviewEnabled: true}
	st.pr["mer-1"] = domain.PRFacts{URL: "pr1", HeadSHA: "head2"}
	// The store returns nothing: the stale head1 pass never reaches the reducer.
	st.reviewRuns["mer-1"] = nil

	got, err := (&Service{store: st}).Get(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if got.KanbanColumn != domain.KanbanValidating {
		t.Fatalf("kanban column = %q, want %q for a fresh unreviewed head", got.KanbanColumn, domain.KanbanValidating)
	}
}

func TestSessionListDerivesDisplayStatus(t *testing.T) {
	for _, tt := range []struct {
		name   string
		record domain.SessionRecord
		pr     *domain.PRFacts
		runs   []domain.CurrentHeadReviewRun
		want   domain.DisplayStatus
	}{
		{
			name: "a working session with no pr reports the worker",
			record: domain.SessionRecord{
				ID: "mer-1", ProjectID: "mer",
				Activity: domain.Activity{State: domain.ActivityActive},
			},
			want: contract.DisplayWorking,
		},
		{
			name:   "terminated is archived",
			record: domain.SessionRecord{ID: "mer-1", ProjectID: "mer", IsTerminated: true},
			pr:     &domain.PRFacts{URL: "pr1", HeadSHA: "head1"},
			want:   contract.DisplayTerminated,
		},
		{
			name:   "a pass in flight is reviewing",
			record: domain.SessionRecord{ID: "mer-1", ProjectID: "mer"},
			pr:     &domain.PRFacts{URL: "pr1", HeadSHA: "head1"},
			runs:   []domain.CurrentHeadReviewRun{{PRURL: "pr1", Status: domain.ReviewRunRunning}},
			want:   contract.DisplayReviewing,
		},
		{
			name:   "a cancelled pass is reported as cancelled",
			record: domain.SessionRecord{ID: "mer-1", ProjectID: "mer", AutoReviewEnabled: true},
			pr:     &domain.PRFacts{URL: "pr1", HeadSHA: "head1"},
			runs:   []domain.CurrentHeadReviewRun{{PRURL: "pr1", Status: domain.ReviewRunCancelled}},
			want:   contract.DisplayReviewCancelled,
		},
		{
			name:   "a failed pass with retries left is retrying",
			record: domain.SessionRecord{ID: "mer-1", ProjectID: "mer", AutoReviewEnabled: true},
			pr:     &domain.PRFacts{URL: "pr1", HeadSHA: "head1"},
			runs:   []domain.CurrentHeadReviewRun{{PRURL: "pr1", Status: domain.ReviewRunFailed, FailedAutoRuns: 1}},
			want:   contract.DisplayRetryingReview,
		},
		{
			name:   "a failed pass at the retry limit has failed",
			record: domain.SessionRecord{ID: "mer-1", ProjectID: "mer", AutoReviewEnabled: true},
			pr:     &domain.PRFacts{URL: "pr1", HeadSHA: "head1"},
			runs: []domain.CurrentHeadReviewRun{{
				PRURL: "pr1", Status: domain.ReviewRunFailed, FailedAutoRuns: domain.AutoReviewFailedRetryLimit,
			}},
			want: contract.DisplayReviewFailed,
		},
		{
			name: "failing checks on the current head are being fixed",
			record: domain.SessionRecord{
				ID: "mer-1", ProjectID: "mer", AutoInjectCI: true,
				Activity: domain.Activity{State: domain.ActivityActive},
			},
			pr: &domain.PRFacts{
				URL: "pr1", HeadSHA: "head1",
				CI: domain.CIFailing,
			},
			want: contract.DisplayFixingCI,
		},
		{
			name:   "a merged pr reports the merge",
			record: domain.SessionRecord{ID: "mer-1", ProjectID: "mer"},
			pr:     &domain.PRFacts{URL: "pr1", HeadSHA: "head1", Merged: true},
			want:   contract.DisplayMerged,
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			st := newFakeStore()
			st.sessions[tt.record.ID] = tt.record
			if tt.pr != nil {
				st.pr[tt.record.ID] = *tt.pr
			}
			st.reviewRuns[tt.record.ID] = tt.runs

			got, err := (&Service{store: st}).Get(context.Background(), tt.record.ID)
			if err != nil {
				t.Fatal(err)
			}
			if got.DisplayStatus != tt.want {
				t.Fatalf("display status = %q, want %q", got.DisplayStatus, tt.want)
			}
		})
	}
}

// A reviewer's changes request leaves the worker a change to make, so the PR
// is validating rather than waiting on a person's approval.
func TestSessionKanbanExternalChangesAreValidating(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", AutoInjectReview: true,
		Activity: domain.Activity{State: domain.ActivityActive},
	}
	st.pr["mer-1"] = domain.PRFacts{
		URL: "pr1", HeadSHA: "head1", Review: domain.ReviewChangesRequest, ExternalChangesRequested: true,
	}

	got, err := (&Service{store: st}).Get(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	// The worker is on it right now, so the card is in the working lane.
	if got.KanbanColumn != domain.KanbanBuilding {
		t.Fatalf("kanban column = %q, want %q", got.KanbanColumn, domain.KanbanBuilding)
	}
	if got.DisplayStatus != contract.DisplayAddressingComments {
		t.Fatalf("display status = %q, want %q", got.DisplayStatus, contract.DisplayAddressingComments)
	}
}

// An open thread only bots wrote (here Copilot, answered by a GitHub App
// account) still holds a PR out of ready to merge.
func TestSessionKanbanBotOnlyUnresolvedThreadHoldsPROutOfReady(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer"}
	st.pr["mer-1"] = domain.PRFacts{
		URL: "pr1", HeadSHA: "head1", CI: domain.CIPassing, Mergeability: domain.MergeBlocked,
		Review: domain.ReviewNone, UnresolvedThreads: true,
	}

	got, err := (&Service{store: st}).Get(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if got.KanbanColumn != domain.KanbanValidating || got.DisplayStatus != contract.DisplayCommented {
		t.Fatalf("presentation = %q/%q, want %q/%q", got.KanbanColumn, got.DisplayStatus, domain.KanbanValidating, contract.DisplayCommented)
	}
}

type fakeFollowUpPlanner map[string]domain.FollowUpPlan

func (f fakeFollowUpPlanner) FollowUpPlan(prURL string) (domain.FollowUpPlan, bool) {
	plan, ok := f[prURL]
	return plan, ok
}

// The card of an idle agent with open PR work says when AO's follow-up sweep
// next acts, read from the sweep's plan.
func TestSessionKanbanNextStepReadsTheFollowUpPlan(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", AutoInjectCI: true, Activity: domain.Activity{State: domain.ActivityIdle}}
	st.pr["mer-1"] = domain.PRFacts{URL: "pr1", HeadSHA: "head1", CI: domain.CIPassing, Mergeability: domain.MergeConflicting}
	svc := &Service{store: st}
	svc.SetFollowUpPlanner(fakeFollowUpPlanner{"pr1": {DueAt: time.Now().Add(16 * time.Minute), Reminders: 2}})
	got, err := svc.Get(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(got.NextStep, "Follow-up due ") || !strings.HasSuffix(got.NextStep, "(reminded 2 of 3)") {
		t.Fatalf("next step = %q, want the sweep's next follow-up", got.NextStep)
	}
}

// A PR waiting on another to merge says which, whose it is and what holds
// it, and the card links it.
func TestSessionKanbanNextStepNamesTheDependencyItWaitsOn(t *testing.T) {
	st := newFakeStore()
	st.sessions["immybot-467"] = domain.SessionRecord{ID: "immybot-467", ProjectID: "immybot", AutoInjectCI: true, Activity: domain.Activity{State: domain.ActivityIdle}}
	st.pr["immybot-467"] = domain.PRFacts{URL: "pr/11960", HeadSHA: "head1", CI: domain.CIPassing, Draft: true}
	svc := &Service{store: st}
	svc.SetFollowUpPlanner(fakeFollowUpPlanner{"pr/11960": {WaitingOn: []domain.PRDependency{
		{Number: 11855, URL: "pr/11855", SessionID: "immybot-459", Blocker: "needs your approval"},
	}}})
	got, err := svc.Get(context.Background(), "immybot-467")
	if err != nil {
		t.Fatal(err)
	}
	want := []domain.NextStepLink{{Text: "#11855", URL: "pr/11855"}, {Text: "immybot-459", Session: "immybot-459"}}
	if got.NextStep != "Waiting on #11855 (immybot-459), which needs your approval" || !reflect.DeepEqual(got.NextStepLinks, want) {
		t.Fatalf("next step = %q, links %+v, want #11855 and immybot-459 named and linked", got.NextStep, got.NextStepLinks)
	}
}

// A clean PR stacked on another session's open PR waits on it to land: the
// card names that PR and its session, and links both. A parent in the card's
// own session is not named as another's.
func TestSessionKanbanNextStepLinksTheStackParentAndItsSession(t *testing.T) {
	for _, tc := range []struct {
		name, owner, step string
		links             []domain.NextStepLink
	}{
		{"another session's parent", "immybot-497", "Waiting on #11991 (immybot-497) to land",
			[]domain.NextStepLink{{Text: "#11991", URL: "pr/11991"}, {Text: "immybot-497", Session: "immybot-497"}}},
		{"its own parent", "immybot-485", "Waiting on #11991 to land", []domain.NextStepLink{{Text: "#11991", URL: "pr/11991"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.sessions["immybot-485"] = domain.SessionRecord{ID: "immybot-485", ProjectID: "immybot", Activity: domain.Activity{State: domain.ActivityIdle}}
			st.pr["immybot-485"] = domain.PRFacts{URL: "pr/11992", HeadSHA: "head1", CI: domain.CIPassing, Mergeability: domain.MergeMergeable,
				StackParent: 11991, StackParentURL: "pr/11991", StackParentSession: domain.SessionID(tc.owner)}
			got, err := (&Service{store: st}).Get(context.Background(), "immybot-485")
			if err != nil {
				t.Fatal(err)
			}
			if got.NextStep != tc.step || !reflect.DeepEqual(got.NextStepLinks, tc.links) {
				t.Fatalf("next step = %q, links %+v; want %q, %+v", got.NextStep, got.NextStepLinks, tc.step, tc.links)
			}
		})
	}
}

// A stacked PR whose parent is still moving says it waits on the parent to
// settle, from the sweep's plan.
func TestSessionKanbanNextStepWaitsOnAMovingStackParent(t *testing.T) {
	st := newFakeStore()
	st.sessions["immybot-462"] = domain.SessionRecord{ID: "immybot-462", ProjectID: "immybot", AutoInjectCI: true, Activity: domain.Activity{State: domain.ActivityIdle}}
	st.pr["immybot-462"] = domain.PRFacts{URL: "pr/11873", HeadSHA: "child-1", CI: domain.CIPassing, Mergeability: domain.MergeConflicting}
	svc := &Service{store: st}
	svc.SetFollowUpPlanner(fakeFollowUpPlanner{"pr/11873": {ParentSettling: domain.ParentSettling{Number: 11484, URL: "pr/11484", SessionID: "immybot-347", Reason: "CI running"}}})
	got, err := svc.Get(context.Background(), "immybot-462")
	if err != nil {
		t.Fatal(err)
	}
	links := []domain.NextStepLink{{Text: "#11484", URL: "pr/11484"}, {Text: "immybot-347", Session: "immybot-347"}}
	if got.NextStep != "Waiting on #11484 (immybot-347) to settle (CI running), then rebase" || !reflect.DeepEqual(got.NextStepLinks, links) {
		t.Fatalf("next step = %q, links %+v; want it waiting on #11484 of immybot-347 to settle, both linked", got.NextStep, got.NextStepLinks)
	}
}

// immybot-365: threads the agent answered and the reviewer left open wait on
// a person, so the card is not left in Validating with nothing moving it.
func TestSessionKanbanThreadsTheAgentAnsweredNeedAttention(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", AutoInjectReview: true}
	st.pr["mer-1"] = domain.PRFacts{
		URL: "pr1", HeadSHA: "head1", CI: domain.CIPassing, Mergeability: domain.MergeBlocked,
		Review: domain.ReviewNone, UnresolvedThreads: true, ThreadsAnswered: true,
	}
	got, err := (&Service{store: st}).Get(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if got.KanbanColumn != domain.KanbanNeedsAttention || got.DisplayStatus != contract.DisplayCommented {
		t.Fatalf("presentation = %q/%q, want %q/%q", got.KanbanColumn, got.DisplayStatus, domain.KanbanNeedsAttention, contract.DisplayCommented)
	}
}

// Unresolved review threads (the THREADS count, AO's own included) hold a PR
// out of review until someone resolves them.
func TestSessionKanbanUnresolvedThreadsHoldPROutOfReview(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer",
	}
	st.pr["mer-1"] = domain.PRFacts{
		URL: "pr1", HeadSHA: "head1", CI: domain.CIPassing, ReviewComments: true,
	}

	got, err := (&Service{store: st}).Get(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if got.KanbanColumn != domain.KanbanValidating {
		t.Fatalf("kanban column = %q, want %q", got.KanbanColumn, domain.KanbanValidating)
	}
	if got.DisplayStatus != contract.DisplayCommented {
		t.Fatalf("display status = %q, want %q", got.DisplayStatus, contract.DisplayCommented)
	}
}

func TestSessionGetInfersArtifactOutputAndPlacesItsWorkingAgent(t *testing.T) {
	artifactDir := t.TempDir()
	writeArtifact := func(rel, content string) {
		t.Helper()
		path := filepath.Join(artifactDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", filepath.Dir(path), err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatalf("write %s: %v", path, err)
		}
	}
	writeArtifact("a/index.html", "<html><body>artifact</body></html>")
	writeArtifact("b/readme.md", "# artifact\n")
	writeArtifact("c/output.txt", "plain text\n")

	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID:        "mer-1",
		ProjectID: "mer",
		Activity:  domain.Activity{State: domain.ActivityActive},
		Metadata:  domain.SessionMetadata{ArtifactDir: artifactDir},
		// OutputType is the persisted column lifecycle.Manager.
		// ReconcileSessionOutputType maintains; Get() no longer re-derives it
		// from the live artifact scan, so it must be set here directly for
		// Kanban placement to see it as artifact output.
		OutputType: domain.SessionOutputArtifact,
	}

	got, err := (&Service{store: st}).Get(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if got.OutputType != domain.SessionOutputArtifact {
		t.Fatalf("outputType = %q, want %q", got.OutputType, domain.SessionOutputArtifact)
	}
	// Its agent is working, so it is in the working lane.
	if got.KanbanColumn != domain.KanbanBuilding {
		t.Fatalf("kanban column = %q, want %q", got.KanbanColumn, domain.KanbanBuilding)
	}
	if got.DisplayStatus != contract.DisplayWorking {
		t.Fatalf("display status = %q, want %q", got.DisplayStatus, contract.DisplayWorking)
	}
	if len(got.ArtifactFiles) != 3 {
		t.Fatalf("artifact files = %+v, want 3 inferred files", got.ArtifactFiles)
	}
	if got.ArtifactFiles[0].Path != "a/index.html" || got.ArtifactFiles[0].Kind != domain.SessionArtifactHTML {
		t.Fatalf("first artifact = %+v, want html artifact", got.ArtifactFiles[0])
	}
	if got.ArtifactFiles[1].Path != "b/readme.md" || got.ArtifactFiles[1].Kind != domain.SessionArtifactMarkdown {
		t.Fatalf("second artifact = %+v, want markdown artifact", got.ArtifactFiles[1])
	}
	if got.ArtifactFiles[2].Path != "c/output.txt" || got.ArtifactFiles[2].Kind != domain.SessionArtifactGeneric {
		t.Fatalf("third artifact = %+v, want generic file artifact", got.ArtifactFiles[2])
	}
}

func TestSessionGetUsesLatestCurrentHeadRunPerHarness(t *testing.T) {
	st := newSQLiteKanbanTestStore(t)
	ctx := context.Background()
	seedKanbanTestProject(t, st, "mer")
	now := time.Now().UTC().Truncate(time.Second)

	rec, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID:         "mer",
		Kind:              domain.KindWorker,
		Harness:           domain.HarnessClaudeCode,
		AutoReviewEnabled: true,
		AutoInjectReview:  true,
		CreatedAt:         now,
		UpdatedAt:         now,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.WriteSCMObservation(ctx, domain.PullRequest{
		URL: "pr/1", SessionID: rec.ID, Number: 1, HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
	}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertReview(ctx, domain.Review{
		ID: "rev", SessionID: rec.ID, ProjectID: "mer", Harness: "claude-code",
		PRURL: "pr/1", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	insert := func(id string, createdAt time.Time, verdict domain.ReviewVerdict) {
		t.Helper()
		if err := st.InsertReviewRun(ctx, domain.ReviewRun{
			ID: id, ReviewID: "rev", SessionID: rec.ID, Harness: "claude-code",
			PRURL: "pr/1", TargetSHA: "head1", Status: domain.ReviewRunCompleted,
			Verdict: verdict, CreatedAt: createdAt, AutoInjectReview: true,
		}); err != nil {
			t.Fatalf("insert %s: %v", id, err)
		}
	}
	insert("old", now, domain.VerdictChangesRequested)
	insert("new", now.Add(time.Second), domain.VerdictApproved)

	got, err := (&Service{store: st}).Get(ctx, rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.KanbanColumn != domain.KanbanReady {
		t.Fatalf("kanban column = %q, want %q after approved rerun on same head", got.KanbanColumn, domain.KanbanReady)
	}
	if got.DisplayStatus != contract.DisplayNeedsApproval {
		t.Fatalf("display status = %q, want %q after approved rerun on same head", got.DisplayStatus, contract.DisplayNeedsApproval)
	}
}

// The store counts every failed auto pass on the current head, not just the
// latest one per harness, so the board knows when auto review stops retrying.
func TestSessionGetCountsFailedAutoReviewPassesOnTheCurrentHead(t *testing.T) {
	st := newSQLiteKanbanTestStore(t)
	ctx := context.Background()
	seedKanbanTestProject(t, st, "mer")
	now := time.Now().UTC().Truncate(time.Second)

	rec, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID:         "mer",
		Kind:              domain.KindWorker,
		Harness:           domain.HarnessClaudeCode,
		AutoReviewEnabled: true,
		CreatedAt:         now,
		UpdatedAt:         now,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.WriteSCMObservation(ctx, domain.PullRequest{
		URL: "pr/1", SessionID: rec.ID, Number: 1, HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
	}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertReview(ctx, domain.Review{
		ID: "rev", SessionID: rec.ID, ProjectID: "mer", Harness: "claude-code",
		PRURL: "pr/1", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	failAuto := func(i int) {
		t.Helper()
		if err := st.InsertReviewRun(ctx, domain.ReviewRun{
			ID: fmt.Sprintf("run-%d", i), ReviewID: "rev", SessionID: rec.ID, Harness: "claude-code",
			PRURL: "pr/1", TargetSHA: "head1", Status: domain.ReviewRunFailed,
			TriggerSource: domain.ReviewTriggerAuto, CreatedAt: now.Add(time.Duration(i) * time.Second),
		}); err != nil {
			t.Fatalf("insert run %d: %v", i, err)
		}
	}
	svc := &Service{store: st}

	failAuto(1)
	got, err := svc.Get(ctx, rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.KanbanColumn != domain.KanbanValidating || got.DisplayStatus != contract.DisplayRetryingReview {
		t.Fatalf("after one failure = %q/%q, want %q/%q", got.KanbanColumn, got.DisplayStatus, domain.KanbanValidating, contract.DisplayRetryingReview)
	}

	for i := 2; i <= domain.AutoReviewFailedRetryLimit; i++ {
		failAuto(i)
	}
	got, err = svc.Get(ctx, rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.KanbanColumn != domain.KanbanValidating || got.DisplayStatus != contract.DisplayReviewFailed {
		t.Fatalf("at the retry limit = %q/%q, want %q/%q", got.KanbanColumn, got.DisplayStatus, domain.KanbanValidating, contract.DisplayReviewFailed)
	}
}

// The label must agree with the coordinator, which stops on any cancelled or
// decided pass for the head and harness, not just the latest one.
func TestSessionGetDoesNotPromiseARetryAutoReviewWillNotRun(t *testing.T) {
	for _, tc := range []struct {
		name           string
		earlierHarness domain.ReviewerHarness
		earlierStatus  domain.ReviewRunStatus
		earlierVerdict domain.ReviewVerdict
		wantDisplay    contract.DisplayStatus
	}{
		{
			name: "cancelled pass before a failed rerun", earlierHarness: "claude-code",
			earlierStatus: domain.ReviewRunCancelled, wantDisplay: contract.DisplayReviewFailed,
		},
		{
			name: "approved pass before a failed rerun", earlierHarness: "claude-code",
			earlierStatus: domain.ReviewRunCompleted, earlierVerdict: domain.VerdictApproved, wantDisplay: contract.DisplayReviewFailed,
		},
		{
			name: "changes requested before a failed rerun", earlierHarness: "claude-code",
			earlierStatus: domain.ReviewRunCompleted, earlierVerdict: domain.VerdictChangesRequested, wantDisplay: contract.DisplayReviewFailed,
		},
		{
			name: "another harness cancelled does not stop this one", earlierHarness: "codex",
			earlierStatus: domain.ReviewRunCancelled, wantDisplay: contract.DisplayRetryingReview,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newSQLiteKanbanTestStore(t)
			ctx := context.Background()
			seedKanbanTestProject(t, st, "mer")
			now := time.Now().UTC().Truncate(time.Second)
			rec, err := st.CreateSession(ctx, domain.SessionRecord{
				ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
				AutoReviewEnabled: true, CreatedAt: now, UpdatedAt: now,
			})
			if err != nil {
				t.Fatal(err)
			}
			if err := st.WriteSCMObservation(ctx, domain.PullRequest{
				URL: "pr/1", SessionID: rec.ID, Number: 1, HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
			}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
				t.Fatal(err)
			}
			harnesses := map[domain.ReviewerHarness]string{"claude-code": "rev-claude"}
			harnesses[tc.earlierHarness] = "rev-earlier"
			for harness, reviewID := range harnesses {
				if err := st.UpsertReview(ctx, domain.Review{
					ID: reviewID, SessionID: rec.ID, ProjectID: "mer", Harness: harness,
					PRURL: "pr/1", CreatedAt: now, UpdatedAt: now,
				}); err != nil {
					t.Fatal(err)
				}
			}
			for i, run := range []domain.ReviewRun{
				{ID: "earlier", ReviewID: harnesses[tc.earlierHarness], Harness: tc.earlierHarness, Status: tc.earlierStatus, Verdict: tc.earlierVerdict, TriggerSource: domain.ReviewTriggerAuto},
				{ID: "failed-rerun", ReviewID: harnesses["claude-code"], Harness: "claude-code", Status: domain.ReviewRunFailed, TriggerSource: domain.ReviewTriggerManual},
			} {
				run.SessionID, run.PRURL, run.TargetSHA = rec.ID, "pr/1", "head1"
				run.CreatedAt = now.Add(time.Duration(i) * time.Second)
				if err := st.InsertReviewRun(ctx, run); err != nil {
					t.Fatalf("insert run %s: %v", run.ID, err)
				}
			}
			svc := &Service{store: st}
			got, err := svc.Get(ctx, rec.ID)
			if err != nil {
				t.Fatal(err)
			}
			if got.KanbanColumn != domain.KanbanValidating || got.DisplayStatus != tc.wantDisplay {
				t.Fatalf("presentation = %q/%q, want %q/%q", got.KanbanColumn, got.DisplayStatus, domain.KanbanValidating, tc.wantDisplay)
			}
		})
	}
}

type kanbanRecordingMessenger struct{ messages []string }

func (m *kanbanRecordingMessenger) Send(_ context.Context, _ domain.SessionID, message string) error {
	m.messages = append(m.messages, message)
	return nil
}

// An AO review posts as COMMENT and reaches the worker only as inline comment
// nudges. Delivering them does not mean the worker is addressing them: an idle
// worker still reads "Changes requested" after the real lifecycle delivery.
func TestSessionKanbanIdleWorkerAfterAOReviewDeliveryRequestsChanges(t *testing.T) {
	st := newSQLiteKanbanTestStore(t)
	ctx := context.Background()
	seedKanbanTestProject(t, st, "mer")
	now := time.Now().UTC().Truncate(time.Second)
	rec, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		Activity: domain.Activity{State: domain.ActivityIdle}, AutoInjectReview: true,
		CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	const providerReviewID = "4876751117"
	if err := st.WriteSCMObservation(ctx, domain.PullRequest{
		URL: "pr/1", SessionID: rec.ID, Number: 1, HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
	}, nil, []domain.PullRequestReview{{
		ID: "PRR_kwDOnode", Author: "ao", State: domain.ReviewNone, TargetSHA: "head1", SubmittedAt: now,
	}}, nil, []domain.PullRequestComment{{
		ID: "PRRC_kwDOnode", ThreadID: "PRRT_kwDOnode", ReviewID: providerReviewID, Author: "ao",
		File: "a.go", Line: 1, Body: "fix this", CreatedAt: now, AutoInjectReview: true,
	}}, ports.ReviewWriteReplace); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertReview(ctx, domain.Review{
		ID: "rev", SessionID: rec.ID, ProjectID: "mer", Harness: "claude-code",
		PRURL: "pr/1", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.InsertReviewRun(ctx, domain.ReviewRun{
		ID: "current", ReviewID: "rev", SessionID: rec.ID, Harness: "claude-code",
		PRURL: "pr/1", TargetSHA: "head1", GithubReviewID: providerReviewID,
		Status: domain.ReviewRunCompleted, Verdict: domain.VerdictChangesRequested,
		AutoInjectReview: true, CreatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}

	svc := &Service{store: st}
	display := func() contract.DisplayStatus {
		t.Helper()
		got, err := svc.Get(ctx, rec.ID)
		if err != nil {
			t.Fatal(err)
		}
		return got.DisplayStatus
	}
	if got := display(); got != contract.DisplayChangesRequested {
		t.Fatalf("before delivery = %q, want %q", got, contract.DisplayChangesRequested)
	}

	messenger := &kanbanRecordingMessenger{}
	manager := lifecycle.New(st, messenger)
	if err := manager.ApplyPRObservation(ctx, rec.ID, ports.PRObservation{Fetched: true, URL: "pr/1", Review: domain.ReviewNone}); err != nil {
		t.Fatal(err)
	}
	if len(messenger.messages) != 1 {
		t.Fatalf("nudges = %v, want the one inline comment", messenger.messages)
	}
	if got := display(); got != contract.DisplayChangesRequested {
		t.Fatalf("after delivery = %q, want %q", got, contract.DisplayChangesRequested)
	}
}

func newSQLiteKanbanTestStore(t *testing.T) *sqlite.Store {
	t.Helper()
	return sqlitetest.MustOpen(t)
}

func seedKanbanTestProject(t *testing.T, st *sqlite.Store, id string) {
	t.Helper()
	if err := st.UpsertProject(context.Background(), domain.ProjectRecord{
		ID: id, Path: "/tmp/" + id, RegisteredAt: time.Now().UTC().Truncate(time.Second),
	}); err != nil {
		t.Fatalf("seed project %s: %v", id, err)
	}
}

func TestKanbanFactsCarryHumanPromptAndSettleTimes(t *testing.T) {
	t.Parallel()
	prompt := time.Date(2026, 11, 23, 19, 0, 0, 0, time.UTC)
	message := prompt.Add(time.Minute)
	merged := prompt.Add(-24 * time.Hour)

	for _, tt := range []struct {
		name string
		md   domain.SessionMetadata
		want time.Time
	}{
		{name: "never prompted", want: time.Time{}},
		{name: "a human prompt", md: domain.SessionMetadata{LatestUserPromptAt: prompt}, want: prompt},
		{name: "a newer message from another session does not count", md: domain.SessionMetadata{LatestUserPromptAt: prompt, LatestInteractionAt: message}, want: prompt},
		{name: "only a session message is not a human prompt", md: domain.SessionMetadata{LatestInteractionAt: message}, want: time.Time{}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			got := toContractKanbanSessionFacts(domain.SessionRecord{Metadata: tt.md}, false, false, domain.ReportClaims{}, true).HumanPromptAt
			if !got.Equal(tt.want) {
				t.Fatalf("HumanPromptAt = %v, want %v", got, tt.want)
			}
		})
	}

	prs := toContractKanbanPRFacts([]domain.PRFacts{
		{URL: "open", StateChangedAt: merged, UpdatedAt: prompt},
		{URL: "merged", Merged: true, StateChangedAt: merged, UpdatedAt: prompt},
		{URL: "closed", Closed: true, StateChangedAt: merged, UpdatedAt: prompt},
	}, nil)
	for _, pr := range prs {
		want := merged
		if pr.URL == "open" {
			want = time.Time{}
		}
		if !pr.SettledAt.Equal(want) {
			t.Fatalf("%s SettledAt = %v, want %v (from StateChangedAt, never UpdatedAt)", pr.URL, pr.SettledAt, want)
		}
	}
}

// A stopped agent's report reaches its card on both reads: a done task is
// finished, and a question says what it asked.
func TestSessionKanbanReadsTheAgentsLatestReport(t *testing.T) {
	st := newFakeStore()
	idle := domain.Activity{State: domain.ActivityIdle}
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Activity: idle}
	st.sessions["mer-2"] = domain.SessionRecord{ID: "mer-2", ProjectID: "mer", Activity: idle}
	at := time.Now().Add(-time.Hour)
	question := domain.ReportRecord{State: domain.ReportNeedsInput, Note: "A or B?", CreatedAt: at}
	st.claims = map[domain.SessionID]domain.ReportClaims{
		"mer-1": {Latest: domain.ReportRecord{State: domain.ReportDone, Note: "Shipped the fix", CreatedAt: at}},
		"mer-2": {Latest: question, Hold: question},
	}
	svc := &Service{store: st}
	list, err := svc.List(context.Background(), ListFilter{ProjectID: "mer"})
	if err != nil {
		t.Fatal(err)
	}
	byID := map[domain.SessionID]domain.Session{}
	for _, s := range list {
		byID[s.ID] = s
	}
	if got := byID["mer-1"]; got.KanbanColumn != domain.KanbanFinished || !strings.HasSuffix(got.NextStep, ": Shipped the fix") {
		t.Fatalf("done session = %s %q, want finished with its note", got.KanbanColumn, got.NextStep)
	}
	got, err := svc.Get(context.Background(), "mer-2")
	if err != nil {
		t.Fatal(err)
	}
	if got.KanbanColumn != domain.KanbanNeedsAttention || got.NextStep != "Asked 1 hour ago: A or B?" {
		t.Fatalf("asking session = %s %q, want its question", got.KanbanColumn, got.NextStep)
	}
}

// A question for the orchestrator shows as waiting on it, not the user's
// question mark, until the orchestrator hands it on with ao session escalate:
// then it is the user's at once.
func TestSessionKanbanAQuestionForTheOrchestratorUntilEscalated(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-2"] = domain.SessionRecord{ID: "mer-2", ProjectID: "mer", Activity: domain.Activity{State: domain.ActivityIdle}}
	question := domain.ReportRecord{State: domain.ReportNeedsInput, Note: "A or B?", CreatedAt: time.Now().Add(-5 * time.Minute),
		Audience: domain.ReportForOrchestrator, AudienceSessionID: "mer-orch"}
	st.claims = map[domain.SessionID]domain.ReportClaims{"mer-2": {Latest: question, Hold: question}}
	svc := &Service{store: st}
	got, err := svc.Get(context.Background(), "mer-2")
	if err != nil {
		t.Fatal(err)
	}
	if got.KanbanColumn != domain.KanbanValidating || got.DisplayStatus != "Waiting on orchestrator" || got.NextStep != "Asked mer-orch 5 minutes ago: A or B?" {
		t.Fatalf("waiting session = %s %s %q, want it waiting on mer-orch", got.KanbanColumn, got.DisplayStatus, got.NextStep)
	}
	question.EscalatedAt = time.Now()
	st.claims["mer-2"] = domain.ReportClaims{Latest: question, Hold: question}
	if got, err = svc.Get(context.Background(), "mer-2"); err != nil {
		t.Fatal(err)
	}
	if got.KanbanColumn != domain.KanbanNeedsAttention || got.DisplayStatus != "Needs input" {
		t.Fatalf("escalated session = %s %s, want the user's question mark", got.KanbanColumn, got.DisplayStatus)
	}
}

// A session reports the PRs its open PRs wait on and the PRs waiting on
// them, from every source the sweep and the poller track, each once, never
// its own, and nothing for a PR that merged.
func TestSessionBlockersReadEveryBlockingRelation(t *testing.T) {
	prs := []domain.PRFacts{
		{URL: "gh/r/pull/20", Number: 20, StackParent: 10, StackParentURL: "gh/r/pull/10", StackParentSession: "parent",
			FollowUp: domain.FollowUpPlan{
				WaitingOn:      []domain.PRDependency{{Number: 30, URL: "gh/r/pull/30", SessionID: "dep"}, {Number: 21, URL: "gh/r/pull/21", SessionID: "self"}},
				ParentSettling: domain.ParentSettling{Number: 10, URL: "gh/r/pull/10", SessionID: "parent"},
				Blocks:         []domain.PRRef{{Number: 50, URL: "gh/r/pull/50"}, {Number: 40, URL: "gh/r/pull/40"}},
			}},
		// Stacked on its sibling (no relation between sessions), with a base
		// failure an open PR fixes and the same PR waiting on it as above.
		{URL: "gh/r/pull/21", Number: 21, StackParent: 20, StackParentURL: "gh/r/pull/20", StackParentSession: "self",
			FollowUp: domain.FollowUpPlan{
				BaseFailure: domain.BaseFailure{FixPR: 5},
				Blocks:      []domain.PRRef{{Number: 40, URL: "gh/r/pull/40"}},
			}},
		// A pending base failure's fix already merged; a merged PR waits on nothing.
		{URL: "gh/r/pull/22", Number: 22, FollowUp: domain.FollowUpPlan{BaseFailure: domain.BaseFailure{FixPR: 6, Pending: true}}},
		{URL: "gh/r/pull/23", Number: 23, Merged: true, FollowUp: domain.FollowUpPlan{
			WaitingOn: []domain.PRDependency{{Number: 60, URL: "gh/r/pull/60"}},
			Blocks:    []domain.PRRef{{Number: 61, URL: "gh/r/pull/61"}},
		}},
	}
	// Declared: a PR the plan already names, a session, and a session that
	// owns a PR already listed; waiting on it, a session with no PR.
	declared := []domain.PRBlockLink{{Number: 30, URL: "gh/r/pull/30", Session: "dep"}, {Session: "reviewer"}, {Session: "parent"}}
	blocking := []domain.PRBlockLink{{Session: "waiter"}}
	blockedBy, blocks := sessionBlockers("self", prs, declared, blocking)
	wantBy := []domain.PRBlockLink{{Number: 5, URL: "gh/r/pull/5"}, {Number: 10, URL: "gh/r/pull/10", Session: "parent"}, {Number: 30, URL: "gh/r/pull/30", Session: "dep"}, {Session: "reviewer"}}
	wantBlocks := []domain.PRBlockLink{{Number: 40, URL: "gh/r/pull/40"}, {Number: 50, URL: "gh/r/pull/50"}, {Session: "waiter"}}
	if !reflect.DeepEqual(blockedBy, wantBy) || !reflect.DeepEqual(blocks, wantBlocks) {
		t.Fatalf("blockedBy = %+v, blocks = %+v; want %+v, %+v", blockedBy, blocks, wantBy, wantBlocks)
	}
}

// A PR AO reminded as often as it will says so on its card instead of what
// it waits on, and still reports the PR it waits on, so the board's graph keeps
// it under that PR; the session owning that PR reports it as blocked.
func TestSessionBlockersOutliveTheNextStepWords(t *testing.T) {
	st := newFakeStore()
	st.sessions["immybot-530"] = domain.SessionRecord{ID: "immybot-530", ProjectID: "immybot", Activity: domain.Activity{State: domain.ActivityIdle}}
	st.pr["immybot-530"] = domain.PRFacts{URL: "gh/r/pull/12168", Number: 12168, HeadSHA: "head1", CI: domain.CIFailing, FollowUpsExhausted: true}
	st.sessions["immybot-527"] = domain.SessionRecord{ID: "immybot-527", ProjectID: "immybot", Activity: domain.Activity{State: domain.ActivityIdle}}
	st.pr["immybot-527"] = domain.PRFacts{URL: "gh/r/pull/12145", Number: 12145, HeadSHA: "head2", CI: domain.CIPassing}
	svc := &Service{store: st}
	svc.SetFollowUpPlanner(fakeFollowUpPlanner{
		"gh/r/pull/12168": {WaitingOn: []domain.PRDependency{{Number: 12145, URL: "gh/r/pull/12145", SessionID: "immybot-527"}}},
		"gh/r/pull/12145": {Blocks: []domain.PRRef{{Number: 12168, URL: "gh/r/pull/12168"}}},
	})
	blocked, err := svc.Get(context.Background(), "immybot-530")
	if err != nil {
		t.Fatal(err)
	}
	want := []domain.PRBlockLink{{Number: 12145, URL: "gh/r/pull/12145", Session: "immybot-527"}}
	if blocked.NextStep != "Reminded 3 times, needs you" || !reflect.DeepEqual(blocked.BlockedBy, want) {
		t.Fatalf("next step = %q, blockedBy = %+v; want the reminder and %+v", blocked.NextStep, blocked.BlockedBy, want)
	}
	blocker, err := svc.Get(context.Background(), "immybot-527")
	if err != nil {
		t.Fatal(err)
	}
	if want := []domain.PRBlockLink{{Number: 12168, URL: "gh/r/pull/12168"}}; !reflect.DeepEqual(blocker.Blocks, want) {
		t.Fatalf("blocks = %+v, want %+v", blocker.Blocks, want)
	}
}

// The board groups sessions held by the same failing base check: each session
// reports the lowest-numbered open PR its base's failure holds, with the run
// and the fix to link, and none for a failure its base is still re-running.
func TestSessionBaseFailureNamesTheHeldPR(t *testing.T) {
	held := func(n int, f domain.BaseFailure) domain.PRFacts {
		return domain.PRFacts{URL: fmt.Sprintf("https://github.com/o/r/pull/%d", n), Number: n, Host: "github.com", Repo: "o/r",
			CI: domain.CIFailing, FollowUp: domain.FollowUpPlan{BaseFailure: f}}
	}
	failure := domain.BaseFailure{Branch: "master", BaseHead: "b1", Check: "Analyze (csharp)", URL: "run/9", FixPR: 12, FixSession: "mer-4"}
	closed := held(3, failure)
	closed.Closed = true
	pending := held(4, domain.BaseFailure{Branch: "master", Check: "Analyze (csharp)", Pending: true})
	got := sessionBaseFailure([]domain.PRFacts{held(20, failure), closed, pending, held(10, failure)})
	want := &domain.BaseCIFailure{PR: 10, Repo: "github.com/o/r", Branch: "master", BaseHead: "b1", Check: "Analyze (csharp)", URL: "run/9",
		FixPR: 12, FixURL: "https://github.com/o/r/pull/12", FixSession: "mer-4"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	if got := sessionBaseFailure([]domain.PRFacts{pending, closed}); got != nil {
		t.Fatalf("got %+v, want none for a pending failure or a closed PR", got)
	}
}

package contract_test

import (
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

// deriveColumn asserts only the stage-one placement, at the zero clock with no
// grace: lifecycle facts decide the column unless the worker is active.
func deriveColumn(session contract.KanbanSessionFacts, prs []contract.KanbanPRFacts) contract.KanbanColumn {
	return contract.DeriveKanbanPresentation(session, prs, time.Time{}, 0).Column
}

func TestDeriveKanbanColumnSessionLevelRules(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name    string
		session contract.KanbanSessionFacts
		prs     []contract.KanbanPRFacts
		want    contract.KanbanColumn
	}{
		{
			name:    "terminated archives even with a live pr",
			session: contract.KanbanSessionFacts{SessionFacts: contract.SessionFacts{IsTerminated: true}},
			prs:     []contract.KanbanPRFacts{{URL: "pr/1"}},
			want:    contract.KanbanArchive,
		},
		{
			name:    "no pr with its agent stopped needs attention",
			session: contract.KanbanSessionFacts{},
			want:    contract.KanbanNeedsAttention,
		},
		{
			name:    "no pr with its agent working is working",
			session: contract.KanbanSessionFacts{SessionFacts: contract.SessionFacts{Activity: contract.ActivityActive}},
			want:    contract.KanbanBuilding,
		},
		{
			name:    "an agent that just started and has not reported yet is working",
			session: contract.KanbanSessionFacts{SessionFacts: contract.SessionFacts{SignalExpected: true}},
			want:    contract.KanbanBuilding,
		},
		{
			name:    "an agent that exited before its first report needs attention",
			session: contract.KanbanSessionFacts{SessionFacts: contract.SessionFacts{SignalExpected: true, Activity: contract.ActivityExited}},
			want:    contract.KanbanNeedsAttention,
		},
		{
			name:    "a working agent takes its session out of its pr's lane",
			session: contract.KanbanSessionFacts{SessionFacts: contract.SessionFacts{Activity: contract.ActivityActive}},
			prs:     []contract.KanbanPRFacts{{URL: "pr/1", CI: contract.CIPassing, Mergeability: contract.MergeMergeable}},
			want:    contract.KanbanBuilding,
		},
		{
			name:    "artifact output without a pr waits on a person",
			session: contract.KanbanSessionFacts{HasArtifactOutput: true},
			want:    contract.KanbanNeedsAttention,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := deriveColumn(tc.session, tc.prs); got != tc.want {
				t.Fatalf("column = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestDeriveKanbanColumnSinglePR(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name    string
		session contract.KanbanSessionFacts
		pr      contract.KanbanPRFacts
		want    contract.KanbanColumn
	}{
		{
			name: "a draft with nothing left whose agent stopped needs attention",
			pr:   contract.KanbanPRFacts{URL: "pr/1", Draft: true},
			want: contract.KanbanNeedsAttention,
		},
		{
			name: "merged is finished",
			pr:   contract.KanbanPRFacts{URL: "pr/1", Merged: true},
			want: contract.KanbanFinished,
		},
		{
			name: "closed without merge is finished",
			pr:   contract.KanbanPRFacts{URL: "pr/1", Closed: true},
			want: contract.KanbanFinished,
		},
		{
			name: "closed draft is finished",
			pr:   contract.KanbanPRFacts{URL: "pr/1", Closed: true, Draft: true},
			want: contract.KanbanFinished,
		},
		{
			name: "mergeable is ready",
			pr:   contract.KanbanPRFacts{URL: "pr/1", Mergeability: contract.MergeMergeable},
			want: contract.KanbanReady,
		},
		{
			name: "human approval is ready",
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewApproved,
				Mergeability:   contract.MergeBlocked,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			want: contract.KanbanReady,
		},
		{
			name: "ao's own approval alone still needs a person's approval in ready to merge",
			pr: contract.KanbanPRFacts{
				URL:          "pr/1",
				Review:       contract.ReviewApproved,
				Mergeability: contract.MergeBlocked,
				ReviewRun:    contract.KanbanReviewRunFacts{Present: true},
			},
			want: contract.KanbanReady,
		},
		{
			name: "review pass on the current head is validating",
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Running: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name:    "ao addressing its own changes request is validating",
			session: contract.KanbanSessionFacts{AutoInjectReview: true},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, ChangesRequested: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name:    "human changes request is validating: the worker owes a change, not a person an approval",
			session: contract.KanbanSessionFacts{AutoInjectReview: true},
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewChangesRequest,
				ExternalReview: contract.KanbanExternalReviewFacts{ChangesRequested: true},
				ReviewRun:      contract.KanbanReviewRunFacts{Present: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name:    "ao fixing ci is validating",
			session: contract.KanbanSessionFacts{AutoInjectCI: true},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				CI:        contract.CIFailing,
				ReviewRun: contract.KanbanReviewRunFacts{Present: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name:    "failing ci with injection off needs attention",
			session: contract.KanbanSessionFacts{},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				CI:        contract.CIFailing,
				ReviewRun: contract.KanbanReviewRunFacts{Present: true},
			},
			want: contract.KanbanNeedsAttention,
		},
		{
			name: "ci still running keeps a pr out of review",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPending,
				Review: contract.ReviewRequired, Mergeability: contract.MergeBlocked,
			},
			want: contract.KanbanValidating,
		},
		{
			name: "an empty ci rollup on a head pushed moments ago keeps a pr out of review",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIUnknown, CIChangedAt: time.Unix(3600, 0),
				Review: contract.ReviewRequired, Mergeability: contract.MergeBlocked,
			},
			want: contract.KanbanValidating,
		},
		{
			name: "unresolved review threads keep a pr out of review",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing, UnresolvedThreads: true,
				Review: contract.ReviewRequired, Mergeability: contract.MergeBlocked,
			},
			want: contract.KanbanValidating,
		},
		{
			name: "merge conflicts nobody is fixing need attention",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing,
				Review: contract.ReviewRequired, Mergeability: contract.MergeConflicting,
			},
			want: contract.KanbanNeedsAttention,
		},
		{
			name:    "merge conflicts stay validating while ao's ci auto-fix asks the worker to rebase",
			session: contract.KanbanSessionFacts{AutoInjectCI: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing,
				Review: contract.ReviewRequired, Mergeability: contract.MergeConflicting,
			},
			want: contract.KanbanValidating,
		},
		{
			name:    "merge conflicts with only their own switch off need attention",
			session: contract.KanbanSessionFacts{AutoInjectCI: true, AutoInjectConflicts: new(false)},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing,
				Review: contract.ReviewRequired, Mergeability: contract.MergeConflicting,
			},
			want: contract.KanbanNeedsAttention,
		},
		{
			name: "human approval with green ci is ready to merge",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing, Review: contract.ReviewApproved,
				Mergeability:   contract.MergeMergeable,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			want: contract.KanbanReady,
		},
		{
			name: "human approval with ci still running is validating",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPending, Review: contract.ReviewApproved,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name: "human approval with unresolved threads is validating",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing, Review: contract.ReviewApproved, UnresolvedThreads: true,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name: "human approval overrides ao's own changes request nobody delivered",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing, Review: contract.ReviewApproved,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
				ReviewRun:      contract.KanbanReviewRunFacts{Present: true, Outcome: true, ChangesRequested: true},
			},
			want: contract.KanbanReady,
		},
		{
			name: "ao's review still running holds an approved pr in validating",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing, Review: contract.ReviewApproved,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
				ReviewRun:      contract.KanbanReviewRunFacts{Present: true, Running: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name: "a clean pr with passing ci waiting on a person's approval is ready to merge",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing,
				Review: contract.ReviewRequired, Mergeability: contract.MergeBlocked,
			},
			want: contract.KanbanReady,
		},
		{
			name:    "auto review owns an unreviewed head",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr:      contract.KanbanPRFacts{URL: "pr/1"},
			want:    contract.KanbanValidating,
		},
		{
			name:    "auto review off leaves a clean unreviewed head ready to merge",
			session: contract.KanbanSessionFacts{},
			pr:      contract.KanbanPRFacts{URL: "pr/1"},
			want:    contract.KanbanReady,
		},
		{
			name:    "auto review releases a clean head once its pass approved it",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Outcome: true},
			},
			want: contract.KanbanReady,
		},
		{
			name:    "auto review keeps a changes-requested head in validating without auto-inject",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Outcome: true, ChangesRequested: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name: "auto-inject still keeps the loop moving on a changes-requested head",
			session: contract.KanbanSessionFacts{
				AutoReview:       true,
				AutoInjectReview: true,
			},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Outcome: true, ChangesRequested: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name:    "without auto review, a changes-requested pass stays in validating",
			session: contract.KanbanSessionFacts{},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Outcome: true, ChangesRequested: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name:    "a changes-requested pass keeps a mergeable pr in validating",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", Mergeability: contract.MergeMergeable,
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Outcome: true, ChangesRequested: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name: "without auto review, a changes-requested pass keeps a mergeable pr in validating",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", Mergeability: contract.MergeMergeable,
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Outcome: true, ChangesRequested: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name:    "auto review keeps a mergeable pr validating after its pass fails",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL:          "pr/1",
				Mergeability: contract.MergeMergeable,
				ReviewRun:    contract.KanbanReviewRunFacts{Present: true, Failed: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name:    "human approval releases a failed auto review",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewApproved,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
				ReviewRun:      contract.KanbanReviewRunFacts{Present: true, Failed: true},
			},
			want: contract.KanbanReady,
		},
		{
			name:    "auto review still owns a head whose pass failed",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Failed: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name:    "auto review keeps a head whose pass was cancelled in validating",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Cancelled: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name:    "auto review keeps a cancelled pass in validating even when another harness approved the head",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", Mergeability: contract.MergeMergeable,
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Outcome: true, Cancelled: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name: "without auto review, a cancelled pass leaves a clean pr ready to merge",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", Mergeability: contract.MergeMergeable,
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Cancelled: true},
			},
			want: contract.KanbanReady,
		},
		{
			name: "without auto review, a failed pass leaves a clean pr ready to merge",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", Mergeability: contract.MergeMergeable,
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Failed: true},
			},
			want: contract.KanbanReady,
		},
		{
			name:    "auto review keeps a head whose retries are used up in validating",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Failed: true, RetryExhausted: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name: "human approval with merge conflicts nobody is fixing needs attention",
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewApproved,
				Mergeability:   contract.MergeConflicting,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			want: contract.KanbanNeedsAttention,
		},
		{
			name: "human approval with failing ci nobody is fixing needs attention",
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewApproved,
				CI:             contract.CIFailing,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			want: contract.KanbanNeedsAttention,
		},
		{
			name:    "human approval with failing ci ao is fixing is validating",
			session: contract.KanbanSessionFacts{AutoInjectCI: true},
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewApproved,
				CI:             contract.CIFailing,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			want: contract.KanbanValidating,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := deriveColumn(tc.session, []contract.KanbanPRFacts{tc.pr})
			if got != tc.want {
				t.Fatalf("column = %q, want %q", got, tc.want)
			}
		})
	}
}

// A run recorded for an earlier head is dropped before the reducer sees it, so
// the PR reads as an unreviewed head: AO reviews it again with auto review on,
// and with it off a clean head is ready to merge.
func TestDeriveKanbanColumnStaleReviewRunStartsANewCycle(t *testing.T) {
	t.Parallel()
	session := contract.KanbanSessionFacts{AutoReview: true}
	pr := contract.KanbanPRFacts{URL: "pr/1"}
	if got := deriveColumn(session, []contract.KanbanPRFacts{pr}); got != contract.KanbanValidating {
		t.Fatalf("auto review on: column = %q, want %q", got, contract.KanbanValidating)
	}
	if got := deriveColumn(contract.KanbanSessionFacts{}, []contract.KanbanPRFacts{pr}); got != contract.KanbanReady {
		t.Fatalf("auto review off: column = %q, want %q", got, contract.KanbanReady)
	}
}

func TestDeriveKanbanColumnMultiplePRs(t *testing.T) {
	t.Parallel()
	older := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	newer := older.Add(time.Hour)

	t.Run("a merged pr never hides a live one", func(t *testing.T) {
		t.Parallel()
		got := deriveColumn(contract.KanbanSessionFacts{AutoReview: true}, []contract.KanbanPRFacts{
			{URL: "pr/merged", Merged: true, UpdatedAt: newer},
			{URL: "pr/live", UpdatedAt: older},
		})
		if got != contract.KanbanValidating {
			t.Fatalf("column = %q, want %q", got, contract.KanbanValidating)
		}
	})

	t.Run("terminal prs decide once nothing is live", func(t *testing.T) {
		t.Parallel()
		got := deriveColumn(contract.KanbanSessionFacts{}, []contract.KanbanPRFacts{
			{URL: "pr/merged", Merged: true, UpdatedAt: newer},
			{URL: "pr/closed", Closed: true, UpdatedAt: older},
		})
		if got != contract.KanbanFinished {
			t.Fatalf("column = %q, want %q", got, contract.KanbanFinished)
		}
	})

	t.Run("one merged and one open pr are placed by the open one", func(t *testing.T) {
		t.Parallel()
		got := deriveColumn(contract.KanbanSessionFacts{}, []contract.KanbanPRFacts{
			{URL: "pr/merged", Merged: true, UpdatedAt: newer},
			{URL: "pr/open", CI: contract.CIFailing, UpdatedAt: older},
		})
		if got != contract.KanbanNeedsAttention {
			t.Fatalf("column = %q, want %q", got, contract.KanbanNeedsAttention)
		}
	})

	t.Run("a pr still validating holds the session out of review", func(t *testing.T) {
		t.Parallel()
		got := deriveColumn(contract.KanbanSessionFacts{}, []contract.KanbanPRFacts{
			{URL: "pr/validating", CI: contract.CIPending, UpdatedAt: newer},
			{URL: "pr/needs-review", UpdatedAt: older},
		})
		if got != contract.KanbanValidating {
			t.Fatalf("column = %q, want %q", got, contract.KanbanValidating)
		}
	})

	t.Run("ties break on the newest pr then on url", func(t *testing.T) {
		t.Parallel()
		prs := []contract.KanbanPRFacts{
			{URL: "pr/b", CI: contract.CIPending, UpdatedAt: older},
			{URL: "pr/a", CI: contract.CIPending, UpdatedAt: older},
		}
		first := deriveColumn(contract.KanbanSessionFacts{}, prs)
		second := deriveColumn(contract.KanbanSessionFacts{}, []contract.KanbanPRFacts{prs[1], prs[0]})
		if first != second || first != contract.KanbanValidating {
			t.Fatalf("columns = %q/%q, want both %q", first, second, contract.KanbanValidating)
		}
	})
}

const testGrace = 90 * time.Second

func sessionAt(activity contract.ActivityState) contract.KanbanSessionFacts {
	return contract.KanbanSessionFacts{
		SessionFacts: contract.SessionFacts{Activity: activity},
	}
}

func interruptedAt(activity contract.ActivityState) contract.KanbanSessionFacts {
	session := sessionAt(activity)
	session.Interrupted = true
	return session
}

func TestDeriveKanbanPresentationInterruptedArtifactSession(t *testing.T) {
	t.Parallel()
	session := interruptedAt(contract.ActivityIdle)
	session.HasArtifactOutput = true
	got := contract.DeriveKanbanPresentation(session, nil, time.Unix(3600, 0), testGrace)
	if got.Column != contract.KanbanNeedsAttention || got.DisplayStatus != contract.DisplayInterrupted {
		t.Fatalf("presentation = %+v, want %q/%q", got, contract.KanbanNeedsAttention, contract.DisplayInterrupted)
	}
}

func TestDeriveKanbanPresentationWithoutPR(t *testing.T) {
	t.Parallel()
	silent := contract.SessionFacts{
		HasSignal:      false,
		SignalExpected: true,
		LastActivityAt: time.Unix(0, 0),
	}
	tests := []struct {
		name    string
		session contract.KanbanSessionFacts
		want    contract.DisplayStatus
	}{
		{"active worker is working", sessionAt(contract.ActivityActive), contract.DisplayWorking},
		{"blocked worker is blocked", sessionAt(contract.ActivityBlocked), contract.DisplayBlocked},
		{"a worker waiting on input needs input", sessionAt(contract.ActivityWaitingInput), contract.DisplayNeedsInput},
		{"exited worker has exited", sessionAt(contract.ActivityExited), contract.DisplayExited},
		{
			name:    "a silent worker past the grace period has no signal",
			session: contract.KanbanSessionFacts{SessionFacts: silent},
			want:    contract.DisplayNoSignal,
		},
		{"an idle worker is idle", sessionAt(contract.ActivityIdle), contract.DisplayIdle},
		{"an idle worker the person stopped is interrupted", interruptedAt(contract.ActivityIdle), contract.DisplayInterrupted},
		{"a new turn after an interrupt is working", interruptedAt(contract.ActivityActive), contract.DisplayWorking},
		{"an interrupted worker that exited has exited", interruptedAt(contract.ActivityExited), contract.DisplayExited},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := contract.DeriveKanbanPresentation(tc.session, nil, time.Unix(3600, 0), testGrace)
			// Working is the working lane; any stopped agent is a person's turn.
			wantColumn := contract.KanbanNeedsAttention
			if tc.want == contract.DisplayWorking {
				wantColumn = contract.KanbanBuilding
			}
			if got.Column != wantColumn {
				t.Fatalf("column = %q, want %q", got.Column, wantColumn)
			}
			if got.DisplayStatus != tc.want {
				t.Fatalf("display status = %q, want %q", got.DisplayStatus, tc.want)
			}
		})
	}
}

// An AO changes request with auto-inject on reads "Addressing comments" only
// while the worker is busy; once it is idle the card shows the outcome it is
// sitting on, even though AO already delivered the feedback.
func TestDeriveKanbanPresentationAOChangesRequestedNeedsActiveWorker(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	for _, tc := range []struct {
		name     string
		activity contract.ActivityState
		autoFix  bool
		running  bool
		ci       contract.CIState
		noSignal bool
		want     contract.DisplayStatus
	}{
		{name: "idle worker after delivered feedback requests changes", activity: contract.ActivityIdle, autoFix: true, want: contract.DisplayChangesRequested},
		{name: "idle worker without auto fix requests changes", activity: contract.ActivityIdle, want: contract.DisplayChangesRequested},
		{name: "active worker with auto fix addresses comments", activity: contract.ActivityActive, autoFix: true, want: contract.DisplayAddressingComments},
		{name: "active worker without auto fix addresses comments", activity: contract.ActivityActive, want: contract.DisplayAddressingComments},
		{name: "a running reviewer outranks the idle changes request", activity: contract.ActivityIdle, autoFix: true, running: true, want: contract.DisplayReviewing},
		{name: "failing CI keeps its precedence", activity: contract.ActivityIdle, autoFix: true, ci: contract.CIFailing, want: contract.DisplayCIFailing},
		{name: "blocked worker still needs attention", activity: contract.ActivityBlocked, autoFix: true, want: contract.DisplayBlocked},
		{name: "waiting worker still needs input", activity: contract.ActivityWaitingInput, autoFix: true, want: contract.DisplayNeedsInput},
		{name: "exited worker is still exited", activity: contract.ActivityExited, autoFix: true, want: contract.DisplayExited},
		{name: "silent worker still has no signal", activity: contract.ActivityIdle, autoFix: true, noSignal: true, want: contract.DisplayNoSignal},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := contract.DeriveKanbanPresentation(contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{
					Activity: tc.activity, HasSignal: !tc.noSignal, SignalExpected: tc.noSignal,
					LastActivityAt: now.Add(-time.Hour),
				},
				AutoInjectReview: tc.autoFix,
			}, []contract.KanbanPRFacts{{
				URL: "pr/1", CI: tc.ci,
				ReviewRun: contract.KanbanReviewRunFacts{
					Present: true, ChangesRequested: true, Outcome: true, Running: tc.running,
				},
			}}, now, time.Minute)
			wantColumn := contract.KanbanValidating
			if tc.activity == contract.ActivityActive {
				wantColumn = contract.KanbanBuilding
			}
			if got.Column != wantColumn || got.DisplayStatus != tc.want {
				t.Fatalf("presentation = %+v, want %s/%s", got, wantColumn, tc.want)
			}
		})
	}
}

func TestDeriveKanbanPresentationSinglePR(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name       string
		session    contract.KanbanSessionFacts
		pr         contract.KanbanPRFacts
		wantColumn contract.KanbanColumn
		want       contract.DisplayStatus
	}{
		// GitLab records a reviewer's changes request on the merge request's
		// status, not as a review of its own, so only the aggregate says it.
		{
			name:       "a changes request only the provider's aggregate decision carries holds the pr",
			pr:         contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPassing, Review: contract.ReviewChangesRequest, Mergeability: contract.MergeBlocked},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayChangesRequested,
		},
		// Validating: the AO-driven loop.
		{
			name:       "a draft with nothing else left needs attention and says draft",
			pr:         contract.KanbanPRFacts{URL: "pr/1", Draft: true},
			wantColumn: contract.KanbanNeedsAttention,
			want:       contract.DisplayDraft,
		},
		{
			name:       "a draft whose ci is running is waiting on ci",
			pr:         contract.KanbanPRFacts{URL: "pr/1", Draft: true, CI: contract.CIPending},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayWaitingOnCI,
		},
		{
			name:       "a draft with threads the agent has not answered is commented",
			session:    contract.KanbanSessionFacts{AutoInjectReview: true},
			pr:         contract.KanbanPRFacts{URL: "pr/1", Draft: true, CI: contract.CIPassing, UnresolvedThreads: true},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayCommented,
		},
		{
			name:       "a conflicting draft ao is fixing says merge conflicts",
			session:    contract.KanbanSessionFacts{AutoInjectCI: true},
			pr:         contract.KanbanPRFacts{URL: "pr/1", Draft: true, CI: contract.CIPassing, Mergeability: contract.MergeConflicting},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayMergeConflicts,
		},
		{
			name:       "threads the agent answered wait on a person",
			session:    contract.KanbanSessionFacts{AutoInjectReview: true},
			pr:         contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPassing, UnresolvedThreads: true, ThreadsAnswered: true},
			wantColumn: contract.KanbanNeedsAttention,
			want:       contract.DisplayCommented,
		},
		{
			name:       "a draft whose threads the agent answered says commented",
			session:    contract.KanbanSessionFacts{AutoInjectReview: true},
			pr:         contract.KanbanPRFacts{URL: "pr/1", Draft: true, CI: contract.CIPassing, UnresolvedThreads: true, ThreadsAnswered: true},
			wantColumn: contract.KanbanNeedsAttention,
			want:       contract.DisplayCommented,
		},
		{
			name: "a blocked worker outranks the loop it was running",
			session: contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{Activity: contract.ActivityBlocked},
				AutoInjectCI: true,
			},
			pr:         contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIFailing},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayBlocked,
		},
		{
			name: "an exited worker outranks the loop it was running",
			session: contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{Activity: contract.ActivityExited},
				AutoInjectCI: true,
			},
			pr:         contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIFailing},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayExited,
		},
		{
			name: "failing ci with auto-fix on and worker active is being fixed",
			session: contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{Activity: contract.ActivityActive},
				AutoInjectCI: true,
			},
			pr:         contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIFailing},
			wantColumn: contract.KanbanBuilding,
			want:       contract.DisplayFixingCI,
		},
		{
			name:       "failing ci with auto-fix on but worker idle says ci failing",
			session:    contract.KanbanSessionFacts{AutoInjectCI: true},
			pr:         contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIFailing},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayCIFailing,
		},
		{
			name:       "failing ci on a draft with auto-fix off needs attention",
			pr:         contract.KanbanPRFacts{URL: "pr/1", Draft: true, CI: contract.CIFailing},
			wantColumn: contract.KanbanNeedsAttention,
			want:       contract.DisplayCIFailing,
		},
		{
			name: "an ao changes request with auto-inject on and worker active is being addressed",
			session: contract.KanbanSessionFacts{
				SessionFacts:     contract.SessionFacts{Activity: contract.ActivityActive},
				AutoInjectReview: true,
			},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, ChangesRequested: true},
			},
			wantColumn: contract.KanbanBuilding,
			want:       contract.DisplayAddressingComments,
		},
		{
			name:    "an ao changes request with auto-inject on but worker idle requests changes",
			session: contract.KanbanSessionFacts{AutoInjectReview: true},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, ChangesRequested: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayChangesRequested,
		},
		{
			name: "a silent worker past grace has no signal",
			session: contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{
					HasSignal:      false,
					SignalExpected: true,
					LastActivityAt: time.Unix(0, 0),
				},
				AutoInjectCI: true,
			},
			pr:         contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIFailing},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayNoSignal,
		},
		{
			name: "an ao changes request on a draft with auto-inject off requests changes",
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				Draft:     true,
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, ChangesRequested: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayChangesRequested,
		},
		{
			name:       "auto review never reviews a draft, so a draft does not wait on it",
			session:    contract.KanbanSessionFacts{AutoReview: true},
			pr:         contract.KanbanPRFacts{URL: "pr/1", Draft: true},
			wantColumn: contract.KanbanNeedsAttention,
			want:       contract.DisplayDraft,
		},
		{
			name: "a working worker is in the working lane while its review is scheduled",
			session: contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{Activity: contract.ActivityActive},
				AutoReview:   true,
			},
			pr:         contract.KanbanPRFacts{URL: "pr/1"},
			wantColumn: contract.KanbanBuilding,
			want:       contract.DisplayWorking,
		},
		{
			name:       "auto review with no pass on this head has one scheduled",
			session:    contract.KanbanSessionFacts{AutoReview: true},
			pr:         contract.KanbanPRFacts{URL: "pr/1"},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayReviewScheduled,
		},
		{
			name: "a pass in flight is reviewing",
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Running: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayReviewing,
		},
		{
			name:    "a failed pass with retries left is retrying",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Failed: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayRetryingReview,
		},
		{
			name:    "a failed pass with no retries left is validating and failed",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Failed: true, RetryExhausted: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayReviewFailed,
		},
		{
			name: "a cancelled pass without auto review is ready to merge and says so",
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Cancelled: true},
			},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayReviewCancelled,
		},
		{
			name:    "a cancelled pass under auto review is validating and cancelled",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Cancelled: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayReviewCancelled,
		},
		{
			name:    "a person's approval overrides a cancelled pass, so pending CI speaks",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPending, Review: contract.ReviewApproved,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
				ReviewRun:      contract.KanbanReviewRunFacts{Present: true, Cancelled: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayWaitingOnCI,
		},
		{
			name:    "a person's approval overrides a failed pass, so pending CI speaks",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPending, Review: contract.ReviewApproved,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
				ReviewRun:      contract.KanbanReviewRunFacts{Present: true, Failed: true, RetryExhausted: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayWaitingOnCI,
		},

		// Needs attention, waiting on review feedback, and ready to merge.
		{
			name:       "a clean open pr nobody approved is ready to merge and needs approval",
			pr:         contract.KanbanPRFacts{URL: "pr/1"},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayNeedsApproval,
		},
		{
			name:       "a working worker is in the working lane whatever its pr ready to merge says",
			session:    sessionAt(contract.ActivityActive),
			pr:         contract.KanbanPRFacts{URL: "pr/1"},
			wantColumn: contract.KanbanBuilding,
			want:       contract.DisplayWorking,
		},
		{
			name:       "a worker waiting on input needs input while ready to merge",
			session:    sessionAt(contract.ActivityWaitingInput),
			pr:         contract.KanbanPRFacts{URL: "pr/1"},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayNeedsInput,
		},
		{
			name:       "merge conflicts nobody is fixing need attention",
			pr:         contract.KanbanPRFacts{URL: "pr/1", Mergeability: contract.MergeConflicting},
			wantColumn: contract.KanbanNeedsAttention,
			want:       contract.DisplayMergeConflicts,
		},
		{
			name:       "conflicts ao is resolving with the worker idle are validating with merge conflicts",
			session:    contract.KanbanSessionFacts{AutoInjectCI: true},
			pr:         contract.KanbanPRFacts{URL: "pr/1", Mergeability: contract.MergeConflicting},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayMergeConflicts,
		},
		{
			name:    "a conflict the sweep is still following up stays validating",
			session: contract.KanbanSessionFacts{AutoInjectCI: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing, Mergeability: contract.MergeConflicting,
				FollowUpDueAt: time.Unix(3600+15*60, 0), FollowUpReminders: 2,
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayMergeConflicts,
		},
		{
			name:    "a conflict the agent left after every follow-up needs attention",
			session: contract.KanbanSessionFacts{AutoInjectCI: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing, Mergeability: contract.MergeConflicting,
				FollowUpsExhausted: true,
			},
			wantColumn: contract.KanbanNeedsAttention,
			want:       contract.DisplayMergeConflicts,
		},
		{
			name:    "a conflict the agent left needs attention even while ao's review asked for changes",
			session: contract.KanbanSessionFacts{AutoInjectCI: true, AutoInjectReview: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing, Mergeability: contract.MergeConflicting,
				ReviewRun:          contract.KanbanReviewRunFacts{Present: true, Outcome: true, ChangesRequested: true},
				FollowUpsExhausted: true,
			},
			wantColumn: contract.KanbanNeedsAttention,
			want:       contract.DisplayMergeConflicts,
		},
		{
			name:    "a person's approval over ao's request for changes waits on ci, not on changes",
			session: contract.KanbanSessionFacts{AutoInjectReview: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPending, Review: contract.ReviewApproved,
				ReviewRun:      contract.KanbanReviewRunFacts{Present: true, Outcome: true, ChangesRequested: true},
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayWaitingOnCI,
		},
		{
			name:    "a conflict the agent left needs attention even while ci is failing",
			session: contract.KanbanSessionFacts{AutoInjectCI: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIFailing, Mergeability: contract.MergeConflicting,
				FollowUpsExhausted: true,
			},
			wantColumn: contract.KanbanNeedsAttention,
			want:       contract.DisplayCIFailing,
		},
		{
			name:    "a person's approval overrides ao's settled request for changes",
			session: contract.KanbanSessionFacts{AutoInjectReview: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing, Mergeability: contract.MergeMergeable, Review: contract.ReviewApproved,
				ReviewRun:      contract.KanbanReviewRunFacts{Present: true, Outcome: true, ChangesRequested: true},
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayApproved,
		},
		{
			name: "an agent working on a conflict it was told about long ago is working",
			session: contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{Activity: contract.ActivityActive},
				AutoInjectCI: true,
			},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing, Mergeability: contract.MergeConflicting,
				FollowUpReminders: 2,
			},
			wantColumn: contract.KanbanBuilding,
			want:       contract.DisplayWorking,
		},
		{
			name:    "review threads the agent left after every follow-up need attention",
			session: contract.KanbanSessionFacts{AutoInjectCI: true, AutoInjectReview: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing, Mergeability: contract.MergeMergeable,
				UnresolvedThreads: true, FollowUpsExhausted: true,
			},
			wantColumn: contract.KanbanNeedsAttention,
			want:       contract.DisplayCommented,
		},
		{
			name:    "failing ci the agent left after every follow-up needs attention",
			session: contract.KanbanSessionFacts{AutoInjectCI: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIFailing, FollowUpsExhausted: true,
			},
			wantColumn: contract.KanbanNeedsAttention,
			want:       contract.DisplayCIFailing,
		},
		{
			name:    "follow-ups that ran out on work since done do not hold the pr",
			session: contract.KanbanSessionFacts{AutoInjectCI: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing, Mergeability: contract.MergeMergeable,
				FollowUpsExhausted: true,
			},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayMergeable,
		},
		{
			name: "an approved pr with green ci is ready to merge and approved",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing, Review: contract.ReviewApproved,
				Mergeability:   contract.MergeMergeable,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayApproved,
		},
		{
			name: "an approved pr with ci still running is waiting on ci",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPending, Review: contract.ReviewApproved,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayWaitingOnCI,
		},
		{
			name: "an approved pr with merge conflicts nobody is fixing needs attention",
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewApproved,
				Mergeability:   contract.MergeConflicting,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			wantColumn: contract.KanbanNeedsAttention,
			want:       contract.DisplayMergeConflicts,
		},
		{
			name:       "ci still running is waiting on ci",
			pr:         contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPending, Review: contract.ReviewRequired},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayWaitingOnCI,
		},
		{
			name: "an empty ci rollup moments after a push is waiting on ci",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIUnknown, CIChangedAt: time.Unix(3600-30, 0),
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayWaitingOnCI,
		},
		{
			// A cancelled pipeline still lists its checks: CI never passed.
			name: "an unknown ci result that lists checks is never taken as no checks",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIUnknown, CIChangedAt: time.Unix(0, 0), HasChecks: true,
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayWaitingOnCI,
		},
		{
			name: "an empty ci rollup that stayed empty means no checks, so it is ready to merge",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIUnknown, CIChangedAt: time.Unix(0, 0),
			},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayNeedsApproval,
		},
		{
			name:    "ci still running after ao's own pass approved is waiting on ci",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPending,
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Outcome: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayWaitingOnCI,
		},
		{
			name:       "auto review on an unreviewed head with ci running has its review scheduled",
			session:    contract.KanbanSessionFacts{AutoReview: true},
			pr:         contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPending},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayReviewScheduled,
		},
		{
			name:    "a person's approval on a head ci is still checking is waiting on ci, not on ao's review",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPending, Review: contract.ReviewApproved,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayWaitingOnCI,
		},
		{
			name:       "unresolved threads nobody is resolving are validating and commented",
			pr:         contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPassing, UnresolvedThreads: true},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayCommented,
		},
		{
			name:       "a clean pr with passing ci that requires a review is ready to merge and needs approval",
			pr:         contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPassing, Review: contract.ReviewRequired, Mergeability: contract.MergeBlocked},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayNeedsApproval,
		},
		{
			name: "an ao changes request with no ao loop is validating",
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Outcome: true, ChangesRequested: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayChangesRequested,
		},
		{
			name:    "an auto review changes request without auto-inject is validating",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Outcome: true, ChangesRequested: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayChangesRequested,
		},
		{
			name: "a blocked worker outranks a pr that needs approval",
			session: contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{Activity: contract.ActivityBlocked},
			},
			pr:         contract.KanbanPRFacts{URL: "pr/1"},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayBlocked,
		},
		{
			name: "an exited worker outranks a pr that needs approval",
			session: contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{Activity: contract.ActivityExited},
			},
			pr:         contract.KanbanPRFacts{URL: "pr/1"},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayExited,
		},
		{
			name: "a silent worker past grace has no signal while ready to merge",
			session: contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{
					HasSignal:      false,
					SignalExpected: true,
					LastActivityAt: time.Unix(0, 0),
				},
			},
			pr:         contract.KanbanPRFacts{URL: "pr/1"},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayNoSignal,
		},
		{
			name:       "failing ci nobody is fixing needs attention",
			pr:         contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIFailing},
			wantColumn: contract.KanbanNeedsAttention,
			want:       contract.DisplayCIFailing,
		},
		{
			name: "external comments with auto-inject off are commented",
			pr: contract.KanbanPRFacts{
				URL:               "pr/1",
				ExternalReview:    contract.KanbanExternalReviewFacts{Comments: true},
				UnresolvedThreads: true,
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayCommented,
		},
		{
			name: "external comments with auto-inject on and worker active are being addressed",
			session: contract.KanbanSessionFacts{
				SessionFacts:     contract.SessionFacts{Activity: contract.ActivityActive},
				AutoInjectReview: true,
			},
			pr: contract.KanbanPRFacts{
				URL:               "pr/1",
				ExternalReview:    contract.KanbanExternalReviewFacts{Comments: true},
				UnresolvedThreads: true,
			},
			wantColumn: contract.KanbanBuilding,
			want:       contract.DisplayAddressingComments,
		},
		{
			name:    "external comments with auto-inject on but worker idle are commented",
			session: contract.KanbanSessionFacts{AutoInjectReview: true},
			pr: contract.KanbanPRFacts{
				URL:               "pr/1",
				ExternalReview:    contract.KanbanExternalReviewFacts{Comments: true},
				UnresolvedThreads: true,
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayCommented,
		},
		{
			name: "an external changes request nobody is addressing requests changes",
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewChangesRequest,
				ExternalReview: contract.KanbanExternalReviewFacts{ChangesRequested: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayChangesRequested,
		},
		{
			name:    "an external changes request is validating despite auto review",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL: "pr/1", Review: contract.ReviewChangesRequest,
				ExternalReview: contract.KanbanExternalReviewFacts{ChangesRequested: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayChangesRequested,
		},
		{
			name: "an external changes request is validating despite a mergeable snapshot",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", Review: contract.ReviewChangesRequest, Mergeability: contract.MergeMergeable,
				ExternalReview: contract.KanbanExternalReviewFacts{ChangesRequested: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayChangesRequested,
		},
		{
			name: "an external changes request with auto-inject on and worker active is being addressed",
			session: contract.KanbanSessionFacts{
				SessionFacts:     contract.SessionFacts{Activity: contract.ActivityActive},
				AutoInjectReview: true,
			},
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewChangesRequest,
				ExternalReview: contract.KanbanExternalReviewFacts{ChangesRequested: true},
			},
			wantColumn: contract.KanbanBuilding,
			want:       contract.DisplayAddressingComments,
		},
		{
			name:    "an external changes request with auto-inject on but worker idle requests changes",
			session: contract.KanbanSessionFacts{AutoInjectReview: true},
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewChangesRequest,
				ExternalReview: contract.KanbanExternalReviewFacts{ChangesRequested: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayChangesRequested,
		},

		// Ready to merge: what stands between it and the button. Finished: how it landed.
		{
			name:       "a mergeable pr is mergeable",
			pr:         contract.KanbanPRFacts{URL: "pr/1", Mergeability: contract.MergeMergeable},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayMergeable,
		},
		{
			name: "an approved pr that is not mergeable is approved",
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewApproved,
				Mergeability:   contract.MergeBlocked,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayApproved,
		},
		{
			name: "an approved pr with failing ci nobody is fixing needs attention",
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewApproved,
				Mergeability:   contract.MergeBlocked,
				CI:             contract.CIFailing,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			wantColumn: contract.KanbanNeedsAttention,
			want:       contract.DisplayCIFailing,
		},
		{
			name:       "a working worker is in the working lane whatever its mergeable pr says",
			session:    sessionAt(contract.ActivityActive),
			pr:         contract.KanbanPRFacts{URL: "pr/1", Mergeability: contract.MergeMergeable},
			wantColumn: contract.KanbanBuilding,
			want:       contract.DisplayWorking,
		},
		{
			name:       "an exited worker outranks a mergeable pr",
			session:    sessionAt(contract.ActivityExited),
			pr:         contract.KanbanPRFacts{URL: "pr/1", Mergeability: contract.MergeMergeable},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayExited,
		},
		{
			name:    "an exited worker outranks an approved pr",
			session: sessionAt(contract.ActivityExited),
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewApproved,
				Mergeability:   contract.MergeBlocked,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayExited,
		},
		{
			name: "a silent worker outranks a mergeable pr",
			session: contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{
					Activity:       contract.ActivityIdle,
					SignalExpected: true,
					LastActivityAt: time.Unix(0, 0),
				},
			},
			pr:         contract.KanbanPRFacts{URL: "pr/1", Mergeability: contract.MergeMergeable},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayNoSignal,
		},
		{
			name:       "a merged pr is finished and reports the merge after the worker exits",
			session:    sessionAt(contract.ActivityExited),
			pr:         contract.KanbanPRFacts{URL: "pr/1", Merged: true},
			wantColumn: contract.KanbanFinished,
			want:       contract.DisplayMerged,
		},
		{
			name:       "a merged pr whose worker is still working is in the working lane",
			session:    sessionAt(contract.ActivityActive),
			pr:         contract.KanbanPRFacts{URL: "pr/1", Merged: true},
			wantColumn: contract.KanbanBuilding,
			want:       contract.DisplayWorking,
		},
		{
			name:       "a merged pr is finished and merged",
			pr:         contract.KanbanPRFacts{URL: "pr/1", Merged: true},
			wantColumn: contract.KanbanFinished,
			want:       contract.DisplayMerged,
		},
		{
			name:       "a closed pr is finished, closed without merging",
			pr:         contract.KanbanPRFacts{URL: "pr/1", Closed: true},
			wantColumn: contract.KanbanFinished,
			want:       contract.DisplayClosed,
		},
		{
			name:       "a merged pr is finished and reports the merge, not its stale merge readiness",
			pr:         contract.KanbanPRFacts{URL: "pr/1", Merged: true, Mergeability: contract.MergeMergeable},
			wantColumn: contract.KanbanFinished,
			want:       contract.DisplayMerged,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := contract.DeriveKanbanPresentation(
				tc.session, []contract.KanbanPRFacts{tc.pr}, time.Unix(3600, 0), testGrace,
			)
			if got.Column != tc.wantColumn {
				t.Fatalf("column = %q, want %q", got.Column, tc.wantColumn)
			}
			if got.DisplayStatus != tc.want {
				t.Fatalf("display status = %q, want %q", got.DisplayStatus, tc.want)
			}
		})
	}
}

func TestDeriveKanbanPresentationTerminatedArchives(t *testing.T) {
	t.Parallel()
	got := contract.DeriveKanbanPresentation(
		contract.KanbanSessionFacts{
			SessionFacts: contract.SessionFacts{IsTerminated: true, Activity: contract.ActivityActive},
		},
		[]contract.KanbanPRFacts{{URL: "pr/1", Merged: true}},
		time.Unix(3600, 0), testGrace,
	)
	want := contract.KanbanPresentation{
		Column:        contract.KanbanArchive,
		DisplayStatus: contract.DisplayTerminated,
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("presentation = %+v, want %+v", got, want)
	}
}

// A pass recorded for an earlier commit is filtered out before the reducer
// sees it, so the head it left behind reads as unreviewed rather than as a
// finished review.
func TestDeriveKanbanPresentationIgnoresAPassForAnEarlierHead(t *testing.T) {
	t.Parallel()
	got := contract.DeriveKanbanPresentation(
		contract.KanbanSessionFacts{AutoReview: true},
		[]contract.KanbanPRFacts{{URL: "pr/1"}},
		time.Unix(3600, 0), testGrace,
	)
	if got.DisplayStatus != contract.DisplayReviewScheduled {
		t.Fatalf("display status = %q, want %q", got.DisplayStatus, contract.DisplayReviewScheduled)
	}
}

// The display status must describe the PR the column was chosen from, so a
// landed PR cannot speak for a session whose other PR still needs work.
func TestDeriveKanbanPresentationSpeaksForTheChosenPR(t *testing.T) {
	t.Parallel()
	older := time.Unix(100, 0)
	newer := time.Unix(200, 0)

	t.Run("a merged pr does not hide live work", func(t *testing.T) {
		t.Parallel()
		got := contract.DeriveKanbanPresentation(
			contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{Activity: contract.ActivityActive},
				AutoInjectCI: true,
			},
			[]contract.KanbanPRFacts{
				{URL: "pr/1", Merged: true, UpdatedAt: newer},
				{URL: "pr/2", CI: contract.CIFailing, UpdatedAt: older},
			},
			time.Unix(3600, 0), testGrace,
		)
		want := contract.KanbanPresentation{
			Column:        contract.KanbanBuilding,
			DisplayStatus: contract.DisplayFixingCI,
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("presentation = %+v, want %+v", got, want)
		}
	})

	t.Run("only terminal prs report the best landing", func(t *testing.T) {
		t.Parallel()
		got := contract.DeriveKanbanPresentation(
			contract.KanbanSessionFacts{},
			[]contract.KanbanPRFacts{
				{URL: "pr/1", Closed: true, UpdatedAt: older},
				{URL: "pr/2", Merged: true, UpdatedAt: newer},
			},
			time.Unix(3600, 0), testGrace,
		)
		want := contract.KanbanPresentation{
			Column:        contract.KanbanFinished,
			DisplayStatus: contract.DisplayMerged,
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("presentation = %+v, want %+v", got, want)
		}
	})

	t.Run("a working agent puts the card in the working lane whatever its pr says", func(t *testing.T) {
		t.Parallel()
		got := contract.DeriveKanbanPresentation(
			sessionAt(contract.ActivityActive),
			[]contract.KanbanPRFacts{{URL: "pr/1"}},
			time.Unix(3600, 0), testGrace,
		)
		want := contract.KanbanPresentation{Column: contract.KanbanBuilding, DisplayStatus: contract.DisplayWorking}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("presentation = %+v, want %+v", got, want)
		}
	})
}

// A session is only as far along as its least ready live PR, and a PR stacked
// on another open PR is mergeable only into that PR's branch, never ready.
func TestDeriveKanbanPresentationLeastReadyPRSpeaks(t *testing.T) {
	t.Parallel()
	older := time.Unix(100, 0)
	newer := time.Unix(200, 0)
	present := func(prs ...contract.KanbanPRFacts) contract.KanbanPresentation {
		return contract.DeriveKanbanPresentation(contract.KanbanSessionFacts{}, prs, time.Unix(3600, 0), testGrace)
	}
	awaiting := func(url string, at time.Time) contract.KanbanPRFacts {
		return contract.KanbanPRFacts{URL: url, Review: contract.ReviewRequired, Mergeability: contract.MergeBlocked, CI: contract.CIPassing, UpdatedAt: at}
	}
	mergeable := func(url string, at time.Time) contract.KanbanPRFacts {
		return contract.KanbanPRFacts{URL: url, Mergeability: contract.MergeMergeable, CI: contract.CIPassing, UpdatedAt: at}
	}
	stacked := func(pr contract.KanbanPRFacts, parent int) contract.KanbanPRFacts {
		pr.StackParent = parent
		return pr
	}
	approved := func(pr contract.KanbanPRFacts) contract.KanbanPRFacts {
		pr.Review = contract.ReviewApproved
		pr.ExternalReview.Approved = true
		return pr
	}
	numbered := func(pr contract.KanbanPRFacts, number int) contract.KanbanPRFacts {
		pr.Number = number
		return pr
	}

	for _, tt := range []struct {
		name string
		prs  []contract.KanbanPRFacts
		want contract.KanbanPresentation
	}{
		{
			name: "two prs that need approval and one clean pr stacked on another session's pr",
			prs: []contract.KanbanPRFacts{
				awaiting("pr/8484", older),
				awaiting("pr/8485", older),
				stacked(mergeable("pr/8487", newer), 8277),
			},
			want: contract.KanbanPresentation{Column: contract.KanbanReady, DisplayStatus: contract.DisplayNeedsApproval},
		},
		{
			name: "a mergeable pr does not speak for one that needs approval",
			prs:  []contract.KanbanPRFacts{mergeable("pr/ready", newer), awaiting("pr/review", older)},
			want: contract.KanbanPresentation{Column: contract.KanbanReady, DisplayStatus: contract.DisplayNeedsApproval},
		},
		{
			name: "a draft nobody is finishing holds back a mergeable pr",
			prs:  []contract.KanbanPRFacts{mergeable("pr/ready", newer), {URL: "pr/draft", Draft: true, UpdatedAt: older}},
			want: contract.KanbanPresentation{Column: contract.KanbanNeedsAttention, DisplayStatus: contract.DisplayDraft},
		},
		{
			name: "every live pr mergeable is ready",
			prs:  []contract.KanbanPRFacts{mergeable("pr/a", newer), mergeable("pr/b", older)},
			want: contract.KanbanPresentation{Column: contract.KanbanReady, DisplayStatus: contract.DisplayMergeable},
		},
		{
			name: "a lone mergeable pr stacked on an open pr waits on it",
			prs:  []contract.KanbanPRFacts{stacked(mergeable("pr/child", newer), 8530)},
			want: contract.KanbanPresentation{Column: contract.KanbanReady, DisplayStatus: contract.DisplayWaitingOnBasePR},
		},
		{
			name: "an approved pr stacked on an open pr waits on it",
			prs:  []contract.KanbanPRFacts{stacked(approved(mergeable("pr/child", newer)), 8530)},
			want: contract.KanbanPresentation{Column: contract.KanbanReady, DisplayStatus: contract.DisplayWaitingOnBasePR},
		},
		{
			name: "a stacked pr with its own failing ci reports the failure",
			prs:  []contract.KanbanPRFacts{stacked(contract.KanbanPRFacts{URL: "pr/child", CI: contract.CIFailing, UpdatedAt: newer}, 8530)},
			want: contract.KanbanPresentation{Column: contract.KanbanNeedsAttention, DisplayStatus: contract.DisplayCIFailing},
		},
		{
			name: "a pr whose stack parent landed is ready",
			prs:  []contract.KanbanPRFacts{mergeable("pr/child", newer)},
			want: contract.KanbanPresentation{Column: contract.KanbanReady, DisplayStatus: contract.DisplayMergeable},
		},
		{
			name: "a pr that needs attention speaks for the session",
			prs:  []contract.KanbanPRFacts{awaiting("pr/review", newer), {URL: "pr/ci", CI: contract.CIFailing, UpdatedAt: older}},
			want: contract.KanbanPresentation{Column: contract.KanbanNeedsAttention, DisplayStatus: contract.DisplayCIFailing},
		},
		{
			name: "a pr whose ci is still running holds a session out of review",
			prs:  []contract.KanbanPRFacts{awaiting("pr/review", newer), {URL: "pr/ci", CI: contract.CIPending, UpdatedAt: older}},
			want: contract.KanbanPresentation{Column: contract.KanbanValidating, DisplayStatus: contract.DisplayWaitingOnCI},
		},
		{
			name: "a pr that needs attention speaks before one waiting on ci",
			prs: []contract.KanbanPRFacts{
				{URL: "pr/pending", CI: contract.CIPending, UpdatedAt: newer},
				{URL: "pr/ci", CI: contract.CIFailing, UpdatedAt: older},
			},
			want: contract.KanbanPresentation{Column: contract.KanbanNeedsAttention, DisplayStatus: contract.DisplayCIFailing},
		},
		{
			name: "within ready to merge a pr waiting on its parent speaks after one that needs approval",
			prs:  []contract.KanbanPRFacts{stacked(mergeable("pr/child", newer), 8277), awaiting("pr/review", older)},
			want: contract.KanbanPresentation{Column: contract.KanbanReady, DisplayStatus: contract.DisplayNeedsApproval},
		},
		{
			name: "a stack the session owns is ready when its parent is mergeable",
			prs: []contract.KanbanPRFacts{
				numbered(mergeable("pr/a", older), 10),
				numbered(stacked(mergeable("pr/b", newer), 10), 11),
			},
			want: contract.KanbanPresentation{Column: contract.KanbanReady, DisplayStatus: contract.DisplayMergeable},
		},
		{
			name: "a stack the session owns follows its parent",
			prs: []contract.KanbanPRFacts{
				numbered(awaiting("pr/a", older), 10),
				numbered(stacked(mergeable("pr/b", newer), 10), 11),
			},
			want: contract.KanbanPresentation{Column: contract.KanbanReady, DisplayStatus: contract.DisplayNeedsApproval},
		},
		{
			name: "a child in a stack the session owns still reports its own failing ci",
			prs: []contract.KanbanPRFacts{
				numbered(mergeable("pr/a", newer), 10),
				numbered(stacked(contract.KanbanPRFacts{URL: "pr/b", CI: contract.CIFailing, UpdatedAt: older}, 10), 11),
			},
			want: contract.KanbanPresentation{Column: contract.KanbanNeedsAttention, DisplayStatus: contract.DisplayCIFailing},
		},
		{
			name: "a merged pr with a stack parent recorded is still merged",
			prs:  []contract.KanbanPRFacts{stacked(contract.KanbanPRFacts{URL: "pr/old", Merged: true, UpdatedAt: newer}, 8277)},
			want: contract.KanbanPresentation{Column: contract.KanbanFinished, DisplayStatus: contract.DisplayMerged},
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			// The lane and its phrase; TestDeriveKanbanPresentationNextStep
			// covers the next step.
			if got := present(tt.prs...); got.Column != tt.want.Column || got.DisplayStatus != tt.want.DisplayStatus {
				t.Fatalf("presentation = %+v, want %+v", got, tt.want)
			}
		})
	}
}

func TestDeriveKanbanPresentationResumedAfterPRsSettled(t *testing.T) {
	t.Parallel()
	merged := time.Unix(1000, 0)
	before, after := merged.Add(-time.Minute), merged.Add(time.Minute)
	prompted := func(activity contract.ActivityState, at time.Time) contract.KanbanSessionFacts {
		session := sessionAt(activity)
		session.HumanPromptAt = at
		return session
	}
	done := contract.KanbanPresentation{Column: contract.KanbanFinished, DisplayStatus: contract.DisplayMerged}
	working := contract.KanbanPresentation{Column: contract.KanbanBuilding, DisplayStatus: contract.DisplayWorking}
	stopped := func(status contract.DisplayStatus) contract.KanbanPresentation {
		return contract.KanbanPresentation{Column: contract.KanbanNeedsAttention, DisplayStatus: status}
	}
	tests := []struct {
		name    string
		session contract.KanbanSessionFacts
		prs     []contract.KanbanPRFacts
		want    contract.KanbanPresentation
	}{
		{
			name:    "merged and untouched stays done",
			session: prompted(contract.ActivityIdle, before),
			prs:     []contract.KanbanPRFacts{{URL: "pr/1", Merged: true, SettledAt: merged}},
			want:    done,
		},
		{
			name:    "never prompted stays done",
			session: sessionAt(contract.ActivityIdle),
			prs:     []contract.KanbanPRFacts{{URL: "pr/1", Merged: true, SettledAt: merged}},
			want:    done,
		},
		{
			name:    "a prompt after the merge needs attention again once idle",
			session: prompted(contract.ActivityIdle, after),
			prs:     []contract.KanbanPRFacts{{URL: "pr/1", Merged: true, SettledAt: merged}},
			want:    stopped(contract.DisplayIdle),
		},
		{
			name:    "a resumed worker reads as working",
			session: prompted(contract.ActivityActive, after),
			prs:     []contract.KanbanPRFacts{{URL: "pr/1", Merged: true, SettledAt: merged}},
			want:    working,
		},
		{
			name:    "a resumed worker waiting on input needs input",
			session: prompted(contract.ActivityWaitingInput, after),
			prs:     []contract.KanbanPRFacts{{URL: "pr/1", Merged: true, SettledAt: merged}},
			want:    stopped(contract.DisplayNeedsInput),
		},
		{
			name:    "a closed pr resumes the same way",
			session: prompted(contract.ActivityIdle, after),
			prs:     []contract.KanbanPRFacts{{URL: "pr/1", Closed: true, SettledAt: merged}},
			want:    stopped(contract.DisplayIdle),
		},
		{
			name:    "an unknown settle time keeps the session done",
			session: prompted(contract.ActivityIdle, after),
			prs:     []contract.KanbanPRFacts{{URL: "pr/1", Merged: true}},
			want:    done,
		},
		{
			name:    "a pr that merged after the prompt keeps the session done",
			session: prompted(contract.ActivityIdle, after),
			prs: []contract.KanbanPRFacts{
				{URL: "pr/1", Merged: true, SettledAt: merged},
				{URL: "pr/2", Merged: true, SettledAt: after.Add(time.Minute)},
			},
			want: done,
		},
		{
			name:    "a prompt after every pr settled resumes",
			session: prompted(contract.ActivityIdle, after.Add(2*time.Minute)),
			prs: []contract.KanbanPRFacts{
				{URL: "pr/1", Merged: true, SettledAt: merged},
				{URL: "pr/2", Closed: true, SettledAt: after.Add(time.Minute)},
			},
			want: stopped(contract.DisplayIdle),
		},
		{
			name: "earlier artifact output does not hold a resumed session in validating",
			session: func() contract.KanbanSessionFacts {
				session := prompted(contract.ActivityIdle, after)
				session.HasArtifactOutput = true
				return session
			}(),
			prs:  []contract.KanbanPRFacts{{URL: "pr/1", Merged: true, SettledAt: merged}},
			want: stopped(contract.DisplayIdle),
		},
		{
			name:    "a live pr still speaks for a resumed session",
			session: prompted(contract.ActivityIdle, after),
			prs: []contract.KanbanPRFacts{
				{URL: "pr/1", Merged: true, SettledAt: merged},
				{URL: "pr/2", Mergeability: contract.MergeMergeable},
			},
			want: contract.KanbanPresentation{Column: contract.KanbanReady, DisplayStatus: contract.DisplayMergeable},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := contract.DeriveKanbanPresentation(tc.session, tc.prs, time.Unix(3600, 0), testGrace)
			if got.Column != tc.want.Column || got.DisplayStatus != tc.want.DisplayStatus {
				t.Fatalf("presentation = %+v, want %+v", got, tc.want)
			}
		})
	}
}

// Every idle card with open PR work says what happens next and when, so a
// person can tell work the follow-up sweep will pick up from work that waits
// on them.
func TestDeriveKanbanPresentationNextStep(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 7, 17, 0, 0, 0, time.Local)
	idle := func(mut func(*contract.KanbanSessionFacts)) contract.KanbanSessionFacts {
		s := sessionAt(contract.ActivityIdle)
		s.AutoInjectCI, s.AutoInjectReview = true, true
		if mut != nil {
			mut(&s)
		}
		return s
	}
	conflicting := contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPassing, Mergeability: contract.MergeConflicting}
	withPR := func(mut func(*contract.KanbanPRFacts)) contract.KanbanPRFacts {
		pr := conflicting
		mut(&pr)
		return pr
	}
	tests := []struct {
		name    string
		session contract.KanbanSessionFacts
		pr      contract.KanbanPRFacts
		want    string
	}{
		{"a follow-up the sweep has scheduled", idle(nil), withPR(func(p *contract.KanbanPRFacts) {
			p.FollowUpDueAt, p.FollowUpReminders = now.Add(16*time.Minute), 2
		}), "Follow-up due 17:16 (reminded 2 of 3)"},
		{"a follow-up that is due", idle(nil), withPR(func(p *contract.KanbanPRFacts) { p.FollowUpDueAt = now }), "Follow-up due now"},
		{"a stopped agent the sweep starts", idle(func(s *contract.KanbanSessionFacts) { s.Activity = contract.ActivityExited }), withPR(func(p *contract.KanbanPRFacts) {
			p.FollowUpDueAt, p.FollowUpStartsAgent = now, true
		}), "Agent restarts within a minute"},
		{"follow-ups that ran out", idle(nil), withPR(func(p *contract.KanbanPRFacts) { p.FollowUpsExhausted = true }), "Reminded 3 times, needs you"},
		{"a conflict with auto-fix off", idle(func(s *contract.KanbanSessionFacts) { s.AutoInjectCI = false }), conflicting, "Auto-fix is off, needs you"},
		{"a conflict with only its own switch off", idle(func(s *contract.KanbanSessionFacts) { s.AutoInjectConflicts = new(false) }), conflicting, "Auto-fix is off, needs you"},
		// The conflict is the person's to fix; CI still running on the head does
		// not change that.
		{"a conflict with auto-fix off while ci runs", idle(func(s *contract.KanbanSessionFacts) { s.AutoInjectCI = false }), withPR(func(p *contract.KanbanPRFacts) {
			p.CI, p.CIChangedAt = contract.CIPending, now.Add(-8*time.Minute)
		}), "Auto-fix is off, needs you"},
		{"ci still running", idle(nil), contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPending, CIChangedAt: now.Add(-8 * time.Minute)}, "Waiting on CI since 16:52"},
		{"threads the agent answered", idle(nil), contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPassing, UnresolvedThreads: true, ThreadsAnswered: true}, "Agent replied, waiting on the reviewer"},
		{"a clean draft", idle(nil), contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPassing, Draft: true}, "Draft, mark it ready when it is done"},
		{"only a person's approval left", idle(nil), contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPassing, Mergeability: contract.MergeBlocked}, "Waiting on a human approval"},
		{"a clean pr stacked on an open one", idle(nil), contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPassing, StackParent: 11484}, "Waiting on #11484 to land"},
		{"a clean pr stacked on another session's pr", idle(nil), contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPassing,
			StackParent: 11991, StackParentURL: "pr/11991", StackParentSession: "immybot-497"}, "Waiting on #11991 (immybot-497) to land"},
		// immybot-467's draft #11960 waits on immybot-459's #11855, which only
		// needs a person's approval: that, not the draft's own state, is why
		// it sits there.
		{"a pr waiting on another to merge", idle(nil), withPR(func(p *contract.KanbanPRFacts) {
			p.Draft, p.UnresolvedThreads, p.Mergeability = true, true, contract.MergeBlocked
			p.WaitingOn = []contract.KanbanDependency{{Number: 11855, URL: "pr/11855", Session: "immybot-459", Blocker: "needs your approval"}}
		}), "Waiting on #11855 (immybot-459), which needs your approval"},
		// immybot-462's #11873 conflicts with #11484's branch while #11484's CI
		// runs on its new head: rebasing now would have to be done again, and
		// nothing is the person's to do yet.
		{"a stacked pr whose parent is still moving", idle(nil), withPR(func(p *contract.KanbanPRFacts) {
			p.StackParent, p.FollowUpsExhausted = 11484, true
			p.ParentSettling = contract.KanbanParentSettling{Number: 11484, Reason: "CI running"}
		}), "Waiting on #11484 to settle (CI running), then rebase"},
		{"a stacked pr whose other session's parent is still moving", idle(nil), withPR(func(p *contract.KanbanPRFacts) {
			p.StackParent = 11484
			p.ParentSettling = contract.KanbanParentSettling{Number: 11484, URL: "pr/11484", Session: "immybot-347", Reason: "just pushed"}
		}), "Waiting on #11484 (immybot-347) to settle (just pushed), then rebase"},
		// #10011 waits on #9550, but its conflict with main is its own: the
		// card says the follow-up the sweep has scheduled for it.
		{"a waiting pr followed up for its conflict", idle(func(s *contract.KanbanSessionFacts) { s.Activity = contract.ActivityExited }), withPR(func(p *contract.KanbanPRFacts) {
			p.Mergeability = contract.MergeConflicting
			p.FollowUpDueAt, p.FollowUpStartsAgent = now, true
			p.WaitingOn = []contract.KanbanDependency{{Number: 9550, URL: "pr/9550"}}
		}), "Agent restarts within a minute"},
		// immybot-467's #11960 conflicts with master while it waits on
		// #11855, and nothing waits on it: the rebase after #11855 merges
		// clears both at once.
		{"a waiting pr with a conflict left for later", idle(nil), withPR(func(p *contract.KanbanPRFacts) {
			p.Mergeability = contract.MergeConflicting
			p.WaitingOn = []contract.KanbanDependency{{Number: 11855, URL: "pr/11855", Session: "immybot-459", Blocker: "needs your approval"}}
		}), "Merge conflicts; rebase after #11855 merges"},
		{"a pr waiting on two, one untracked", idle(nil), withPR(func(p *contract.KanbanPRFacts) {
			p.Mergeability = contract.MergeBlocked
			p.WaitingOn = []contract.KanbanDependency{{Number: 11855, Session: "immybot-459", Blocker: "fails CI"}, {Number: 11800}}
		}), "Waiting on #11855 (immybot-459), which fails CI; #11800 to merge"},
		{"an agent waiting on its person", idle(func(s *contract.KanbanSessionFacts) { s.Activity = contract.ActivityWaitingInput }), conflicting, "Waiting on your answer to the agent"},
		{"a working agent says nothing more", idle(func(s *contract.KanbanSessionFacts) { s.Activity = contract.ActivityActive }), conflicting, ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := contract.DeriveKanbanPresentation(tc.session, []contract.KanbanPRFacts{tc.pr}, now, testGrace)
			if got.NextStep != tc.want {
				t.Fatalf("next step = %q, want %q (column %s)", got.NextStep, tc.want, got.Column)
			}
		})
	}
}

// The PR others wait on says so, and the card links each PR it names, so a
// person sees what approving it unblocks.
func TestDeriveKanbanPresentationSaysWhatAPRBlocks(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 9, 15, 0, 0, 0, time.Local)
	session := sessionAt(contract.ActivityIdle)
	session.AutoInjectCI, session.AutoInjectReview = true, true
	blocking := contract.KanbanPRFacts{URL: "pr/11855", CI: contract.CIPassing, Mergeability: contract.MergeBlocked,
		Blocks: []contract.KanbanPRRef{{Number: 11960, URL: "pr/11960"}, {Number: 11970, URL: "pr/11970"}}}
	got := contract.DeriveKanbanPresentation(session, []contract.KanbanPRFacts{blocking}, now, testGrace)
	wantLinks := []contract.KanbanLink{{Text: "#11960", URL: "pr/11960"}, {Text: "#11970", URL: "pr/11970"}}
	if got.NextStep != "Waiting on a human approval · blocks #11960, #11970" || !reflect.DeepEqual(got.NextStepLinks, wantLinks) {
		t.Fatalf("presentation = %+v, want the approval step, what it blocks, and links", got)
	}

	waiting := contract.KanbanPRFacts{URL: "pr/11960", CI: contract.CIPassing,
		WaitingOn: []contract.KanbanDependency{{Number: 11855, URL: "pr/11855", Session: "immybot-459", Blocker: "needs your approval"}}}
	got = contract.DeriveKanbanPresentation(session, []contract.KanbanPRFacts{waiting}, now, testGrace)
	if !reflect.DeepEqual(got.NextStepLinks, []contract.KanbanLink{{Text: "#11855", URL: "pr/11855"}, {Text: "immybot-459", Session: "immybot-459"}}) {
		t.Fatalf("links = %+v, want #11855 and its session linked", got.NextStepLinks)
	}
}

// What a session declared it waits on (ao session set-blockers), and the
// sessions that declared they wait on it, drive the card's text and links,
// with or without a PR.
func TestDeriveKanbanPresentationSaysDeclaredBlockers(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 9, 15, 0, 0, 0, time.Local)
	session := sessionAt(contract.ActivityIdle)
	session.AutoInjectCI, session.AutoInjectReview = true, true
	session.WaitingOn = []contract.KanbanDependency{{Session: "immybot-459"}}
	clean := contract.KanbanPRFacts{URL: "pr/11960", CI: contract.CIPassing}
	got := contract.DeriveKanbanPresentation(session, []contract.KanbanPRFacts{clean}, now, testGrace)
	if got.NextStep != "Waiting on immybot-459" || !reflect.DeepEqual(got.NextStepLinks, []contract.KanbanLink{{Text: "immybot-459", Session: "immybot-459"}}) {
		t.Fatalf("presentation = %+v, want it waiting on immybot-459, linked", got)
	}

	got = contract.DeriveKanbanPresentation(session, nil, now, testGrace)
	if got.NextStep != "Waiting on immybot-459" {
		t.Fatalf("no-PR presentation = %+v, want it waiting on immybot-459", got)
	}

	blocking := sessionAt(contract.ActivityIdle)
	blocking.AutoInjectCI, blocking.AutoInjectReview = true, true
	blocking.Blocks = []contract.KanbanPRRef{{Session: "immybot-470"}}
	approval := contract.KanbanPRFacts{URL: "pr/11855", CI: contract.CIPassing, Mergeability: contract.MergeBlocked}
	got = contract.DeriveKanbanPresentation(blocking, []contract.KanbanPRFacts{approval}, now, testGrace)
	if got.NextStep != "Waiting on a human approval · blocks immybot-470" || !reflect.DeepEqual(got.NextStepLinks, []contract.KanbanLink{{Text: "immybot-470", Session: "immybot-470"}}) {
		t.Fatalf("presentation = %+v, want it to say and link the session it blocks", got)
	}
	// A session the sweep already names by its PR is not named twice.
	approval.Blocks = []contract.KanbanPRRef{{Number: 11970, URL: "pr/11970", Session: "immybot-470"}}
	got = contract.DeriveKanbanPresentation(blocking, []contract.KanbanPRFacts{approval}, now, testGrace)
	if got.NextStep != "Waiting on a human approval · blocks #11970" {
		t.Fatalf("next step = %q, want the blocked session named once, by its PR", got.NextStep)
	}
}

// A stopped agent with no live PR is placed by its newest report: done is
// finished work; anything else waits on a person, and the card says what for.
func TestDeriveKanbanPresentationStoppedAgentReadsItsReport(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 4, 16, 0, 0, 0, time.Local)
	stoppedAt := time.Date(2026, 12, 4, 14, 5, 0, 0, time.Local)
	reportAt := time.Date(2026, 12, 4, 13, 0, 0, 0, time.Local)
	idle := contract.SessionFacts{Activity: contract.ActivityIdle, LastActivityAt: stoppedAt, HasSignal: true, SignalExpected: true}
	report := func(state contract.ReportState, note string) contract.KanbanReport {
		return contract.KanbanReport{State: state, Note: note, At: reportAt}
	}
	merged := []contract.KanbanPRFacts{{URL: "pr/1", Merged: true, SettledAt: reportAt.Add(-time.Hour)}}
	tests := []struct {
		name     string
		session  contract.KanbanSessionFacts
		prs      []contract.KanbanPRFacts
		column   contract.KanbanColumn
		status   contract.DisplayStatus
		nextStep string
	}{
		{
			name:     "done is finished work",
			session:  contract.KanbanSessionFacts{SessionFacts: idle, LastReport: report(contract.ReportDone, "Shipped the\nfix to   staging")},
			column:   contract.KanbanFinished,
			status:   contract.DisplayDone,
			nextStep: "Done Dec 4: Shipped the fix to staging",
		},
		{
			name: "done with files is finished too",
			session: contract.KanbanSessionFacts{
				SessionFacts: idle, HasArtifactOutput: true, LastReport: report(contract.ReportDone, "Wrote the audit"),
			},
			column:   contract.KanbanFinished,
			status:   contract.DisplayDone,
			nextStep: "Done Dec 4: Wrote the audit",
		},
		{
			name:     "needs input says the question",
			session:  contract.KanbanSessionFacts{SessionFacts: idle, LastReport: report(contract.ReportNeedsInput, "Use A or B for the folder?")},
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayNeedsInput,
			nextStep: "Asked 3 hours ago: Use A or B for the folder?",
		},
		{
			name:     "stuck says on what",
			session:  contract.KanbanSessionFacts{SessionFacts: idle, LastReport: report(contract.ReportStuck, "No access to the tenant")},
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayBlocked,
			nextStep: "Stuck, reported 3 hours ago: No access to the tenant",
		},
		{
			name:     "a checkpoint is a task stopped part way",
			session:  contract.KanbanSessionFacts{SessionFacts: idle, LastReport: report(contract.ReportCheckpoint, "Half the tests pass")},
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayIdle,
			nextStep: "Stopped mid-task 14:05; last checkpoint: Half the tests pass",
		},
		{
			name:     "no report says it stopped without one",
			session:  contract.KanbanSessionFacts{SessionFacts: idle},
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayIdle,
			nextStep: "Stopped 14:05 without a report",
		},
		{
			name:     "files with no report wait on a review",
			session:  contract.KanbanSessionFacts{SessionFacts: idle, HasArtifactOutput: true},
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayAwaitingReview,
			nextStep: "Files waiting on your review",
		},
		{
			name: "a person's prompt after done is new work",
			session: contract.KanbanSessionFacts{
				SessionFacts: idle, HumanPromptAt: reportAt.Add(time.Minute), LastReport: report(contract.ReportDone, "Shipped"),
			},
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayIdle,
			nextStep: "Stopped 14:05, no report since your message",
		},
		{
			name: "an agent asking something after done waits on the answer",
			session: contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{Activity: contract.ActivityWaitingInput, LastActivityAt: stoppedAt, HasSignal: true},
				LastReport:   report(contract.ReportDone, "Shipped"),
			},
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayNeedsInput,
			nextStep: "Waiting on your answer to the agent",
		},
		{
			name: "resumed after its PRs merged and reported done again is finished",
			session: contract.KanbanSessionFacts{
				SessionFacts: idle, HumanPromptAt: reportAt.Add(-time.Minute), LastReport: report(contract.ReportDone, "Follow-up done"),
			},
			prs:      merged,
			column:   contract.KanbanFinished,
			status:   contract.DisplayDone,
			nextStep: "Done Dec 4: Follow-up done",
		},
		{
			name:     "a long note is cut to one line",
			session:  contract.KanbanSessionFacts{SessionFacts: idle, LastReport: report(contract.ReportStuck, strings.Repeat("word ", 40))},
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayBlocked,
			nextStep: "Stuck, reported 3 hours ago: " + strings.TrimSpace(strings.Repeat("word ", 20)) + "…",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := contract.DeriveKanbanPresentation(tt.session, tt.prs, now, time.Minute)
			if got.Column != tt.column || got.DisplayStatus != tt.status || got.NextStep != tt.nextStep {
				t.Fatalf("got %+v, want %s / %s / %q", got, tt.column, tt.status, tt.nextStep)
			}
		})
	}
}

// Nothing automated picks up a card in Needs attention, so every one says what
// it needs from a person, whatever mix of facts put it there.
func TestDeriveKanbanPresentationEveryNeedsAttentionCardSaysWhatItNeeds(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 4, 16, 0, 0, 0, time.Local)
	at := now.Add(-time.Hour)
	var sessions []contract.KanbanSessionFacts
	for _, activity := range []contract.ActivityState{contract.ActivityIdle, contract.ActivityExited, contract.ActivityWaitingInput, contract.ActivityBlocked, ""} {
		for _, report := range []contract.ReportState{"", contract.ReportDone, contract.ReportNeedsInput, contract.ReportStuck, contract.ReportCheckpoint} {
			for _, flags := range []int{0, 1, 2, 3, 4, 5, 6, 7, 8, 15, 31} {
				s := contract.KanbanSessionFacts{
					SessionFacts:      contract.SessionFacts{Activity: activity, LastActivityAt: at, HasSignal: activity != "", SignalExpected: true},
					HasArtifactOutput: flags&1 != 0,
					AutoInjectCI:      flags&2 != 0,
					AutoInjectReview:  flags&4 != 0,
					AutoReview:        flags&8 != 0,
				}
				if report != "" {
					s.LastReport = contract.KanbanReport{State: report, Note: "note", At: at}
				}
				if flags&16 != 0 {
					s.HumanPromptAt = at.Add(time.Minute)
				}
				sessions = append(sessions, s)
			}
		}
	}
	var prs [][]contract.KanbanPRFacts
	prs = append(prs, nil, []contract.KanbanPRFacts{{URL: "pr/m", Merged: true, SettledAt: at.Add(-time.Hour)}})
	for _, ci := range []contract.CIState{contract.CIPassing, contract.CIFailing, contract.CIPending, contract.CIUnknown} {
		for _, merge := range []contract.Mergeability{contract.MergeMergeable, contract.MergeConflicting, contract.MergeBlocked} {
			for bits := 0; bits < 64; bits++ {
				pr := contract.KanbanPRFacts{
					URL: "pr/1", CI: ci, Mergeability: merge, CIChangedAt: at,
					Draft:              bits&1 != 0,
					UnresolvedThreads:  bits&2 != 0,
					ThreadsAnswered:    bits&6 == 6,
					FollowUpsExhausted: bits&8 != 0,
					ExternalReview:     contract.KanbanExternalReviewFacts{ChangesRequested: bits&16 != 0},
					HasChecks:          bits&32 != 0,
				}
				prs = append(prs, []contract.KanbanPRFacts{pr})
			}
		}
	}
	for _, session := range sessions {
		for _, set := range prs {
			got := contract.DeriveKanbanPresentation(session, set, now, time.Minute)
			if got.Column == contract.KanbanNeedsAttention && got.NextStep == "" {
				t.Fatalf("Needs attention with no next step: %s\nsession %+v\nprs %+v", got.DisplayStatus, session, set)
			}
		}
	}
}

// immybot-451: the agent asked whether to push, and a checkpoint later restated
// that the push is held. Until someone answers, the card says what it asked and
// how long ago, not that AO's reminders ran out. Any message from a person or
// another session since answers it (immybot-461 kept its "?" for a day after
// Darren replied); an agent still blocked reports again.
func TestDeriveKanbanPresentationAQuestionHoldsTheSessionForAPerson(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 8, 12, 30, 0, 0, time.Local)
	asked := now.Add(-3 * 24 * time.Hour)
	restated := asked.Add(22 * time.Hour)
	question := contract.KanbanReport{State: contract.ReportNeedsInput, Note: "Push held: it would publish to QA Manager. Push?", At: asked}
	restatement := contract.KanbanReport{State: contract.ReportCheckpoint, Note: "Still holding the push", At: restated}
	held := func(mut func(*contract.KanbanSessionFacts)) contract.KanbanSessionFacts {
		s := contract.KanbanSessionFacts{
			SessionFacts: contract.SessionFacts{Activity: contract.ActivityIdle, LastActivityAt: now.Add(-time.Hour), HasSignal: true},
			AutoInjectCI: true, AutoInjectReview: true,
			LastReport: restatement, LastHold: question,
			HumanPromptAt: asked.Add(-time.Hour),
		}
		if mut != nil {
			mut(&s)
		}
		return s
	}
	failing := contract.KanbanPRFacts{URL: "pr/11824", CI: contract.CIFailing, Mergeability: contract.MergeConflicting, FollowUpsExhausted: true}
	ready := contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPassing, Mergeability: contract.MergeBlocked}
	tests := []struct {
		name     string
		session  contract.KanbanSessionFacts
		pr       contract.KanbanPRFacts
		column   contract.KanbanColumn
		status   contract.DisplayStatus
		nextStep string
	}{
		{
			name:     "a restated hold keeps the question on the card",
			session:  held(nil),
			pr:       failing,
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayNeedsInput,
			nextStep: "Asked 3 days ago: Push held: it would publish to QA Manager. Push?",
		},
		{
			name: "a person's message since answers it",
			session: held(func(s *contract.KanbanSessionFacts) {
				s.HumanPromptAt = asked.Add(time.Hour)
			}),
			pr:       failing,
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayCIFailing,
			nextStep: "Reminded 3 times, needs you",
		},
		{
			name: "a person's message answers a question the agent has not moved past",
			session: held(func(s *contract.KanbanSessionFacts) {
				s.LastReport = question
				s.HumanPromptAt = now.Add(-2 * time.Hour)
			}),
			pr:       failing,
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayCIFailing,
			nextStep: "Reminded 3 times, needs you",
		},
		{
			name: "another session's message since answers it",
			session: held(func(s *contract.KanbanSessionFacts) {
				s.LastHold.Answered = true
			}),
			pr:       failing,
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayCIFailing,
			nextStep: "Reminded 3 times, needs you",
		},
		{
			name: "a done report moves past it",
			session: held(func(s *contract.KanbanSessionFacts) {
				s.LastReport = contract.KanbanReport{State: contract.ReportDone, Note: "Pushed", At: restated}
			}),
			pr:       failing,
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayCIFailing,
			nextStep: "Reminded 3 times, needs you",
		},
		{
			name: "a stuck agent with a ready pr waits on a person",
			session: held(func(s *contract.KanbanSessionFacts) {
				s.LastReport = contract.KanbanReport{State: contract.ReportStuck, Note: "No QA access", At: restated}
			}),
			pr:       ready,
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayBlocked,
			nextStep: "Stuck, reported 2 days ago: No QA access",
		},
		{
			name: "a V2 blocked agent with a ready pr waits on a person",
			session: held(func(s *contract.KanbanSessionFacts) {
				s.LastReport = contract.KanbanReport{State: contract.ReportBlocked, Note: "Which QA tenant?", At: restated}
			}),
			pr:       ready,
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayBlocked,
			nextStep: "Blocked, reported 2 days ago: Which QA tenant?",
		},
		{
			name: "a restated V2 blocked report keeps follow-ups off a failing pr",
			session: held(func(s *contract.KanbanSessionFacts) {
				s.LastHold = contract.KanbanReport{State: contract.ReportBlocked, Note: "No QA access", At: asked}
			}),
			pr:       failing,
			column:   contract.KanbanNeedsAttention,
			status:   contract.DisplayBlocked,
			nextStep: "Blocked, reported 3 days ago: No QA access",
		},
		{
			name: "a working agent is in the working lane",
			session: held(func(s *contract.KanbanSessionFacts) {
				s.Activity = contract.ActivityActive
			}),
			pr:     failing,
			column: contract.KanbanBuilding,
			status: contract.DisplayFixingCI,
		},
		{
			name:     "merged work stays finished",
			session:  held(nil),
			pr:       contract.KanbanPRFacts{URL: "pr/1", Merged: true, SettledAt: now.Add(-24 * time.Hour)},
			column:   contract.KanbanFinished,
			status:   contract.DisplayMerged,
			nextStep: "",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := contract.DeriveKanbanPresentation(tt.session, []contract.KanbanPRFacts{tt.pr}, now, time.Minute)
			if got.Column != tt.column || got.DisplayStatus != tt.status || got.NextStep != tt.nextStep {
				t.Fatalf("got %+v, want %s / %s / %q", got, tt.column, tt.status, tt.nextStep)
			}
		})
	}
}

// immybot's master regression: six PRs failed LabsServiceTests because master
// does. That failure is not theirs, so it does not put them among PRs that
// need fixing; the card says master fails too and what unblocks them.
func TestDeriveKanbanPresentationAFailureTheBaseBranchHasIsNotThePRs(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.Local)
	idle := contract.KanbanSessionFacts{
		SessionFacts: contract.SessionFacts{Activity: contract.ActivityIdle, LastActivityAt: now.Add(-time.Hour), HasSignal: true},
		AutoInjectCI: true, AutoInjectReview: true,
	}
	inherited := contract.KanbanPRFacts{
		URL: "pr/11211", CI: contract.CIFailing, Mergeability: contract.MergeBlocked, FollowUpsExhausted: true,
		BaseFailure: contract.KanbanBaseFailure{
			Branch: "master", Check: "Backend Tests (others)", FixPR: 11962,
			Test: "Immybot.Backend.Web.Common.UnitTests.Labs.LabsServiceTests.EverySwitchDeclaresItsLabsScopesOnItsFeatureOptionsMember",
		},
	}
	got := contract.DeriveKanbanPresentation(idle, []contract.KanbanPRFacts{inherited}, now, time.Minute)
	if got.Column != contract.KanbanValidating || got.DisplayStatus != contract.DisplayBaseCIFailing ||
		got.NextStep != "Fails on master too (LabsServiceTests), waiting on #11962 to merge" {
		t.Fatalf("got %+v, want validating, Base CI failing, waiting on the fix", got)
	}
	// With the base's run, the fix's page and its session known, the card
	// links each.
	linked := inherited
	linked.BaseFailure.URL, linked.BaseFailure.FixURL, linked.BaseFailure.FixSession = "run/7", "pr/11962", "immybot-470"
	got = contract.DeriveKanbanPresentation(idle, []contract.KanbanPRFacts{linked}, now, time.Minute)
	wantLinks := []contract.KanbanLink{{Text: "LabsServiceTests", URL: "run/7"}, {Text: "#11962", URL: "pr/11962"}, {Text: "immybot-470", Session: "immybot-470"}}
	if got.NextStep != "Fails on master too (LabsServiceTests), waiting on #11962 (immybot-470) to merge" || !reflect.DeepEqual(got.NextStepLinks, wantLinks) {
		t.Fatalf("got %+v, want the run, the fix and its session linked", got)
	}
	unknownFix := inherited
	unknownFix.BaseFailure.FixPR = 0
	got = contract.DeriveKanbanPresentation(idle, []contract.KanbanPRFacts{unknownFix}, now, time.Minute)
	if got.NextStep != "Fails on master too (LabsServiceTests): not this PR" || got.DisplayStatus != contract.DisplayBaseCIFailing {
		t.Fatalf("got %+v, want it named the base's", got)
	}
	working := idle
	working.Activity = contract.ActivityActive
	if got := contract.DeriveKanbanPresentation(working, []contract.KanbanPRFacts{inherited}, now, time.Minute); got.DisplayStatus != contract.DisplayWorking {
		t.Fatalf("working agent reads %s, want Working: it is not fixing master's failure", got.DisplayStatus)
	}
}

// While master runs the check on a fix that just merged, a PR that failed it
// the same way waits on that run, not on a person.
func TestDeriveKanbanPresentationWaitsOnTheBasesCI(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 8, 14, 0, 0, 0, time.Local)
	idle := contract.KanbanSessionFacts{
		SessionFacts: contract.SessionFacts{Activity: contract.ActivityIdle, LastActivityAt: now.Add(-time.Hour), HasSignal: true},
		AutoInjectCI: true, AutoInjectReview: true,
	}
	pr := contract.KanbanPRFacts{
		URL: "pr/11211", CI: contract.CIFailing, Mergeability: contract.MergeBlocked, FollowUpsExhausted: true,
		BaseFailure: contract.KanbanBaseFailure{Branch: "master", Check: "Backend Tests (others)", Pending: true, FixPR: 11962},
	}
	got := contract.DeriveKanbanPresentation(idle, []contract.KanbanPRFacts{pr}, now, time.Minute)
	if got.Column != contract.KanbanValidating || got.NextStep != "Waiting on master's CI to finish (fix #11962 merged); rebase notice follows" {
		t.Fatalf("got %+v, want validating, waiting on master's CI with the merged fix", got)
	}
	pr.BaseFailure.FixPR = 0
	if got := contract.DeriveKanbanPresentation(idle, []contract.KanbanPRFacts{pr}, now, time.Minute); got.NextStep != "Waiting on master's CI to finish" {
		t.Fatalf("next step = %q, want it waiting on master's CI", got.NextStep)
	}
}

// A worker's question for its orchestrator waits on the orchestrator, in
// Validating and without the question mark, until it answers. Unanswered for
// OrchestratorAnswerWindow, or handed on with ao session escalate, it is the
// user's question mark at once; a question for the user always is.
func TestDeriveKanbanPresentationAQuestionForTheOrchestratorWaitsOnIt(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 8, 15, 0, 0, 0, time.Local)
	ask := func(age time.Duration, mut func(*contract.KanbanReport)) contract.KanbanSessionFacts {
		q := contract.KanbanReport{State: contract.ReportNeedsInput, Note: "Should #11901 wait for master's fix?", At: now.Add(-age),
			Audience: contract.ReportForOrchestrator, AskedSession: "immybot-434"}
		if mut != nil {
			mut(&q)
		}
		return contract.KanbanSessionFacts{
			SessionFacts: contract.SessionFacts{Activity: contract.ActivityIdle, LastActivityAt: now.Add(-age), HasSignal: true},
			AutoInjectCI: true, LastReport: q, LastHold: q,
		}
	}
	failing := []contract.KanbanPRFacts{{URL: "pr/11901", CI: contract.CIFailing, Mergeability: contract.MergeMergeable}}
	askedInChat := ask(4*time.Minute, func(q *contract.KanbanReport) { q.State = contract.ReportBlocked })
	askedInChat.Activity = contract.ActivityWaitingInput
	for _, tc := range []struct {
		name     string
		session  contract.KanbanSessionFacts
		prs      []contract.KanbanPRFacts
		column   contract.KanbanColumn
		status   contract.DisplayStatus
		nextStep string
	}{
		{"it waits on the orchestrator", ask(10*time.Minute, nil), nil,
			contract.KanbanValidating, contract.DisplayWaitingOnOrchestrator, "Asked immybot-434 10 minutes ago: Should #11901 wait for master's fix?"},
		{"so does one with a failing PR", ask(10*time.Minute, nil), failing,
			contract.KanbanValidating, contract.DisplayWaitingOnOrchestrator, "Asked immybot-434 10 minutes ago: Should #11901 wait for master's fix?"},
		{"unanswered for 30 minutes it is the user's", ask(contract.OrchestratorAnswerWindow, nil), nil,
			contract.KanbanNeedsAttention, contract.DisplayNeedsInput, "Asked 30 minutes ago: Should #11901 wait for master's fix?"},
		{"escalated it is the user's at once", ask(2*time.Minute, func(q *contract.KanbanReport) { q.EscalatedAt = now.Add(-time.Minute) }), nil,
			contract.KanbanNeedsAttention, contract.DisplayNeedsInput, "Asked 2 minutes ago: Should #11901 wait for master's fix?"},
		{"one for the user is the user's at once", ask(time.Minute, func(q *contract.KanbanReport) { q.Audience, q.AskedSession = contract.ReportForUser, "" }), nil,
			contract.KanbanNeedsAttention, contract.DisplayNeedsInput, "Asked 1 minute ago: Should #11901 wait for master's fix?"},
		{"left by the orchestrator and asked in the worker's chat it is the user's", askedInChat, nil,
			contract.KanbanNeedsAttention, contract.DisplayBlocked, "Blocked, reported 4 minutes ago: Should #11901 wait for master's fix?"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := contract.DeriveKanbanPresentation(tc.session, tc.prs, now, time.Minute)
			if got.Column != tc.column || got.DisplayStatus != tc.status || got.NextStep != tc.nextStep {
				t.Fatalf("got %+v, want %s / %s / %q", got, tc.column, tc.status, tc.nextStep)
			}
		})
	}
	answered := ask(10*time.Minute, func(q *contract.KanbanReport) { q.Answered = true })
	if got := contract.DeriveKanbanPresentation(answered, nil, now, time.Minute); got.DisplayStatus == contract.DisplayWaitingOnOrchestrator || got.DisplayStatus == contract.DisplayNeedsInput {
		t.Fatalf("answered question still held: %+v", got)
	}
}

// A card links each PR its next step names and the session that owns one it
// waits on, and nothing it does not name: a follow-up step that blocks #11991
// does not link #1199, which it only waits on.
func TestDeriveKanbanPresentationLinksWhatTheCardWaitsOn(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 12, 9, 0, 0, 0, time.Local)
	session := sessionAt(contract.ActivityIdle)
	session.AutoInjectCI, session.AutoInjectReview = true, true
	for _, tc := range []struct {
		name  string
		pr    contract.KanbanPRFacts
		live  []contract.KanbanPRFacts
		links []contract.KanbanLink
	}{
		{name: "stack parent", pr: contract.KanbanPRFacts{URL: "pr/11992", CI: contract.CIPassing, Mergeability: contract.MergeMergeable,
			StackParent: 11991, StackParentURL: "pr/11991", StackParentSession: "immybot-497"},
			links: []contract.KanbanLink{{Text: "#11991", URL: "pr/11991"}, {Text: "immybot-497", Session: "immybot-497"}}},
		{name: "dependency", pr: contract.KanbanPRFacts{URL: "pr/11960", CI: contract.CIPassing, Mergeability: contract.MergeBlocked,
			WaitingOn: []contract.KanbanDependency{{Number: 11855, URL: "pr/11855", Session: "immybot-459", Blocker: "needs your approval"}}},
			links: []contract.KanbanLink{{Text: "#11855", URL: "pr/11855"}, {Text: "immybot-459", Session: "immybot-459"}}},
		{name: "a number it does not name", pr: contract.KanbanPRFacts{URL: "pr/2", CI: contract.CIPassing, Mergeability: contract.MergeConflicting,
			FollowUpDueAt: now, Blocks: []contract.KanbanPRRef{{Number: 11991, URL: "pr/11991"}},
			WaitingOn: []contract.KanbanDependency{{Number: 1199, URL: "pr/1199", Session: "immybot-400"}}},
			links: []contract.KanbanLink{{Text: "#11991", URL: "pr/11991"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := contract.DeriveKanbanPresentation(session, []contract.KanbanPRFacts{tc.pr}, now, testGrace)
			if !reflect.DeepEqual(got.NextStepLinks, tc.links) {
				t.Fatalf("next step %q links %+v, want %+v", got.NextStep, got.NextStepLinks, tc.links)
			}
		})
	}
}

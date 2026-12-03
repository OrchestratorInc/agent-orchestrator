package contract_test

import (
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

// deriveColumn asserts only the stage-one placement. The column is derived from
// lifecycle facts alone, so it needs neither worker activity nor the clock.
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
			name:    "no pr is still building",
			session: contract.KanbanSessionFacts{},
			want:    contract.KanbanBuilding,
		},
		{
			name:    "artifact output without a pr is validating",
			session: contract.KanbanSessionFacts{HasArtifactOutput: true},
			want:    contract.KanbanValidating,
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
			name: "draft is ao validation work",
			pr:   contract.KanbanPRFacts{URL: "pr/1", Draft: true},
			want: contract.KanbanValidating,
		},
		{
			name: "merged is ready",
			pr:   contract.KanbanPRFacts{URL: "pr/1", Merged: true},
			want: contract.KanbanReady,
		},
		{
			name: "closed without merge is ready",
			pr:   contract.KanbanPRFacts{URL: "pr/1", Closed: true},
			want: contract.KanbanReady,
		},
		{
			name: "closed draft is still ready",
			pr:   contract.KanbanPRFacts{URL: "pr/1", Closed: true, Draft: true},
			want: contract.KanbanReady,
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
			name: "ao's own approval alone is not ready",
			pr: contract.KanbanPRFacts{
				URL:          "pr/1",
				Review:       contract.ReviewApproved,
				Mergeability: contract.MergeBlocked,
				ReviewRun:    contract.KanbanReviewRunFacts{Present: true},
			},
			want: contract.KanbanNeedsReview,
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
			name:    "failing ci with injection off is validating, not in review",
			session: contract.KanbanSessionFacts{},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				CI:        contract.CIFailing,
				ReviewRun: contract.KanbanReviewRunFacts{Present: true},
			},
			want: contract.KanbanValidating,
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
			name: "merge conflicts keep a pr out of review",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing,
				Review: contract.ReviewRequired, Mergeability: contract.MergeConflicting,
			},
			want: contract.KanbanValidating,
		},
		{
			name: "a clean pr with passing ci waiting on a person's approval is in review",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIPassing,
				Review: contract.ReviewRequired, Mergeability: contract.MergeBlocked,
			},
			want: contract.KanbanNeedsReview,
		},
		{
			name:    "auto review owns an unreviewed head",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr:      contract.KanbanPRFacts{URL: "pr/1"},
			want:    contract.KanbanValidating,
		},
		{
			name:    "auto review off hands an unreviewed head to a person",
			session: contract.KanbanSessionFacts{},
			pr:      contract.KanbanPRFacts{URL: "pr/1"},
			want:    contract.KanbanNeedsReview,
		},
		{
			name:    "auto review hands the loop over once its pass approved this head",
			session: contract.KanbanSessionFacts{AutoReview: true},
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Outcome: true},
			},
			want: contract.KanbanNeedsReview,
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
			name: "without auto review, a cancelled pass hands the pr to a person",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", Mergeability: contract.MergeMergeable,
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Cancelled: true},
			},
			want: contract.KanbanNeedsReview,
		},
		{
			name: "without auto review, a failed pass hands the pr to a person",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", Mergeability: contract.MergeMergeable,
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Failed: true},
			},
			want: contract.KanbanNeedsReview,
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
			name: "human approval with merge conflicts is not ready",
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewApproved,
				Mergeability:   contract.MergeConflicting,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			want: contract.KanbanValidating,
		},
		{
			name: "human approval with failing ci is not ready",
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewApproved,
				CI:             contract.CIFailing,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			want: contract.KanbanValidating,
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
// the PR reads as an unreviewed head and the review-feedback loop restarts: AO
// takes the next turn with auto review on, a person takes it with it off.
func TestDeriveKanbanColumnStaleReviewRunStartsANewCycle(t *testing.T) {
	t.Parallel()
	session := contract.KanbanSessionFacts{AutoReview: true}
	pr := contract.KanbanPRFacts{URL: "pr/1"}
	if got := deriveColumn(session, []contract.KanbanPRFacts{pr}); got != contract.KanbanValidating {
		t.Fatalf("auto review on: column = %q, want %q", got, contract.KanbanValidating)
	}
	if got := deriveColumn(contract.KanbanSessionFacts{}, []contract.KanbanPRFacts{pr}); got != contract.KanbanNeedsReview {
		t.Fatalf("auto review off: column = %q, want %q", got, contract.KanbanNeedsReview)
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
		if got != contract.KanbanReady {
			t.Fatalf("column = %q, want %q", got, contract.KanbanReady)
		}
	})

	t.Run("a pr still validating holds the session out of review", func(t *testing.T) {
		t.Parallel()
		got := deriveColumn(contract.KanbanSessionFacts{}, []contract.KanbanPRFacts{
			{URL: "pr/validating", Draft: true, UpdatedAt: newer},
			{URL: "pr/needs-review", UpdatedAt: older},
		})
		if got != contract.KanbanValidating {
			t.Fatalf("column = %q, want %q", got, contract.KanbanValidating)
		}
	})

	t.Run("ties break on the newest pr then on url", func(t *testing.T) {
		t.Parallel()
		prs := []contract.KanbanPRFacts{
			{URL: "pr/b", Draft: true, UpdatedAt: older},
			{URL: "pr/a", Draft: true, UpdatedAt: older},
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
	if got.Column != contract.KanbanValidating || got.DisplayStatus != contract.DisplayInterrupted {
		t.Fatalf("presentation = %+v, want %q/%q", got, contract.KanbanValidating, contract.DisplayInterrupted)
	}
}

func TestDeriveKanbanPresentationBuilding(t *testing.T) {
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
			if got.Column != contract.KanbanBuilding {
				t.Fatalf("column = %q, want %q", got.Column, contract.KanbanBuilding)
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
			if got.Column != contract.KanbanValidating || got.DisplayStatus != tc.want {
				t.Fatalf("presentation = %+v, want %s/%s", got, contract.KanbanValidating, tc.want)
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
		// Validating: the AO-driven loop.
		{
			name:       "a draft with nothing else to say is a draft",
			pr:         contract.KanbanPRFacts{URL: "pr/1", Draft: true},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayDraft,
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
			wantColumn: contract.KanbanValidating,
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
			name:       "failing ci on a draft with auto-fix off says ci failing",
			pr:         contract.KanbanPRFacts{URL: "pr/1", Draft: true, CI: contract.CIFailing},
			wantColumn: contract.KanbanValidating,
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
			wantColumn: contract.KanbanValidating,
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
			name:       "auto review never reviews a draft, so a draft says draft",
			session:    contract.KanbanSessionFacts{AutoReview: true},
			pr:         contract.KanbanPRFacts{URL: "pr/1", Draft: true},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayDraft,
		},
		{
			name: "a working worker outranks a scheduled review",
			session: contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{Activity: contract.ActivityActive},
				AutoReview:   true,
			},
			pr:         contract.KanbanPRFacts{URL: "pr/1"},
			wantColumn: contract.KanbanValidating,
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
			name: "a cancelled pass without auto review is in review and cancelled",
			pr: contract.KanbanPRFacts{
				URL:       "pr/1",
				ReviewRun: contract.KanbanReviewRunFacts{Present: true, Cancelled: true},
			},
			wantColumn: contract.KanbanNeedsReview,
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

		// In review: the loop seen from the person's side.
		{
			name:       "an open pr nobody is handling is awaiting review",
			pr:         contract.KanbanPRFacts{URL: "pr/1"},
			wantColumn: contract.KanbanNeedsReview,
			want:       contract.DisplayAwaitingReview,
		},
		{
			name:       "a working worker outranks an open review",
			session:    sessionAt(contract.ActivityActive),
			pr:         contract.KanbanPRFacts{URL: "pr/1"},
			wantColumn: contract.KanbanNeedsReview,
			want:       contract.DisplayWorking,
		},
		{
			name:       "a worker waiting on input needs input while in review",
			session:    sessionAt(contract.ActivityWaitingInput),
			pr:         contract.KanbanPRFacts{URL: "pr/1"},
			wantColumn: contract.KanbanNeedsReview,
			want:       contract.DisplayNeedsInput,
		},
		{
			name:       "merge conflicts are validating with merge conflicts",
			pr:         contract.KanbanPRFacts{URL: "pr/1", Mergeability: contract.MergeConflicting},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayMergeConflicts,
		},
		{
			name: "an approved pr with merge conflicts is validating with merge conflicts",
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewApproved,
				Mergeability:   contract.MergeConflicting,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			wantColumn: contract.KanbanValidating,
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
			name: "an empty ci rollup that stayed empty means no checks, so it is in review",
			pr: contract.KanbanPRFacts{
				URL: "pr/1", CI: contract.CIUnknown, CIChangedAt: time.Unix(0, 0),
			},
			wantColumn: contract.KanbanNeedsReview,
			want:       contract.DisplayAwaitingReview,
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
			name:       "unresolved threads nobody is resolving are validating and commented",
			pr:         contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPassing, UnresolvedThreads: true},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayCommented,
		},
		{
			name:       "a clean pr with passing ci is in review awaiting review",
			pr:         contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIPassing, Review: contract.ReviewRequired, Mergeability: contract.MergeBlocked},
			wantColumn: contract.KanbanNeedsReview,
			want:       contract.DisplayAwaitingReview,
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
			name: "a blocked worker outranks an open review",
			session: contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{Activity: contract.ActivityBlocked},
			},
			pr:         contract.KanbanPRFacts{URL: "pr/1"},
			wantColumn: contract.KanbanNeedsReview,
			want:       contract.DisplayBlocked,
		},
		{
			name: "an exited worker outranks an open review",
			session: contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{Activity: contract.ActivityExited},
			},
			pr:         contract.KanbanPRFacts{URL: "pr/1"},
			wantColumn: contract.KanbanNeedsReview,
			want:       contract.DisplayExited,
		},
		{
			name: "a silent worker past grace has no signal while in review",
			session: contract.KanbanSessionFacts{
				SessionFacts: contract.SessionFacts{
					HasSignal:      false,
					SignalExpected: true,
					LastActivityAt: time.Unix(0, 0),
				},
			},
			pr:         contract.KanbanPRFacts{URL: "pr/1"},
			wantColumn: contract.KanbanNeedsReview,
			want:       contract.DisplayNoSignal,
		},
		{
			name:       "failing ci nobody is fixing is validating and says ci failing",
			pr:         contract.KanbanPRFacts{URL: "pr/1", CI: contract.CIFailing},
			wantColumn: contract.KanbanValidating,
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
			wantColumn: contract.KanbanValidating,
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
			wantColumn: contract.KanbanValidating,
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

		// Ready: how the pr landed, or what stands between it and the button.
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
			name: "an approved pr blocked by checks is validating with ci failing",
			pr: contract.KanbanPRFacts{
				URL:            "pr/1",
				Review:         contract.ReviewApproved,
				Mergeability:   contract.MergeBlocked,
				CI:             contract.CIFailing,
				ExternalReview: contract.KanbanExternalReviewFacts{Approved: true},
			},
			wantColumn: contract.KanbanValidating,
			want:       contract.DisplayCIFailing,
		},
		{
			name:       "a working worker outranks a mergeable pr",
			session:    sessionAt(contract.ActivityActive),
			pr:         contract.KanbanPRFacts{URL: "pr/1", Mergeability: contract.MergeMergeable},
			wantColumn: contract.KanbanReady,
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
			name:       "a merged pr reports the merge after the worker exits",
			session:    sessionAt(contract.ActivityExited),
			pr:         contract.KanbanPRFacts{URL: "pr/1", Merged: true},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayMerged,
		},
		{
			name:       "a merged pr reports the merge while the worker is still working",
			session:    sessionAt(contract.ActivityActive),
			pr:         contract.KanbanPRFacts{URL: "pr/1", Merged: true},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayMerged,
		},
		{
			name:       "a merged pr is merged",
			pr:         contract.KanbanPRFacts{URL: "pr/1", Merged: true},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayMerged,
		},
		{
			name:       "a closed pr closed without merging",
			pr:         contract.KanbanPRFacts{URL: "pr/1", Closed: true},
			wantColumn: contract.KanbanReady,
			want:       contract.DisplayClosed,
		},
		{
			name:       "a merged pr reports the merge, not its stale merge readiness",
			pr:         contract.KanbanPRFacts{URL: "pr/1", Merged: true, Mergeability: contract.MergeMergeable},
			wantColumn: contract.KanbanReady,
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
	if got != want {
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
			Column:        contract.KanbanValidating,
			DisplayStatus: contract.DisplayFixingCI,
		}
		if got != want {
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
			Column:        contract.KanbanReady,
			DisplayStatus: contract.DisplayMerged,
		}
		if got != want {
			t.Fatalf("presentation = %+v, want %+v", got, want)
		}
	})

	t.Run("a pr keeps the card out of building whatever the worker is doing", func(t *testing.T) {
		t.Parallel()
		got := contract.DeriveKanbanPresentation(
			sessionAt(contract.ActivityActive),
			[]contract.KanbanPRFacts{{URL: "pr/1"}},
			time.Unix(3600, 0), testGrace,
		)
		if got.Column == contract.KanbanBuilding {
			t.Fatalf("presentation = %+v, want a pr-driven placement", got)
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
	inRepo := func(pr contract.KanbanPRFacts, repo string) contract.KanbanPRFacts {
		pr.Host, pr.Repo = "github.com", repo
		return pr
	}

	for _, tt := range []struct {
		name string
		prs  []contract.KanbanPRFacts
		want contract.KanbanPresentation
	}{
		{
			name: "two prs awaiting review and one clean pr stacked on another session's pr",
			prs: []contract.KanbanPRFacts{
				awaiting("pr/8484", older),
				awaiting("pr/8485", older),
				stacked(mergeable("pr/8487", newer), 8277),
			},
			want: contract.KanbanPresentation{Column: contract.KanbanNeedsReview, DisplayStatus: contract.DisplayAwaitingReview},
		},
		{
			name: "a mergeable pr does not speak for one awaiting review",
			prs:  []contract.KanbanPRFacts{mergeable("pr/ready", newer), awaiting("pr/review", older)},
			want: contract.KanbanPresentation{Column: contract.KanbanNeedsReview, DisplayStatus: contract.DisplayAwaitingReview},
		},
		{
			name: "a draft holds back a mergeable pr",
			prs:  []contract.KanbanPRFacts{mergeable("pr/ready", newer), {URL: "pr/draft", Draft: true, UpdatedAt: older}},
			want: contract.KanbanPresentation{Column: contract.KanbanValidating, DisplayStatus: contract.DisplayDraft},
		},
		{
			name: "every live pr mergeable is ready",
			prs:  []contract.KanbanPRFacts{mergeable("pr/a", newer), mergeable("pr/b", older)},
			want: contract.KanbanPresentation{Column: contract.KanbanReady, DisplayStatus: contract.DisplayMergeable},
		},
		{
			name: "a lone mergeable pr stacked on an open pr waits on it",
			prs:  []contract.KanbanPRFacts{stacked(mergeable("pr/child", newer), 8530)},
			want: contract.KanbanPresentation{Column: contract.KanbanNeedsReview, DisplayStatus: contract.DisplayWaitingOnBasePR},
		},
		{
			name: "an approved pr stacked on an open pr waits on it",
			prs:  []contract.KanbanPRFacts{stacked(approved(mergeable("pr/child", newer)), 8530)},
			want: contract.KanbanPresentation{Column: contract.KanbanNeedsReview, DisplayStatus: contract.DisplayWaitingOnBasePR},
		},
		{
			name: "a stacked pr with its own failing ci reports the failure",
			prs:  []contract.KanbanPRFacts{stacked(contract.KanbanPRFacts{URL: "pr/child", CI: contract.CIFailing, UpdatedAt: newer}, 8530)},
			want: contract.KanbanPresentation{Column: contract.KanbanValidating, DisplayStatus: contract.DisplayCIFailing},
		},
		{
			name: "a pr whose stack parent landed is ready",
			prs:  []contract.KanbanPRFacts{mergeable("pr/child", newer)},
			want: contract.KanbanPresentation{Column: contract.KanbanReady, DisplayStatus: contract.DisplayMergeable},
		},
		{
			name: "a pr that needs fixing holds a session out of review",
			prs:  []contract.KanbanPRFacts{awaiting("pr/review", newer), {URL: "pr/ci", CI: contract.CIFailing, UpdatedAt: older}},
			want: contract.KanbanPresentation{Column: contract.KanbanValidating, DisplayStatus: contract.DisplayCIFailing},
		},
		{
			name: "a pr whose ci is still running holds a session out of review",
			prs:  []contract.KanbanPRFacts{awaiting("pr/review", newer), {URL: "pr/ci", CI: contract.CIPending, UpdatedAt: older}},
			want: contract.KanbanPresentation{Column: contract.KanbanValidating, DisplayStatus: contract.DisplayWaitingOnCI},
		},
		{
			name: "within validating a pr that needs fixing speaks before one waiting on ci",
			prs: []contract.KanbanPRFacts{
				{URL: "pr/pending", CI: contract.CIPending, UpdatedAt: newer},
				{URL: "pr/ci", CI: contract.CIFailing, UpdatedAt: older},
			},
			want: contract.KanbanPresentation{Column: contract.KanbanValidating, DisplayStatus: contract.DisplayCIFailing},
		},
		{
			name: "within review a pr waiting on its parent speaks after one awaiting review",
			prs:  []contract.KanbanPRFacts{stacked(mergeable("pr/child", newer), 8277), awaiting("pr/review", older)},
			want: contract.KanbanPresentation{Column: contract.KanbanNeedsReview, DisplayStatus: contract.DisplayAwaitingReview},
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
			name: "a stack the session owns follows its parent into review",
			prs: []contract.KanbanPRFacts{
				numbered(awaiting("pr/a", older), 10),
				numbered(stacked(mergeable("pr/b", newer), 10), 11),
			},
			want: contract.KanbanPresentation{Column: contract.KanbanNeedsReview, DisplayStatus: contract.DisplayAwaitingReview},
		},
		{
			name: "a child in a stack the session owns still reports its own failing ci",
			prs: []contract.KanbanPRFacts{
				numbered(mergeable("pr/a", newer), 10),
				numbered(stacked(contract.KanbanPRFacts{URL: "pr/b", CI: contract.CIFailing, UpdatedAt: older}, 10), 11),
			},
			want: contract.KanbanPresentation{Column: contract.KanbanValidating, DisplayStatus: contract.DisplayCIFailing},
		},
		{
			name: "a parent number the session owns in another repository is not the child's parent",
			prs: []contract.KanbanPRFacts{
				inRepo(numbered(mergeable("repo-a/12", older), 12), "acme/repo-a"),
				inRepo(numbered(stacked(mergeable("repo-b/13", newer), 12), 13), "acme/repo-b"),
			},
			want: contract.KanbanPresentation{Column: contract.KanbanNeedsReview, DisplayStatus: contract.DisplayWaitingOnBasePR},
		},
		{
			name: "a parent the session owns is matched regardless of repository name case",
			prs: []contract.KanbanPRFacts{
				inRepo(numbered(mergeable("pr/a", older), 10), "Acme/App"),
				inRepo(numbered(stacked(mergeable("pr/b", newer), 10), 11), "acme/app"),
			},
			want: contract.KanbanPresentation{Column: contract.KanbanReady, DisplayStatus: contract.DisplayMergeable},
		},
		{
			name: "a merged pr with a stack parent recorded is still merged",
			prs:  []contract.KanbanPRFacts{stacked(contract.KanbanPRFacts{URL: "pr/old", Merged: true, UpdatedAt: newer}, 8277)},
			want: contract.KanbanPresentation{Column: contract.KanbanReady, DisplayStatus: contract.DisplayMerged},
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			if got := present(tt.prs...); got != tt.want {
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
	done := contract.KanbanPresentation{Column: contract.KanbanReady, DisplayStatus: contract.DisplayMerged}
	building := func(status contract.DisplayStatus) contract.KanbanPresentation {
		return contract.KanbanPresentation{Column: contract.KanbanBuilding, DisplayStatus: status}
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
			name:    "a prompt after the merge is building again once idle",
			session: prompted(contract.ActivityIdle, after),
			prs:     []contract.KanbanPRFacts{{URL: "pr/1", Merged: true, SettledAt: merged}},
			want:    building(contract.DisplayIdle),
		},
		{
			name:    "a resumed worker reads as working",
			session: prompted(contract.ActivityActive, after),
			prs:     []contract.KanbanPRFacts{{URL: "pr/1", Merged: true, SettledAt: merged}},
			want:    building(contract.DisplayWorking),
		},
		{
			name:    "a resumed worker waiting on input needs input",
			session: prompted(contract.ActivityWaitingInput, after),
			prs:     []contract.KanbanPRFacts{{URL: "pr/1", Merged: true, SettledAt: merged}},
			want:    building(contract.DisplayNeedsInput),
		},
		{
			name:    "a closed pr resumes the same way",
			session: prompted(contract.ActivityIdle, after),
			prs:     []contract.KanbanPRFacts{{URL: "pr/1", Closed: true, SettledAt: merged}},
			want:    building(contract.DisplayIdle),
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
			want: building(contract.DisplayIdle),
		},
		{
			name: "earlier artifact output does not hold a resumed session in validating",
			session: func() contract.KanbanSessionFacts {
				session := prompted(contract.ActivityIdle, after)
				session.HasArtifactOutput = true
				return session
			}(),
			prs:  []contract.KanbanPRFacts{{URL: "pr/1", Merged: true, SettledAt: merged}},
			want: building(contract.DisplayIdle),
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
			if got != tc.want {
				t.Fatalf("presentation = %+v, want %+v", got, tc.want)
			}
		})
	}
}

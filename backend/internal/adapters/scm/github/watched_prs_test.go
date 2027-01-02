package github

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/contract"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/githubci/githubcitest"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/prwatch"
)

func TestWatchedPRCurrentChecks(t *testing.T) {
	for _, test := range githubcitest.Cases() {
		t.Run(test.Name, func(t *testing.T) {
			pr := map[string]any{"commits": map[string]any{"nodes": []any{map[string]any{
				"commit": map[string]any{"statusCheckRollup": test.Rollup},
			}}}}
			if got := ciSummaryFromGraphQL(pr); got != test.Board {
				t.Fatalf("board = %q, want %q", got, test.Board)
			}
			want := map[contract.CIState]string{
				contract.CIPassing: ports.WatchedCIPassed, contract.CIFailing: ports.WatchedCIFailed,
				contract.CIPending: ports.WatchedCIPending,
			}[test.Finished]
			if got := watchedPR(pr).CI; got != want {
				t.Fatalf("finished = %q, want %q", got, want)
			}
		})
	}

	checks := []any{actionsCheckRun("Go", "lint", "FAILURE", 1), actionsCheckRun("Go", "lint", "SUCCESS", 2)}
	rollup := map[string]any{"state": "FAILURE", "contexts": map[string]any{"nodes": checks}}
	commit := map[string]any{"commit": map[string]any{"statusCheckRollup": rollup}}
	pr := map[string]any{"commits": map[string]any{"nodes": []any{commit}}}
	if got := watchedPR(pr).CI; got != ports.WatchedCIPassed {
		t.Fatal(got)
	}
	oldBuild := actionsCheckRun("Go", "build", "", 1)
	oldBuild["status"] = "IN_PROGRESS"
	build := actionsCheckRun("Go", "build", "", 2)
	rollup["contexts"] = map[string]any{"nodes": []any{actionsCheckRun("Go", "lint", "FAILURE", 2), oldBuild, build}}
	for _, status := range []string{"QUEUED", "IN_PROGRESS"} {
		build["status"] = status
		if got := watchedPR(pr).CI; got != ports.WatchedCIPending {
			t.Fatalf("watch with failed lint and %s build = %q, want pending", status, got)
		}
		if got := ciSummaryFromGraphQL(pr); got != domain.CIFailing {
			t.Fatalf("board with failed lint and %s build = %q, want failing", status, got)
		}
	}
	build["status"], build["conclusion"] = "COMPLETED", "SUCCESS"
	if got := watchedPR(pr).CI; got != ports.WatchedCIFailed {
		t.Fatalf("watch after current build finished = %q, want failed", got)
	}
	failedRun := func(checks ...any) string {
		rollup["contexts"] = map[string]any{"nodes": checks}
		return watchedPR(pr).CIRun
	}
	lint, build := actionsCheckRunAt("Go", "lint", "FAILURE", 11, 1, 1), actionsCheckRunAt("Go", "build", "SUCCESS", 12, 1, 1)
	first := failedRun(lint, build)
	if again := failedRun(build, lint, actionsCheckRun("", "bot", "SUCCESS", 13)); first == "" || again != first {
		t.Fatalf("an unrelated check changed the failed run: %q, then %q", first, again)
	}
	relint, rebuild := actionsCheckRunAt("Go", "lint", "FAILURE", 21, 1, 2), actionsCheckRunAt("Go", "build", "", 22, 1, 2)
	rebuild["status"] = "IN_PROGRESS"
	if got := failedRun(lint, build, relint, rebuild); got != "" {
		t.Fatalf("unfinished rerun = %q, want none", got)
	}
	rebuild["status"], rebuild["conclusion"] = "COMPLETED", "SUCCESS"
	if got := failedRun(lint, build, relint, rebuild); got == "" || got == first {
		t.Fatalf("rerun that failed again = %q, first run %q", got, first)
	}
	// A head commit without any check has no rollup; a PR read without its commits says nothing about CI.
	bare := map[string]any{"commits": map[string]any{"nodes": []any{map[string]any{"commit": map[string]any{"statusCheckRollup": nil}}}}}
	if got := watchedPR(bare).CI; got != ports.WatchedCINone {
		t.Fatalf("no checks = %q", got)
	}
	if got := watchedPR(map[string]any{}).CI; got != "" {
		t.Fatalf("no commits read = %q", got)
	}
}

func TestWatchedThreadsCursor(t *testing.T) {
	page := watchedThreads(map[string]any{"totalCount": float64(101), "nodes": make([]any, 100), "pageInfo": map[string]any{"hasPreviousPage": true, "startCursor": "older"}})
	if !page.Partial || page.Before != "older" || page.Read != 100 || page.Total != 101 {
		t.Fatal(page)
	}
}

func TestFetchWatchedPRsReadsChecksPastTheFirstPage(t *testing.T) {
	pr := func(oid string, check map[string]any, more bool) map[string]any {
		contexts := map[string]any{"nodes": []any{check}, "pageInfo": map[string]any{"hasNextPage": more, "endCursor": "cursor-1"}}
		commit := map[string]any{"oid": oid, "statusCheckRollup": map[string]any{"state": "FAILURE", "contexts": contexts}}
		return map[string]any{"state": "OPEN", "headRefOid": "head", "commits": map[string]any{"nodes": []any{map[string]any{"commit": commit}}}}
	}
	failedStatus := map[string]any{"__typename": "StatusContext", "context": "ci/legacy", "state": "FAILURE"}
	for _, tc := range []struct {
		name, pageOID string
		first         map[string]any
		allowMore     bool
		pageFails     bool
		want          string
		wantCalls     int
		wantErr       bool
	}{
		{name: "same head", pageOID: "head", first: actionsCheckRun("Go", "lint", "FAILURE", 1), allowMore: true, want: ports.WatchedCIPassed, wantCalls: 2},
		{name: "head moved between pages", pageOID: "newer", first: actionsCheckRun("Go", "lint", "FAILURE", 1), allowMore: true, wantCalls: 2},
		{name: "budget refuses a second request", first: failedStatus, wantCalls: 1},
		{name: "a failed page reaches the watcher", first: failedStatus, allowMore: true, pageFails: true, wantCalls: 2, wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeGH(t)
			fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				body, _ := io.ReadAll(r.Body)
				rate := map[string]any{"cost": float64(1), "limit": float64(5000), "remaining": float64(4000)}
				switch fake.callsTo(http.MethodPost, "/graphql") {
				case 1:
					first := pr("head", tc.first, true)
					_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"rateLimit": rate, "pr0": map[string]any{"pullRequest": first}}})
				case 2:
					if !strings.Contains(string(body), "cursor-1") {
						t.Fatalf("next page query has no cursor: %s", body)
					}
					if tc.pageFails {
						w.WriteHeader(http.StatusBadGateway)
						return
					}
					rate["remaining"] = float64(3999)
					page := pr(tc.pageOID, actionsCheckRun("Go", "lint", "SUCCESS", 2), false)
					_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"rateLimit": rate, "repo": map[string]any{"pullRequest": page}}})
				default:
					t.Fatal("unexpected GraphQL request")
				}
			})
			ref, _ := domain.ParsePRWatchRef("acme/web#1")
			var spent []ports.WatchAllowance
			spend := func(a ports.WatchAllowance) bool { spent = append(spent, a); return tc.allowMore }
			prs, err := newProviderForTest(t, fake).FetchWatchedPRs(ctx(), []domain.PRWatchRef{ref}, spend)
			if got := fake.callsTo(http.MethodPost, "/graphql"); got != tc.wantCalls {
				t.Fatalf("GraphQL calls = %d, want %d", got, tc.wantCalls)
			}
			if (err != nil) != tc.wantErr {
				t.Fatalf("err = %v, want error %v", err, tc.wantErr)
			}
			if got := prs[ref.Key()]; got.Read != ports.WatchedPRFound || got.HeadSHA != "head" {
				t.Fatalf("PR = %+v, want what the first request read kept", got)
			}
			if got := prs[ref.Key()].CI; got != tc.want {
				t.Fatalf("CI = %q, want %q", got, tc.want)
			}
			// A failed request has no cost to report.
			if answered := tc.wantCalls - map[bool]int{true: 1}[tc.pageFails]; len(spent) != answered {
				t.Fatalf("spend saw %d responses, want every one of %d", len(spent), answered)
			}
		})
	}
}

func TestWatchedPRReadsWhatStillNeedsAPerson(t *testing.T) {
	pr := map[string]any{"headRefOid": "new", "reviewDecision": "CHANGES_REQUESTED", "latestOpinionatedReviews": map[string]any{"nodes": []any{
		map[string]any{"state": "CHANGES_REQUESTED", "commit": map[string]any{"oid": "old"}, "author": map[string]any{"login": "ann"}},
	}}}
	if needs := watchedPR(pr).Needs; !needs.Rereview || !needs.CommentsUnread {
		t.Fatalf("needs = %+v, want another review and unread comments", needs)
	}
	pr["latestOpinionatedReviews"].(map[string]any)["pageInfo"] = map[string]any{"hasNextPage": true}
	if watchedPR(pr).Needs.Rereview {
		t.Fatal("ready for another review although some reviews were not read")
	}
	if needs := watchedPR(map[string]any{"mergeable": "MERGEABLE", "mergeStateStatus": "BEHIND"}).Needs; needs.Merge != prwatch.MergeBehind {
		t.Fatalf("merge = %q, want behind", needs.Merge)
	}
	human := map[string]any{"login": "ann", "__typename": "User"}
	bot := map[string]any{"login": "lint", "__typename": "Bot"}
	thread := func(resolved bool, line any, author map[string]any) any {
		return map[string]any{"isResolved": resolved, "path": "a.go", "line": line, "comments": map[string]any{"nodes": []any{map[string]any{"author": author}}}}
	}
	got := watchedThreads(map[string]any{"totalCount": float64(5), "nodes": []any{
		thread(false, float64(3), human), thread(false, nil, human), thread(false, float64(3), bot), thread(false, nil, bot), thread(true, float64(3), human),
	}})
	if got.Actionable != 3 {
		t.Fatalf("actionable = %d, want 3", got.Actionable)
	}
}

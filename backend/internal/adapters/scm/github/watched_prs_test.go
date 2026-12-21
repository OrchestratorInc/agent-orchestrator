package github

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestWatchedPRCurrentChecks(t *testing.T) {
	checks := []any{actionsCheckRun("Go", "lint", "FAILURE", 1), actionsCheckRun("Go", "lint", "SUCCESS", 2)}
	rollup := map[string]any{"state": "FAILURE", "contexts": map[string]any{"nodes": checks}}
	commit := map[string]any{"commit": map[string]any{"statusCheckRollup": rollup}}
	pr := map[string]any{"commits": map[string]any{"nodes": []any{commit}}}
	if got := watchedPR(pr).CI; got != ports.WatchedCIPassed {
		t.Fatal(got)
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
	for _, tc := range []struct {
		name, pageOID string
		want          string
	}{
		{"same head", "head", ports.WatchedCIPassed},
		{"head moved between pages", "newer", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeGH(t)
			fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				body, _ := io.ReadAll(r.Body)
				rate := map[string]any{"cost": float64(1), "limit": float64(5000), "remaining": float64(4000)}
				switch fake.callsTo(http.MethodPost, "/graphql") {
				case 1:
					first := pr("head", actionsCheckRun("Go", "lint", "FAILURE", 1), true)
					_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"rateLimit": rate, "pr0": map[string]any{"pullRequest": first}}})
				case 2:
					if !strings.Contains(string(body), "cursor-1") {
						t.Fatalf("next page query has no cursor: %s", body)
					}
					rate["cost"], rate["remaining"] = float64(1), float64(3999)
					page := pr(tc.pageOID, actionsCheckRun("Go", "lint", "SUCCESS", 2), false)
					_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"rateLimit": rate, "repo": map[string]any{"pullRequest": page}}})
				default:
					t.Fatal("unexpected GraphQL request")
				}
			})
			ref, _ := domain.ParsePRWatchRef("acme/web#1")
			prs, allowance, err := newProviderForTest(t, fake).FetchWatchedPRs(ctx(), []domain.PRWatchRef{ref})
			if err != nil {
				t.Fatal(err)
			}
			if got := prs[ref.Key()].CI; got != tc.want {
				t.Fatalf("CI = %q, want %q", got, tc.want)
			}
			if allowance.Cost != 2 || allowance.Remaining != 3999 {
				t.Fatalf("allowance = %+v, want both pages counted", allowance)
			}
		})
	}
}

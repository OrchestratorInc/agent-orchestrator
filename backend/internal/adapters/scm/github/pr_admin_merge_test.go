package github

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// The fixture follows GitHub's documented GraphQL shape: PullRequest
// .viewerCanMergeAsAdmin (Boolean!), whether the viewer may bypass the base
// branch's protection to merge.
func TestCanMergeAsAdminAsksGitHubForTheViewer(t *testing.T) {
	for _, allowed := range []bool{true, false} {
		f := newFakeGH(t)
		f.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
			body := decodeGraphQLBody(t, r)
			if !strings.Contains(body.Query, "viewerCanMergeAsAdmin") {
				t.Fatalf("query = %s", body.Query)
			}
			if body.Variables["owner"] != detailsTestRepo.Owner || body.Variables["name"] != detailsTestRepo.Name || body.Variables["number"] != float64(42) {
				t.Fatalf("variables = %#v", body.Variables)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"repository": map[string]any{"pullRequest": map[string]any{"viewerCanMergeAsAdmin": allowed}}}})
		})
		got, err := newProviderForTest(t, f).CanMergeAsAdmin(ctx(), queueTestRef())
		if err != nil {
			t.Fatal(err)
		}
		if got != allowed {
			t.Fatalf("CanMergeAsAdmin = %v, want %v", got, allowed)
		}
	}
}

func TestCanMergeAsAdminWithoutChecksAccess(t *testing.T) {
	for _, allowed := range []bool{true, false} {
		f := newFakeGH(t)
		f.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, _ *http.Request) {
			pr := map[string]any{"viewerCanMergeAsAdmin": allowed, "reviewDecision": "REVIEW_REQUIRED"}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{"repository": map[string]any{"pullRequest": pr}},
				"errors": []any{map[string]any{
					"type":    "FORBIDDEN",
					"message": "Resource not accessible by personal access token",
					"path":    []any{"repository", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup"},
				}},
			})
		})
		got, err := newProviderForTest(t, f).CanMergeAsAdmin(ctx(), queueTestRef())
		if got != allowed || (allowed && err != nil) || (!allowed && !errors.Is(err, errGraphQL)) {
			t.Fatalf("viewerCanMergeAsAdmin=%v: got %v, %v", allowed, got, err)
		}
	}
}

func TestCanMergeAsAdminReviewBypass(t *testing.T) {
	for _, tc := range []struct {
		name      string
		decision  string
		checks    string
		canPush   bool
		approvals any
		owners    bool
		want      bool
	}{
		{"review exempt", "REVIEW_REQUIRED", "SUCCESS", true, 0, false, true},
		{"no push access", "REVIEW_REQUIRED", "SUCCESS", false, 0, false, false},
		{"approval required", "REVIEW_REQUIRED", "SUCCESS", true, 1, false, false},
		{"unknown approvals", "REVIEW_REQUIRED", "SUCCESS", true, nil, false, false},
		{"code owners required", "REVIEW_REQUIRED", "SUCCESS", true, 0, true, false},
		{"checks pending", "REVIEW_REQUIRED", "PENDING", true, 0, false, false},
		{"other blocker", "APPROVED", "SUCCESS", true, 0, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeGH(t)
			f.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, _ *http.Request) {
				commit := map[string]any{"statusCheckRollup": map[string]any{"state": tc.checks}}
				pr := map[string]any{
					"viewerCanMergeAsAdmin": false,
					"reviewDecision":        tc.decision,
					"commits":               map[string]any{"nodes": []any{map[string]any{"commit": commit}}},
					"baseRef": map[string]any{"refUpdateRule": map[string]any{
						"viewerCanPush":                tc.canPush,
						"requiredApprovingReviewCount": tc.approvals,
						"requiresCodeOwnerReviews":     tc.owners,
					}},
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"repository": map[string]any{"pullRequest": pr}}})
			})
			got, err := newProviderForTest(t, f).CanMergeAsAdmin(ctx(), queueTestRef())
			if err != nil || got != tc.want {
				t.Fatalf("CanMergeAsAdmin = %v, %v, want %v, nil", got, err, tc.want)
			}
		})
	}
}

func TestCanMergeAsAdminUnknownPR(t *testing.T) {
	f := newFakeGH(t)
	f.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"repository": map[string]any{"pullRequest": nil}}})
	})
	if _, err := newProviderForTest(t, f).CanMergeAsAdmin(ctx(), queueTestRef()); !errors.Is(err, ports.ErrSCMNotFound) {
		t.Fatalf("err = %v, want ErrSCMNotFound", err)
	}
}

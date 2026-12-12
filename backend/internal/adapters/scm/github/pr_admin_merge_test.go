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

func TestCanMergeAsAdminUnknownPR(t *testing.T) {
	f := newFakeGH(t)
	f.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"repository": map[string]any{"pullRequest": nil}}})
	})
	if _, err := newProviderForTest(t, f).CanMergeAsAdmin(ctx(), queueTestRef()); !errors.Is(err, ports.ErrSCMNotFound) {
		t.Fatalf("err = %v, want ErrSCMNotFound", err)
	}
}

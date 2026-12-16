package github

import (
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

type subscriptionFake struct {
	mu        sync.Mutex
	updatedAt string
	queries   []string
	searches  []map[string]any
	pages     []map[string]any
	rateLimit bool
}

func (f *subscriptionFake) count(substr string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, q := range f.queries {
		if strings.Contains(q, substr) {
			n++
		}
	}
	return n
}

func newPRReaderForTest(t *testing.T, f *subscriptionFake) *prReader {
	t.Helper()
	fake := newFakeGH(t)
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Query     string
			Variables map[string]any
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
			return
		}
		f.mu.Lock()
		f.queries = append(f.queries, req.Query)
		var resp map[string]any
		switch {
		case f.rateLimit:
			resp = map[string]any{"errors": []any{map[string]any{"type": "RATE_LIMITED", "message": "API rate limit exceeded"}}}
		case strings.Contains(req.Query, "viewer{ login }"):
			resp = map[string]any{"data": map[string]any{"viewer": map[string]any{"login": "Alice"}}}
		case strings.Contains(req.Query, "search("):
			f.searches = append(f.searches, req.Variables)
			resp = map[string]any{"data": map[string]any{"search": f.pages[len(f.searches)-1]}}
		case strings.Contains(req.Query, "reviewThreads"):
			resp = map[string]any{"data": subscriptionThreadsData()}
		default:
			resp = subscriptionBatchResponse(f.updatedAt, req.Query)
		}
		f.mu.Unlock()
		_ = json.NewEncoder(w).Encode(resp)
	})
	return newPRReader(newProviderForTest(t, fake), nil)
}

func searchNode(repo string, number int) map[string]any {
	return map[string]any{"__typename": "PullRequest", "number": number, "url": "https://github.com/" + repo,
		"updatedAt": "2026-01-01T00:00:00Z", "repository": map[string]any{"nameWithOwner": repo}}
}

func subscriptionBatchResponse(updatedAt, query string) map[string]any {
	pr := map[string]any{
		"number": 1, "url": "https://github.com/o/r/pull/1", "state": "OPEN", "isDraft": true, "merged": false, "closed": false,
		"title": "Fix", "mergeable": "CONFLICTING", "mergeStateStatus": "DIRTY", "reviewDecision": "CHANGES_REQUESTED",
		"headRefOid": "head2", "updatedAt": updatedAt, "author": map[string]any{"login": "bob"},
		"commits": map[string]any{"nodes": []any{map[string]any{"commit": map[string]any{"oid": "head2",
			"statusCheckRollup": map[string]any{"state": "FAILURE", "contexts": map[string]any{
				"nodes":    []any{map[string]any{"__typename": "CheckRun", "name": "test", "status": "COMPLETED", "conclusion": "FAILURE"}},
				"pageInfo": map[string]any{"hasNextPage": false},
			}}}}}},
	}
	if strings.Contains(query, "reviewRequests") {
		pr["reviewRequests"] = map[string]any{"nodes": []any{
			map[string]any{"requestedReviewer": map[string]any{"__typename": "User", "login": "zed"}},
			map[string]any{"requestedReviewer": map[string]any{"__typename": "Team", "name": "core"}},
		}}
	}
	if !strings.Contains(query, "pr1:") {
		return map[string]any{"data": map[string]any{"pr0": map[string]any{"pullRequest": pr}}}
	}
	return map[string]any{
		"data": map[string]any{"pr0": map[string]any{"pullRequest": pr}, "pr1": map[string]any{"pullRequest": nil}},
		"errors": []any{map[string]any{"type": "NOT_FOUND", "path": []any{"pr1", "pullRequest"},
			"message": "Could not resolve to a PullRequest with the number of 2."}},
	}
}

func subscriptionThreadsData() map[string]any {
	return map[string]any{"viewer": map[string]any{"id": "v"}, "repo": map[string]any{"pullRequest": map[string]any{
		"id": "pr", "reviewDecision": "CHANGES_REQUESTED",
		"reviewSummaries": map[string]any{"nodes": []any{map[string]any{"id": "rev1", "state": "CHANGES_REQUESTED", "body": "untrusted",
			"submittedAt": "2026-01-01T00:00:00Z", "commit": map[string]any{"oid": "head1"}, "author": map[string]any{"login": "carol"}}}},
		"reviewThreads": map[string]any{"nodes": []any{map[string]any{"id": "th1", "isResolved": false, "isOutdated": true,
			"comments": map[string]any{"nodes": []any{
				map[string]any{"id": "c1", "body": "untrusted", "author": map[string]any{"login": "carol"}},
				map[string]any{"id": "c2", "author": map[string]any{"login": "bob"}},
			}}}}, "pageInfo": map[string]any{"hasPreviousPage": false}},
	}}}
}

func TestConnectorReaderPollSearchesWithViewerAndLimit(t *testing.T) {
	f := &subscriptionFake{pages: []map[string]any{
		{"nodes": []any{searchNode("o/r", 1), map[string]any{"__typename": "Issue"}, searchNode("o/s", 2)},
			"pageInfo": map[string]any{"hasNextPage": true, "endCursor": "c1"}},
		{"nodes": []any{searchNode("o/t", 3)}, "pageInfo": map[string]any{"hasNextPage": true, "endCursor": "c2"}},
	}}
	src := newPRReaderForTest(t, f)
	refs, namesViewer, err := src.search(t.Context(), "is:pr review-requested:@me", 3)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"o/r#1", "o/s#2", "o/t#3"}; !reflect.DeepEqual(refs, want) || !namesViewer {
		t.Fatalf("got %v %v, want %v true", refs, namesViewer, want)
	}
	if f.searches[0]["q"] != "is:pr review-requested:Alice" || f.searches[1]["first"] != float64(1) || f.searches[1]["after"] != "c1" {
		t.Fatalf("searches = %v", f.searches)
	}

	f.pages = append(f.pages, map[string]any{"nodes": []any{}, "pageInfo": map[string]any{}})
	if _, namesViewer, err := src.search(t.Context(), "is:pr author:alice", 3); err != nil || !namesViewer {
		t.Fatalf("got %v, %v", namesViewer, err)
	}
	if n := f.count("viewer{ login }"); n != 1 {
		t.Fatalf("viewer read %d times", n)
	}
}

func TestConnectorReaderSnapshotCachesThreads(t *testing.T) {
	f := &subscriptionFake{updatedAt: "2026-01-01T00:00:00Z"}
	src := newPRReaderForTest(t, f)
	opts := time.Hour
	got, err := src.read(t.Context(), []string{"o/r#1", "o/r#2"}, opts)
	if err != nil {
		t.Fatal(err)
	}
	want := prItem{
		Ref: "o/r#1", URL: "https://github.com/o/r/pull/1", Title: "Fix", Author: "bob",
		UpdatedAt: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), HeadSHA: "head2", State: prDraft,
		Conflict: true, ReviewDecision: "changes_requested", CI: "failing", RequestedReviewers: []string{"core", "zed"},
		Reviews: []prReview{{ID: "rev1", Author: "carol", State: "changes_requested", Commit: "head1",
			SubmittedAt: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}},
		Threads: []prThread{{ID: "th1", RootAuthor: "carol", Outdated: true,
			Comments: []prComment{{ID: "c1", Author: "carol"}, {ID: "c2", Author: "bob"}}}},
	}
	if got.Viewer != "Alice" || !reflect.DeepEqual(got.Items["o/r#1"], want) || !reflect.DeepEqual(got.Missing, []string{"o/r#2"}) {
		t.Fatalf("got %+v", got)
	}

	again, err := src.read(t.Context(), []string{"o/r#1"}, opts)
	if err != nil {
		t.Fatal(err)
	}
	if n := f.count("reviewThreads"); n != 1 {
		t.Fatalf("threads read %d times with updatedAt unchanged", n)
	}
	if n := f.count("reviewRequests"); n != 1 {
		t.Fatalf("details read %d times with updatedAt unchanged", n)
	}
	if !reflect.DeepEqual(again.Items["o/r#1"], want) {
		t.Fatalf("cached snapshot = %+v", again.Items["o/r#1"])
	}

	f.updatedAt = "2026-01-02T00:00:00Z"
	if _, err := src.read(t.Context(), []string{"o/r#1"}, opts); err != nil {
		t.Fatal(err)
	}
	if n := f.count("reviewThreads"); n != 2 {
		t.Fatalf("threads read %d times after updatedAt moved", n)
	}
}

func TestConnectorReaderSurfacesRateLimit(t *testing.T) {
	src := newPRReaderForTest(t, &subscriptionFake{rateLimit: true})
	_, err := src.read(t.Context(), []string{"o/r#1"}, 0)
	var rl *RateLimitError
	if !errors.As(err, &rl) {
		t.Fatalf("err = %v, want *RateLimitError", err)
	}
}

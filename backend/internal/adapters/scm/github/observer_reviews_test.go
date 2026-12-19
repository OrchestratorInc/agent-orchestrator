package github

import (
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type reviewFixture struct {
	fake                         *fakeGH
	provider                     *Provider
	ref                          ports.SCMPRRef
	viewer, permission, decision string
	review, thread, comment      map[string]any
	bytes                        atomic.Int64
}

func newReviewFixture(t *testing.T) *reviewFixture {
	t.Helper()
	fake := newFakeGH(t)
	const stamp = "2025-01-01T00:00:00Z"
	f := &reviewFixture{
		fake: fake, provider: newProviderForTest(t, fake),
		ref:    ports.SCMPRRef{Repo: makeGitHubRepo("github.com", "org", "repo"), Number: 1},
		viewer: "user", permission: "WRITE", decision: "CHANGES_REQUESTED",
		review: map[string]any{"id": "review", "body": strings.Repeat("r", 4096), "state": "COMMENTED", "submittedAt": stamp,
			"author": map[string]any{"login": "alice", "__typename": "User"}, "commit": map[string]any{"oid": "head"},
			"updatedAt": stamp, "lastEditedAt": nil, "isMinimized": false},
		thread: map[string]any{"id": "thread", "path": "main.go", "line": 5, "diffSide": "LEFT", "isResolved": false},
		comment: map[string]any{"id": "comment", "body": strings.Repeat("c", 4096), "createdAt": stamp,
			"author": map[string]any{"login": "bot", "__typename": "Bot"}, "pullRequestReview": map[string]any{"databaseId": 123},
			"updatedAt": stamp, "lastEditedAt": nil, "isMinimized": false},
	}
	f.thread["comments"] = map[string]any{"nodes": []any{f.comment}}
	fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, r *http.Request) {
		var req struct{ Query string }
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
			return
		}
		// Reviews, a thread's first comments, and its latest comment.
		for _, field := range []string{"updatedAt", "lastEditedAt", "isMinimized"} {
			if strings.Count(req.Query, field) != 3 {
				t.Errorf("missing %s on a review or comment", field)
			}
		}
		review := maps.Clone(f.review)
		thread := maps.Clone(f.thread)
		if !strings.Contains(req.Query, "submittedAt body") {
			delete(review, "body")
		}
		if !strings.Contains(req.Query, "id body url") {
			comments, _ := thread["comments"].(map[string]any)
			items := nodes(comments["nodes"])
			for i, item := range items {
				items[i] = maps.Clone(item)
				delete(items[i], "body")
			}
			thread["comments"] = map[string]any{"nodes": items}
			if latest, ok := thread["latestComment"].(map[string]any); ok {
				last := nodes(latest["nodes"])
				for i, item := range last {
					last[i] = maps.Clone(item)
					delete(last[i], "body")
				}
				thread["latestComment"] = map[string]any{"nodes": last}
			}
		}
		pr := map[string]any{"id": "pr", "reviewDecision": f.decision,
			"reviewSummaries": map[string]any{"nodes": []any{review}},
			"reviewThreads":   map[string]any{"nodes": []any{thread}, "pageInfo": map[string]any{"hasPreviousPage": false, "startCursor": "cursor"}},
		}
		data := map[string]any{"viewer": map[string]any{"id": f.viewer}, "repo": map[string]any{"viewerPermission": f.permission, "pullRequest": pr}}
		b, err := json.Marshal(map[string]any{"data": data})
		if err != nil {
			t.Error(err)
			return
		}
		f.bytes.Add(int64(len(b)))
		_, _ = w.Write(b)
	})
	return f
}

func (f *reviewFixture) fetch(t *testing.T, requests int) ports.SCMReviewObservation {
	t.Helper()
	before := len(f.fake.calls())
	got, err := f.provider.FetchReviewThreads(t.Context(), f.ref)
	if err != nil {
		t.Fatal(err)
	}
	if n := len(f.fake.calls()) - before; n != requests {
		t.Fatalf("got %d requests, want %d", n, requests)
	}
	return got
}

// A thread's latest comment past its first ones keeps its text on a re-read
// that reuses cached bodies.
func TestFetchReviewThreadsKeepsTheLatestCommentsBody(t *testing.T) {
	f := newReviewFixture(t)
	latest := maps.Clone(f.comment)
	latest["id"], latest["body"] = "latest", strings.Repeat("l", 4096)
	f.thread["latestComment"] = map[string]any{"nodes": []any{latest}}
	first := f.fetch(t, 1)
	full := f.bytes.Swap(0)
	if got := first.Threads[0].Comments; len(got) != 2 || got[1].Body != latest["body"] {
		t.Fatalf("comments = %+v, want the latest comment's text", got)
	}
	if got := f.fetch(t, 1); !reflect.DeepEqual(got, first) || f.bytes.Load() >= full/2 {
		t.Fatal("a cached re-read lost the latest comment's text or downloaded bodies again")
	}
}

func TestFetchReviewThreadsRevalidatesBodies(t *testing.T) {
	f := newReviewFixture(t)
	first := f.fetch(t, 1)
	full := f.bytes.Swap(0)
	if first.Reviews[0].Body != f.review["body"] || first.Threads[0].Comments[0].Body != f.comment["body"] {
		t.Fatal("missing review text")
	}
	if got := f.fetch(t, 1); !reflect.DeepEqual(got, first) || f.bytes.Load() >= full/2 {
		t.Fatal("stable read lost data or downloaded bodies again")
	}

	f.comment["body"] = "edited comment"
	f.comment["updatedAt"] = "2025-01-01T01:00:00Z"
	if f.fetch(t, 2).Threads[0].Comments[0].Body != "edited comment" {
		t.Fatal("stale comment")
	}

	f.review["lastEditedAt"] = "2025-01-01T01:01:00Z"
	f.review["body"] = strings.Repeat("edited", 1024)
	if f.fetch(t, 2).Reviews[0].Body != f.review["body"] {
		t.Fatal("stale review")
	}

	reply := maps.Clone(f.comment)
	reply["id"], reply["body"], reply["author"] = "reply", "done", map[string]any{"login": "alice", "__typename": "User"}
	f.thread["comments"] = map[string]any{"nodes": []any{f.comment, reply}}
	withReply := f.fetch(t, 2)
	if withReply.Threads[0].IsBot || withReply.Threads[0].Comments[1].Body != "done" || !reflect.DeepEqual(withReply, f.fetch(t, 1)) {
		t.Fatal("reply or author lost")
	}

	f.thread["comments"] = map[string]any{"nodes": []any{f.comment}}
	if len(f.fetch(t, 2).Threads[0].Comments) != 1 {
		t.Fatal("deleted reply retained")
	}
	f.thread["isResolved"] = true
	if !f.fetch(t, 2).Threads[0].Resolved {
		t.Fatal("resolution lost")
	}
	f.thread["isResolved"] = false
	if f.fetch(t, 2).Threads[0].Resolved {
		t.Fatal("reopened thread marked resolved")
	}
	f.decision = "APPROVED"
	if f.fetch(t, 2).Decision != "approved" {
		t.Fatal("stale decision")
	}
}

func TestFetchReviewThreadsScopesAndExpiresBodies(t *testing.T) {
	f := newReviewFixture(t)
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	f.provider.now = func() time.Time { return now }
	f.fetch(t, 1)
	f.viewer = "another"
	f.comment["body"] = "new viewer"
	if f.fetch(t, 2).Threads[0].Comments[0].Body != "new viewer" {
		t.Fatal("body crossed viewers")
	}
	f.permission = "READ"
	f.comment["body"] = "redacted"
	if f.fetch(t, 2).Threads[0].Comments[0].Body != "redacted" {
		t.Fatal("body crossed permissions")
	}
	f.provider.client.tokens = StaticTokenSource("rotated")
	f.comment["body"] = "rotated"
	if f.fetch(t, 1).Threads[0].Comments[0].Body != "rotated" {
		t.Fatal("body crossed credentials")
	}
	now = now.Add(reviewCacheTTL)
	f.comment["body"] = "expired"
	if f.fetch(t, 1).Threads[0].Comments[0].Body != "expired" {
		t.Fatal("expired body reused")
	}
	f.comment["updatedAt"] = now.Format(time.RFC3339)
	f.fetch(t, 2)
	f.comment["body"] = "second edit"
	if f.fetch(t, 1).Threads[0].Comments[0].Body != "second edit" {
		t.Fatal("same-second edit missed")
	}
}

func TestFetchReviewThreadsRejectsUncertainBodies(t *testing.T) {
	f := newReviewFixture(t)
	f.fetch(t, 1)
	delete(f.comment, "updatedAt")
	f.comment["body"] = "no timestamp"
	if f.fetch(t, 2).Threads[0].Comments[0].Body != "no timestamp" {
		t.Fatal("missing timestamp reused old body")
	}
	f.fetch(t, 1)
	f.comment["updatedAt"] = "2025-01-01T01:00:00Z"
	f.fetch(t, 1)
	f.fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "bad credentials", http.StatusUnauthorized)
	})
	got, err := f.provider.FetchReviewThreads(t.Context(), f.ref)
	if !errors.Is(err, ErrAuthFailed) || len(got.Threads) != 0 || len(got.Reviews) != 0 {
		t.Fatalf("auth failure returned cached data or wrong error: %v", err)
	}
}

func TestFetchReviewThreadsConcurrentReaders(t *testing.T) {
	f := newReviewFixture(t)
	want := f.fetch(t, 1)
	var group sync.WaitGroup
	for range 8 {
		group.Go(func() {
			got, err := f.provider.FetchReviewThreads(t.Context(), f.ref)
			if err != nil || !reflect.DeepEqual(got, want) {
				t.Errorf("inconsistent review read: %v", err)
				return
			}
			got.Threads[0].Comments[0].Body = "caller edit"
		})
	}
	group.Wait()
	if !reflect.DeepEqual(f.fetch(t, 1), want) {
		t.Fatal("caller changed cached data")
	}
}

func TestFetchReviewThreadsSkipsIneligibleBodies(t *testing.T) {
	f := newReviewFixture(t)
	f.review["body"] = ""
	for _, tc := range []struct {
		size      int
		minimized bool
	}{
		{32, false},
		{reviewCacheMaxBytes + 1, false},
		{reviewCacheMinBytes, true},
	} {
		f.comment["isMinimized"] = tc.minimized
		f.comment["body"] = strings.Repeat("a", tc.size)
		f.fetch(t, 1)
		f.comment["body"] = strings.Repeat("b", tc.size)
		if f.fetch(t, 1).Threads[0].Comments[0].Body != f.comment["body"] {
			t.Fatalf("reused body of size %d, minimized %t", tc.size, tc.minimized)
		}
	}
}

func TestFetchReviewThreadsFullRetryRateLimited(t *testing.T) {
	f := newReviewFixture(t)
	f.fetch(t, 1)
	f.fake.on(http.MethodPost, "/graphql", func(w http.ResponseWriter, _ *http.Request) {
		if f.fake.callsTo(http.MethodPost, "/graphql") == 2 {
			_, _ = w.Write([]byte(`{"data":{"repo":{"pullRequest":{"id":"pr"}}}}`))
			return
		}
		http.Error(w, "rate limited", http.StatusTooManyRequests)
	})
	got, err := f.provider.FetchReviewThreads(t.Context(), f.ref)
	if !errors.Is(err, ErrRateLimited) || len(got.Reviews) != 0 || len(got.Threads) != 0 || len(f.fake.calls()) != 3 {
		t.Fatalf("got %d requests and error %v, want a rate limit on the full retry", len(f.fake.calls()), err)
	}
}

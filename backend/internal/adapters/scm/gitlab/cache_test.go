package gitlab

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// TestCache_SetGetWithinTTL verifies that entries written to each of the three
// cache domains (MR detail, approvals, fork project) are returned by a
// subsequent get while still within their TTL. It also checks key isolation —
// a different host, repo, or IID does not collide with an existing entry — and
// case-insensitive keying so that "GitLab.com" and "gitlab.com" do not
// fragment the cache.
func TestCache_SetGetWithinTTL(t *testing.T) {
	c := newCache()

	// --- MR detail ---
	mr := &restMR{IID: 42, Title: "test MR"}
	c.setMRDetail("gitlab.com", "org/repo", 42, mr)
	gotMR, ok := c.getMRDetail("gitlab.com", "org/repo", 42)
	if !ok {
		t.Fatal("expected MR detail cache hit within TTL")
	}
	if gotMR != mr {
		t.Errorf("getMRDetail returned %p, want %p (same pointer)", gotMR, mr)
	}

	// --- Approvals ---
	ap := &restApprovals{Approved: true, ApprovalsRequired: 1}
	c.setApprovals("gitlab.com", "org/repo", 42, ap)
	gotAp, ok := c.getApprovals("gitlab.com", "org/repo", 42)
	if !ok {
		t.Fatal("expected approvals cache hit within TTL")
	}
	if gotAp != ap {
		t.Errorf("getApprovals returned %p, want %p (same pointer)", gotAp, ap)
	}

	// --- Fork project ---
	c.setForkProject("gitlab.com", 100, "fork/source-path")
	gotPath, ok := c.getForkProject("gitlab.com", 100)
	if !ok {
		t.Fatal("expected fork project cache hit within TTL")
	}
	if gotPath != "fork/source-path" {
		t.Errorf("getForkProject = %q, want %q", gotPath, "fork/source-path")
	}

	// --- Key isolation: a different host, repo, or IID must miss. ---
	if _, ok := c.getMRDetail("gitlab.com", "org/repo", 99); ok {
		t.Error("expected miss for different IID")
	}
	if _, ok := c.getMRDetail("gitlab.com", "other/repo", 42); ok {
		t.Error("expected miss for different repo")
	}
	if _, ok := c.getMRDetail("gitlab.example.com", "org/repo", 42); ok {
		t.Error("expected miss for different host")
	}

	// --- Case-insensitive keying: "GitLab.com" / "Org/Repo" resolve to the
	// same cache entry as "gitlab.com" / "org/repo". This prevents remotes
	// with mixed-case hosts from fragmenting the cache. ---
	c.setMRDetail("GitLab.com", "Org/Repo", 7, &restMR{IID: 7})
	if got, ok := c.getMRDetail("gitlab.com", "org/repo", 7); !ok || got.IID != 7 {
		t.Errorf("case-insensitive MR detail lookup: ok=%v, got=%+v", ok, got)
	}
}

// TestCache_GetAfterTTLExpiry verifies that lookups past an entry's TTL return
// a miss (lazy eviction). It uses a controllable clock so the test is fast
// and deterministic. Because the three domains have different TTLs (60s for
// MR detail and approvals, 5min for fork project), the test also asserts that
// advancing past the short TTLs does not evict the longer-lived fork entry.
func TestCache_GetAfterTTLExpiry(t *testing.T) {
	c := newCache()
	clock := &syntheticClock{t: time.Now()}
	c.now = clock.now

	// Populate all three domains.
	c.setMRDetail("gitlab.com", "org/repo", 42, &restMR{IID: 42})
	c.setApprovals("gitlab.com", "org/repo", 42, &restApprovals{Approved: true})
	c.setForkProject("gitlab.com", 100, "org/repo")

	// Sanity: fresh entries are hits.
	if _, ok := c.getMRDetail("gitlab.com", "org/repo", 42); !ok {
		t.Fatal("expected MR detail hit before TTL expiry")
	}
	if _, ok := c.getApprovals("gitlab.com", "org/repo", 42); !ok {
		t.Fatal("expected approvals hit before TTL expiry")
	}
	if _, ok := c.getForkProject("gitlab.com", 100); !ok {
		t.Fatal("expected fork project hit before TTL expiry")
	}

	// Advance past the MR-detail and approvals TTL (60s) but not past the
	// fork-project TTL (5min). The short-TTL entries must miss; the fork
	// entry must still hit.
	clock.advance(mrDetailCacheTTL + time.Second)
	if _, ok := c.getMRDetail("gitlab.com", "org/repo", 42); ok {
		t.Error("expected MR detail miss after TTL expiry")
	}
	if _, ok := c.getApprovals("gitlab.com", "org/repo", 42); ok {
		t.Error("expected approvals miss after TTL expiry")
	}
	if _, ok := c.getForkProject("gitlab.com", 100); !ok {
		t.Error("expected fork project hit (within 5min TTL) after short-TTL expiry")
	}

	// Advance past the fork-project TTL. All three domains must now miss.
	clock.advance(forkProjectCacheTTL + time.Second)
	if _, ok := c.getForkProject("gitlab.com", 100); ok {
		t.Error("expected fork project miss after TTL expiry")
	}
}

// TestCache_ConcurrentAccess exercises set+get across all three domains from
// many goroutines simultaneously. Run with -race to verify the shared mutex
// prevents data races on the cache maps.
func TestCache_ConcurrentAccess(t *testing.T) {
	c := newCache()
	const goroutines = 50
	const iterations = 100
	var wg sync.WaitGroup
	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			for j := 0; j < iterations; j++ {
				// A small set of keys (IID 0-4) maximises contention on
				// shared map entries across goroutines.
				iid := n % 5
				c.setMRDetail("gitlab.com", "org/repo", iid, &restMR{IID: iid})
				c.getMRDetail("gitlab.com", "org/repo", iid)
				c.setApprovals("gitlab.com", "org/repo", iid, &restApprovals{Approved: true})
				c.getApprovals("gitlab.com", "org/repo", iid)
				c.setForkProject("gitlab.com", iid, "org/repo")
				c.getForkProject("gitlab.com", iid)
				c.shouldSkipRepoPRListGuard("gitlab.com", "org/repo", `"e1"`)
				c.recordRepoPRListGuard("gitlab.com", "org/repo", `"e1"`, `"e1"`, true, false, 0)
				c.shouldSkipCommitChecksGuard("gitlab.com", "org/repo", "sha", "h1")
				c.recordCommitChecksGuard("gitlab.com", "org/repo", "sha", "h1", "h1", true, true)
			}
		}(i)
	}
	wg.Wait()

	// After all goroutines finish, a representative entry from each domain
	// must be present and correct. This verifies the cache settled into a
	// consistent state (no torn writes lost to a race).
	if mr, ok := c.getMRDetail("gitlab.com", "org/repo", 0); !ok || mr == nil || mr.IID != 0 {
		t.Errorf("getMRDetail after concurrent writes: ok=%v, mr=%+v", ok, mr)
	}
	if a, ok := c.getApprovals("gitlab.com", "org/repo", 0); !ok || a == nil || !a.Approved {
		t.Errorf("getApprovals after concurrent writes: ok=%v, a=%+v", ok, a)
	}
	if path, ok := c.getForkProject("gitlab.com", 0); !ok || path != "org/repo" {
		t.Errorf("getForkProject after concurrent writes: ok=%v, path=%q", ok, path)
	}
}

// syntheticClock is a controllable time source for the TTL expiry test. It is
// single-goroutine by construction (only used in TestCache_GetAfterTTLExpiry)
// so it needs no mutex.
type syntheticClock struct {
	t time.Time
}

func (c *syntheticClock) now() time.Time { return c.t }

func (c *syntheticClock) advance(d time.Duration) { c.t = c.t.Add(d) }

func TestRepoPRListGuard_AdaptiveBackoffAndReset(t *testing.T) {
	var hits atomic.Int32
	var mu sync.Mutex
	etag := `"empty-1"`
	body := `[]`
	status := http.StatusOK

	mux := http.NewServeMux()
	mux.HandleFunc("/api/v4/projects/myorg%2Fempty/merge_requests", func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		mu.Lock()
		curETag, curBody, curStatus := etag, body, status
		mu.Unlock()
		if curStatus >= 400 {
			w.WriteHeader(curStatus)
			_, _ = fmt.Fprint(w, `{"message":"boom"}`)
			return
		}
		if r.URL.Query().Get("per_page") == "100" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprint(w, curBody)
			return
		}
		if r.Header.Get("If-None-Match") == curETag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", curETag)
		_, _ = fmt.Fprint(w, curBody)
	})
	mux.HandleFunc("/api/v4/projects/myorg%2Fempty/merge_requests/1/merge", func(w http.ResponseWriter, r *http.Request) {
		_, _ = fmt.Fprint(w, `{"merge_commit_sha":"deadbeef"}`)
	})

	_, p := testServer(t, mux)
	clock := &syntheticClock{t: time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)}
	p.cache.now = clock.now
	repo := ports.SCMRepo{Provider: "gitlab", Host: "gitlab.com", Owner: "myorg", Name: "empty", Repo: "myorg/empty"}

	ctx := context.Background()
	res, err := p.RepoPRListGuard(ctx, repo, "")
	if err != nil {
		t.Fatal(err)
	}
	if res.NotModified || res.ETag != `"empty-1"` || hits.Load() != 1 {
		t.Fatalf("cold call: res=%+v hits=%d", res, hits.Load())
	}

	if _, err := p.RepoPRListGuard(ctx, repo, ""); err != nil {
		t.Fatal(err)
	}
	if hits.Load() != 2 {
		t.Fatalf("empty etag must bypass cache: hits=%d, want 2", hits.Load())
	}

	for _, step := range []time.Duration{30 * time.Second, 30 * time.Second, 30 * time.Second} {
		clock.advance(step)
		res, err = p.RepoPRListGuard(ctx, repo, `"empty-1"`)
		if err != nil || !res.NotModified || res.ETag != `"empty-1"` {
			t.Fatalf("empty repo within 2m: res=%+v err=%v", res, err)
		}
	}
	if hits.Load() != 2 {
		t.Fatalf("expected 0 extra HTTP hits within 2m backoff, got %d", hits.Load())
	}

	clock.advance(30 * time.Second)
	res, err = p.RepoPRListGuard(ctx, repo, `"empty-1"`)
	if err != nil || !res.NotModified || hits.Load() != 3 {
		t.Fatalf("at 2m mark expected HTTP check: res=%+v hits=%d err=%v", res, hits.Load(), err)
	}

	for i := 0; i < 9; i++ {
		clock.advance(30 * time.Second)
		res, err = p.RepoPRListGuard(ctx, repo, `"empty-1"`)
		if err != nil || !res.NotModified {
			t.Fatalf("empty repo within 5m step %d: res=%+v err=%v", i, res, err)
		}
	}
	if hits.Load() != 3 {
		t.Fatalf("expected 0 extra HTTP hits within 5m backoff, got %d", hits.Load())
	}

	clock.advance(30 * time.Second)
	mu.Lock()
	etag = `"open-1"`
	body = `[{"iid":1,"title":"feat","state":"opened"}]`
	mu.Unlock()
	res, err = p.RepoPRListGuard(ctx, repo, `"empty-1"`)
	if err != nil || res.NotModified || res.ETag != `"open-1"` || hits.Load() != 4 {
		t.Fatalf("modified response at 5m: res=%+v hits=%d err=%v", res, hits.Load(), err)
	}

	clock.advance(30 * time.Second)
	res, err = p.RepoPRListGuard(ctx, repo, `"open-1"`)
	if err != nil || !res.NotModified || hits.Load() != 5 {
		t.Fatalf("after modification expected immediate 30s check: res=%+v hits=%d err=%v", res, hits.Load(), err)
	}

	clock.advance(30 * time.Second)
	if _, err := p.RepoPRListGuard(ctx, repo, `"open-1"`); err != nil {
		t.Fatal(err)
	}
	if hits.Load() != 5 {
		t.Fatalf("non-empty repo should back off to 1m after 1 unchanged check: hits=%d, want 5", hits.Load())
	}

	if _, err := p.ListPRsByRepo(ctx, repo, time.Time{}); err != nil {
		t.Fatal(err)
	}
	before := hits.Load()
	if _, err := p.RepoPRListGuard(ctx, repo, `"open-1"`); err != nil {
		t.Fatal(err)
	}
	if hits.Load() != before+1 {
		t.Fatalf("ListPRsByRepo discovering MRs should reset guard backoff: hits=%d, want %d", hits.Load(), before+1)
	}

	_, writer := testServer(t, mux)
	if _, err := writer.MergePullRequest(ctx, ports.SCMMergeRequest{
		PR:              ports.SCMPRRef{Repo: repo, Number: 1},
		Method:          ports.SCMMergeSquash,
		ExpectedHeadSHA: strings.Repeat("a", 40),
	}); err != nil {
		t.Fatal(err)
	}
	before = hits.Load()
	if _, err := p.RepoPRListGuard(ctx, repo, `"open-1"`); err != nil {
		t.Fatal(err)
	}
	if hits.Load() != before+1 {
		t.Fatalf("a merge through another provider instance should end guard backoff: hits=%d, want %d", hits.Load(), before+1)
	}

	clock.advance(repoGuardMaxInterval)
	mu.Lock()
	status = http.StatusInternalServerError
	mu.Unlock()
	before = hits.Load()
	if _, err := p.RepoPRListGuard(ctx, repo, `"open-1"`); err == nil {
		t.Fatal("expected error on 500")
	}
	mu.Lock()
	status = http.StatusOK
	mu.Unlock()
	if _, err := p.RepoPRListGuard(ctx, repo, `"open-1"`); err != nil {
		t.Fatal(err)
	}
	if hits.Load() != before+2 {
		t.Fatalf("failed guard check must not advance backoff timestamp: hits=%d, want %d", hits.Load(), before+2)
	}
}

func TestCommitChecksGuard_CIStateAwareAdaptiveBackoff(t *testing.T) {
	var hits atomic.Int32
	var mu sync.Mutex
	payload := `[{"id":1,"status":"running","sha":"sha-a"}]`
	status := http.StatusOK

	mux := http.NewServeMux()
	mux.HandleFunc("/api/v4/projects/myorg%2Fapp/pipelines", func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		mu.Lock()
		curBody, curStatus := payload, status
		mu.Unlock()
		if curStatus >= 400 {
			w.WriteHeader(curStatus)
			_, _ = fmt.Fprint(w, `{"message":"err"}`)
			return
		}
		_, _ = fmt.Fprint(w, curBody)
	})

	_, p := testServer(t, mux)
	clock := &syntheticClock{t: time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)}
	p.cache.now = clock.now
	repo := ports.SCMRepo{Provider: "gitlab", Host: "gitlab.com", Owner: "myorg", Name: "app", Repo: "myorg/app"}
	ctx := context.Background()

	for _, active := range []string{"created", "waiting_for_resource", "preparing", "pending", "running", "canceling", "scheduled"} {
		mu.Lock()
		payload = fmt.Sprintf(`[{"id":1,"status":%q,"sha":"sha-active"}]`, active)
		mu.Unlock()
		res1, err := p.CommitChecksGuard(ctx, repo, "sha-active", "")
		if err != nil {
			t.Fatalf("%s call 1: %v", active, err)
		}
		before := hits.Load()
		clock.advance(30 * time.Second)
		if _, err := p.CommitChecksGuard(ctx, repo, "sha-active", res1.ETag); err != nil {
			t.Fatalf("%s call 2: %v", active, err)
		}
		if hits.Load() != before+1 {
			t.Fatalf("active status %q must not be throttled: hits=%d, want %d", active, hits.Load(), before+1)
		}
	}

	mu.Lock()
	payload = `[{"id":1,"status":"running","sha":"sha-active"}]`
	mu.Unlock()
	activeETag, err := p.CommitChecksGuard(ctx, repo, "sha-active", "")
	if err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	payload = `[{"id":2,"status":"success","sha":"sha-active"}]`
	mu.Unlock()
	resTerm, err := p.CommitChecksGuard(ctx, repo, "sha-active", activeETag.ETag)
	if err != nil || resTerm.NotModified {
		t.Fatalf("transition to new terminal pipeline: res=%+v err=%v", resTerm, err)
	}
	before := hits.Load()
	clock.advance(30 * time.Second)
	if _, err := p.CommitChecksGuard(ctx, repo, "sha-active", resTerm.ETag); err != nil {
		t.Fatal(err)
	}
	if hits.Load() != before+1 {
		t.Fatalf("expected immediate confirm check after pipeline change: hits=%d, want %d", hits.Load(), before+1)
	}

	before = hits.Load()
	clock.advance(30 * time.Second)
	resSkip, err := p.CommitChecksGuard(ctx, repo, "sha-active", resTerm.ETag)
	if err != nil || !resSkip.NotModified || hits.Load() != before {
		t.Fatalf("expected skip within 1m backoff: res=%+v hits=%d want=%d err=%v", resSkip, hits.Load(), before, err)
	}
	clock.advance(30 * time.Second)
	if _, err := p.CommitChecksGuard(ctx, repo, "sha-active", resTerm.ETag); err != nil {
		t.Fatal(err)
	}
	if hits.Load() != before+1 {
		t.Fatalf("expected check at 1m mark: hits=%d, want %d", hits.Load(), before+1)
	}

	before = hits.Load()
	for i := 0; i < 3; i++ {
		clock.advance(30 * time.Second)
		if _, err := p.CommitChecksGuard(ctx, repo, "sha-active", resTerm.ETag); err != nil {
			t.Fatal(err)
		}
	}
	if hits.Load() != before {
		t.Fatalf("expected 0 hits within 2m backoff, got %d", hits.Load()-before)
	}
	clock.advance(30 * time.Second)
	if _, err := p.CommitChecksGuard(ctx, repo, "sha-active", resTerm.ETag); err != nil {
		t.Fatal(err)
	}
	if hits.Load() != before+1 {
		t.Fatalf("expected check at 2m mark: hits=%d, want %d", hits.Load(), before+1)
	}

	before = hits.Load()
	for i := 0; i < 9; i++ {
		clock.advance(30 * time.Second)
		if _, err := p.CommitChecksGuard(ctx, repo, "sha-active", resTerm.ETag); err != nil {
			t.Fatal(err)
		}
	}
	if hits.Load() != before {
		t.Fatalf("expected 0 hits within 5m backoff, got %d", hits.Load()-before)
	}

	before = hits.Load()
	if _, err := p.CommitChecksGuard(ctx, repo, "sha-new-commit", resTerm.ETag); err != nil {
		t.Fatal(err)
	}
	if hits.Load() != before+1 {
		t.Fatalf("new headSHA must bypass cache immediately: hits=%d, want %d", hits.Load(), before+1)
	}

	for i, termBody := range []string{
		`[]`,
		`[{"id":3,"status":"failed","sha":"sha-t"}]`,
		`[{"id":3,"status":"canceled","sha":"sha-t"}]`,
		`[{"id":3,"status":"skipped","sha":"sha-t"}]`,
		`[{"id":3,"status":"manual","sha":"sha-t"}]`,
	} {
		mu.Lock()
		payload = termBody
		mu.Unlock()
		sha := fmt.Sprintf("sha-%d", i)
		r1, err := p.CommitChecksGuard(ctx, repo, sha, "")
		if err != nil {
			t.Fatalf("%s: %v", termBody, err)
		}
		before = hits.Load()
		clock.advance(30 * time.Second)
		r2, err := p.CommitChecksGuard(ctx, repo, sha, r1.ETag)
		if err != nil || !r2.NotModified || hits.Load() != before {
			t.Fatalf("terminal payload %s should throttle: r2=%+v hits=%d want=%d err=%v", termBody, r2, hits.Load(), before, err)
		}
	}

	for _, badBody := range []string{`not-json`, `null`, `[{"id":3,"status":"future_status","sha":"sha-bad"}]`} {
		mu.Lock()
		payload = badBody
		mu.Unlock()
		rBad, err := p.CommitChecksGuard(ctx, repo, "sha-bad", "")
		if err != nil {
			t.Fatal(err)
		}
		before = hits.Load()
		clock.advance(30 * time.Second)
		if _, err := p.CommitChecksGuard(ctx, repo, "sha-bad", rBad.ETag); err != nil {
			t.Fatal(err)
		}
		if hits.Load() != before+1 {
			t.Fatalf("payload %s must fail open without throttling: hits=%d, want %d", badBody, hits.Load(), before+1)
		}
	}

	clock.advance(time.Minute)
	mu.Lock()
	payload = `[{"id":9,"status":"success","sha":"sha-err"}]`
	status = http.StatusTooManyRequests
	mu.Unlock()
	before = hits.Load()
	if _, err := p.CommitChecksGuard(ctx, repo, "sha-err", ""); err == nil {
		t.Fatal("expected error on 429")
	}
	mu.Lock()
	status = http.StatusOK
	mu.Unlock()
	if _, err := p.CommitChecksGuard(ctx, repo, "sha-err", ""); err != nil {
		t.Fatal(err)
	}
	if hits.Load() != before+2 {
		t.Fatalf("failed commit guard must retry immediately: hits=%d, want %d", hits.Load(), before+2)
	}
}

func TestRepoPRListGuard_DetectsMergeBelowNewestOpenMR(t *testing.T) {
	merged := false
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v4/projects/myorg%2Fapp/merge_requests", func(w http.ResponseWriter, r *http.Request) {
		body := `[{"iid":2,"state":"opened"}]`
		if merged && r.URL.Query().Get("state") == "all" {
			body = `[{"iid":1,"state":"merged"}]`
		}
		etag := fmt.Sprintf("%q", body)
		if r.Header.Get("If-None-Match") == etag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", etag)
		_, _ = fmt.Fprint(w, body)
	})
	_, p := testServer(t, mux)
	clock := &syntheticClock{t: time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)}
	p.cache.now = clock.now
	repo := ports.SCMRepo{Provider: "gitlab", Host: "gitlab.com", Owner: "myorg", Name: "app", Repo: "myorg/app"}

	first, err := p.RepoPRListGuard(context.Background(), repo, "")
	if err != nil {
		t.Fatal(err)
	}
	merged = true
	clock.advance(repoGuardMaxInterval)
	res, err := p.RepoPRListGuard(context.Background(), repo, first.ETag)
	if err != nil || res.NotModified {
		t.Fatalf("merge of an older open MR went unnoticed: res=%+v err=%v", res, err)
	}
}

func TestCommitChecksGuard_FullRefreshSeeingNewPipelineEndsBackoff(t *testing.T) {
	var hits atomic.Int32
	payload := `[{"id":1,"status":"success"}]`
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v4/projects/myorg%2Fapp/pipelines", func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		_, _ = fmt.Fprint(w, payload)
	})
	mux.HandleFunc("/api/v4/projects/myorg%2Fapp/pipelines/", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprint(w, `[]`)
	})
	_, p := testServer(t, mux)
	clock := &syntheticClock{t: time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)}
	p.cache.now = clock.now
	repo := ports.SCMRepo{Provider: "gitlab", Host: "gitlab.com", Owner: "myorg", Name: "app", Repo: "myorg/app"}
	ctx := context.Background()

	first, err := p.CommitChecksGuard(ctx, repo, "sha", "")
	if err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct {
		payload  string
		wantHits int32
	}{
		{`[{"id":1,"status":"success"}]`, 0},
		{`[{"id":2,"status":"running"}]`, 1},
	} {
		payload = step.payload
		if _, err := p.fetchCI(ctx, repo, "sha"); err != nil {
			t.Fatal(err)
		}
		before := hits.Load()
		if _, err := p.CommitChecksGuard(ctx, repo, "sha", first.ETag); err != nil {
			t.Fatal(err)
		}
		if got := hits.Load() - before; got != step.wantHits {
			t.Fatalf("after a refresh saw %s: guard sent %d requests, want %d", step.payload, got, step.wantHits)
		}
	}
}

func TestCommitChecksGuard_LateResponseAfterFullRefreshDoesNotBackOff(t *testing.T) {
	for _, reqETag := range []string{"", "old"} {
		c := newCache()
		c.noteCommitChecksRefresh("gitlab.com", "org/repo", "sha", "new")
		c.recordCommitChecksGuard("gitlab.com", "org/repo", "sha", reqETag, "old", true, true)
		if c.shouldSkipCommitChecksGuard("gitlab.com", "org/repo", "sha", "old") {
			t.Fatalf("request etag %q: a response older than the full refresh started a backoff", reqETag)
		}
	}
}

func TestCommitChecksGuard_ForgetsCommitsNoLongerPolled(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v4/projects/myorg%2Fapp/pipelines", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprint(w, `[{"id":1,"status":"success"}]`)
	})
	_, p := testServer(t, mux)
	clock := &syntheticClock{t: time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)}
	p.cache.now = clock.now
	repo := ports.SCMRepo{Provider: "gitlab", Host: "gitlab.com", Owner: "myorg", Name: "app", Repo: "myorg/app"}

	for i := 0; i < 200; i++ {
		if _, err := p.CommitChecksGuard(context.Background(), repo, fmt.Sprintf("sha-%d", i), ""); err != nil {
			t.Fatal(err)
		}
		clock.advance(time.Minute)
	}
	if got := len(p.cache.commitGuard); got > 20 {
		t.Fatalf("commit guard kept %d entries for commits no longer polled", got)
	}
}

func TestSimulated30MinIdleWindow_HTTPCounts(t *testing.T) {
	var repoHits, pipelineHits atomic.Int32
	mux := http.NewServeMux()
	for i := 1; i <= 6; i++ {
		repoName := fmt.Sprintf("idle-%d", i)
		etag := fmt.Sprintf(`"idle-etag-%d"`, i)
		mux.HandleFunc(fmt.Sprintf("/api/v4/projects/myorg%%2F%s/merge_requests", repoName), func(w http.ResponseWriter, r *http.Request) {
			repoHits.Add(1)
			if r.Header.Get("If-None-Match") == etag {
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("ETag", etag)
			_, _ = fmt.Fprint(w, `[]`)
		})
		mrRepo := fmt.Sprintf("mr-%d", i)
		sha := fmt.Sprintf("sha-%d", i)
		mux.HandleFunc(fmt.Sprintf("/api/v4/projects/myorg%%2F%s/pipelines", mrRepo), func(w http.ResponseWriter, r *http.Request) {
			pipelineHits.Add(1)
			_, _ = fmt.Fprintf(w, `[{"id":%d,"status":"success","sha":%q}]`, i, sha)
		})
	}

	_, p := testServer(t, mux)
	clock := &syntheticClock{t: time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)}
	p.cache.now = clock.now
	ctx := context.Background()

	repoETags := make([]string, 6)
	commitETags := make([]string, 6)
	const ticks = 60
	for tick := 0; tick < ticks; tick++ {
		for i := 0; i < 6; i++ {
			repo := ports.SCMRepo{Provider: "gitlab", Host: "gitlab.com", Owner: "myorg", Name: fmt.Sprintf("idle-%d", i+1), Repo: fmt.Sprintf("myorg/idle-%d", i+1)}
			res, err := p.RepoPRListGuard(ctx, repo, repoETags[i])
			if err != nil {
				t.Fatalf("tick %d repo %d: %v", tick, i, err)
			}
			repoETags[i] = res.ETag

			mrRepo := ports.SCMRepo{Provider: "gitlab", Host: "gitlab.com", Owner: "myorg", Name: fmt.Sprintf("mr-%d", i+1), Repo: fmt.Sprintf("myorg/mr-%d", i+1)}
			cres, err := p.CommitChecksGuard(ctx, mrRepo, fmt.Sprintf("sha-%d", i+1), commitETags[i])
			if err != nil {
				t.Fatalf("tick %d commit %d: %v", tick, i, err)
			}
			commitETags[i] = cres.ETag
		}
		clock.advance(30 * time.Second)
	}

	t.Logf("30m (60 ticks x 30s): RepoPRListGuard %d -> %d HTTP reqs; CommitChecksGuard %d -> %d HTTP reqs; total %d -> %d HTTP reqs",
		6*ticks, repoHits.Load(),
		6*ticks, pipelineHits.Load(),
		12*ticks, repoHits.Load()+pipelineHits.Load(),
	)
	if repoHits.Load() > 60 {
		t.Fatalf("expected sharp RepoPRListGuard reduction, got %d", repoHits.Load())
	}
	if pipelineHits.Load() > 60 {
		t.Fatalf("expected sharp CommitChecksGuard reduction, got %d", pipelineHits.Load())
	}
}

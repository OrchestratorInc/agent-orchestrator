package gitlab

import (
	"fmt"
	"maps"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// TTL constants for the three provider-level cache domains. Package-level per
// the spec's decision to keep the tuning surface small — no env-var
// configuration. If a deployment needs different TTLs, that is a future code
// change. See .scratch/gitlab-api-request-optimization/spec.md.
const (
	// mrDetailCacheTTL is the freshness window for cached MR metadata. MR
	// detail is populated by ListPRsByRepo and consulted by fetchSingleMR to
	// skip the /merge_requests/:iid GET when a fresh entry exists. 60s
	// matches the ~30s observer poll interval — data is at most one cycle old.
	mrDetailCacheTTL = 60 * time.Second

	// approvalsCacheTTL is the freshness window for cached approvals data.
	// Both FetchPullRequests and FetchReviewThreads consult the approvals
	// cache to dedupe the /merge_requests/:iid/approvals GET within a cycle.
	approvalsCacheTTL = 60 * time.Second

	// forkProjectCacheTTL is the freshness window for a fork's source-project
	// path_with_namespace. Fork source-project paths are stable for days or
	// weeks in practice; a 5-min TTL serves repeat lookups across many cycles
	// without holding stale data for long.
	forkProjectCacheTTL = 5 * time.Minute

	repoGuardBaseInterval   = 1 * time.Minute
	repoGuardStepInterval   = 2 * time.Minute
	repoGuardMaxInterval    = 5 * time.Minute
	commitGuardBaseInterval = 1 * time.Minute
	commitGuardStepInterval = 2 * time.Minute
	commitGuardMaxInterval  = 5 * time.Minute
	guardEntryTTL           = 15 * time.Minute
)

// repoWrites is package-wide because the daemon's write actions and its observer use separate Providers.
var repoWrites atomic.Uint64

// cacheEntry stores a cached value alongside the instant it was fetched.
// Lookups compare fetchedAt against the domain's TTL to decide freshness;
// an expired entry is treated as a miss (lazy eviction) and left in the map
// until it is overwritten by a subsequent set.
type cacheEntry[T any] struct {
	value     T
	fetchedAt time.Time
}

// cache is a thread-safe in-memory TTL cache shared across three domains:
// MR detail, approvals, and fork-project path resolution. There is no LRU
// bounded eviction — the number of active MRs per provider is small (the
// observer batches at most 25 per FetchPullRequests call), so unbounded
// growth is not a concern.
//
// All three domains share a single sync.Mutex. This is sufficient because
// cache operations (map reads/writes under the lock) are fast relative to the
// HTTP round-trips they guard; the contention from fetchConcurrency=5 is low.
//
// The cache is internal to the GitLab adapter package and is not part of the
// scm.Provider port interface. Callers (tickets 03, 04, 05) consult it
// through the per-domain get/set helpers below.
type cache struct {
	mu sync.Mutex

	// now returns the current time. Defaults to time.Now; overridable in tests
	// so TTL-expiry assertions are fast and deterministic (no real sleeping).
	now func() time.Time

	// mrDetail caches full MR metadata keyed by "host|repo|iid". Populated by
	// ListPRsByRepo as it paginates; consulted by fetchSingleMR to skip the
	// /merge_requests/:iid GET when a fresh entry exists.
	mrDetail map[string]cacheEntry[*restMR]

	// approvals caches restApprovals keyed by "host|repo|iid". Consulted by
	// both FetchPullRequests and FetchReviewThreads to dedupe the
	// /merge_requests/:iid/approvals GET within a cycle.
	approvals map[string]cacheEntry[*restApprovals]

	// forkProject caches path_with_namespace keyed by "host|source_project_id".
	// Fork source-project paths are stable for days/weeks; the 5-min TTL
	// serves repeat lookups across many cycles.
	forkProject map[string]cacheEntry[string]

	repoGuard   map[string]repoGuardEntry
	commitGuard map[string]commitGuardEntry
}

type repoGuardEntry struct {
	lastCheckedAt   time.Time
	lastETag        string
	unchangedStreak int
	empty           bool
	writes          uint64
}

type commitGuardEntry struct {
	lastCheckedAt   time.Time
	lastETag        string
	unchangedStreak int
	terminal        bool
}

// newCache returns an initialized empty cache ready for use.
func newCache() *cache {
	return &cache{
		now:         time.Now,
		mrDetail:    map[string]cacheEntry[*restMR]{},
		approvals:   map[string]cacheEntry[*restApprovals]{},
		forkProject: map[string]cacheEntry[string]{},
		repoGuard:   map[string]repoGuardEntry{},
		commitGuard: map[string]commitGuardEntry{},
	}
}

// --- MR detail ---

// getMRDetail returns a cached *restMR if a fresh entry exists for
// (host, repo, iid); otherwise (*restMR)(nil), false). An expired entry is
// treated as a miss (lazy eviction).
func (c *cache) getMRDetail(host, repo string, iid int) (*restMR, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return getCacheEntry(c.mrDetail, mrKey(host, repo, iid), mrDetailCacheTTL, c.now())
}

// setMRDetail stores mr in the MR-detail cache under (host, repo, iid),
// stamping it with the current time.
func (c *cache) setMRDetail(host, repo string, iid int, mr *restMR) {
	c.mu.Lock()
	defer c.mu.Unlock()
	setCacheEntry(c.mrDetail, mrKey(host, repo, iid), mr, c.now())
}

// --- Approvals ---

// getApprovals returns a cached *restApprovals if a fresh entry exists for
// (host, repo, iid); otherwise (nil, false). An expired entry is treated as
// a miss (lazy eviction).
func (c *cache) getApprovals(host, repo string, iid int) (*restApprovals, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return getCacheEntry(c.approvals, mrKey(host, repo, iid), approvalsCacheTTL, c.now())
}

// setApprovals stores a in the approvals cache under (host, repo, iid),
// stamping it with the current time.
func (c *cache) setApprovals(host, repo string, iid int, a *restApprovals) {
	c.mu.Lock()
	defer c.mu.Unlock()
	setCacheEntry(c.approvals, mrKey(host, repo, iid), a, c.now())
}

// --- Fork project ---

// getForkProject returns a cached path_with_namespace if a fresh entry exists
// for (host, sourceProjectID); otherwise ("", false). An expired entry is
// treated as a miss (lazy eviction).
func (c *cache) getForkProject(host string, sourceProjectID int) (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return getCacheEntry(c.forkProject, forkProjectKey(host, sourceProjectID), forkProjectCacheTTL, c.now())
}

// setForkProject stores path in the fork-project cache under
// (host, sourceProjectID), stamping it with the current time.
func (c *cache) setForkProject(host string, sourceProjectID int, path string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	setCacheEntry(c.forkProject, forkProjectKey(host, sourceProjectID), path, c.now())
}

func (c *cache) shouldSkipRepoPRListGuard(host, repo, etag string) bool {
	if etag == "" {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.repoGuard[repoGuardKey(host, repo)]
	if !ok || e.lastETag != etag || e.unchangedStreak <= 0 || e.writes != repoWrites.Load() {
		return false
	}
	return c.now().Sub(e.lastCheckedAt) < repoGuardInterval(e.unchangedStreak, e.empty)
}

func (c *cache) recordRepoPRListGuard(host, repo, reqETag, respETag string, notModified, empty bool, writes uint64) {
	key := repoGuardKey(host, repo)
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	maps.DeleteFunc(c.repoGuard, func(_ string, e repoGuardEntry) bool { return now.Sub(e.lastCheckedAt) > guardEntryTTL })
	if respETag == "" {
		delete(c.repoGuard, key)
		return
	}
	if c.repoGuard == nil {
		c.repoGuard = map[string]repoGuardEntry{}
	}
	prev, existed := c.repoGuard[key]
	var streak int
	isEmpty := empty
	switch {
	case notModified:
		streak = 1
		isEmpty = false
		if existed && prev.lastETag == respETag {
			streak = prev.unchangedStreak + 1
			isEmpty = prev.empty
		}
	case reqETag == "":
		streak = 1
	case reqETag == respETag:
		streak = 1
		if existed && prev.lastETag == respETag {
			streak = prev.unchangedStreak + 1
		}
	default:
		streak = 0
	}
	c.repoGuard[key] = repoGuardEntry{
		lastCheckedAt:   now,
		lastETag:        respETag,
		unchangedStreak: streak,
		empty:           isEmpty,
		writes:          writes,
	}
}

func (c *cache) resetRepoPRListGuard(host, repo string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.repoGuard, repoGuardKey(host, repo))
}

func (c *cache) shouldSkipCommitChecksGuard(host, repo, headSHA, etag string) bool {
	if etag == "" || headSHA == "" {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.commitGuard[commitGuardKey(host, repo, headSHA)]
	if !ok || !e.terminal || e.lastETag != etag || e.unchangedStreak <= 0 {
		return false
	}
	return c.now().Sub(e.lastCheckedAt) < commitGuardInterval(e.unchangedStreak)
}

func (c *cache) recordCommitChecksGuard(host, repo, headSHA, reqETag, respETag string, terminal, ok bool) {
	key := commitGuardKey(host, repo, headSHA)
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	maps.DeleteFunc(c.commitGuard, func(_ string, e commitGuardEntry) bool { return now.Sub(e.lastCheckedAt) > guardEntryTTL })
	if !ok || respETag == "" {
		delete(c.commitGuard, key)
		return
	}
	if c.commitGuard == nil {
		c.commitGuard = map[string]commitGuardEntry{}
	}
	if !terminal {
		c.commitGuard[key] = commitGuardEntry{
			lastCheckedAt:   now,
			lastETag:        respETag,
			unchangedStreak: 0,
			terminal:        false,
		}
		return
	}
	prev, existed := c.commitGuard[key]
	streak := 0
	if (reqETag == "" || reqETag == respETag) && (!existed || prev.lastETag == respETag) {
		streak = 1
		if reqETag == respETag && prev.terminal {
			streak = prev.unchangedStreak + 1
		}
	}
	c.commitGuard[key] = commitGuardEntry{
		lastCheckedAt:   now,
		lastETag:        respETag,
		unchangedStreak: streak,
		terminal:        true,
	}
}

func (c *cache) noteCommitChecksRefresh(host, repo, headSHA, etag string) {
	key := commitGuardKey(host, repo, headSHA)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.commitGuard[key].lastETag != etag {
		c.commitGuard[key] = commitGuardEntry{lastCheckedAt: c.now(), lastETag: etag}
	}
}

func repoGuardInterval(unchangedStreak int, empty bool) time.Duration {
	if unchangedStreak <= 0 {
		return 0
	}
	if empty {
		if unchangedStreak >= 2 {
			return repoGuardMaxInterval
		}
		return repoGuardStepInterval
	}
	switch {
	case unchangedStreak >= 3:
		return repoGuardMaxInterval
	case unchangedStreak >= 2:
		return repoGuardStepInterval
	default:
		return repoGuardBaseInterval
	}
}

func commitGuardInterval(unchangedStreak int) time.Duration {
	switch {
	case unchangedStreak >= 3:
		return commitGuardMaxInterval
	case unchangedStreak >= 2:
		return commitGuardStepInterval
	case unchangedStreak == 1:
		return commitGuardBaseInterval
	default:
		return 0
	}
}

// --- Key builders ---
//
// Keys include host (and repo or source-project ID) so that the same MR on
// different hosts or repos does not collide. Host and repo are lowercased so
// that case variation in remotes (e.g. "GitLab.com" vs "gitlab.com") does not
// fragment the cache.

// mrKey builds the cache key for both the MR-detail and approvals domains.
// Both are keyed by the same (host, repo, iid) tuple per the spec; the domain
// distinction is carried by which map the caller passes to getCacheEntry/
// setCacheEntry, so a single key builder suffices.
func mrKey(host, repo string, iid int) string {
	return strings.ToLower(host) + "|" + strings.ToLower(repo) + "|" + fmt.Sprint(iid)
}

func forkProjectKey(host string, sourceProjectID int) string {
	return strings.ToLower(host) + "|" + fmt.Sprint(sourceProjectID)
}

func repoGuardKey(host, repo string) string {
	return strings.ToLower(host) + "|" + strings.ToLower(repo)
}

func commitGuardKey(host, repo, headSHA string) string {
	return strings.ToLower(host) + "|" + strings.ToLower(repo) + "|" + headSHA
}

// --- Generic helpers (shared lazy-eviction logic across all three domains) ---
//
// These are free functions rather than methods because Go methods cannot
// introduce type parameters beyond the receiver's. Each takes the map it
// operates on plus the current time, so the caller (which holds the mutex)
// passes c.now() explicitly. The caller MUST hold c.mu.

// getCacheEntry returns a cached value if a fresh entry exists for key;
// otherwise the zero value and false. An expired entry (fetchedAt older than
// ttl) is treated as a miss.
func getCacheEntry[T any](m map[string]cacheEntry[T], key string, ttl time.Duration, now time.Time) (T, bool) {
	e, ok := m[key]
	if !ok {
		var zero T
		return zero, false
	}
	if now.Sub(e.fetchedAt) > ttl {
		var zero T
		return zero, false
	}
	return e.value, true
}

// setCacheEntry stores value under key with fetchedAt set to now, overwriting
// any existing (possibly expired) entry.
func setCacheEntry[T any](m map[string]cacheEntry[T], key string, value T, now time.Time) {
	m[key] = cacheEntry[T]{value: value, fetchedAt: now}
}

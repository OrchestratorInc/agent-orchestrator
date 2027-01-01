// Package scm implements the provider-neutral SCM polling observer. It owns the
// polling loop, ETag/cache checks, semantic diffing, DB persistence, and
// lifecycle notification; provider adapters only normalize provider-specific
// APIs into ports.SCMObservation values.
package scm

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/forgecli"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const (
	// DefaultTickInterval is the SCM observer's PR/CI polling cadence.
	DefaultTickInterval = 30 * time.Second
	// DefaultReviewInterval is the minimum interval between review-thread polls
	// for a PR whose review state warrants thread refresh.
	DefaultReviewInterval = 2 * time.Minute
	// DefaultUnresolvedThreadRecheckInterval bounds how long an open PR whose
	// stored review threads include an unresolved one goes without re-reading
	// them. Resolving a thread on GitHub does not move the PR's updated_at, so
	// no other refresh signal notices it.
	DefaultUnresolvedThreadRecheckInterval = 5 * time.Minute
	// DefaultCacheMax bounds each in-memory ETag/review cache map.
	DefaultCacheMax = 512
	// DefaultPRMaxAge bounds how long a locally-open tracked PR may go without a
	// forced re-fetch. It is a bounded-staleness backstop, not a distrust of the
	// ETag: the refresh signals the observer consults (the repo PR-list guard and
	// the per-commit checks guard) do not track a PR's own state, so a merged or
	// closed PR whose head SHA is unchanged can otherwise read stale. This caps
	// how long that inference can persist.
	DefaultPRMaxAge = 5 * time.Minute
	// BatchSize is the maximum number of PRs in one provider batch fetch.
	BatchSize = 25
	// DefaultLifecycleTimeout bounds a poll's open-PR lifecycle reactions.
	// Reactions write into agent panes and chat hosts. Poll runs each session's
	// reactions on its own goroutine and gives them all this one budget, so
	// wedged sessions cost a poll one budget however many there are. A
	// timed-out reaction takes the ordinary lifecycle-failure path: its hashes
	// stay unacknowledged and the next poll retries it. It only cuts work that
	// honors cancellation; a wake or a teardown runs on its own budget. Merged
	// and closed PRs are exempt.
	DefaultLifecycleTimeout         = 30 * time.Second
	defaultSessionRefreshTimeout    = 30 * time.Second
	defaultSessionRefreshRetryDelay = 2 * time.Second
)

// identityKey builds the cache key for a per-provider, per-host identity.
// GitHub repos carry Host="github.com" but GitHub identity is not
// host-scoped, so all GitHub hosts collapse to the same key. GitLab repos
// on self-managed hosts get a distinct key from gitlab.com.
func identityKey(provider, host string) string {
	if provider == "github" {
		return provider // GitHub identity is not host-scoped
	}
	return provider + "|" + host
}

// Provider is the normalized SCM provider contract used by the observer.
type Provider interface {
	ParseRepository(remote string) (ports.SCMRepo, bool)
	RepoPRListGuard(ctx context.Context, repo ports.SCMRepo, etag string) (ports.SCMGuardResult, error)
	ListPRsByRepo(ctx context.Context, repo ports.SCMRepo, updatedAfter time.Time) ([]ports.SCMPRObservation, error)
	CommitChecksGuard(ctx context.Context, repo ports.SCMRepo, headSHA, etag string) (ports.SCMGuardResult, error)
	// FetchPullRequests returns observations positionally aligned with refs:
	// result[i] answers refs[i], with a Fetched=false placeholder (optionally
	// carrying a per-observation Error) when refs[i] could not be fetched.
	// The observer relies on this alignment to attribute each observation to
	// the subject it was requested for — repo renames make any content-based
	// re-derivation (repo name, URL) ambiguous.
	FetchPullRequests(ctx context.Context, refs []ports.SCMPRRef) ([]ports.SCMObservation, error)
	FetchFailedCheckLogTail(ctx context.Context, repo ports.SCMRepo, check ports.SCMCheckObservation) (string, error)
	FetchReviewThreads(ctx context.Context, ref ports.SCMPRRef) (ports.SCMReviewObservation, error)
}

// Store is the persistence contract the observer needs for discovery, local
// hash reads, and transactional SCM writes.
type Store interface {
	ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error)
	ListLiveSessions(ctx context.Context) ([]domain.SessionRecord, error)
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	UpsertProject(ctx context.Context, row domain.ProjectRecord) error
	ListWorkspaceRepos(ctx context.Context, projectID string) ([]domain.WorkspaceRepoRecord, error)
	ListPRsBySession(ctx context.Context, sessionID domain.SessionID) ([]domain.PullRequest, error)
	FindPR(ctx context.Context, pr domain.PullRequest) (domain.PullRequest, bool, error)
	ListChecks(ctx context.Context, prURL string) ([]domain.PullRequestCheck, error)
	// PRDetailsUpdatedAt returns the provider updatedAt the PR's stored
	// details were read at; ok is false when they are due a read.
	PRDetailsUpdatedAt(ctx context.Context, prURL string) (time.Time, bool, error)
	// ListPRReviewThreads returns the PR's stored review threads, so a PR with
	// an unresolved one is re-read on a bounded interval.
	ListPRReviewThreads(ctx context.Context, prURL string) ([]domain.PullRequestReviewThread, error)
	WriteSCMObservation(ctx context.Context, pr domain.PullRequest, checks []domain.PullRequestCheck, reviews []domain.PullRequestReview, threads []domain.PullRequestReviewThread, comments []domain.PullRequestComment, reviewMode ports.ReviewWriteMode) error
	RecordRepositoryRename(ctx context.Context, r domain.RepositoryRename) error
}

// viewerLoginRecorder is optional so focused store fakes need not have it.
type viewerLoginRecorder interface {
	RecordSCMViewerLogin(ctx context.Context, scope, login string) error
}

// Lifecycle is the provider-neutral lifecycle notification sink.
type Lifecycle interface {
	ApplySCMObservation(ctx context.Context, sessionID domain.SessionID, obs ports.SCMObservation) error
}

// ciResendChecker is optional so focused lifecycle fakes need not have it.
type ciResendChecker interface {
	AwaitsCIResend(ctx context.Context, prURL string) bool
}

type credentialChecker interface {
	SCMCredentialsAvailable(ctx context.Context) (bool, error)
}

type sessionGetter interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
}

type prSubscriptionChecker interface {
	HasActivePRSubscriptionsForPR(ctx context.Context, prURL string) (bool, error)
}

type subscribedPRSubjectStore interface {
	ListActiveSubscribedPRURLs(ctx context.Context) ([]string, error)
	ListActivePRSubscriptionsByPR(ctx context.Context, prURL string) ([]domain.PRSubscription, error)
	GetPR(ctx context.Context, prURL string) (domain.PullRequest, bool, error)
}

type sessionLock struct {
	mu   sync.Mutex
	refs int
}

// rateLimitedError is the optional capability of a provider error that carries
// structured retry hints (Retry-After / RateLimit-Reset). The gitlab and
// github adapters' RateLimitError types both satisfy this via errors.As; a
// bare sentinel without structured hints falls through to the bounded default.
type rateLimitedError interface {
	GetRetryAfter() time.Duration
	GetResetAt() time.Time
}

// rateLimitCooldown extracts the cooldown duration from a provider rate-limit
// error. It prefers the provider's Retry-After, falls back to ResetAt, and
// finally to a bounded default with jitter so the observer does not hammer
// the API every 30s while rate-limited. Returns ok=false
// when err is not a rate-limit error.
func rateLimitCooldown(now time.Time, err error) (time.Duration, bool) {
	var rl rateLimitedError
	if !errors.As(err, &rl) {
		return 0, false
	}
	if ra := rl.GetRetryAfter(); ra > 0 {
		return boundedCooldown(ra), true
	}
	if reset := rl.GetResetAt(); !reset.IsZero() && reset.After(now) {
		return boundedCooldown(reset.Sub(now)), true
	}
	return defaultRateLimitCooldown(now), true
}

// boundedCooldown clamps the provider-suggested cooldown to a sane window so a
// misbehaving server cannot force the observer to sleep for hours.
const (
	minRateLimitCooldown = 30 * time.Second
	maxRateLimitCooldown = 10 * time.Minute
	// incrementalDiscoveryOverlap is subtracted from the last sync cursor so
	// MRs updated near the cursor boundary are not missed due to clock skew
	// or updated_at granularity
	incrementalDiscoveryOverlap = 5 * time.Minute
)

func boundedCooldown(d time.Duration) time.Duration {
	if d < minRateLimitCooldown {
		d = minRateLimitCooldown
	}
	if d > maxRateLimitCooldown {
		d = maxRateLimitCooldown
	}
	return d
}

func defaultRateLimitCooldown(now time.Time) time.Duration {
	// 60s ± 15s jitter, deterministic per clock tick so tests using a fixed
	// clock are reproducible.
	base := 60 * time.Second
	jitter := time.Duration(now.UnixNano()%int64(15*time.Second)) - 7*time.Second
	return boundedCooldown(base + jitter)
}

// Config holds optional observer knobs. Zero values use production defaults.
type Config struct {
	// Tick is the fast PR/CI polling interval. Zero uses DefaultTickInterval.
	Tick       time.Duration
	StartDelay time.Duration
	// ReviewInterval is the slower review-thread refresh interval.
	ReviewInterval time.Duration
	// Clock supplies timestamps for observations and tests. Nil uses time.Now.
	Clock func() time.Time
	// Logger receives operational diagnostics for provider/store/lifecycle failures.
	Logger *slog.Logger
	// CacheMax bounds each in-memory ETag/review cache. Zero uses DefaultCacheMax.
	CacheMax int
	// ScopedIdentityResolver resolves the active human account per provider and
	// host. Without a matching identity, new automatic attachments are disabled;
	// existing attachments continue to refresh and explicit claims still work.
	ScopedIdentityResolver ports.ScopedIdentityResolver
	// BranchStates refreshes sessions' local commit and push facts on this
	// tick. Nil skips it.
	BranchStates BranchStateReconciler
	// AfterPoll is called after every poll of the loop and must not block. Nil skips it.
	AfterPoll func()
	// Telemetry receives aggregated poll and provider request durations and
	// rate-limit cooldowns. Nil reports nothing.
	Telemetry ports.EventSink
}

// BranchStateReconciler reads every live session's branch facts from git.
type BranchStateReconciler interface {
	ReconcileBranchStates(ctx context.Context) error
}

// ObserverCache stores provider ETags and review polling timestamps in memory.
// It is intentionally non-persistent for v1; cold restarts simply revalidate.
type ObserverCache struct {
	// RepoPRListETag maps repository keys to the last open-PR-list ETag.
	RepoPRListETag map[string]string
	// CommitChecksETag maps repo+commit keys to the last check-runs ETag.
	CommitChecksETag map[string]string
	// LastReviewPollAt maps PR keys to the last review-thread fetch timestamp.
	LastReviewPollAt map[string]time.Time
	// ReviewRefreshFailed marks PRs whose review-thread refresh failed; the
	// next poll retries regardless of the normal review cadence/status rules.
	ReviewRefreshFailed map[string]bool
	// LastPRFetchAt maps PR keys to the last time the PR was successfully fetched from the provider.
	LastPRFetchAt map[string]time.Time
	// lastPRFetchOrder tracks FIFO eviction order for LastPRFetchAt.
	lastPRFetchOrder []string
	// LastSyncCursor maps repository keys to the last successful incremental
	// PR-list sync timestamp. ListPRsByRepo is called with updated_after =
	// cursor - overlap; the cursor advances only after successful persistence
	//
	LastSyncCursor map[string]time.Time
	// repoOrder tracks FIFO eviction order for RepoPRListETag.
	repoOrder []string
	// commitOrder tracks FIFO eviction order for CommitChecksETag.
	commitOrder []string
	// lastReviewPollOrder tracks FIFO eviction order for LastReviewPollAt.
	lastReviewPollOrder []string
	// reviewFailedOrder tracks FIFO eviction order for ReviewRefreshFailed.
	reviewFailedOrder []string
	// max is the maximum number of entries each cache map retains.
	max int
}

func newCache(maxEntries int) ObserverCache {
	if maxEntries <= 0 {
		maxEntries = DefaultCacheMax
	}
	return ObserverCache{
		RepoPRListETag:      map[string]string{},
		CommitChecksETag:    map[string]string{},
		LastReviewPollAt:    map[string]time.Time{},
		ReviewRefreshFailed: map[string]bool{},
		LastPRFetchAt:       map[string]time.Time{},
		LastSyncCursor:      map[string]time.Time{},
		max:                 maxEntries,
	}
}

// Observer coordinates provider polling, semantic diffing, persistence, and
// lifecycle notifications for SCM observations.
type Observer struct {
	// provider is the SCM adapter used for all provider/network operations.
	provider Provider
	// store supplies sessions/projects/local PR state and receives transactional writes.
	store Store
	// lifecycle is notified after successful persistence of meaningful changes.
	lifecycle Lifecycle
	// tick is the active PR/CI polling cadence.
	tick       time.Duration
	startDelay time.Duration
	// reviewInterval is the minimum duration between review-thread fetches per PR.
	reviewInterval time.Duration
	// unresolvedThreadRecheck is the longest an open PR with a stored unresolved
	// review thread waits between thread re-reads; zero or less disables it.
	unresolvedThreadRecheck time.Duration
	// clock supplies observation timestamps.
	clock func() time.Time
	// logger receives non-fatal operational failures.
	logger *slog.Logger
	// credentialsChecked records whether an optional provider credential gate ran.
	credentialsChecked bool
	forgeLookups       *forgecli.LookupCache
	// disabled is set while the credential gate reports unavailable credentials.
	disabled bool
	// scopedIdentityResolver resolves the authenticated identity per provider key.
	scopedIdentityResolver ports.ScopedIdentityResolver
	// rateLimitUntil records, per provider key, the time until which that
	// provider's calls should be skipped. Set when a provider returns a
	// rate-limit error so the observer applies a cooldown instead of polling
	// every 30s
	// rateLimitMu guards rateLimitUntil across Poll and fast session refreshes.
	rateLimitMu    sync.Mutex
	rateLimitUntil map[string]time.Time
	// Cache holds bounded in-memory provider ETags and review poll timestamps.
	Cache ObserverCache
	// renames holds the repository renames already recorded, keyed
	// host/old name. One entry per renamed scan repository.
	renames map[string]repoRename
	// branchStates refreshes local branch facts on each tick.
	branchStates BranchStateReconciler
	// forceMu guards forcedReviews, pendingLifecycle, runCtx, stopped, refreshInFlight, refreshPending, and refreshWake.
	forceMu sync.Mutex
	// viewers is the login each provider key's credentials act as, from the
	// poll's identity pass; guarded by viewersMu.
	viewersMu sync.Mutex
	viewers   map[string]string
	// savedViewers is what the store already holds; only the poll touches it.
	savedViewers map[string]string
	// forcedReviews holds PR URLs whose metadata and review threads the next
	// poll fetches regardless of guards and review cadence. Each request is
	// consumed by exactly one poll, whatever its outcome.
	forcedReviews            map[string]bool
	pendingLifecycle         map[string]bool
	runCtx                   context.Context
	stopped                  bool
	refreshInFlight          map[domain.SessionID]bool
	refreshPending           map[domain.SessionID]bool
	refreshWake              map[domain.SessionID]chan struct{}
	refreshWG                sync.WaitGroup
	sessionRefreshTimeout    time.Duration
	sessionRefreshRetryDelay time.Duration
	onRetryWait              func()
	sessionLocksMu           sync.Mutex
	sessionLocks             map[domain.SessionID]*sessionLock
	// trigger wakes the poll loop for a forced refresh.
	trigger chan struct{}
	// lifecycleTimeout bounds a poll's open-PR lifecycle notifications.
	lifecycleTimeout time.Duration
	// telemetry receives the aggregated poll stats and rate-limit events (see
	// telemetry.go). Nil reports nothing.
	telemetry ports.EventSink
	stats     scmStats
	afterPoll func()
}

// New constructs an Observer with default cadence/cache settings for zero
// values in cfg.
func New(provider Provider, store Store, lifecycle Lifecycle, cfg Config) *Observer {
	o := &Observer{
		provider:                 provider,
		store:                    store,
		lifecycle:                lifecycle,
		tick:                     cfg.Tick,
		startDelay:               cfg.StartDelay,
		reviewInterval:           cfg.ReviewInterval,
		clock:                    cfg.Clock,
		logger:                   cfg.Logger,
		scopedIdentityResolver:   cfg.ScopedIdentityResolver,
		Cache:                    newCache(cfg.CacheMax),
		rateLimitUntil:           map[string]time.Time{},
		branchStates:             cfg.BranchStates,
		telemetry:                cfg.Telemetry,
		afterPoll:                cfg.AfterPoll,
		lifecycleTimeout:         DefaultLifecycleTimeout,
		forcedReviews:            map[string]bool{},
		pendingLifecycle:         map[string]bool{},
		refreshInFlight:          map[domain.SessionID]bool{},
		refreshPending:           map[domain.SessionID]bool{},
		refreshWake:              map[domain.SessionID]chan struct{}{},
		sessionRefreshTimeout:    defaultSessionRefreshTimeout,
		sessionRefreshRetryDelay: defaultSessionRefreshRetryDelay,
		sessionLocks:             map[domain.SessionID]*sessionLock{},
		trigger:                  make(chan struct{}, 1),
	}
	if o.tick <= 0 {
		o.tick = DefaultTickInterval
	}
	if o.reviewInterval <= 0 {
		o.reviewInterval = DefaultReviewInterval
	}
	o.unresolvedThreadRecheck = DefaultUnresolvedThreadRecheckInterval
	if o.clock == nil {
		o.clock = time.Now
	}
	o.forgeLookups = forgecli.NewLookupCache(o.clock)
	if o.logger == nil {
		o.logger = slog.Default()
	}
	return o
}

// Start launches the observer loop. The first Poll runs immediately inside the
// goroutine so daemon startup is not blocked; subsequent polls run on the tick.
//
// The first invocation of poll inside the supervisor also runs checkCredentials
// up front. That way the "scm observer disabled: provider credentials
// unavailable" warning is emitted on a fresh daemon even if discoverSubjects
// has no subjects yet (which would otherwise short-circuit Poll before
// checkCredentials). The wrapper runs once per process; a failed credential
// verdict is retried by Poll when subjects become available, while a successful
// verdict is cached.
func (o *Observer) Start(ctx context.Context) <-chan struct{} {
	o.forceMu.Lock()
	o.runCtx = ctx
	o.stopped = false
	o.forceMu.Unlock()
	var credentialGate sync.Once
	poll := func(ctx context.Context) error {
		credentialGate.Do(func() {
			if _, err := o.checkCredentials(o.forgeLookups.WithContext(ctx)); err != nil && !errors.Is(err, context.Canceled) {
				o.logger.Error("scm observer: initial credential check failed", "err", err)
			}
		})
		err := o.Poll(ctx)
		if o.afterPoll != nil {
			o.afterPoll()
		}
		return err
	}
	pollDone := observe.StartStaggeredTriggeredPollLoop(ctx, o.tick, o.startDelay, o.trigger, poll, o.logger, "scm observer")
	done := make(chan struct{})
	go func() {
		defer close(done)
		<-pollDone
		o.forceMu.Lock()
		o.stopped = true
		o.forceMu.Unlock()
		o.refreshWG.Wait()
	}()
	return done
}

type subject struct {
	session domain.SessionRecord
	repo    ports.SCMRepo
	branch  string
	known   domain.PullRequest
	hasPR   bool
}

// Head names are scoped to repo's provider and host. Each base has a separate
// set because overlapping workspace checkouts can have different push targets.
type sessionRepo struct {
	session   domain.SessionRecord
	repo      ports.SCMRepo
	headNames map[string]struct{}
	branch    string
	workspace bool
}

type repoGuardState struct {
	result  ports.SCMGuardResult
	hadETag bool
	err     error
}

type pendingCacheString struct {
	key   string
	value string
}

type refreshSelection struct {
	// refs and refKeys are parallel: refKeys[i] is the subject key
	// refs[i] was issued for.
	refs          []ports.SCMPRRef
	refKeys       []string
	subjectsByPR  map[string]*subject
	commitETags   map[string]pendingCacheString
	candidateKeys map[string]bool
}

type persistenceOptions struct {
	reviewFetched               bool
	preserveLocalMetadataHash   bool
	preserveLocalCIHash         bool
	preserveLocalReviewHash     bool
	preserveLocalReviewDecision bool
}

// RequestReviewRefresh asks the poll loop to fetch prURL's metadata and review
// threads now, for a caller that just changed the PR on the provider (an AO
// review submission). It does not wait: the refresh is one attempt through the
// normal poll, its failures are logged there, and the regular cadence remains
// the fallback.
func (o *Observer) RequestReviewRefresh(prURL string) {
	prURL = strings.TrimSpace(prURL)
	if prURL == "" {
		return
	}
	o.forceMu.Lock()
	o.forcedReviews[prURL] = true
	o.forceMu.Unlock()
	select {
	case o.trigger <- struct{}{}:
	default:
	}
}

// ReviewThreads re-reads obs's review threads from its provider. Lifecycle
// calls it right before relaying review feedback, so a thread resolved after
// the poll's snapshot is not relayed as unresolved.
func (o *Observer) ReviewThreads(ctx context.Context, obs ports.SCMObservation) (ports.SCMReviewObservation, error) {
	repo := ports.SCMRepo{Provider: obs.Provider, Host: obs.Host, Repo: obs.Repo, Owner: ownerOf(obs.Repo), Name: nameOf(obs.Repo)}
	started := time.Now()
	review, err := o.provider.FetchReviewThreads(ctx, ports.SCMPRRef{Repo: repo, Number: obs.PR.Number, URL: obs.PR.URL})
	o.logProviderRequest("fetch_review_threads", repoFullName(repo), started, err)
	return review, err
}

// ReviewThreadsByID re-reads the review threads ids of obs's PR by id, for
// the ones a partial ReviewThreads read did not reach. A provider that cannot
// returns ports.ErrSCMUnsupported.
func (o *Observer) ReviewThreadsByID(ctx context.Context, obs ports.SCMObservation, ids []string) ([]ports.SCMReviewThreadObservation, error) {
	reader, ok := o.provider.(ports.SCMReviewThreadsByID)
	if !ok {
		return nil, ports.ErrSCMUnsupported
	}
	repo := ports.SCMRepo{Provider: obs.Provider, Host: obs.Host, Repo: obs.Repo, Owner: ownerOf(obs.Repo), Name: nameOf(obs.Repo)}
	started := time.Now()
	threads, err := reader.FetchReviewThreadsByID(ctx, ports.SCMPRRef{Repo: repo, Number: obs.PR.Number, URL: obs.PR.URL}, ids)
	o.logProviderRequest("fetch_review_threads_by_id", repoFullName(repo), started, err)
	return threads, err
}

// BranchHistory lists a branch's head and first parents in obs's repository,
// for telling a failure a PR inherits from its base branch from its own. A
// provider that cannot returns ports.ErrSCMUnsupported.
func (o *Observer) BranchHistory(ctx context.Context, obs ports.SCMObservation, branch string, depth int) ([]string, error) {
	reader, ok := o.provider.(ports.SCMBranchChecks)
	if !ok {
		return nil, ports.ErrSCMUnsupported
	}
	repo := ports.SCMRepo{Provider: obs.Provider, Host: obs.Host, Repo: obs.Repo, Owner: ownerOf(obs.Repo), Name: nameOf(obs.Repo)}
	started := time.Now()
	history, err := reader.FetchBranchHistory(ctx, repo, branch, depth)
	o.logProviderRequest("fetch_branch_history", repoFullName(repo), started, err)
	return history, err
}

// CommitChecks reads the checks on one commit of obs's repository: the base
// commit a PR was last pushed against.
func (o *Observer) CommitChecks(ctx context.Context, obs ports.SCMObservation, sha string) (ports.SCMBranchCheckSet, error) {
	reader, ok := o.provider.(ports.SCMBranchChecks)
	if !ok {
		return ports.SCMBranchCheckSet{}, ports.ErrSCMUnsupported
	}
	repo := ports.SCMRepo{Provider: obs.Provider, Host: obs.Host, Repo: obs.Repo, Owner: ownerOf(obs.Repo), Name: nameOf(obs.Repo)}
	started := time.Now()
	set, err := reader.FetchCommitChecks(ctx, repo, sha)
	o.logProviderRequest("fetch_commit_checks", repoFullName(repo), started, err)
	return set, err
}

// CheckRunFailures reads the tests a failed check run names.
func (o *Observer) CheckRunFailures(ctx context.Context, obs ports.SCMObservation, runID string) ([]string, error) {
	reader, ok := o.provider.(ports.SCMBranchChecks)
	if !ok {
		return nil, ports.ErrSCMUnsupported
	}
	repo := ports.SCMRepo{Provider: obs.Provider, Host: obs.Host, Repo: obs.Repo, Owner: ownerOf(obs.Repo), Name: nameOf(obs.Repo)}
	started := time.Now()
	tests, err := reader.FetchCheckRunFailures(ctx, repo, runID)
	o.logProviderRequest("fetch_check_run_failures", repoFullName(repo), started, err)
	return tests, err
}

// RequestSessionRefresh immediately re-fetches sessionID's non-merged PRs in
// the background without waiting on the global poll loop or its guards, for a
// local signal that a command probably changed them (for example `gh pr merge`).
func (o *Observer) RequestSessionRefresh(sessionID domain.SessionID) {
	if sessionID == "" {
		return
	}
	o.forceMu.Lock()
	if o.stopped {
		o.forceMu.Unlock()
		return
	}
	if o.refreshInFlight == nil {
		o.refreshInFlight = map[domain.SessionID]bool{}
	}
	if o.refreshPending == nil {
		o.refreshPending = map[domain.SessionID]bool{}
	}
	if o.refreshWake == nil {
		o.refreshWake = map[domain.SessionID]chan struct{}{}
	}
	if o.refreshInFlight[sessionID] {
		o.refreshPending[sessionID] = true
		if wake := o.refreshWake[sessionID]; wake != nil {
			select {
			case wake <- struct{}{}:
			default:
			}
		}
		o.forceMu.Unlock()
		return
	}
	wake := make(chan struct{}, 1)
	o.refreshInFlight[sessionID] = true
	o.refreshWake[sessionID] = wake
	o.refreshWG.Add(1)
	o.forceMu.Unlock()
	go o.refreshSessionLoop(sessionID, wake)
}

func (o *Observer) refreshParentContext() context.Context {
	o.forceMu.Lock()
	ctx := o.runCtx
	o.forceMu.Unlock()
	if ctx == nil {
		return context.Background()
	}
	return ctx
}

func (o *Observer) refreshSessionLoop(sessionID domain.SessionID, wake chan struct{}) {
	defer o.refreshWG.Done()
	exitedCleanly := false
	defer func() {
		if !exitedCleanly {
			o.forceMu.Lock()
			delete(o.refreshInFlight, sessionID)
			delete(o.refreshPending, sessionID)
			delete(o.refreshWake, sessionID)
			o.forceMu.Unlock()
		}
	}()
	defer sentryobs.RecoverBackground()
	for {
		parent := o.refreshParentContext()
		if parent.Err() == nil {
			o.refreshSessionWithRetry(parent, sessionID, wake)
		}
		o.forceMu.Lock()
		if o.stopped || !o.refreshPending[sessionID] {
			delete(o.refreshInFlight, sessionID)
			delete(o.refreshPending, sessionID)
			delete(o.refreshWake, sessionID)
			exitedCleanly = true
			o.forceMu.Unlock()
			return
		}
		delete(o.refreshPending, sessionID)
		select {
		case <-wake:
		default:
		}
		o.forceMu.Unlock()
	}
}

func (o *Observer) refreshSessionWithRetry(parent context.Context, sessionID domain.SessionID, wake <-chan struct{}) {
	timeout := o.sessionRefreshTimeout
	if timeout <= 0 {
		timeout = defaultSessionRefreshTimeout
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	stateChanged, failed, retry := o.refreshSessionOnce(parent, ctx, sessionID)
	if !retry || (stateChanged && !failed) || o.sessionRefreshRetryDelay <= 0 {
		return
	}
	o.forceMu.Lock()
	pending := o.refreshPending[sessionID] || o.stopped
	o.forceMu.Unlock()
	if pending {
		return
	}
	timer := time.NewTimer(o.sessionRefreshRetryDelay)
	defer timer.Stop()
	if o.onRetryWait != nil {
		o.onRetryWait()
	}
	select {
	case <-ctx.Done():
		return
	case <-wake:
		return
	case <-timer.C:
	}
	o.refreshSessionOnce(parent, ctx, sessionID)
}

func (o *Observer) refreshSessionOnce(parentCtx, ctx context.Context, sessionID domain.SessionID) (stateChanged, failed, retry bool) {
	sess, ok, err := o.loadSession(ctx, sessionID)
	if err != nil {
		if !errors.Is(err, context.Canceled) {
			o.logger.Debug("scm observer: load session for fast refresh failed", "session", sessionID, "err", err)
		}
		return false, false, false
	}
	if !ok || sess.IsTerminated {
		return false, false, false
	}
	prs, err := o.store.ListPRsBySession(ctx, sessionID)
	if err != nil {
		if !errors.Is(err, context.Canceled) {
			o.logger.Debug("scm observer: list session PRs for fast refresh failed", "session", sessionID, "err", err)
		}
		return false, false, false
	}
	tracked := make([]domain.PullRequest, 0, len(prs))
	for _, pr := range prs {
		if pr.Number > 0 && (!pr.Merged || o.hasPendingLifecycle(pr) || o.hasActivePRSubscriptions(ctx, pr.URL, pr.HTMLURL)) {
			tracked = append(tracked, pr)
		}
	}
	if len(tracked) == 0 {
		return false, false, false
	}
	refs := make([]ports.SCMPRRef, 0, len(tracked))
	subjects := make([]*subject, 0, len(tracked))
	branch := strings.TrimSpace(sess.Metadata.Branch)
	for _, pr := range tracked {
		repo, ok := o.repoForSessionPR(ctx, sess, pr)
		if !ok {
			continue
		}
		subj := &subject{
			session: sess,
			repo:    repo,
			branch:  branch,
			known:   pr,
			hasPR:   true,
		}
		refs = append(refs, o.trackedPRRef(ctx, subj))
		subjects = append(subjects, subj)
	}
	if len(refs) == 0 {
		return false, false, false
	}
	now := o.clock().UTC()
	lifecycleCtx, cancelLifecycle := context.WithTimeout(ctx, o.lifecycleTimeout)
	defer cancelLifecycle()
	type fetchedObservation struct {
		subj *subject
		obs  ports.SCMObservation
	}
	var fetched []fetchedObservation
	for start := 0; start < len(refs); start += BatchSize {
		if ctx.Err() != nil {
			return false, false, false
		}
		end := min(start+BatchSize, len(refs))
		activeRefs := make([]ports.SCMPRRef, 0, end-start)
		activeSubjects := make([]*subject, 0, end-start)
		for i := start; i < end; i++ {
			if o.inRateLimitCooldown(now, refs[i].Repo.Provider) {
				continue
			}
			activeRefs = append(activeRefs, refs[i])
			activeSubjects = append(activeSubjects, subjects[i])
		}
		if len(activeRefs) == 0 {
			continue
		}
		started := time.Now()
		batch, err := o.provider.FetchPullRequests(ctx, activeRefs)
		o.logProviderRequest("refresh_session_pull_requests", repoNames(activeRefs), started, batchFetchError(err, batch))
		if err != nil {
			if cooldown, rl := rateLimitCooldown(now, err); rl {
				for _, ref := range activeRefs {
					o.setRateLimitCooldown(now, ref.Repo.Provider, cooldown)
				}
				o.logger.Warn("scm observer: fast session PR refresh rate-limited; entering cooldown", "session", sessionID, "cooldown", cooldown, "err", err)
				continue
			}
			if !errors.Is(err, context.Canceled) {
				o.logger.Debug("scm observer: fast session PR refresh failed", "session", sessionID, "err", err)
			}
			if !errors.Is(err, ports.ErrSCMNotFound) && !errors.Is(err, context.Canceled) {
				failed = true
				retry = true
			}
			continue
		}
		for i, subj := range activeSubjects {
			if ctx.Err() != nil {
				return false, false, false
			}
			if i >= len(batch) || !batch[i].Fetched {
				if i < len(batch) && batch[i].Error != nil {
					fetchErr := batch[i].Error
					providerKey := firstNonEmpty(batch[i].Provider, activeRefs[i].Repo.Provider)
					if cooldown, rl := rateLimitCooldown(now, fetchErr); rl {
						o.setRateLimitCooldown(now, providerKey, cooldown)
						o.logger.Warn("scm observer: fast session PR refresh rate-limited (per-observation); entering cooldown", "provider", providerKey, "cooldown", cooldown, "err", fetchErr)
					} else if !errors.Is(fetchErr, ports.ErrSCMNotFound) {
						failed = true
						retry = true
					}
				}
				continue
			}
			obs := batch[i]
			obs.ObservedAt = now
			obs.Trigger = ports.SCMTriggerSessionRefresh
			if !obs.PR.Merged && !obs.PR.Closed {
				o.enrichFailureLogs(ctx, &obs, subj.known)
			}
			fetched = append(fetched, fetchedObservation{subj: subj, obs: obs})
		}
	}
	// Persist non-terminal updates (such as a reopened sibling PR) before
	// terminal merges so sessionComplete sees the full batch state.
	for _, terminalPass := range []bool{false, true} {
		for _, item := range fetched {
			isTerminal := item.obs.PR.Merged || item.obs.PR.Closed
			if isTerminal != terminalPass {
				continue
			}
			if ctx.Err() != nil {
				return stateChanged, failed, false
			}
			outcome := o.applyObservation(parentCtx, ctx, lifecycleCtx, item.subj, item.obs, ports.ReviewWritePreserve, persistenceOptions{
				preserveLocalCIHash: item.obs.CI.Partial,
			}, now)
			switch outcome {
			case dispatchApplied:
				if item.obs.PR.Merged != item.subj.known.Merged || item.obs.PR.Closed != item.subj.known.Closed || item.obs.PR.Draft != item.subj.known.Draft {
					stateChanged = true
				}
			case dispatchFailed:
				failed = true
				retry = true
			case dispatchUnchanged:
				if !item.obs.PR.Merged {
					retry = true
				}
			}
		}
	}
	return stateChanged, failed, retry
}

func (o *Observer) loadSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	if getter, ok := o.store.(sessionGetter); ok {
		return getter.GetSession(ctx, id)
	}
	sessions, err := o.store.ListAllSessions(ctx)
	if err != nil {
		return domain.SessionRecord{}, false, err
	}
	for _, sess := range sessions {
		if sess.ID == id {
			return sess, true, nil
		}
	}
	return domain.SessionRecord{}, false, nil
}

func (o *Observer) repoForSessionPR(ctx context.Context, sess domain.SessionRecord, pr domain.PullRequest) (ports.SCMRepo, bool) {
	if pr.Provider != "" && pr.Host != "" && pr.Repo != "" {
		if idx := strings.LastIndex(pr.Repo, "/"); idx > 0 && idx < len(pr.Repo)-1 {
			return ports.SCMRepo{
				Provider: pr.Provider,
				Host:     pr.Host,
				Owner:    pr.Repo[:idx],
				Name:     pr.Repo[idx+1:],
				Repo:     pr.Repo,
			}, true
		}
	}
	if sess.ProjectID == "" {
		return ports.SCMRepo{}, false
	}
	proj, ok, err := o.store.GetProject(ctx, string(sess.ProjectID))
	if err != nil || !ok {
		return ports.SCMRepo{}, false
	}
	var repos []ports.SCMRepo
	if repo, ok := o.provider.ParseRepository(proj.RepoOriginURL); ok {
		repos = append(repos, repo)
	}
	if proj.Kind.WithDefault() == domain.ProjectKindWorkspace {
		if children, err := o.store.ListWorkspaceRepos(ctx, proj.ID); err == nil {
			for _, child := range children {
				if repo, ok := o.provider.ParseRepository(child.RepoOriginURL); ok {
					repos = append(repos, repo)
				}
			}
		}
	}
	return repoForTrackedPR(pr, repos)
}

func (o *Observer) lockSession(id domain.SessionID) func() {
	o.sessionLocksMu.Lock()
	if o.sessionLocks == nil {
		o.sessionLocks = map[domain.SessionID]*sessionLock{}
	}
	entry := o.sessionLocks[id]
	if entry == nil {
		entry = &sessionLock{}
		o.sessionLocks[id] = entry
	}
	entry.refs++
	o.sessionLocksMu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		o.sessionLocksMu.Lock()
		entry.refs--
		if entry.refs == 0 {
			delete(o.sessionLocks, id)
		}
		o.sessionLocksMu.Unlock()
	}
}

func (o *Observer) latestLocalPR(ctx context.Context, subj *subject) (domain.PullRequest, error) {
	prs, err := o.store.ListPRsBySession(ctx, subj.session.ID)
	if err != nil {
		return domain.PullRequest{}, err
	}
	for _, pr := range prs {
		if sameTrackedPR(pr, subj.known) {
			return pr, nil
		}
	}
	return subj.known, nil
}

func sameTrackedPR(a, b domain.PullRequest) bool {
	if a.ProviderID != "" && b.ProviderID != "" {
		return a.ProviderID == b.ProviderID &&
			(a.Provider == "" || b.Provider == "" || strings.EqualFold(a.Provider, b.Provider)) &&
			(a.Host == "" || b.Host == "" || strings.EqualFold(a.Host, b.Host))
	}
	if a.URL != "" && b.URL != "" && (a.URL == b.URL || a.HTMLURL == b.URL) {
		return true
	}
	if a.HTMLURL != "" && b.HTMLURL != "" && (a.HTMLURL == b.HTMLURL || a.URL == b.HTMLURL) {
		return true
	}
	return a.Number > 0 && a.Number == b.Number && strings.EqualFold(a.Repo, b.Repo)
}

func (o *Observer) markPendingLifecycle(prURL string) {
	prURL = strings.TrimSpace(prURL)
	if prURL == "" {
		return
	}
	o.forceMu.Lock()
	if o.pendingLifecycle == nil {
		o.pendingLifecycle = map[string]bool{}
	}
	o.pendingLifecycle[prURL] = true
	o.forceMu.Unlock()
}

func (o *Observer) clearPendingLifecycle(urls ...string) {
	o.forceMu.Lock()
	for _, u := range urls {
		if u = strings.TrimSpace(u); u != "" {
			delete(o.pendingLifecycle, u)
		}
	}
	o.forceMu.Unlock()
}

func (o *Observer) hasPendingLifecycle(pr domain.PullRequest) bool {
	o.forceMu.Lock()
	defer o.forceMu.Unlock()
	return o.pendingLifecycle[pr.URL] || (pr.HTMLURL != "" && o.pendingLifecycle[pr.HTMLURL])
}

// awaitsCIResend reports whether an open PR's CI failure must reach lifecycle again although nothing on the PR changed.
func (o *Observer) awaitsCIResend(ctx context.Context, pr domain.PullRequest) bool {
	checker, ok := o.lifecycle.(ciResendChecker)
	return ok && !pr.Merged && !pr.Closed && checker.AwaitsCIResend(ctx, pr.URL)
}

func (o *Observer) applyObservation(parentCtx, writeCtx, lifecycleCtx context.Context, subj *subject, obs ports.SCMObservation, reviewMode ports.ReviewWriteMode, opts persistenceOptions, now time.Time) dispatchOutcome {
	unlock := o.lockSession(subj.session.ID)
	defer unlock()

	// Nil out transient per-observation failure metadata before persistence.
	obs.Error = nil
	obs.Viewer = o.viewerLogin(obs.Provider, obs.Host)
	local, err := o.latestLocalPR(writeCtx, subj)
	if err != nil {
		o.logger.Warn("scm observer: reload local PR before apply failed", "session", subj.session.ID, "pr", subj.known.URL, "err", err)
		return dispatchFailed
	}
	// Never let a stale pre-merge or older non-merged observation roll back local state.
	if local.Merged && !obs.PR.Merged {
		return dispatchUnchanged
	}
	if !obs.PR.Merged && !local.UpdatedAtProvider.IsZero() && !obs.PR.UpdatedAtProvider.IsZero() &&
		obs.PR.UpdatedAtProvider.Before(local.UpdatedAtProvider) {
		return dispatchUnchanged
	}
	prepared := o.prepareForPersistence(obs, local, opts, now)
	if !prepared.Changed.Metadata && !prepared.Changed.CI && !prepared.Changed.Review {
		open := !prepared.PR.Merged && !prepared.PR.Closed
		// Details can arrive a poll after the change that moved the PR (a
		// failed details read), carrying a conversation comment to relay. A
		// failed relay stays pending, since later polls carry no details.
		relay := open && (o.hasPendingLifecycle(local) || o.awaitsCIResend(writeCtx, local))
		if !relay && o.hasActivePRSubscriptions(writeCtx, local.URL, prepared.PR.URL, prepared.PR.HTMLURL) {
			relay = true
		}
		if prepared.PR.Details != nil {
			pr, _, _, _, _ := domainFromObservation(subj.session.ID, subj.session, prepared, local, opts, now)
			if err := o.store.WriteSCMObservation(writeCtx, pr, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
				o.logger.Warn("scm observer: PR details write failed", "session", subj.session.ID, "pr", pr.URL, "err", err)
				return dispatchIncomplete
			}
			relay = relay || open
		}
		if relay && o.lifecycle != nil {
			if err := o.lifecycle.ApplySCMObservation(lifecycleCtx, subj.session.ID, prepared); err != nil {
				prURL := firstNonEmpty(local.URL, prepared.PR.URL)
				o.markPendingLifecycle(prURL)
				o.logger.Warn("scm observer: lifecycle after PR details failed", "session", subj.session.ID, "pr", prURL, "err", err)
				return dispatchIncomplete
			}
		}
		o.clearPendingLifecycle(local.URL, local.HTMLURL, prepared.PR.URL, prepared.PR.HTMLURL)
		return dispatchUnchanged
	}
	finalPR, finalChecks, finalReviews, finalThreads, finalComments := domainFromObservation(subj.session.ID, subj.session, prepared, local, opts, now)
	pr, checks, reviews, threads, comments := finalPR, finalChecks, finalReviews, finalThreads, finalComments
	if o.lifecycle != nil {
		pendingOpts := opts
		if prepared.Changed.Metadata {
			pendingOpts.preserveLocalMetadataHash = true
		}
		if prepared.Changed.CI {
			pendingOpts.preserveLocalCIHash = true
		}
		if prepared.Changed.Review {
			pendingOpts.preserveLocalReviewHash = true
		}
		pr, checks, reviews, threads, comments = domainFromObservation(subj.session.ID, subj.session, prepared, local, pendingOpts, now)
	}
	if err := o.store.WriteSCMObservation(writeCtx, pr, checks, reviews, threads, comments, reviewMode); err != nil {
		o.logger.Error("scm observer: DB write failed", "session", subj.session.ID, "pr", pr.URL, "err", err)
		sentryobs.CaptureBackground(writeCtx, err, "scm", "scm_persist", map[string]string{"reason": "db_write"})
		return dispatchFailed
	}
	if o.lifecycle != nil {
		reactionCtx := parentCtx
		ackCtx := writeCtx
		terminal := prepared.PR.Merged || prepared.PR.Closed
		if terminal {
			ackCtx = parentCtx
		} else {
			reactionCtx = lifecycleCtx
		}
		if err := o.lifecycle.ApplySCMObservation(reactionCtx, subj.session.ID, prepared); err != nil {
			if terminal {
				o.markPendingLifecycle(firstNonEmpty(finalPR.URL, local.URL, prepared.PR.URL))
			}
			o.logger.Error("scm observer: lifecycle notification failed", "session", subj.session.ID, "pr", firstNonEmpty(prepared.PR.URL, prepared.PR.HTMLURL, local.URL), "err", err)
			sentryobs.CaptureBackground(writeCtx, err, "scm", "scm_persist", map[string]string{"reason": "notify"})
			return dispatchFailed
		}
		if err := o.store.WriteSCMObservation(ackCtx, finalPR, finalChecks, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
			if terminal {
				o.markPendingLifecycle(firstNonEmpty(finalPR.URL, local.URL, prepared.PR.URL))
			}
			o.logger.Error("scm observer: DB lifecycle acknowledgement failed", "session", subj.session.ID, "pr", finalPR.URL, "err", err)
			sentryobs.CaptureBackground(ackCtx, err, "scm", "scm_persist", map[string]string{"reason": "db_write"})
			return dispatchFailed
		}
	}
	o.clearPendingLifecycle(finalPR.URL, local.URL, local.HTMLURL, prepared.PR.URL, prepared.PR.HTMLURL)
	return dispatchApplied
}

// rememberViewer records the login provider key ik's credentials act as.
func (o *Observer) rememberViewer(ctx context.Context, ik, login string) {
	if recorder, ok := o.store.(viewerLoginRecorder); ok && o.savedViewers[ik] != login {
		if err := recorder.RecordSCMViewerLogin(ctx, ik, login); err != nil {
			o.logger.Warn("scm observer: save viewer login failed", "scope", ik, "err", err)
		} else {
			if o.savedViewers == nil {
				o.savedViewers = map[string]string{}
			}
			o.savedViewers[ik] = login
		}
	}
	o.viewersMu.Lock()
	defer o.viewersMu.Unlock()
	if o.viewers == nil {
		o.viewers = map[string]string{}
	}
	o.viewers[ik] = login
}

// viewerLogin is the login the SCM credentials act as for provider and host,
// as the last identity pass resolved it, so the lifecycle can tell the
// agent's own comments apart; empty if unknown.
func (o *Observer) viewerLogin(provider, host string) string {
	o.viewersMu.Lock()
	defer o.viewersMu.Unlock()
	return o.viewers[identityKey(provider, host)]
}

// takeForcedReviews returns and clears the pending forced refreshes.
func (o *Observer) takeForcedReviews() map[string]bool {
	o.forceMu.Lock()
	defer o.forceMu.Unlock()
	forced := o.forcedReviews
	o.forcedReviews = map[string]bool{}
	return forced
}

// forcedFor reports whether a forced refresh names this tracked PR.
func forcedFor(forced map[string]bool, pr domain.PullRequest) bool {
	return forced[pr.URL] || (pr.HTMLURL != "" && forced[pr.HTMLURL])
}

func (o *Observer) hasActivePRSubscriptions(ctx context.Context, urls ...string) bool {
	checker, ok := o.store.(prSubscriptionChecker)
	if !ok {
		return false
	}
	seen := make(map[string]bool, len(urls))
	for _, u := range urls {
		u = strings.TrimSpace(u)
		if u == "" || seen[u] {
			continue
		}
		seen[u] = true
		has, err := checker.HasActivePRSubscriptionsForPR(ctx, u)
		if err != nil {
			o.logger.Debug("scm observer: check active PR subscriptions failed", "pr", u, "err", err)
			continue
		}
		if has {
			return true
		}
	}
	return false
}

// hasActivePRSubscriptionNeedingGracePoll keeps a PR polled until one read lands after a watch's grace ended, however late.
func (o *Observer) hasActivePRSubscriptionNeedingGracePoll(ctx context.Context, pr domain.PullRequest, lastFetch time.Time) bool {
	if pr.CI != domain.CIUnknown && (pr.Draft || pr.CI != domain.CIPassing) {
		return false
	}
	subStore, ok := o.store.(subscribedPRSubjectStore)
	if !ok {
		return false
	}
	seen := map[string]bool{}
	for _, u := range []string{pr.URL, pr.HTMLURL} {
		u = strings.TrimSpace(u)
		if u == "" || seen[u] {
			continue
		}
		seen[u] = true
		subs, err := subStore.ListActivePRSubscriptionsByPR(ctx, u)
		if err != nil {
			o.logger.Debug("scm observer: list active PR subscriptions failed", "pr", u, "err", err)
			continue
		}
		for _, sub := range subs {
			b := sub.Baseline
			if sub.Status != domain.PRSubscriptionActive || (sub.HeadSHA != "" && !b.SawExpectedHead) {
				continue
			}
			if pr.CI == domain.CIUnknown && sub.WantsEvent(domain.PREventCIFinished) &&
				b.NoChecksHead == pr.HeadSHA && !b.NoChecksAt.IsZero() && lastFetch.Before(b.NoChecksAt.Add(domain.PRSubscriptionNoChecksGrace)) {
				return true
			}
			if !pr.Draft && pr.CI == domain.CIPassing && sub.WaitsForReadyCI() && b.Draft && !b.SawNonPassingCI &&
				b.HeadSHA == pr.HeadSHA && !b.ReadyObservedAt.IsZero() && lastFetch.Before(b.ReadyObservedAt.Add(domain.PRSubscriptionReadyGrace)) {
				return true
			}
		}
	}
	return false
}

// Poll runs one synchronous SCM observation cycle.
func (o *Observer) Poll(ctx context.Context) (pollErr error) {
	pollStarted := time.Now()
	o.logger.Debug("scm observer: poll started", "started_at", pollStarted.UTC())
	defer func() {
		completedAt := time.Now()
		duration := completedAt.Sub(pollStarted)
		o.recordPoll(pollStarted, completedAt)
		attrs := []any{
			"stage", "poll",
			"started_at", pollStarted.UTC(),
			"completed_at", completedAt.UTC(),
			"duration_ms", duration.Milliseconds(),
		}
		if pollErr != nil {
			attrs = append(attrs, "err", pollErr)
		}
		if duration >= o.tick {
			o.logger.Warn("scm observer: slow poll completed", attrs...)
			return
		}
		o.logger.Debug("scm observer: poll completed", attrs...)
	}()
	now := o.clock().UTC()
	if err := ctx.Err(); err != nil {
		return err
	}
	// Branch facts are local git reads, so they run before, and never depend
	// on, the provider credential gate below.
	if o.branchStates != nil {
		if err := o.branchStates.ReconcileBranchStates(ctx); err != nil && !errors.Is(err, context.Canceled) {
			o.logger.Warn("scm observer: branch state reconcile failed", "err", err)
		}
	}
	subjects, sessionRepos, err := o.discoverSubjects(ctx)
	if err != nil {
		return err
	}
	sessionRepos = o.skipRenamedRepos(sessionRepos, now)
	if len(sessionRepos) == 0 && len(subjects) == 0 {
		return nil
	}
	ctx = o.forgeLookups.WithContext(ctx)
	proceed, err := o.checkCredentials(ctx)
	if err != nil {
		return err
	}
	if !proceed || o.disabled {
		return nil
	}

	repoGuards := o.guardRepos(ctx, sessionRepos)
	repoRefreshOK := pendingRepoRefreshes(repoGuards)
	markRepoRefreshFailed := func(repo ports.SCMRepo) {
		key := prKey(repo, 0)
		if _, ok := repoRefreshOK[key]; ok {
			repoRefreshOK[key] = false
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	listedPRs, listedRepos := o.discoverNewPRs(ctx, sessionRepos, subjects, repoGuards, now, markRepoRefreshFailed)
	if err := ctx.Err(); err != nil {
		return err
	}
	forced := o.takeForcedReviews()
	selection := o.selectRefreshCandidates(ctx, subjects, repoGuards, listedPRs, forced, markRepoRefreshFailed, now)
	observations := map[string]ports.SCMObservation{}
	prRefreshOK := map[string]bool{}
	for key := range selection.candidateKeys {
		prRefreshOK[key] = false
	}
	for start := 0; start < len(selection.refs); start += BatchSize {
		if err := ctx.Err(); err != nil {
			return err
		}
		end := min(start+BatchSize, len(selection.refs))
		// Filter out cooled-down providers so a rate-limited GitLab does not
		// suppress healthy GitHub refs in the same chunk. activeKeys stays
		// positionally aligned with active: FetchPullRequests answers
		// result[i] for active[i], so activeKeys[i] is the subject key each
		// observation is attributed to — no content-based matching, which a
		// repo rename would make ambiguous.
		active := make([]ports.SCMPRRef, 0, end-start)
		activeKeys := make([]string, 0, end-start)
		for i := start; i < end; i++ {
			ref := selection.refs[i]
			if o.inRateLimitCooldown(now, ref.Repo.Provider) {
				// Item 3 — cooldown-skip marks refresh-incomplete: when a ref
				// is skipped under cooldown, its repository is marked as
				// refresh-incomplete so the repo ETag and LastSyncCursor do
				// not advance without an observation being fetched. Without
				// this, a subsequent 304 can make the skipped update
				// unrecoverable (cross-cutting durable-state preservation
				// rule, review finding #1).
				markRepoRefreshFailed(ref.Repo)
				continue
			}
			active = append(active, ref)
			activeKeys = append(activeKeys, selection.refKeys[i])
		}
		if len(active) == 0 {
			continue
		}
		started := time.Now()
		batch, err := o.provider.FetchPullRequests(ctx, active)
		o.logProviderRequest("fetch_pull_requests", repoNames(active), started, batchFetchError(err, batch))
		if err != nil {
			// If the failure is a rate-limit error, apply a per-provider
			// cooldown so subsequent polls back off instead of hammering
			// every 30s
			if cooldown, ok := rateLimitCooldown(now, err); ok {
				for _, ref := range active {
					o.setRateLimitCooldown(now, ref.Repo.Provider, cooldown)
				}
				o.logger.Warn("scm observer: provider rate-limited; entering cooldown", "cooldown", cooldown, "err", err)
				for _, ref := range active {
					markRepoRefreshFailed(ref.Repo)
				}
				continue
			}
			o.logger.Error("scm observer: GraphQL PR batch failed", "err", err)
			for _, ref := range active {
				markRepoRefreshFailed(ref.Repo)
			}
			continue
		}
		for i, ref := range active {
			// Reject Fetched=false observations (missing PR, or a transient
			// failure attached by the multi dispatcher as per-observation
			// Error metadata) so they do not overwrite durable facts, and
			// mark the ref's repo refresh-incomplete either way:
			//   - rate-limit error → per-provider cooldown;
			//   - other/no error → the repo ETag/cursor simply must not
			//     advance without an observation (review finding #1).
			if i >= len(batch) || !batch[i].Fetched {
				if i < len(batch) && batch[i].Error != nil {
					fetchErr := batch[i].Error
					providerKey := firstNonEmpty(batch[i].Provider, ref.Repo.Provider)
					if errors.Is(fetchErr, ports.ErrSCMNotFound) {
						// A permanent miss (deleted repo, revoked access, dead
						// redirect), re-observed every tick — Debug, not Warn,
						// so a broken tracked PR does not flood the log.
						o.logger.Debug("scm observer: tracked PR not found at provider; marking refresh-incomplete", "provider", providerKey, "pr", ref.URL, "err", fetchErr)
					} else if cooldown, ok := rateLimitCooldown(now, fetchErr); ok {
						o.setRateLimitCooldown(now, providerKey, cooldown)
						o.logger.Warn("scm observer: provider rate-limited (per-observation); entering cooldown", "provider", providerKey, "cooldown", cooldown, "err", fetchErr)
					} else {
						o.logger.Warn("scm observer: provider fetch failed (per-observation); marking refresh-incomplete", "provider", providerKey, "err", fetchErr)
					}
				}
				markRepoRefreshFailed(ref.Repo)
				continue
			}
			obs := batch[i]
			obs.ObservedAt = now
			observations[activeKeys[i]] = obs
		}
	}

	for key, subj := range selection.subjectsByPR {
		if err := ctx.Err(); err != nil {
			return err
		}
		obs, ok := observations[key]
		if !ok {
			continue
		}
		local := subj.known
		o.enrichFailureLogs(ctx, &obs, local)
		observations[key] = obs
	}

	reviewModes := map[string]ports.ReviewWriteMode{}
	localOnlyObservations := map[string]bool{}
	reviewStale := map[string]bool{}
	o.refreshReviews(ctx, subjects, observations, selection.subjectsByPR, forced, reviewModes, localOnlyObservations, reviewStale, now)
	if err := ctx.Err(); err != nil {
		return err
	}

	apply := func(lifecycleCtx context.Context, key string, subj *subject) dispatchOutcome {
		obs := observations[key]
		obs.Trigger = ports.SCMTriggerTick
		if forcedFor(forced, subj.known) {
			obs.Trigger = ports.SCMTriggerForcedReview
		}
		reviewMode := reviewModes[key]
		opts := persistenceOptions{
			reviewFetched:               reviewMode != ports.ReviewWritePreserve,
			preserveLocalMetadataHash:   localOnlyObservations[key],
			preserveLocalCIHash:         localOnlyObservations[key] || obs.CI.Partial,
			preserveLocalReviewHash:     reviewStale[key],
			preserveLocalReviewDecision: reviewStale[key],
		}
		return o.applyObservation(ctx, ctx, lifecycleCtx, subj, obs, reviewMode, opts, now)
	}
	keys := dispatchOrder(observations, selection.subjectsByPR)
	outcomes := o.dispatchObservations(ctx, keys, selection.subjectsByPR, apply)
	if err := ctx.Err(); err != nil {
		return err
	}
	for i, key := range keys {
		switch outcomes[i] {
		case dispatchUnchanged, dispatchApplied:
			prRefreshOK[key] = !observations[key].PR.DetailsPending
		case dispatchIncomplete:
			prRefreshOK[key] = false
		case dispatchFailed:
			markRepoRefreshFailed(selection.subjectsByPR[key].repo)
			if reviewModes[key] != ports.ReviewWritePreserve {
				// Review threads fetched this poll were not acknowledged: the
				// write or the lifecycle reaction failed, so the review hash
				// was kept at its old value. Nothing else would re-read them
				// once they are stored (a quiet PR's updated_at does not move,
				// and an all-resolved re-read leaves no unresolved thread), so
				// mark the PR for a review refresh, which redelivers it, until
				// a poll gets the observation through.
				o.markReviewRefreshFailed(key)
			}
		}
	}
	for key, ok := range prRefreshOK {
		if !ok {
			continue
		}
		if pending, found := selection.commitETags[key]; found {
			o.cacheSetString(o.Cache.CommitChecksETag, &o.Cache.commitOrder, pending.key, pending.value)
		}
		if reviewModes[key] != ports.ReviewWritePreserve {
			o.cacheSetTime(o.Cache.LastReviewPollAt, &o.Cache.lastReviewPollOrder, key, now)
		}
		// A review-only refresh rebuilt the PR from stored data; only a real
		// metadata fetch restarts the max-age clock, which queued PRs rely on.
		if !localOnlyObservations[key] {
			o.cacheSetTime(o.Cache.LastPRFetchAt, &o.Cache.lastPRFetchOrder, key, now)
		}
	}
	// Per-ref monotonicity (finding #1): build a map of repoKey → candidate
	// PR keys so the final cursor-advance loop can verify that every ref in
	// a repo succeeded before advancing the repo-level ETag/cursor. Without
	// this, a single failed ref followed by a successful observation for a
	// different PR in the same repo restores repoRefreshOK=true and advances
	// the cursor, making the failed update unrecoverable.
	repoCandidateKeys := map[string][]string{}
	for pk := range selection.candidateKeys {
		subj, ok := selection.subjectsByPR[pk]
		if !ok {
			continue
		}
		rk := prKey(subj.repo, 0)
		repoCandidateKeys[rk] = append(repoCandidateKeys[rk], pk)
	}
	for key, ok := range repoRefreshOK {
		if !ok {
			continue
		}
		// The repo ETag/cursor advances only when every candidate ref in
		// that repo has prRefreshOK == true. A single failed ref prevents
		// the cursor from advancing so the failed update is recoverable on
		// the next poll.
		allRefsOK := true
		for _, pk := range repoCandidateKeys[key] {
			if !prRefreshOK[pk] {
				allRefsOK = false
				break
			}
		}
		if !allRefsOK {
			continue
		}
		if etag := repoGuards[key].result.ETag; etag != "" {
			o.cacheSetString(o.Cache.RepoPRListETag, &o.Cache.repoOrder, key, etag)
		}
		// Advance the incremental-discovery cursor only after the repo's PR
		// list was fetched AND all its observations were successfully
		// persisted, so a transient failure does not skip MRs updated during
		// the failed poll
		if listedRepos[key] {
			o.Cache.LastSyncCursor[key] = now
		}
	}
	return nil
}

// dispatchOrder returns observation keys in a deterministic order so lifecycle
// notifications for a session are stable across polls.
func dispatchOrder(observations map[string]ports.SCMObservation, subjectsByPR map[string]*subject) []string {
	keys := make([]string, 0, len(observations))
	for key := range observations {
		keys = append(keys, key)
	}
	sessionOf := func(key string) string {
		if s := subjectsByPR[key]; s != nil {
			return string(s.session.ID)
		}
		return ""
	}
	sort.Slice(keys, func(i, j int) bool {
		if si, sj := sessionOf(keys[i]), sessionOf(keys[j]); si != sj {
			return si < sj
		}
		if ni, nj := observations[keys[i]].PR.Number, observations[keys[j]].PR.Number; ni != nj {
			return ni < nj
		}
		return keys[i] < keys[j]
	})
	return keys
}

// dispatchOutcome is how one observation left the persist → lifecycle →
// acknowledge pipeline. The zero value means it never entered: no subject owns
// the key, or the poll was cancelled first.
type dispatchOutcome int

const (
	// dispatchUnchanged: the observation matched the local hashes.
	dispatchUnchanged dispatchOutcome = iota + 1
	// dispatchFailed: a write or the lifecycle reaction failed, so the next
	// poll must fetch and deliver it again.
	dispatchFailed
	// dispatchApplied: persisted and, with a lifecycle, delivered and
	// acknowledged.
	dispatchApplied
	// dispatchIncomplete: unchanged, but owed PR details could not be stored,
	// so the PR's refresh stays incomplete and is retried.
	dispatchIncomplete
)

// dispatchObservations runs apply for each key and returns the outcomes
// aligned with keys. Each session's keys run in order on their own goroutine,
// so a session wedged in a reaction delays only its own later PRs. All open-PR
// reactions share one lifecycleCtx budget.
func (o *Observer) dispatchObservations(ctx context.Context, keys []string, subjectsByPR map[string]*subject, apply func(lifecycleCtx context.Context, key string, subj *subject) dispatchOutcome) []dispatchOutcome {
	lifecycleCtx, cancel := context.WithTimeout(ctx, o.lifecycleTimeout)
	defer cancel()
	bySession := map[domain.SessionID][]int{}
	for i, key := range keys {
		if subj, ok := subjectsByPR[key]; ok {
			bySession[subj.session.ID] = append(bySession[subj.session.ID], i)
		}
	}
	outcomes := make([]dispatchOutcome, len(keys))
	var wg sync.WaitGroup
	for _, indexes := range bySession {
		wg.Go(func() {
			for _, i := range indexes {
				if ctx.Err() != nil {
					return
				}
				outcomes[i] = apply(lifecycleCtx, keys[i], subjectsByPR[keys[i]])
			}
		})
	}
	wg.Wait()
	return outcomes
}

func (o *Observer) checkCredentials(ctx context.Context) (bool, error) {
	var probe observe.CredentialProbe
	if checker, ok := o.provider.(credentialChecker); ok {
		probe = checker.SCMCredentialsAvailable
	}
	return observe.CheckCredentialsOnce(ctx, probe, &o.credentialsChecked, &o.disabled, o.logger, "scm observer")
}

// discoverSubjects builds the per-PR refresh subjects (normally one per open
// tracked PR)
// and the per-session repo list used for branch-prefix discovery of new PRs. A
// session may own several PRs, so each open tracked PR becomes its own subject.
// Terminal PRs stay eligible only for an opted-in live session, allowing an
// unacknowledged teardown failure to be delivered again on a later poll.
func (o *Observer) discoverSubjects(ctx context.Context) (map[string]*subject, []sessionRepo, error) {
	sessions, err := o.store.ListLiveSessions(ctx)
	if err != nil {
		return nil, nil, err
	}
	projects := map[domain.ProjectID]domain.ProjectRecord{}
	scanRepos := map[domain.ProjectID][]ports.SCMRepo{}
	out := map[string]*subject{}
	liveByID := make(map[domain.SessionID]bool, len(sessions))
	var sessionRepos []sessionRepo
	for _, sess := range sessions {
		if sess.IsTerminated || sess.Kind == domain.KindSubagent {
			continue
		}
		liveByID[sess.ID] = true
		branch := strings.TrimSpace(sess.Metadata.Branch)
		if branch == "" || !sess.HoldsBranch() {
			continue
		}
		if sess.ProjectID == "" {
			// A standalone session has no project repo to discover new PRs in,
			// but PRs it already tracks (a preserved bot worker's, say) keep
			// refreshing from the repo each one records.
			repos, err := o.trackedPRRepos(ctx, sess)
			if err != nil {
				return nil, nil, err
			}
			if err := o.addTrackedSubjects(ctx, out, sess, branch, repos); err != nil {
				return nil, nil, err
			}
			continue
		}
		proj, ok := projects[sess.ProjectID]
		if !ok {
			p, found, err := o.store.GetProject(ctx, string(sess.ProjectID))
			if err != nil {
				return nil, nil, err
			}
			if !found || !p.ArchivedAt.IsZero() {
				continue
			}
			if p.RepoOriginURL == "" && p.Path != "" {
				if url := resolveGitOriginURL(p.Path); url != "" {
					p.RepoOriginURL = url
					if err := o.store.UpsertProject(ctx, p); err != nil {
						o.logger.Warn("scm observer: backfill origin URL persist failed", "project", p.ID, "err", err)
					}
				}
			}
			projects[sess.ProjectID] = p
			proj = p
			if origin, ok := o.provider.ParseRepository(p.RepoOriginURL); ok {
				scanRepos[sess.ProjectID] = o.resolveScanRepos(ctx, p, origin)
			}
		}
		repos := append([]ports.SCMRepo(nil), scanRepos[sess.ProjectID]...)
		sessionRepos = append(sessionRepos, checkoutSessionRepos(sess, branch, proj.Kind.WithDefault() == domain.ProjectKindWorkspace, repos)...)
		childRepos, err := o.workspaceSCMSessionRepos(ctx, proj, sess, branch)
		if err != nil {
			return nil, nil, err
		}
		for _, child := range childRepos {
			sessionRepos = append(sessionRepos, child)
			repos = append(repos, child.repo)
		}
		if len(repos) == 0 {
			o.logger.Debug("scm observer: project has no supported SCM origins", "project", proj.ID)
			continue
		}
		if err := o.addTrackedSubjects(ctx, out, sess, branch, repos); err != nil {
			return nil, nil, err
		}
	}
	o.addSubscribedPRSubjects(ctx, out, liveByID)
	return out, sessionRepos, nil
}

func (o *Observer) addSubscribedPRSubjects(ctx context.Context, out map[string]*subject, liveByID map[domain.SessionID]bool) {
	subStore, ok := o.store.(subscribedPRSubjectStore)
	if !ok {
		return
	}
	urls, err := subStore.ListActiveSubscribedPRURLs(ctx)
	if err != nil {
		o.logger.Debug("scm observer: list active subscribed PR URLs failed", "err", err)
		return
	}
	if len(urls) == 0 {
		return
	}
	covered := make(map[string]bool, len(out)*2)
	for _, subj := range out {
		if subj.known.URL != "" {
			covered[subj.known.URL] = true
		}
		if subj.known.HTMLURL != "" {
			covered[subj.known.HTMLURL] = true
		}
	}
	for _, prURL := range urls {
		if covered[prURL] {
			continue
		}
		subs, err := subStore.ListActivePRSubscriptionsByPR(ctx, prURL)
		if err != nil || len(subs) == 0 {
			continue
		}
		hasLiveSubscriber := false
		for _, sub := range subs {
			if liveByID[sub.SessionID] {
				hasLiveSubscriber = true
				break
			}
		}
		if !hasLiveSubscriber {
			continue
		}
		pr, found, err := subStore.GetPR(ctx, prURL)
		if err != nil || !found || pr.Number <= 0 {
			continue
		}
		prRepo, ok := repoForTrackedPR(pr, nil)
		if !ok {
			continue
		}
		key := keyForTrackedPR(pr, prRepo)
		if _, exists := out[key]; exists {
			continue
		}
		ownerRec := domain.SessionRecord{ID: pr.SessionID, IsTerminated: true}
		if pr.SessionID != "" {
			if loaded, ok, err := o.loadSession(ctx, pr.SessionID); err == nil && ok {
				ownerRec = loaded
			}
		}
		out[key] = &subject{session: ownerRec, repo: prRepo, branch: pr.SourceBranch, known: pr, hasPR: true}
		covered[prURL] = true
		if pr.HTMLURL != "" {
			covered[pr.HTMLURL] = true
		}
	}
}

// addTrackedSubjects adds a refresh subject for each open tracked PR of sess
// whose repo is one of repos.
func (o *Observer) addTrackedSubjects(ctx context.Context, out map[string]*subject, sess domain.SessionRecord, branch string, repos []ports.SCMRepo) error {
	if len(repos) == 0 {
		return nil
	}
	prs, err := o.store.ListPRsBySession(ctx, sess.ID)
	if err != nil {
		return err
	}
	for _, pr := range o.sessionTrackedPRs(sess, prs) {
		prRepo, ok := repoForTrackedPR(pr, repos)
		if !ok {
			o.logger.Warn("scm observer: tracked PR repo no longer belongs to session", "session", sess.ID, "pr", pr.URL, "repo", pr.Repo)
			continue
		}
		// Provider-native identity keeps this subject's key stable across
		// repository renames; legacy id-less rows retain the name-based key
		// until their first successful detail fetch stamps an identity.
		key := keyForTrackedPR(pr, prRepo)
		if existing, ok := out[key]; ok {
			o.logger.Warn("scm observer: duplicate tracked PR subject skipped", "pr", key, "kept_session", existing.session.ID, "skipped_session", sess.ID)
			continue
		}
		out[key] = &subject{session: sess, repo: prRepo, branch: branch, known: pr, hasPR: true}
	}
	return nil
}

// trackedPRRepos are the repos of the PRs a session tracks that record their
// own provider, host and repo.
func (o *Observer) trackedPRRepos(ctx context.Context, sess domain.SessionRecord) ([]ports.SCMRepo, error) {
	prs, err := o.store.ListPRsBySession(ctx, sess.ID)
	if err != nil {
		return nil, err
	}
	var repos []ports.SCMRepo
	for _, pr := range o.sessionTrackedPRs(sess, prs) {
		if pr.Provider == "" || pr.Host == "" || pr.Repo == "" {
			continue
		}
		if repo, ok := repoForTrackedPR(pr, nil); ok {
			repos = append(repos, repo)
		}
	}
	return repos, nil
}

// The stored origin remains usable when the checkout is temporarily unavailable.
func (o *Observer) resolveScanRepos(ctx context.Context, proj domain.ProjectRecord, origin ports.SCMRepo) []ports.SCMRepo {
	repos := []ports.SCMRepo{origin}
	if strings.TrimSpace(proj.Path) == "" {
		return repos
	}
	seen := map[string]bool{strings.ToLower(prKey(origin, 0)): true}
	for _, url := range gitRemoteURLsFunc(ctx, proj.Path) {
		repo, ok := o.provider.ParseRepository(url)
		if !ok {
			continue
		}
		key := strings.ToLower(prKey(repo, 0))
		if seen[key] {
			continue
		}
		seen[key] = true
		repos = append(repos, repo)
	}
	return repos
}

func checkoutSessionRepos(sess domain.SessionRecord, branch string, workspace bool, checkouts ...[]ports.SCMRepo) []sessionRepo {
	var result []sessionRepo
	byBase := make(map[string]int)
	for _, checkout := range checkouts {
		for _, base := range checkout {
			key := strings.ToLower(prKey(base, 0))
			position, exists := byBase[key]
			if !exists {
				position = len(result)
				byBase[key] = position
				result = append(result, sessionRepo{
					session: sess, repo: base, branch: branch, workspace: workspace,
					headNames: make(map[string]struct{}),
				})
			}
			for _, destination := range checkout {
				if !strings.EqualFold(base.Provider, destination.Provider) || !strings.EqualFold(base.Host, destination.Host) {
					continue
				}
				result[position].headNames[strings.ToLower(repoFullName(destination))] = struct{}{}
			}
		}
	}
	return result
}

func (o *Observer) workspaceSCMSessionRepos(ctx context.Context, proj domain.ProjectRecord, sess domain.SessionRecord, branch string) ([]sessionRepo, error) {
	if proj.Kind.WithDefault() != domain.ProjectKindWorkspace {
		return nil, nil
	}
	childRepos, err := o.store.ListWorkspaceRepos(ctx, proj.ID)
	if err != nil {
		return nil, err
	}
	var checkouts [][]ports.SCMRepo
	for _, child := range childRepos {
		if strings.TrimSpace(child.RepoOriginURL) == "" {
			continue
		}
		repo, ok := o.provider.ParseRepository(child.RepoOriginURL)
		if !ok {
			o.logger.Debug("scm observer: unsupported SCM origin", "project", proj.ID, "repo", child.Name, "origin", child.RepoOriginURL)
			continue
		}
		childPath := child.SourcePathUnder(proj.Path)
		checkouts = append(checkouts, o.resolveScanRepos(ctx, domain.ProjectRecord{Path: childPath}, repo))
	}
	return checkoutSessionRepos(sess, branch, true, checkouts...), nil
}

func repoForTrackedPR(pr domain.PullRequest, repos []ports.SCMRepo) (ports.SCMRepo, bool) {
	if pr.Provider != "" && pr.Host != "" && pr.Repo != "" {
		owner, name, ok := strings.Cut(pr.Repo, "/")
		if !ok || owner == "" || name == "" {
			return ports.SCMRepo{}, false
		}
		return ports.SCMRepo{Provider: pr.Provider, Host: pr.Host, Owner: owner, Name: name, Repo: pr.Repo}, true
	}
	if pr.Repo != "" {
		for _, repo := range repos {
			if matchesTrackedPRRepo(pr, repo) {
				return repo, true
			}
		}
		return ports.SCMRepo{}, false
	}
	if len(repos) == 0 {
		return ports.SCMRepo{}, false
	}
	if len(repos) == 1 {
		return repos[0], true
	}
	for _, repo := range repos {
		if strings.EqualFold(repo.Repo, repos[0].Repo) {
			return repo, true
		}
	}
	return repos[0], len(repos) > 0
}

func matchesTrackedPRRepo(pr domain.PullRequest, repo ports.SCMRepo) bool {
	if pr.Provider != "" && !strings.EqualFold(pr.Provider, repo.Provider) {
		return false
	}
	if pr.Host != "" && !strings.EqualFold(pr.Host, repo.Host) {
		return false
	}
	if pr.Repo != "" && !strings.EqualFold(pr.Repo, repoFullName(repo)) {
		return false
	}
	return true
}

func openTrackedPRs(prs []domain.PullRequest) []domain.PullRequest {
	out := make([]domain.PullRequest, 0, len(prs))
	for _, pr := range prs {
		if pr.Number > 0 && !pr.Merged && !pr.Closed {
			out = append(out, pr)
		}
	}
	return out
}

func (o *Observer) sessionTrackedPRs(sess domain.SessionRecord, prs []domain.PullRequest) []domain.PullRequest {
	if sess.TerminateOnPRMerge {
		return trackedPRsForSession(sess, prs)
	}
	out := make([]domain.PullRequest, 0, len(prs))
	for _, pr := range prs {
		if pr.Number > 0 && ((!pr.Merged && !pr.Closed) || o.hasPendingLifecycle(pr)) {
			out = append(out, pr)
		}
	}
	return out
}

// trackedPRsForSession keeps terminal PRs discoverable only while an opted-in
// session remains live. If merge-driven teardown fails, the observer has not
// acknowledged the terminal semantic hash, so a later poll can redeliver it.
func trackedPRsForSession(sess domain.SessionRecord, prs []domain.PullRequest) []domain.PullRequest {
	if !sess.TerminateOnPRMerge {
		return openTrackedPRs(prs)
	}
	out := make([]domain.PullRequest, 0, len(prs))
	for _, pr := range prs {
		if pr.Number > 0 {
			out = append(out, pr)
		}
	}
	return out
}

func (o *Observer) logProviderRequest(stage, repository string, startedAt time.Time, err error) {
	completedAt := time.Now()
	duration := completedAt.Sub(startedAt)
	o.recordProviderRequest(stage, duration, err != nil && !errors.Is(err, context.Canceled))
	attrs := []any{
		"stage", stage,
		"repository", repository,
		"started_at", startedAt.UTC(),
		"completed_at", completedAt.UTC(),
		"duration_ms", duration.Milliseconds(),
	}
	if err != nil {
		attrs = append(attrs, "err", err)
	}
	if duration >= o.tick {
		o.logger.Warn("scm observer: slow provider request completed", attrs...)
		return
	}
	o.logger.Debug("scm observer: provider request completed", attrs...)
}

func repoNames(refs []ports.SCMPRRef) string {
	seen := make(map[string]struct{}, len(refs))
	for _, ref := range refs {
		seen[repoFullName(ref.Repo)] = struct{}{}
	}
	names := make([]string, 0, len(seen))
	for name := range seen {
		names = append(names, name)
	}
	sort.Strings(names)
	return strings.Join(names, ",")
}

func (o *Observer) guardRepos(ctx context.Context, sessionRepos []sessionRepo) map[string]repoGuardState {
	repos := map[string]ports.SCMRepo{}
	for _, sr := range sessionRepos {
		repos[prKey(sr.repo, 0)] = sr.repo
	}
	out := map[string]repoGuardState{}
	for key, repo := range repos {
		prev, had := o.Cache.RepoPRListETag[key]
		started := time.Now()
		res, err := o.provider.RepoPRListGuard(ctx, repo, prev)
		o.logProviderRequest("repo_pr_list_guard", repoFullName(repo), started, err)
		if err != nil {
			o.logger.Error("scm observer: repo PR-list guard failed", "repo", repoFullName(repo), "err", err)
			out[key] = repoGuardState{hadETag: had, err: err}
			continue
		}
		out[key] = repoGuardState{result: res, hadETag: had}
	}
	return out
}

func pendingRepoRefreshes(guards map[string]repoGuardState) map[string]bool {
	out := map[string]bool{}
	for key, g := range guards {
		if g.err == nil && g.result.ETag != "" {
			out[key] = true
		}
	}
	return out
}

// discoverNewPRs lists each repo's open PRs once and attaches any not-yet-tracked
// PR to the session that owns its source branch. A session owns a PR when the
// PR's source branch equals the session branch or descends from it (the
// "branch/..." stacking convention). One session may therefore pick up several
// PRs (its root plus stacked children). Repos whose PR-list guard reports
// NotModified against a known ETag are skipped, since nothing new can have
// appeared since the last poll.
func (o *Observer) discoverNewPRs(ctx context.Context, sessionRepos []sessionRepo, subjects map[string]*subject, guards map[string]repoGuardState, now time.Time, markRepoFailed func(ports.SCMRepo)) (listedPRs, listedRepos map[string]bool) {
	identities := o.resolveIdentities(ctx, sessionRepos)
	byRepo := map[string][]sessionRepo{}
	repos := map[string]ports.SCMRepo{}
	for _, sr := range sessionRepos {
		key := prKey(sr.repo, 0)
		byRepo[key] = append(byRepo[key], sr)
		repos[key] = sr.repo
	}
	// listed tracks which repos had their PR list fetched this poll, and
	// listedPRs tracks which specific PRs were in the updated set. These drive
	// incremental refresh candidate selection so only updated MRs are
	// re-fetched
	listedPRs = map[string]bool{}
	listedRepos = map[string]bool{}
	pullsByRepo := map[string][]ports.SCMPRObservation{}
	for repoKey, repo := range repos {
		if _, ok := identities[identityKey(repo.Provider, repo.Host)]; !ok {
			// Do not acknowledge discoveries we could not attribute. Clear even
			// an older cursor/ETag so recovery retries a full listing after an
			// identity outage longer than the incremental overlap window.
			cacheDelete(o.Cache.RepoPRListETag, &o.Cache.repoOrder, repoKey)
			delete(o.Cache.LastSyncCursor, repoKey)
			if markRepoFailed != nil {
				markRepoFailed(repo)
			}
			continue
		}
		g := guards[repoKey]
		if g.err != nil {
			continue
		}
		if g.result.NotModified && g.hadETag {
			renameKey := strings.ToLower(repo.Host + "/" + repoFullName(repo))
			if r, ok := o.renames[renameKey]; ok {
				r.confirmedAt = now
				o.renames[renameKey] = r
			}
			continue
		}
		// Incremental discovery: request only MRs updated since the last
		// successful cursor minus an overlap window. Zero cursor (first poll)
		// requests a full listing. GitHub has no such filter, so its provider
		// stops paging at the cursor instead.
		repoKey := prKey(repo, 0)
		cursor := o.Cache.LastSyncCursor[repoKey]
		updatedAfter := time.Time{}
		if !cursor.IsZero() {
			updatedAfter = cursor.Add(-incrementalDiscoveryOverlap)
		}
		started := time.Now()
		pulls, err := o.provider.ListPRsByRepo(ctx, repo, updatedAfter)
		o.logProviderRequest("list_open_prs", repoFullName(repo), started, err)
		if err != nil {
			o.logger.Debug("scm observer: open PR list failed", "repo", repoFullName(repo), "err", err)
			if markRepoFailed != nil && !errors.Is(err, ports.ErrSCMNotFound) {
				markRepoFailed(repo)
			}
			continue
		}
		pullsByRepo[repoKey] = pulls
		o.recordRename(ctx, repo, pulls, now)
		// Record the listed PR numbers so selectRefreshCandidates can
		// restrict refresh to only updated MRs rather than every tracked MR.
		// Subjects are identity-keyed, so when a listed PR's provider id
		// matches a tracked subject, mark the subject key too — otherwise a
		// listing served under a renamed repo's old name would never promote
		// the subject to refresh candidate.
		listedRepos[repoKey] = true
		for _, pr := range pulls {
			listedPRs[prKey(repo, pr.Number)] = true
			if pr.ProviderID != "" {
				if idKey := identityPRKey(repo.Provider, repo.Host, pr.ProviderID); subjects[idKey] != nil {
					listedPRs[idKey] = true
				}
			}
		}
	}

	// Provider-wide identity pre-pass: a legacy tracked row may not have a
	// provider_id yet, while the same PR is listed through both its old and new
	// repository names after a transfer. Associate the stable id from any exact
	// legacy repo#number listing before processing discoveries under either
	// name. Otherwise map iteration order can let the canonical-name listing
	// persist an unknown baseline before the old-name detail fetch stamps the id.
	trackedProviderIdentities := map[string]bool{}
	for repoKey, pulls := range pullsByRepo {
		repo := repos[repoKey]
		for _, pr := range pulls {
			if pr.ProviderID == "" {
				continue
			}
			idKey := identityPRKey(repo.Provider, repo.Host, pr.ProviderID)
			if subjects[idKey] != nil || subjects[prKey(repo, pr.Number)] != nil {
				trackedProviderIdentities[idKey] = true
			}
		}
	}

	for repoKey, pulls := range pullsByRepo {
		repo := repos[repoKey]
		for _, pr := range pulls {
			if pr.Number <= 0 || pr.SourceBranch == "" {
				continue
			}
			id := identities[identityKey(repo.Provider, repo.Host)]
			if !id.Authored(pr.Author) {
				continue
			}
			if _, ok := subjects[prKey(repo, pr.Number)]; ok {
				continue
			}
			// Identity dedupe: a PR already tracked under its provider-native
			// identity must never be treated as new, even when this listing
			// was served under a different repo name (pre-transfer remote,
			// mirror). Without this, the baseline write below re-baselines
			// the tracked row and wipes its CI/mergeability facts and
			// semantic hashes — the "Checking merge readiness" flap
			// (issue #4089, mechanism 2).
			if pr.ProviderID != "" {
				idKey := identityPRKey(repo.Provider, repo.Host, pr.ProviderID)
				if trackedProviderIdentities[idKey] || subjects[idKey] != nil {
					continue
				}
			}
			// Head eligibility includes the registered origin and every configured
			// fetch and push URL, limited to the scanned base's provider and host.
			// Reject unconfigured or deleted heads before matching branch ownership.
			headRepo := pr.HeadRepo
			// Same-repo PR: the head is the listed repo, even if it was renamed.
			if pr.BaseRepo != "" && strings.EqualFold(pr.HeadRepo, pr.BaseRepo) {
				headRepo = repoFullName(repo)
			}
			eligible := candidatesForHeadRepo(byRepo[repoKey], headRepo)
			// Session IDs repeat across installations. GitHub reports whole seconds.
			if !pr.CreatedAtProvider.IsZero() {
				eligible = slices.DeleteFunc(eligible, func(sr sessionRepo) bool {
					return pr.CreatedAtProvider.Before(sr.session.CreatedAt.Truncate(time.Second))
				})
			}
			sr, ok := matchSession(eligible, pr.SourceBranch)
			if !ok {
				continue
			}
			known := domain.PullRequest{
				URL:               firstNonEmpty(pr.URL, pr.HTMLURL),
				HTMLURL:           firstNonEmpty(pr.HTMLURL, pr.URL),
				SessionID:         sr.session.ID,
				Number:            pr.Number,
				Title:             pr.Title,
				Draft:             pr.Draft,
				SourceBranch:      pr.SourceBranch,
				TargetBranch:      pr.TargetBranch,
				HeadSHA:           pr.HeadSHA,
				BaseSHA:           pr.BaseSHA,
				Author:            strings.TrimSpace(pr.Author),
				AuthorAvatarURL:   pr.AuthorAvatarURL,
				Provider:          repo.Provider,
				Host:              repo.Host,
				Repo:              repoFullName(repo),
				ProviderID:        pr.ProviderID,
				ProviderState:     pr.ProviderState,
				CreatedAtProvider: pr.CreatedAtProvider,
				UpdatedAtProvider: pr.UpdatedAtProvider,
				UpdatedAt:         now,
			}
			row, stored, err := o.store.FindPR(ctx, known)
			if err != nil {
				o.logger.Error("scm observer: read stored PR failed", "pr", known.URL, "err", err)
				if markRepoFailed != nil {
					markRepoFailed(repo)
				}
				continue
			}
			if stored {
				reopened := pr.Merged && row.Closed && row.SessionID == sr.session.ID
				if ((!pr.Merged && !pr.Closed) || reopened) && row.SessionID == sr.session.ID {
					key := keyForTrackedPR(row, repo)
					listedPRs[key] = true
					subjects[key] = &subject{
						session: sr.session,
						repo:    repo,
						branch:  sr.branch,
						known:   row,
						hasPR:   true,
					}
				}
				continue
			}
			// Persist the discovered PR as an open baseline row immediately, before
			// the refresh/lifecycle pass runs. A session can own several PRs, and a
			// terminal observation for one of them triggers a completion check that
			// reads every PR of the session from the store. Without this write, an
			// open sibling/child discovered in the same poll would not yet be
			// durable, and the session could terminate while that PR is still open.
			if err := o.store.WriteSCMObservation(ctx, known, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
				o.logger.Error("scm observer: persist discovered PR failed", "session", sr.session.ID, "pr", known.URL, "err", err)
				sentryobs.CaptureBackground(ctx, err, "scm", "scm_persist", map[string]string{"reason": "persist"})
				if markRepoFailed != nil {
					markRepoFailed(repo)
				}
				continue
			}
			subjects[keyForTrackedPR(known, repo)] = &subject{
				session: sr.session,
				repo:    repo,
				branch:  sr.branch,
				known:   known,
				hasPR:   true,
			}
		}
	}
	return listedPRs, listedRepos
}

// resolveIdentities resolves each provider/host once per poll. Unknown or bot
// accounts disable discovery only for that scope; other accounts keep working.
func (o *Observer) resolveIdentities(ctx context.Context, sessionRepos []sessionRepo) map[string]ports.SCMIdentity {
	if o.scopedIdentityResolver == nil {
		return nil
	}
	seen := map[string]bool{}
	identities := map[string]ports.SCMIdentity{}
	for _, sr := range sessionRepos {
		ik := identityKey(sr.repo.Provider, sr.repo.Host)
		if seen[ik] {
			continue
		}
		seen[ik] = true
		id, err := o.scopedIdentityResolver.AuthenticatedIdentityForProvider(ctx, sr.repo.Provider, sr.repo.Host)
		if err != nil {
			o.logger.Debug("scm observer: identity unavailable; automatic discovery disabled for scope", "provider", sr.repo.Provider, "host", sr.repo.Host, "err", err)
			continue
		}
		id.Login = strings.TrimSpace(id.Login)
		if id.Login != "" {
			o.rememberViewer(ctx, ik, id.Login)
		}
		if !id.Human || id.Login == "" {
			continue
		}
		identities[ik] = id
	}
	return identities
}

func candidatesForHeadRepo(candidates []sessionRepo, headRepo string) []sessionRepo {
	name := strings.ToLower(strings.TrimSpace(headRepo))
	if name == "" {
		return nil
	}
	var out []sessionRepo
	for _, sr := range candidates {
		if _, configured := sr.headNames[name]; configured {
			out = append(out, sr)
		}
	}
	return out
}

// matchSession prefers exact branches, then the longest owned prefix. Root
// leaves own slash siblings. Legacy workspace branches are bare refs, so they
// also own hyphen siblings, but only under the validated AO session branch.
// Equal specificity across different sessions is ambiguous: leave the PR for
// explicit claiming rather than assigning it according to store iteration order.
func matchSession(candidates []sessionRepo, sourceBranch string) (sessionRepo, bool) {
	var best sessionRepo
	bestLen := -1
	ambiguous := false
	consider := func(sr sessionRepo, length int) {
		if length > bestLen {
			best, bestLen, ambiguous = sr, length, false
		} else if length == bestLen && best.session.ID != sr.session.ID {
			ambiguous = true
		}
	}
	for _, sr := range candidates {
		if sr.branch == "" {
			continue
		}
		// A renamed task keeps owning its temporary branch, which the agent may
		// have built on. It ranks below any session's current branch, so a later
		// task given that name still wins its own PRs.
		for temporary, owned := range []string{sr.branch, sr.session.TemporaryBranch} {
			if owned == "" {
				continue
			}
			rank := func(length int) int { return 2*length + 1 - temporary }
			if owned == sourceBranch {
				consider(sr, rank(len(sourceBranch)+1))
			}
			for _, prefix := range sessionBranchPrefixes(owned) {
				if prefix == sourceBranch || strings.HasPrefix(sourceBranch, prefix+"/") {
					consider(sr, rank(len(prefix)))
				}
			}
			if workspaceHyphenBranch(sr, owned) && strings.HasPrefix(sourceBranch, owned+"-") && len(sourceBranch) > len(owned)+1 {
				consider(sr, rank(len(owned)))
			}
		}
	}
	return best, bestLen >= 0 && !ambiguous
}

func workspaceHyphenBranch(sr sessionRepo, branch string) bool {
	if !sr.workspace || sr.session.ID == "" {
		return false
	}
	// New sessions use "orchestrator/"; sessions created before the rename
	// still own their "ao/" branches.
	for _, prefix := range domain.SessionBranchPrefixes {
		base := prefix + "/" + string(sr.session.ID)
		if branch == base {
			return true
		}
		suffix, ok := strings.CutPrefix(branch, base+"-")
		if !ok {
			continue
		}
		// workspaceProjectBranch appends -2, -3, ... when a ref already exists.
		// Do not treat arbitrary topics, another session ID, or padded numbers as
		// a generated branch and broaden their ownership.
		n, err := strconv.Atoi(suffix)
		return err == nil && n >= 2 && strconv.Itoa(n) == suffix
	}
	return false
}

func sessionBranchPrefixes(branch string) []string {
	prefixes := []string{branch}
	if namespace, ok := strings.CutSuffix(branch, "/root"); ok && namespace != "" {
		prefixes = append(prefixes, namespace)
	}
	return prefixes
}

// trackedPRRef is the provider ref for a tracked PR. It carries the provider
// updatedAt the PR's stored details were read at, so the provider reads them
// again only once the PR has changed. A failed lookup leaves it zero, which
// costs a details read and never skips one.
func (o *Observer) trackedPRRef(ctx context.Context, s *subject) ports.SCMPRRef {
	ref := ports.SCMPRRef{Repo: s.repo, Number: s.known.Number, URL: s.known.URL}
	if s.known.URL == "" {
		return ref
	}
	updatedAt, ok, err := o.store.PRDetailsUpdatedAt(ctx, s.known.URL)
	if err != nil {
		o.logger.Warn("scm observer: read stored PR details updatedAt failed; reading details again", "pr", s.known.URL, "err", err)
		return ref
	}
	if ok {
		ref.DetailsUpdatedAt = updatedAt
	}
	return ref
}

func (o *Observer) selectRefreshCandidates(ctx context.Context, subjects map[string]*subject, guards map[string]repoGuardState, listedPRs, forced map[string]bool, markRepoFailed func(ports.SCMRepo), now time.Time) refreshSelection {
	selection := refreshSelection{
		subjectsByPR:  map[string]*subject{},
		commitETags:   map[string]pendingCacheString{},
		candidateKeys: map[string]bool{},
	}
	for _, s := range subjects {
		if !s.hasPR || s.known.Number <= 0 {
			continue
		}
		key := keyForTrackedPR(s.known, s.repo)
		selection.subjectsByPR[key] = s
		candidate := missingLocalState(s.known) || forcedFor(forced, s.known) || o.hasPendingLifecycle(s.known) ||
			o.awaitsCIResend(ctx, s.known) || o.hasActivePRSubscriptionNeedingGracePoll(ctx, s.known, o.Cache.LastPRFetchAt[key])
		repoCursor := o.Cache.LastSyncCursor[prKey(s.repo, 0)]
		hasCursor := !repoCursor.IsZero()
		g := guards[prKey(s.repo, 0)]
		if g.err == nil && !g.result.NotModified {
			// Incremental discovery: on polls after the first (hasCursor), only
			// refresh MRs that appeared in the updated set. On the first poll
			// (no cursor), refresh all tracked MRs
			if hasCursor && listedPRs != nil {
				if listedPRs[key] {
					candidate = true
				}
			} else {
				candidate = true
			}
		}
		terminal := s.known.Merged || s.known.Closed
		// Candidates need the guard too: a stale ETag would refetch them next poll.
		if s.known.HeadSHA != "" && !terminal {
			commitKey := commitKey(s.repo, s.known.HeadSHA)
			prev := o.Cache.CommitChecksETag[commitKey]
			started := time.Now()
			res, err := o.provider.CommitChecksGuard(ctx, s.repo, s.known.HeadSHA, prev)
			o.logProviderRequest("commit_checks_guard", repoFullName(s.repo), started, err)
			if err != nil {
				o.logger.Error("scm observer: commit check-runs guard failed", "pr", s.known.URL, "sha", s.known.HeadSHA, "err", err)
				if markRepoFailed != nil {
					markRepoFailed(s.repo)
				}
			} else if !res.NotModified && res.ETag != "" && res.ETag != prev {
				// Item 1 — commit-check ETag independent refresh: a changed
				// commit-check ETag promotes this PR to refresh candidate
				// regardless of whether the PR appears in the current
				// repository listing. The previous `listedPRs[key]` gate
				// meant that once a sync cursor existed and the repo-list
				// guard returned 304 (leaving listedPRs empty), CI state
				// changes (pending→passing/failing) were silently dropped.
				// The decoupling ensures CI transitions observed via the
				// commit-check ETag are always persisted. The ETag must
				// actually change (non-empty and different from the cached
				// value) so an empty guard result does not spuriously
				// promote every tracked PR on every poll.
				candidate = true
				selection.commitETags[key] = pendingCacheString{key: commitKey, value: res.ETag}
			}
		}
		if !candidate && terminal && now.Sub(o.Cache.LastPRFetchAt[key]) > time.Minute {
			// Neither guard moves for an ended PR, so a wake that failed or was cut off by a restart is retried here.
			candidate = o.hasActivePRSubscriptions(ctx, s.known.URL, s.known.HTMLURL)
		}
		if !candidate && !terminal {
			// Force an unconditional fetch once the snapshot is older than
			// DefaultPRMaxAge. Trade-off: GitHub does not bill 304 responses, so
			// this forgoes the conditional-request savings the ETag path bought.
			// At the current 30s tick / 5m max-age that is ~12 unconditional
			// fetches/hour per tracked open PR, and it scales linearly with the
			// number of tracked PRs. It also fires for every stale PR in the same
			// tick, so watch secondary-rate-limit burstiness as fleets grow.
			//
			// Nothing that only changes a PR's commit statuses, review threads or
			// merge queue place moves either guard, so without this read such a
			// PR would never refresh.
			last := o.Cache.LastPRFetchAt[key]
			if last.IsZero() || now.Sub(last) > DefaultPRMaxAge {
				candidate = true
			}
		}
		if candidate {
			selection.refs = append(selection.refs, o.trackedPRRef(ctx, s))
			selection.refKeys = append(selection.refKeys, key)
			selection.candidateKeys[key] = true
		}
	}
	return selection
}

func missingLocalState(pr domain.PullRequest) bool {
	return pr.URL == "" || pr.HeadSHA == "" || pr.MetadataHash == "" || pr.CIHash == ""
}

func (o *Observer) enrichFailureLogs(ctx context.Context, obs *ports.SCMObservation, local domain.PullRequest) {
	if obs.CI.Summary != string(domain.CIFailing) || obs.CI.FailedFingerprint == "" {
		return
	}
	if strings.HasPrefix(local.CIHash, obs.CI.FailedFingerprint+":") {
		checks, err := o.store.ListChecks(ctx, local.URL)
		if err == nil && obs.CI.ApplyStoredLogTails(checks) {
			return
		}
	}
	tails := make([]string, 0, len(obs.CI.FailedChecks))
	checksByProviderID := make(map[string][]int, len(obs.CI.Checks))
	for i := range obs.CI.Checks {
		key := checkProviderKey(obs.CI.Checks[i])
		checksByProviderID[key] = append(checksByProviderID[key], i)
	}
	for i := range obs.CI.FailedChecks {
		tail := obs.CI.FailedChecks[i].LogTail
		// A current cancellation is listed for its link, not its log: it is
		// never sent to the agent, and a job cancelled before it started has
		// no log, so fetching one only costs a request and a fetch-failed tail.
		cancelled := obs.CI.FailedChecks[i].Status == string(domain.PRCheckCancelled)
		if tail == "" && obs.CI.FailedChecks[i].ProviderID != "" && !cancelled {
			var err error
			repo := ports.SCMRepo{Provider: obs.Provider, Host: obs.Host, Repo: obs.Repo, Owner: ownerOf(obs.Repo), Name: nameOf(obs.Repo)}
			started := time.Now()
			tail, err = o.provider.FetchFailedCheckLogTail(ctx, repo, obs.CI.FailedChecks[i])
			o.logProviderRequest("fetch_failed_check_log", repoFullName(repo), started, err)
			if err != nil {
				tail = "<log fetch failed: " + scrubLine(err.Error()) + ">"
			}
		}
		obs.CI.FailedChecks[i].LogTail = tail
		if tail != "" {
			tails = append(tails, tail)
		}
		for _, j := range checksByProviderID[checkProviderKey(obs.CI.FailedChecks[i])] {
			obs.CI.Checks[j].LogTail = tail
		}
	}
	obs.CI.FailureLogTail = strings.Join(tails, "\n---\n")
}

func checkProviderKey(ch ports.SCMCheckObservation) string {
	return ch.Name + "\x00" + ch.ProviderID
}

func (o *Observer) refreshReviews(ctx context.Context, subjects map[string]*subject, observations map[string]ports.SCMObservation, subjectsByPR map[string]*subject, forced map[string]bool, reviewModes map[string]ports.ReviewWriteMode, localOnlyObservations, reviewStale map[string]bool, now time.Time) {
	for _, s := range subjects {
		if !s.hasPR || s.known.Number <= 0 {
			continue
		}
		if s.known.Merged || s.known.Closed {
			continue
		}
		pkey := keyForTrackedPR(s.known, s.repo)
		obs, hasObs := observations[pkey]
		decision := string(s.known.Review)
		if hasObs && obs.Review.Decision != "" {
			decision = obs.Review.Decision
		}
		updatedAtProvider := obs.PR.UpdatedAtProvider
		// A PR with a stored unresolved thread is re-read on its own interval:
		// resolving a thread moves neither signal needsReviewRefresh watches.
		reread := o.unresolvedThreadsDue(ctx, pkey, s.known, now)
		if !forcedFor(forced, s.known) && !reread && !o.needsReviewRefresh(pkey, s.known, decision, hasObs, updatedAtProvider, now) {
			continue
		}
		// A rate-limited provider gets no calls until its cooldown ends, a forced
		// refresh included; the regular poll fetches the threads afterwards.
		if o.inRateLimitCooldown(now, s.repo.Provider) {
			continue
		}
		started := time.Now()
		review, err := o.provider.FetchReviewThreads(ctx, ports.SCMPRRef{Repo: s.repo, Number: s.known.Number, URL: s.known.URL})
		o.logProviderRequest("fetch_review_threads", repoFullName(s.repo), started, err)
		if err != nil {
			o.logger.Error("scm observer: review refresh failed", "pr", s.known.URL, "err", err)
			o.markReviewRefreshFailed(pkey)
			if hasObs {
				obs.Review.Decision = string(s.known.Review)
				obs.Review.Threads = nil
				observations[pkey] = obs
				subjectsByPR[pkey] = s
				reviewStale[pkey] = true
			}
			continue
		}
		if !hasObs {
			checks, err := o.store.ListChecks(ctx, s.known.URL)
			if err != nil {
				o.logger.Error("scm observer: list local checks for review-only refresh failed", "pr", s.known.URL, "err", err)
			}
			obs = observationFromLocal(s.repo, s.known, checks)
			localOnlyObservations[pkey] = true
		}
		// Precedence guard: don't let FetchReviewThreads downgrade a higher-
		// priority decision that was set by the fast-path. Only overwrite when
		// the fetched decision has equal or higher priority. Threads, summaries,
		// and the partial flag are always adopted regardless of the guard.
		if review.Decision != "" && reviewDecisionPriority(domain.ReviewDecision(review.Decision)) >= reviewDecisionPriority(domain.ReviewDecision(obs.Review.Decision)) {
			obs.Review.Decision = review.Decision
		}
		if reread && review.Partial {
			review.Threads = append(review.Threads, o.changedOutsideWindow(ctx, s, review.Threads)...)
		}
		obs.Review.Reviews = review.Reviews
		obs.Review.Threads = review.Threads
		obs.Review.Partial = review.Partial
		obs.ObservedAt = now
		observations[pkey] = obs
		subjectsByPR[pkey] = s
		if review.Partial {
			reviewModes[pkey] = ports.ReviewWriteMerge
		} else {
			reviewModes[pkey] = ports.ReviewWriteReplace
		}
		cacheDelete(o.Cache.ReviewRefreshFailed, &o.Cache.reviewFailedOrder, pkey)
	}
}

// changedOutsideWindow re-reads by id the stored unresolved threads a partial
// review read did not reach, and returns those that changed: resolved since,
// or with a new reply, so the merge write records them. One unchanged is left
// out, so a quiet PR's review hash stays put.
func (o *Observer) changedOutsideWindow(ctx context.Context, s *subject, window []ports.SCMReviewThreadObservation) []ports.SCMReviewThreadObservation {
	reader, ok := o.provider.(ports.SCMReviewThreadsByID)
	if !ok {
		return nil
	}
	stored, err := o.store.ListPRReviewThreads(ctx, s.known.URL)
	if err != nil {
		o.logger.Warn("scm observer: list stored review threads failed", "pr", s.known.URL, "err", err)
		return nil
	}
	inWindow := make(map[string]bool, len(window))
	for _, th := range window {
		inWindow[th.ID] = true
	}
	var ids []string
	storedHash := map[string]string{}
	for _, th := range stored {
		if !th.Resolved && !inWindow[th.ThreadID] {
			ids = append(ids, th.ThreadID)
			storedHash[th.ThreadID] = th.SemanticHash
		}
	}
	if len(ids) == 0 {
		return nil
	}
	started := time.Now()
	threads, err := reader.FetchReviewThreadsByID(ctx, ports.SCMPRRef{Repo: s.repo, Number: s.known.Number, URL: s.known.URL}, ids)
	o.logProviderRequest("fetch_review_threads_by_id", repoFullName(s.repo), started, err)
	if err != nil {
		if !errors.Is(err, ports.ErrSCMUnsupported) {
			o.logger.Warn("scm observer: re-read stored review threads failed", "pr", s.known.URL, "err", err)
		}
		return nil
	}
	var changed []ports.SCMReviewThreadObservation
	for _, th := range threads {
		if th.Resolved || threadSemanticHash(th) != storedHash[th.ID] {
			changed = append(changed, th)
		}
	}
	return changed
}

// reviewDecisionPriority returns a numeric priority for a review decision.
// Higher values represent more authoritative or blocking decisions. The guard
// in refreshReviews uses this to prevent FetchReviewThreads from downgrading a
// decision that was set by the fast-path (e.g. fetchSingleMR mapping
// detailed_merge_status=requested_changes to ReviewChangesRequest). The guard
// is cross-provider: it also protects GitHub PRs whose CHANGES_REQUESTED status
// was mapped to ReviewChangesRequest in the fast path.
func reviewDecisionPriority(d domain.ReviewDecision) int {
	switch d {
	case domain.ReviewChangesRequest:
		return 3
	case domain.ReviewRequired:
		return 2
	case domain.ReviewApproved:
		return 1
	default:
		return 0
	}
}

func (o *Observer) needsReviewRefresh(key string, local domain.PullRequest, decision string, hasObs bool, updatedAtProvider, now time.Time) bool {
	if o.Cache.ReviewRefreshFailed[key] {
		return true
	}
	if local.ReviewHash == "" {
		return true
	}
	if local.ReviewObservedAt.IsZero() {
		return true
	}
	if decision == string(domain.ReviewChangesRequest) {
		last := o.Cache.LastReviewPollAt[key]
		return last.IsZero() || now.Sub(last) >= o.reviewInterval
	}
	if hasObs && decision != string(local.Review) {
		return true
	}
	if local.ReviewHash != "" && string(local.Review) == string(domain.ReviewChangesRequest) && decision != string(domain.ReviewChangesRequest) {
		return true
	}
	if hasObs && !updatedAtProvider.IsZero() && updatedAtProvider.After(local.ReviewObservedAt) {
		return true
	}
	return false
}

// unresolvedThreadsDue reports whether an open PR's review threads should be
// re-read because its stored observation still has an unresolved thread and
// the last read is older than unresolvedThreadRecheck.
//
// Resolving a thread on GitHub changes neither the review decision nor the
// PR's updated_at, which are the only signals needsReviewRefresh consults, so
// without this a resolved thread stayed "unresolved" in AO indefinitely
// (#9570). The last read is the later of this process's in-memory poll time
// and the persisted ReviewObservedAt, so a restart re-reads each such PR at
// most once before the in-memory clock takes over. The store is consulted only
// once the interval has elapsed, and the caller still applies the provider's
// rate-limit cooldown before fetching.
func (o *Observer) unresolvedThreadsDue(ctx context.Context, key string, local domain.PullRequest, now time.Time) bool {
	if o.unresolvedThreadRecheck <= 0 || local.URL == "" {
		return false
	}
	last := o.Cache.LastReviewPollAt[key]
	if local.ReviewObservedAt.After(last) {
		last = local.ReviewObservedAt
	}
	if !last.IsZero() && now.Sub(last) < o.unresolvedThreadRecheck {
		return false
	}
	threads, err := o.store.ListPRReviewThreads(ctx, local.URL)
	if err != nil {
		o.logger.Warn("scm observer: list stored review threads failed", "pr", local.URL, "err", err)
		return false
	}
	for _, th := range threads {
		if !th.Resolved {
			return true
		}
	}
	return false
}

func (o *Observer) prepareForPersistence(obs ports.SCMObservation, local domain.PullRequest, opts persistenceOptions, now time.Time) ports.SCMObservation {
	metadataHash := metadataSemanticHash(obs)
	if opts.preserveLocalMetadataHash {
		metadataHash = local.MetadataHash
	}
	ciHash := ciSemanticHash(obs.CI)
	if opts.preserveLocalCIHash {
		ciHash = local.CIHash
	}
	reviewHash := local.ReviewHash
	if !opts.preserveLocalReviewHash && (opts.reviewFetched || local.ReviewHash == "" || obs.Review.Decision != string(local.Review)) {
		reviewHash = reviewSemanticHash(obs.Review)
	}
	obs.Changed = ports.SCMChanged{
		Metadata: metadataHash != local.MetadataHash,
		CI:       ciHash != local.CIHash,
		Review:   reviewHash != local.ReviewHash,
	}
	// A successful fetch that changes completeness (partial <-> full) must
	// persist even when the provider content is unchanged: rows upgraded by the
	// conservative review_partial default start uncertain, and without this a
	// content-hash match would skip the write and keep the exact count hidden
	// forever.
	if opts.reviewFetched && obs.Review.Partial != local.ReviewPartial {
		obs.Changed.Review = true
	}
	// Local queue actions write the queue entry but keep the last provider
	// metadata hash, so a fresh read that undoes that write (GitHub ejected the
	// PR, or the position moved back) can match the hash and be skipped.
	if !opts.preserveLocalMetadataHash && mergeQueueChanged(obs.PR, local) {
		obs.Changed.Metadata = true
	}
	obs.PR.State = firstNonEmpty(obs.PR.State, normalizePRState(obs.PR.Draft, obs.PR.Merged, obs.PR.Closed))
	obs.ObservedAt = firstTime(obs.ObservedAt, now)
	return obs
}

// mergeQueueChanged reports whether an observation's merge queue membership or
// position differs from the stored PR's. The time estimate is left to the hash.
func mergeQueueChanged(obs ports.SCMPRObservation, local domain.PullRequest) bool {
	if obs.MergeQueueRequired != local.MergeQueueRequired {
		return true
	}
	if (obs.MergeQueue == nil) != (local.MergeQueue == nil) {
		return true
	}
	if obs.MergeQueue == nil {
		return false
	}
	return obs.MergeQueue.State != local.MergeQueue.State || obs.MergeQueue.Position != local.MergeQueue.Position
}

func domainFromObservation(sessionID domain.SessionID, sessionRecord domain.SessionRecord, obs ports.SCMObservation, local domain.PullRequest, opts persistenceOptions, now time.Time) (domain.PullRequest, []domain.PullRequestCheck, []domain.PullRequestReview, []domain.PullRequestReviewThread, []domain.PullRequestComment) {
	metadataHash := metadataSemanticHash(obs)
	if opts.preserveLocalMetadataHash {
		metadataHash = local.MetadataHash
	}
	ciHash := ciSemanticHash(obs.CI)
	if opts.preserveLocalCIHash {
		ciHash = local.CIHash
	}
	reviewHash := reviewSemanticHash(obs.Review)
	reviewDecision := domain.ReviewDecision(firstNonEmpty(obs.Review.Decision, string(domain.ReviewNone)))
	if opts.preserveLocalReviewDecision {
		reviewDecision = local.Review
	}
	if opts.preserveLocalReviewHash {
		reviewHash = local.ReviewHash
	} else if !opts.reviewFetched && local.ReviewHash != "" && reviewDecision == local.Review {
		reviewHash = local.ReviewHash
	}
	observedAt := obs.ObservedAt
	if !obs.Changed.Metadata && !obs.Changed.CI && !local.ObservedAt.IsZero() {
		observedAt = local.ObservedAt
	}
	ciObservedAt := local.CIObservedAt
	if obs.Changed.CI || ciObservedAt.IsZero() {
		ciObservedAt = obs.ObservedAt
	}
	// Only a successful review-thread fetch establishes a review observation:
	// a metadata/CI-only pass (or a failed review fetch in preserve mode) must
	// not manufacture one, or a never-fetched review storage would look
	// complete to the summary gate and publish a known-looking zero.
	reviewObservedAt := local.ReviewObservedAt
	if opts.reviewFetched {
		reviewObservedAt = obs.ObservedAt
	}
	// Partial-ness follows the last fetched review observation; when this pass
	// did not fetch reviews, keep the local record so the summary layer can
	// keep treating stored thread rows as a partial view.
	reviewPartial := local.ReviewPartial
	if opts.reviewFetched {
		reviewPartial = obs.Review.Partial
	}
	pr := domain.PullRequest{
		URL:                      firstNonEmpty(obs.PR.URL, obs.PR.HTMLURL),
		URLAlias:                 obs.PR.URLAlias,
		SessionID:                sessionID,
		Number:                   obs.PR.Number,
		Draft:                    obs.PR.Draft,
		Merged:                   obs.PR.Merged,
		Closed:                   obs.PR.Closed,
		CI:                       domain.CIState(firstNonEmpty(obs.CI.Summary, string(domain.CIUnknown))),
		Review:                   reviewDecision,
		Mergeability:             domain.Mergeability(firstNonEmpty(obs.Mergeability.State, string(domain.MergeUnknown))),
		UpdatedAt:                now,
		Provider:                 obs.Provider,
		Host:                     obs.Host,
		Repo:                     obs.Repo,
		ProviderID:               obs.PR.ProviderID,
		SourceBranch:             obs.PR.SourceBranch,
		TargetBranch:             obs.PR.TargetBranch,
		HeadFromFork:             obs.PR.HeadFromFork,
		HeadIsDefaultBranch:      obs.PR.HeadIsDefaultBranch,
		HeadSHA:                  obs.PR.HeadSHA,
		Title:                    firstNonEmpty(obs.PR.Title, local.Title),
		Additions:                obs.PR.Additions,
		Deletions:                obs.PR.Deletions,
		ChangedFiles:             obs.PR.ChangedFiles,
		Author:                   obs.PR.Author,
		AuthorAvatarURL:          obs.PR.AuthorAvatarURL,
		BaseSHA:                  obs.PR.BaseSHA,
		MergeCommitSHA:           obs.PR.MergeCommitSHA,
		ProviderState:            obs.PR.ProviderState,
		ProviderMergeable:        obs.PR.ProviderMergeable,
		ProviderMergeStateStatus: obs.PR.ProviderMergeStateStatus,
		HTMLURL:                  obs.PR.HTMLURL,
		MergeQueueRequired:       obs.PR.MergeQueueRequired,
		MergeQueue:               obs.PR.MergeQueue,
		CreatedAtProvider:        obs.PR.CreatedAtProvider,
		UpdatedAtProvider:        obs.PR.UpdatedAtProvider,
		MergedAtProvider:         obs.PR.MergedAtProvider,
		ClosedAtProvider:         obs.PR.ClosedAtProvider,
		MetadataHash:             metadataHash,
		CIHash:                   ciHash,
		ReviewHash:               reviewHash,
		ObservedAt:               observedAt,
		CIObservedAt:             ciObservedAt,
		ReviewObservedAt:         reviewObservedAt,
		ReviewPartial:            reviewPartial,
	}
	if obs.PR.Details != nil {
		details := *obs.PR.Details
		details.ObservedAt = obs.ObservedAt
		pr.Details = &details
	}
	checks := make([]domain.PullRequestCheck, 0, len(obs.CI.Checks))
	for _, ch := range obs.CI.Checks {
		checks = append(checks, domain.PullRequestCheck{Name: ch.Name, CommitHash: obs.CI.HeadSHA, Status: domain.PRCheckStatus(ch.Status), Conclusion: ch.Conclusion, URL: ch.URL, Details: ch.ProviderID, LogTail: ch.LogTail, CreatedAt: now})
	}
	reviews := make([]domain.PullRequestReview, 0, len(obs.Review.Reviews))
	for _, review := range obs.Review.Reviews {
		reviews = append(reviews, domain.PullRequestReview{
			ID:               review.ID,
			Author:           review.Author,
			State:            domain.ReviewDecision(firstNonEmpty(review.State, string(domain.ReviewNone))),
			URL:              review.URL,
			Body:             review.Body,
			IsBot:            review.IsBot,
			TargetSHA:        review.TargetSHA,
			SubmittedAt:      firstTime(review.SubmittedAt, now),
			AutoInjectReview: sessionRecord.AutoInjectReview,
		})
	}
	threads := make([]domain.PullRequestReviewThread, 0, len(obs.Review.Threads))
	commentCount := 0
	for _, th := range obs.Review.Threads {
		commentCount += len(th.Comments)
	}
	comments := make([]domain.PullRequestComment, 0, commentCount)
	for _, th := range obs.Review.Threads {
		threads = append(threads, domain.PullRequestReviewThread{ThreadID: th.ID, Path: th.Path, Line: th.Line, Side: th.Side, Resolved: th.Resolved, IsBot: th.IsBot, SemanticHash: threadSemanticHash(th), UpdatedAt: now})
		for _, c := range th.Comments {
			comments = append(comments, domain.PullRequestComment{ThreadID: th.ID, ReviewID: c.ReviewID, ID: c.ID, Author: c.Author, File: th.Path, Line: th.Line, Body: c.Body, URL: c.URL, Resolved: th.Resolved, IsBot: c.IsBot, CreatedAt: firstTime(c.CreatedAt, now), AutoInjectReview: sessionRecord.AutoInjectReview})
		}
	}
	return pr, checks, reviews, threads, comments
}

func observationFromLocal(repo ports.SCMRepo, pr domain.PullRequest, checks []domain.PullRequestCheck) ports.SCMObservation {
	return ports.SCMObservation{
		Fetched:      true,
		Provider:     firstNonEmpty(pr.Provider, repo.Provider),
		Host:         firstNonEmpty(pr.Host, repo.Host),
		Repo:         firstNonEmpty(pr.Repo, repoFullName(repo)),
		PR:           ports.SCMPRObservation{URL: pr.URL, Number: pr.Number, State: normalizePRState(pr.Draft, pr.Merged, pr.Closed), Draft: pr.Draft, Merged: pr.Merged, Closed: pr.Closed, SourceBranch: pr.SourceBranch, TargetBranch: pr.TargetBranch, HeadFromFork: pr.HeadFromFork, HeadIsDefaultBranch: pr.HeadIsDefaultBranch, HeadSHA: pr.HeadSHA, Title: pr.Title, Additions: pr.Additions, Deletions: pr.Deletions, ChangedFiles: pr.ChangedFiles, Author: pr.Author, AuthorAvatarURL: pr.AuthorAvatarURL, BaseSHA: pr.BaseSHA, MergeCommitSHA: pr.MergeCommitSHA, ProviderState: pr.ProviderState, ProviderMergeable: pr.ProviderMergeable, ProviderMergeStateStatus: pr.ProviderMergeStateStatus, HTMLURL: pr.HTMLURL, MergeQueueRequired: pr.MergeQueueRequired, MergeQueue: pr.MergeQueue, CreatedAtProvider: pr.CreatedAtProvider, UpdatedAtProvider: pr.UpdatedAtProvider, MergedAtProvider: pr.MergedAtProvider, ClosedAtProvider: pr.ClosedAtProvider},
		CI:           ciObservationFromLocal(pr, checks),
		Review:       ports.SCMReviewObservation{Decision: string(pr.Review)},
		Mergeability: mergeabilityObservationFromLocal(pr),
	}
}

func ciObservationFromLocal(pr domain.PullRequest, checks []domain.PullRequestCheck) ports.SCMCIObservation {
	ci := ports.SCMCIObservation{
		Summary:           firstNonEmpty(string(pr.CI), string(domain.CIUnknown)),
		HeadSHA:           pr.HeadSHA,
		FailedFingerprint: failedFingerprintFromCIHash(pr.CIHash),
	}
	tails := []string{}
	for _, ch := range checks {
		if pr.HeadSHA != "" && ch.CommitHash != "" && ch.CommitHash != pr.HeadSHA {
			continue
		}
		if ci.HeadSHA == "" {
			ci.HeadSHA = ch.CommitHash
		}
		check := ports.SCMCheckObservation{
			Name:       ch.Name,
			Status:     string(ch.Status),
			Conclusion: ch.Conclusion,
			URL:        ch.URL,
			LogTail:    ch.LogTail,
			ProviderID: ch.Details,
		}
		ci.Checks = append(ci.Checks, check)
		if ch.Status == domain.PRCheckFailed {
			ci.FailedChecks = append(ci.FailedChecks, check)
			if ch.LogTail != "" {
				tails = append(tails, ch.LogTail)
			}
		}
	}
	ci.FailureLogTail = strings.Join(tails, "\n---\n")
	return ci
}

func failedFingerprintFromCIHash(hash string) string {
	before, _, ok := strings.Cut(hash, ":")
	if !ok {
		return ""
	}
	return before
}

func mergeabilityObservationFromLocal(pr domain.PullRequest) ports.SCMMergeabilityObservation {
	out := mergeabilityFromProviderFacts(pr.ProviderMergeable, pr.ProviderMergeStateStatus, string(pr.CI), string(pr.Review), pr.Draft)
	if pr.Mergeability != "" && out.State != string(pr.Mergeability) {
		out = ports.SCMMergeabilityObservation{State: string(pr.Mergeability)}
	} else if pr.Mergeability != "" {
		out.State = string(pr.Mergeability)
	}
	switch domain.Mergeability(out.State) {
	case domain.MergeMergeable:
		out.Mergeable = true
	case domain.MergeConflicting:
		out.Conflict = true
		if len(out.Blockers) == 0 {
			out.Blockers = append(out.Blockers, "conflicts")
		}
	case domain.MergeBlocked:
		if len(out.Blockers) == 0 {
			out.Blockers = mergeBlockersFromLocal(pr)
		}
	}
	return out
}

func mergeBlockersFromLocal(pr domain.PullRequest) []string {
	blockers := []string{}
	if pr.Draft {
		blockers = append(blockers, "draft")
	}
	if pr.CI == domain.CIFailing {
		blockers = append(blockers, "ci_failing")
	}
	switch pr.Review {
	case domain.ReviewChangesRequest:
		blockers = append(blockers, "changes_requested")
	case domain.ReviewRequired:
		blockers = append(blockers, "review_required")
	}
	if len(blockers) == 0 {
		blockers = append(blockers, "blocked_by_provider")
	}
	return blockers
}

func mergeabilityFromProviderFacts(providerMergeable, providerMergeState, ci, review string, draft bool) ports.SCMMergeabilityObservation {
	state := strings.ToUpper(strings.TrimSpace(providerMergeState))
	mergeable := strings.ToUpper(strings.TrimSpace(providerMergeable))
	out := ports.SCMMergeabilityObservation{State: string(domain.MergeUnknown)}
	addBlocker := func(b string) { out.Blockers = append(out.Blockers, b) }
	if state == "DIRTY" || mergeable == "CONFLICTING" {
		out.State = string(domain.MergeConflicting)
		out.Conflict = true
		addBlocker("conflicts")
		return out
	}
	if state == "BEHIND" || state == "BEHIND_BASE" {
		out.BehindBase = true
		addBlocker("behind_base")
	}
	if state == "BLOCKED" {
		out.State = string(domain.MergeBlocked)
		addBlocker("blocked_by_provider")
	}
	// UNSTABLE outranks draft / CI / review (doc.go rule 3, and the
	// mergeabilityFromGraphQL sibling): GitHub reports UNSTABLE when the PR
	// *is* mergeable but a non-required check failed or is pending. Such a PR
	// also has a FAILURE rollup (-> ci == failing), so leaving this below the
	// blockers downgraded every genuinely-mergeable UNSTABLE PR to blocked.
	if state == "UNSTABLE" {
		out.State = string(domain.MergeUnstable)
		return out
	}
	if draft {
		out.State = string(domain.MergeBlocked)
		addBlocker("draft")
	}
	if ci == string(domain.CIFailing) {
		out.State = string(domain.MergeBlocked)
		addBlocker("ci_failing")
	}
	switch review {
	case string(domain.ReviewChangesRequest):
		out.State = string(domain.MergeBlocked)
		addBlocker("changes_requested")
	case string(domain.ReviewRequired):
		out.State = string(domain.MergeBlocked)
		addBlocker("review_required")
	}
	if out.State == string(domain.MergeBlocked) {
		return out
	}
	if mergeable == "MERGEABLE" && (state == "CLEAN" || state == "HAS_HOOKS" || state == "") &&
		(review == "" || review == string(domain.ReviewApproved) || review == string(domain.ReviewNone)) && !draft {
		out.State = string(domain.MergeMergeable)
		out.Mergeable = true
		return out
	}
	return out
}

func metadataSemanticHash(obs ports.SCMObservation) string {
	return stableHash(map[string]any{"provider": obs.Provider, "host": obs.Host, "repo": obs.Repo, "pr": obs.PR, "mergeability": obs.Mergeability})
}

func ciSemanticHash(ci ports.SCMCIObservation) string {
	h := stableHash(map[string]any{"summary": ci.Summary, "head": ci.HeadSHA, "checks": ci.Checks, "failed": ci.FailedChecks, "tail": ci.FailureLogTail})
	if ci.FailedFingerprint != "" {
		return ci.FailedFingerprint + ":" + h
	}
	return h
}

func reviewSemanticHash(review ports.SCMReviewObservation) string {
	type reviewHashPayload struct {
		Decision string
		Reviews  []ports.SCMReviewSummaryObservation
		Threads  []ports.SCMReviewThreadObservation
		Partial  bool `json:",omitempty"`
	}
	return stableHash(reviewHashPayload{Decision: review.Decision, Reviews: review.Reviews, Threads: review.Threads, Partial: review.Partial})
}

func threadSemanticHash(th ports.SCMReviewThreadObservation) string {
	return stableHash(th)
}

func stableHash(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		b = []byte(fmt.Sprintf("%#v", v))
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// PR identity has one owner: the provider-native id (provider, host,
// provider_id), which survives repository renames and org transfers. Repo
// name, number, and URL are mutable display coordinates. Subjects and
// discovery dedupe key on identityPRKey when a provider id is known; the
// legacy name-based prKey remains only as a self-retiring fallback for rows
// that predate provider ids (their first successful fetch stamps one).
// Fetched observations are never re-keyed from their content at all — they
// are attributed positionally to the ref that requested them (see the
// Provider.FetchPullRequests contract). Repo-level state — list ETags, sync
// cursors, commit-check guards — deliberately stays name-keyed: listing
// genuinely is a per-name operation.
func identityPRKey(provider, host, providerID string) string {
	return strings.ToLower(strings.TrimSpace(provider)) + ":" +
		strings.ToLower(strings.TrimSpace(host)) + "@" + strings.TrimSpace(providerID)
}

// keyForTrackedPR returns the dispatch key a tracked PR registers under: the
// provider-native identity when the row carries one, else the legacy
// name-based key derived from the resolved repo.
func keyForTrackedPR(pr domain.PullRequest, repo ports.SCMRepo) string {
	if pr.Provider != "" && pr.Host != "" && pr.ProviderID != "" {
		return identityPRKey(pr.Provider, pr.Host, pr.ProviderID)
	}
	return prKey(repo, pr.Number)
}

func prKey(repo ports.SCMRepo, number int) string {
	base := repo.Provider + ":" + repo.Host + ":" + repoFullName(repo)
	if number <= 0 {
		return base
	}
	return base + "#" + fmt.Sprint(number)
}

func commitKey(repo ports.SCMRepo, sha string) string { return prKey(repo, 0) + "@" + sha }

func repoFullName(repo ports.SCMRepo) string {
	if repo.Repo != "" {
		return repo.Repo
	}
	return repo.Owner + "/" + repo.Name
}

type repoRename struct {
	name        string
	confirmedAt time.Time
}

// renameRecheckInterval bounds how long a recorded rename keeps the old name
// out of the scan. The old name is then listed again, which confirms the
// rename or, when the name now belongs to another repository, drops it.
const renameRecheckInterval = 10 * time.Minute

// recordRename stores the provider's current name for repo when its PR
// listing answers under another name, as a renamed or transferred
// repository's old name does. Each rename is written once per process. A
// listing that answers under a name drops any rename recorded from that name.
func (o *Observer) recordRename(ctx context.Context, repo ports.SCMRepo, pulls []ports.SCMPRObservation, now time.Time) {
	if len(pulls) == 0 || pulls[0].BaseRepo == "" {
		return
	}
	r := domain.RepositoryRename{
		Host:    strings.ToLower(repo.Host),
		OldName: strings.ToLower(repoFullName(repo)),
		Name:    strings.ToLower(pulls[0].BaseRepo),
	}
	key := r.Host + "/" + r.OldName
	delete(o.renames, r.Host+"/"+r.Name)
	if r.Name == r.OldName {
		return
	}
	if prev, ok := o.renames[key]; !ok || prev.name != r.Name {
		if err := o.store.RecordRepositoryRename(ctx, r); err != nil {
			o.logger.Warn("scm observer: record repository rename failed", "repo", key, "err", err)
			return
		}
	}
	if o.renames == nil {
		o.renames = map[string]repoRename{}
	}
	o.renames[key] = repoRename{name: r.Name, confirmedAt: now}
}

// skipRenamedRepos drops a session's scan repository whose recorded current
// name is another scan repository of the same session, so a checkout with
// remotes under both a repository's old and new names lists it once. The
// dropped repository's head names move to the kept one. Only renames
// confirmed within renameRecheckInterval apply.
func (o *Observer) skipRenamedRepos(repos []sessionRepo, now time.Time) []sessionRepo {
	if len(o.renames) == 0 {
		return repos
	}
	scanned := map[string]int{}
	for i, sr := range repos {
		scanned[string(sr.session.ID)+"\x00"+strings.ToLower(sr.repo.Host+"/"+repoFullName(sr.repo))] = i
	}
	next := make([]int, len(repos))
	for i, sr := range repos {
		next[i] = -1
		host := strings.ToLower(sr.repo.Host)
		rename, renamed := o.renames[host+"/"+strings.ToLower(repoFullName(sr.repo))]
		renamed = renamed && now.Sub(rename.confirmedAt) < renameRecheckInterval
		if kept, ok := scanned[string(sr.session.ID)+"\x00"+host+"/"+rename.name]; renamed && ok && kept != i {
			next[i] = kept
		}
	}
	for i, sr := range repos {
		kept := i
		for hops := 0; next[kept] >= 0 && hops < len(repos); hops++ {
			kept = next[kept]
		}
		if kept == i || next[kept] >= 0 {
			next[i] = -1
			continue
		}
		for head := range sr.headNames {
			repos[kept].headNames[head] = struct{}{}
		}
	}
	out := repos[:0]
	for i, sr := range repos {
		if next[i] < 0 {
			out = append(out, sr)
		}
	}
	return out
}

func ownerOf(full string) string {
	parts := strings.SplitN(full, "/", 2)
	if len(parts) == 2 {
		return parts[0]
	}
	return ""
}

func nameOf(full string) string {
	parts := strings.SplitN(full, "/", 2)
	if len(parts) == 2 {
		return parts[1]
	}
	return full
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func firstTime(a, b time.Time) time.Time {
	if !a.IsZero() {
		return a
	}
	return b
}

func normalizePRState(draft, merged, closed bool) string {
	switch {
	case merged:
		return string(domain.PRStateMerged)
	case closed:
		return string(domain.PRStateClosed)
	case draft:
		return string(domain.PRStateDraft)
	default:
		return string(domain.PRStateOpen)
	}
}

// resolveGitOriginURL runs `git -C path remote get-url origin` and returns the
// trimmed URL, or "" if the command fails (missing repo, no origin remote, etc).
// The observer uses this to backfill projects that were registered before
// project.Add resolved origin URLs at add time.
func resolveGitOriginURL(path string) string {
	out, err := aoprocess.Command("git", "-C", path, "remote", "get-url", "origin").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func gitRemoteURLs(ctx context.Context, path string) []string {
	out, err := aoprocess.CommandContext(ctx, "git", "-C", path, "remote").Output()
	if err != nil {
		return nil
	}
	var urls []string
	seen := make(map[string]bool)
	for _, name := range strings.Fields(string(out)) {
		for _, options := range [][]string{{"--all"}, {"--push", "--all"}} {
			args := append([]string{"-C", path, "remote", "get-url"}, options...)
			args = append(args, name)
			output, err := aoprocess.CommandContext(ctx, "git", args...).Output()
			if err != nil {
				continue
			}
			for _, line := range strings.Split(string(output), "\n") {
				address := strings.TrimSpace(line)
				if address != "" && !seen[address] {
					seen[address] = true
					urls = append(urls, address)
				}
			}
		}
	}
	return urls
}

var gitRemoteURLsFunc = gitRemoteURLs

func scrubLine(s string) string {
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\r", " ")
	return strings.TrimSpace(s)
}

// cacheSetString / cacheSetTime / cacheSetBool are thin wrappers around the
// generic observe.CacheSet helper, kept on Observer so callers don't need to
// thread o.Cache.max through every invocation. The single shared
// implementation lives in the observe package.
func (o *Observer) cacheSetString(m map[string]string, order *[]string, key, value string) {
	observe.CacheSet(m, order, o.Cache.max, key, value)
}

func (o *Observer) cacheSetTime(m map[string]time.Time, order *[]string, key string, value time.Time) {
	observe.CacheSet(m, order, o.Cache.max, key, value)
}

// markReviewRefreshFailed makes the next poll re-read the PR's review threads:
// the last read failed, or what it read was not acknowledged by lifecycle.
func (o *Observer) markReviewRefreshFailed(key string) {
	o.cacheSetBool(o.Cache.ReviewRefreshFailed, &o.Cache.reviewFailedOrder, key, true)
}

func (o *Observer) cacheSetBool(m map[string]bool, order *[]string, key string, value bool) {
	observe.CacheSet(m, order, o.Cache.max, key, value)
}

func cacheDelete[V any](m map[string]V, order *[]string, key string) {
	observe.CacheDelete(m, order, key)
}

// inRateLimitCooldown reports whether the named provider is currently under a
// rate-limit cooldown. Provider key is the SCMRepo.Provider
// value (e.g. "gitlab", "github").
func (o *Observer) inRateLimitCooldown(now time.Time, providerKey string) bool {
	o.rateLimitMu.Lock()
	defer o.rateLimitMu.Unlock()
	if o.rateLimitUntil == nil {
		return false
	}
	until, ok := o.rateLimitUntil[providerKey]
	if !ok {
		return false
	}
	if now.Before(until) {
		return true
	}
	delete(o.rateLimitUntil, providerKey)
	return false
}

// RateLimited reports whether polling of a provider is held back by its rate limit now.
func (o *Observer) RateLimited(providerKey string) bool {
	return o.inRateLimitCooldown(o.clock().UTC(), providerKey)
}

func (o *Observer) setRateLimitCooldown(now time.Time, providerKey string, d time.Duration) {
	o.rateLimitMu.Lock()
	defer o.rateLimitMu.Unlock()
	if o.rateLimitUntil == nil {
		o.rateLimitUntil = map[string]time.Time{}
	}
	until := now.Add(d)
	existing, ok := o.rateLimitUntil[providerKey]
	if ok && existing.After(until) {
		return
	}
	o.rateLimitUntil[providerKey] = until
	if !ok || !existing.After(now) {
		o.reportRateLimited(providerKey, d)
	}
}

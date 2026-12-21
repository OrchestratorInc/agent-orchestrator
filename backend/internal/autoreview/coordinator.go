// Package autoreview decides when the daemon may automatically review a
// worker's current pull-request heads.
package autoreview

import (
	"context"
	"fmt"
	"log/slog"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	reviewcore "github.com/aoagents/agent-orchestrator/backend/internal/review"
)

const (
	// DefaultIdleThreshold is how long a worker must remain idle before an
	// automatic review may start.
	DefaultIdleThreshold = time.Minute
	// DefaultSweepInterval is the cadence for reevaluating live sessions.
	DefaultSweepInterval = time.Minute
	// autoReviewFailedRetryLimit bounds retries for the same current PR head.
	autoReviewFailedRetryLimit = domain.AutoReviewFailedRetryLimit
	// triggerFailureLimit is how many sweeps in a row may fail to start a
	// review for the same PR heads and reviewer before automatic review pauses.
	triggerFailureLimit = 3
	// triggerPauseCooldown admits one probe for a paused session.
	triggerPauseCooldown = 30 * time.Minute
)

// Store provides the durable session, project, PR, and review facts used by
// the coordinator.
type Store interface {
	GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	ListLiveSessions(context.Context) ([]domain.SessionRecord, error)
	GetProject(context.Context, string) (domain.ProjectRecord, bool, error)
	ListPRsBySession(context.Context, domain.SessionID) ([]domain.PullRequest, error)
	ListReviewRunsBySession(context.Context, domain.SessionID) ([]domain.ReviewRun, error)
}

// Trigger starts a source-tagged automatic review through the normal review
// engine.
type Trigger interface {
	TriggerAuto(context.Context, domain.SessionID, domain.ReviewerHarness) (reviewcore.TriggerResult, error)
}

// Result describes whether an evaluation started a review and why it skipped
// or triggered.
type Result struct {
	Triggered bool
	Reason    string
}

// Decision describes the most recent per-session auto-review coordinator
// evaluation for diagnostic display.
type Decision struct {
	Code        string
	Reason      string
	IsError     bool
	EvaluatedAt time.Time
}

type recordedDecision struct {
	decision    Decision
	fingerprint string
	generation  uint64
}

// Coordinator evaluates auto-review policy and owns the periodic sweep.
type Coordinator struct {
	store         Store
	reviews       Trigger
	clock         func() time.Time
	idleThreshold time.Duration
	sweepInterval time.Duration
	logger        *slog.Logger

	mu         sync.RWMutex
	generation uint64
	decisions  map[domain.SessionID]recordedDecision
	failures   map[domain.SessionID]*triggerStreak
	// resets counts ResetTriggerFailures per session, so a start already in
	// flight when automatic review was turned off cannot count afterwards.
	resets map[domain.SessionID]uint64
}

// triggerStreak counts consecutive failed starts for one set of PR heads and
// reviewer settings.
type triggerStreak struct {
	key      string
	count    int
	reason   string
	pausedAt time.Time
}

// Config customizes coordinator timing and logging.
type Config struct {
	Clock         func() time.Time
	IdleThreshold time.Duration
	SweepInterval time.Duration
	Logger        *slog.Logger
}

// New constructs an auto-review coordinator.
func New(store Store, reviews Trigger, cfg Config) *Coordinator {
	c := &Coordinator{
		store: store, reviews: reviews, clock: cfg.Clock,
		idleThreshold: cfg.IdleThreshold, sweepInterval: cfg.SweepInterval,
		logger: cfg.Logger, decisions: make(map[domain.SessionID]recordedDecision),
		failures: make(map[domain.SessionID]*triggerStreak),
	}
	if c.clock == nil {
		c.clock = time.Now
	}
	if c.idleThreshold <= 0 {
		c.idleThreshold = DefaultIdleThreshold
	}
	if c.sweepInterval <= 0 {
		c.sweepInterval = DefaultSweepInterval
	}
	if c.logger == nil {
		c.logger = slog.Default()
	}
	return c
}

type policyEvaluation struct {
	harness           domain.ReviewerHarness
	prs               []domain.PullRequest
	eligible          bool
	hasRunning        bool
	reasonCode        string
	fingerprint       string
	nonRunFingerprint string
	triggerKey        string
}

func (c *Coordinator) evaluatePolicy(ctx context.Context, id domain.SessionID) (policyEvaluation, error) {
	session, ok, err := c.store.GetSession(ctx, id)
	if err != nil || !ok {
		if err == nil {
			return policyEvaluation{reasonCode: "session_not_found"}, nil
		}
		return policyEvaluation{}, err
	}
	if reason := sessionGate(session, c.clock(), c.idleThreshold); reason != "" {
		nonRun := nonRunPolicyFingerprint(session, "", domain.ProjectConfig{}, nil)
		return policyEvaluation{reasonCode: reason, fingerprint: nonRun, nonRunFingerprint: nonRun}, nil
	}
	config, ok, err := c.reviewerConfig(ctx, session)
	if err != nil || !ok {
		if err == nil {
			nonRun := nonRunPolicyFingerprint(session, "", domain.ProjectConfig{}, nil)
			return policyEvaluation{reasonCode: "missing_reviewer_harness", fingerprint: nonRun, nonRunFingerprint: nonRun}, nil
		}
		return policyEvaluation{}, err
	}
	harness := effectiveReviewerHarness(session, config)
	if harness == "" {
		nonRun := nonRunPolicyFingerprint(session, "", config, nil)
		return policyEvaluation{reasonCode: "missing_reviewer_harness", fingerprint: nonRun, nonRunFingerprint: nonRun}, nil
	}
	prs, err := c.store.ListPRsBySession(ctx, id)
	if err != nil {
		return policyEvaluation{}, err
	}
	runs, err := c.store.ListReviewRunsBySession(ctx, id)
	if err != nil {
		return policyEvaluation{}, err
	}
	nonRun := nonRunPolicyFingerprint(session, harness, config, prs)
	fp := policyFingerprint(nonRun, runs)
	harnessRuns := make([]domain.ReviewRun, 0, len(runs))
	hasRunning := reviewcore.HasRunningRun(runs, harness)
	for _, run := range runs {
		if run.Harness == harness || run.Harness == "" {
			harnessRuns = append(harnessRuns, run)
		}
	}
	states := reviewcore.PlanAuto(prs, harnessRuns)
	if len(states) == 0 {
		return policyEvaluation{harness: harness, prs: prs, reasonCode: "no_pr", fingerprint: fp}, nil
	}
	eligible := false
	reason := "planner_ineligible"
	for _, state := range states {
		switch state.Status {
		case reviewcore.ReviewStateRunning:
			reason = "review_running"
		case reviewcore.ReviewStateUpToDate:
			reason = "already_approved"
		case reviewcore.ReviewStateChangesRequested:
			reason = "changes_requested_same_sha"
		case reviewcore.ReviewStateIneligible:
			reason = ineligibleReason(prs, state.PRURL)
		case reviewcore.ReviewStateNeedsReview:
			if blocked := existingHeadReason(harnessRuns, state.PRURL, state.TargetSHA); blocked != "" {
				reason = blocked
				continue
			}
			eligible = true
		}
	}
	return policyEvaluation{
		harness:           harness,
		prs:               prs,
		eligible:          eligible,
		hasRunning:        hasRunning,
		reasonCode:        reason,
		fingerprint:       fp,
		nonRunFingerprint: nonRun,
		triggerKey:        triggerStreakKey(session, harness, config, prs),
	}, nil
}

// triggerStreakKey leaves out activity: a worker that goes busy and idle again
// must not earn a fresh set of retries for the same heads.
func triggerStreakKey(session domain.SessionRecord, harness domain.ReviewerHarness, config domain.ProjectConfig, prs []domain.PullRequest) string {
	session.Activity.State, session.Activity.LastActivityAt = "", time.Time{}
	return nonRunPolicyFingerprint(session, harness, config, prs)
}

// EvaluateSession evaluates one worker against the current project, activity,
// PR, and review-run facts.
func (c *Coordinator) EvaluateSession(ctx context.Context, id domain.SessionID) (Result, error) {
	eval, err := c.evaluatePolicy(ctx, id)
	if err != nil {
		c.recordDecision(id, eval.fingerprint, Decision{
			Code:        "error",
			Reason:      sanitizeTriggerError(err),
			IsError:     true,
			EvaluatedAt: c.clock(),
		})
		return Result{}, err
	}
	if !eval.eligible && !eval.hasRunning {
		c.recordSkipUnlessTriggerFailed(id, eval.fingerprint, Decision{
			Code:        eval.reasonCode,
			Reason:      humanDecisionReason(eval.reasonCode),
			IsError:     isDecisionError(eval.reasonCode),
			EvaluatedAt: c.clock(),
		})
		return Result{Reason: eval.reasonCode}, nil
	}
	if c.publishPausedTrigger(id, eval.triggerKey, eval.fingerprint) {
		return Result{Reason: "trigger_paused"}, nil
	}
	resetGen := c.resetGeneration(id)
	result, err := c.reviews.TriggerAuto(ctx, id, eval.harness)
	if err != nil {
		if internalTriggerFailure(err) {
			sentryobs.CaptureBackground(context.WithoutCancel(ctx), err, "autoreview", "auto_review_trigger", map[string]string{"agent": string(eval.harness)})
		}
		fp := eval.fingerprint
		if postEval, postErr := c.evaluatePolicy(ctx, id); postErr == nil && postEval.fingerprint != "" && postEval.nonRunFingerprint == eval.nonRunFingerprint {
			fp = postEval.fingerprint
		}
		if paused := c.recordTriggerFailure(id, eval.triggerKey, fp, sanitizeTriggerError(err), resetGen); paused != nil {
			c.logger.Warn("auto-review: paused after repeated failed starts", "session_id", id, "failures", paused.count, "err", err)
		}
		return Result{}, errors.Errorf("trigger auto review for %s: %w", id, err)
	}
	if result.SkipReason != "" {
		c.recordDecision(id, eval.fingerprint, Decision{
			Code:        result.SkipReason,
			Reason:      humanDecisionReason(result.SkipReason),
			EvaluatedAt: c.clock(),
		})
		return Result{Reason: result.SkipReason}, nil
	}
	c.clearTriggerFailures(id)
	if !result.Created {
		reason := triggerResultReason(eval.prs, result, eval.harness)
		c.recordDecision(id, eval.fingerprint, Decision{
			Code:        reason,
			Reason:      humanDecisionReason(reason),
			EvaluatedAt: c.clock(),
		})
		return Result{Reason: reason}, nil
	}
	c.recordDecision(id, eval.fingerprint, Decision{
		Code:        "triggered",
		Reason:      humanDecisionReason("triggered"),
		EvaluatedAt: c.clock(),
	})
	return Result{Triggered: true, Reason: "triggered"}, nil
}

// InspectSession returns the most recent diagnostic auto-review decision for a
// session, re-deriving policy state whenever the session fingerprint changes.
func (c *Coordinator) InspectSession(ctx context.Context, id domain.SessionID) (Decision, bool, error) {
	for attempt := 0; attempt < 3; attempt++ {
		c.mu.RLock()
		beforeGen := c.decisions[id].generation
		c.mu.RUnlock()

		eval, err := c.evaluatePolicy(ctx, id)
		if err != nil {
			return Decision{}, false, err
		}
		if eval.reasonCode == "session_not_found" {
			c.deleteDecision(id)
			return Decision{}, false, nil
		}
		if eval.reasonCode == "terminated" {
			c.deleteDecision(id)
			return Decision{
				Code:        "terminated",
				Reason:      humanDecisionReason("terminated"),
				EvaluatedAt: c.clock(),
			}, true, nil
		}

		c.mu.Lock()
		if c.decisions == nil {
			c.decisions = make(map[domain.SessionID]recordedDecision)
		}
		rec, hasRec := c.decisions[id]
		if hasRec && rec.generation != beforeGen && attempt < 2 {
			c.mu.Unlock()
			continue
		}

		if hasRec && rec.fingerprint == eval.fingerprint && (rec.decision.Code == "trigger_failed" ||
			rec.decision.Code == "trigger_paused" && c.pausedTriggerLocked(id, eval.triggerKey) != nil ||
			(eval.eligible || eval.hasRunning) && rec.decision.Code == "triggered") {
			c.mu.Unlock()
			return rec.decision, true, nil
		}
		code := eval.reasonCode
		if eval.eligible {
			if paused := c.pausedTriggerLocked(id, eval.triggerKey); paused != nil {
				d := pausedDecision(paused, c.clock())
				c.generation++
				c.decisions[id] = recordedDecision{decision: d, fingerprint: eval.fingerprint, generation: c.generation}
				c.mu.Unlock()
				return d, true, nil
			}
			code = "eligible_pending_sweep"
		}
		if hasRec && rec.fingerprint == eval.fingerprint && rec.decision.Code == code && !rec.decision.EvaluatedAt.IsZero() {
			c.mu.Unlock()
			return rec.decision, true, nil
		}
		d := Decision{
			Code:        code,
			Reason:      humanDecisionReason(code),
			IsError:     isDecisionError(code),
			EvaluatedAt: c.clock(),
		}
		c.generation++
		c.decisions[id] = recordedDecision{decision: d, fingerprint: eval.fingerprint, generation: c.generation}
		c.mu.Unlock()
		return d, true, nil
	}
	return Decision{}, false, nil
}

func (c *Coordinator) deleteDecision(id domain.SessionID) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.decisions, id)
	delete(c.failures, id)
}

func (c *Coordinator) pruneDecisions(live map[domain.SessionID]struct{}) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for id := range c.decisions {
		if _, ok := live[id]; !ok {
			delete(c.decisions, id)
		}
	}
	for id := range c.failures {
		if _, ok := live[id]; !ok {
			delete(c.failures, id)
		}
	}
	for id := range c.resets {
		if _, ok := live[id]; !ok {
			delete(c.resets, id)
		}
	}
}

// publishPausedTrigger records the pause in force for id and key and reports
// it, or reports false when a start may be attempted. The lookup and the
// decision share one lock, so a reset cannot be undone by a stale pause.
func (c *Coordinator) publishPausedTrigger(id domain.SessionID, key, fp string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	paused := c.pausedTriggerLocked(id, key)
	if paused == nil {
		return false
	}
	if c.decisions == nil {
		c.decisions = make(map[domain.SessionID]recordedDecision)
	}
	c.generation++
	c.decisions[id] = recordedDecision{decision: pausedDecision(paused, c.clock()), fingerprint: fp, generation: c.generation}
	return true
}

// pausedTriggerLocked returns the pause in force for id and key, or nil when a
// start may be attempted. After the cooldown it admits one probe.
func (c *Coordinator) pausedTriggerLocked(id domain.SessionID, key string) *triggerStreak {
	streak := c.failures[id]
	if streak == nil || streak.key != key || streak.pausedAt.IsZero() {
		return nil
	}
	if c.clock().Sub(streak.pausedAt) >= triggerPauseCooldown {
		return nil
	}
	copied := *streak
	return &copied
}

// recordTriggerFailure counts a failed start and publishes its decision in one
// step, and returns the pause it caused, or nil while retries remain. A failed
// probe pauses again at once. A failure from a start that was in flight when
// the streak was reset is dropped, so it cannot restore a cleared decision.
func (c *Coordinator) recordTriggerFailure(id domain.SessionID, key, fp, reason string, resetGen uint64) *triggerStreak {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.resets[id] != resetGen {
		return nil
	}
	if c.failures == nil {
		c.failures = make(map[domain.SessionID]*triggerStreak)
	}
	if c.decisions == nil {
		c.decisions = make(map[domain.SessionID]recordedDecision)
	}
	streak := c.failures[id]
	if streak == nil || streak.key != key {
		streak = &triggerStreak{key: key}
		c.failures[id] = streak
	}
	streak.count++
	streak.reason = reason
	now := c.clock()
	decision := Decision{Code: "trigger_failed", Reason: "Automatic review failed to start: " + reason, IsError: true, EvaluatedAt: now}
	var paused *triggerStreak
	if streak.count >= triggerFailureLimit {
		streak.pausedAt = now
		copied := *streak
		paused = &copied
		decision = pausedDecision(paused, now)
	}
	c.generation++
	c.decisions[id] = recordedDecision{decision: decision, fingerprint: fp, generation: c.generation}
	return paused
}

// ResetTriggerFailures ends a session's failed-start streak and its paused
// decision. The daemon calls it when automatic review is turned off.
func (c *Coordinator) ResetTriggerFailures(id domain.SessionID) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.decisions, id)
	delete(c.failures, id)
	if c.resets == nil {
		c.resets = make(map[domain.SessionID]uint64)
	}
	c.resets[id]++
}

func (c *Coordinator) resetGeneration(id domain.SessionID) uint64 {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.resets[id]
}

func (c *Coordinator) clearTriggerFailures(id domain.SessionID) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.failures, id)
}

func pausedDecision(streak *triggerStreak, now time.Time) Decision {
	return Decision{
		Code:        "trigger_paused",
		Reason:      fmt.Sprintf("Automatic review paused after %d failed starts: %s. Start a review manually, push a new commit, or turn automatic review off and on to retry sooner.", streak.count, strings.TrimSuffix(streak.reason, ".")),
		IsError:     true,
		EvaluatedAt: now,
	}
}

func triggerFailureCode(code string) bool {
	return code == "trigger_failed" || code == "trigger_paused"
}

// internalTriggerFailure reports a start that failed inside AO, not one refused
// for the worker's own state (no PR, an agent that is not installed).
func internalTriggerFailure(err error) bool {
	return !errors.Is(err, reviewcore.ErrInvalid) && !errors.Is(err, reviewcore.ErrNotFound) &&
		!errors.Is(err, reviewcore.ErrConflict) && !errors.Is(err, ports.ErrAgentBinaryNotFound) &&
		!errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded)
}

func (c *Coordinator) recordSkipUnlessTriggerFailed(id domain.SessionID, fp string, d Decision) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.decisions == nil {
		c.decisions = make(map[domain.SessionID]recordedDecision)
	}
	if rec, ok := c.decisions[id]; ok && rec.fingerprint == fp && triggerFailureCode(rec.decision.Code) {
		return
	}
	c.generation++
	c.decisions[id] = recordedDecision{decision: d, fingerprint: fp, generation: c.generation}
}

func (c *Coordinator) recordDecision(id domain.SessionID, fp string, d Decision) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.decisions == nil {
		c.decisions = make(map[domain.SessionID]recordedDecision)
	}
	c.generation++
	c.decisions[id] = recordedDecision{decision: d, fingerprint: fp, generation: c.generation}
}

func triggerResultReason(prs []domain.PullRequest, result reviewcore.TriggerResult, harness domain.ReviewerHarness) string {
	for _, state := range result.Reviews {
		if state.Status == reviewcore.ReviewStateRunning {
			return "review_running"
		}
	}
	if reviewcore.HasRunningRun(result.Runs, harness) {
		return "review_running"
	}
	runs := make([]domain.ReviewRun, 0, len(result.Runs))
	for _, run := range result.Runs {
		if run.Harness == harness || run.Harness == "" {
			runs = append(runs, run)
		}
	}
	for _, pr := range prs {
		if blocked := existingHeadReason(runs, pr.URL, pr.HeadSHA); blocked != "" {
			return blocked
		}
	}
	return "planner_up_to_date"
}

func existingHeadReason(runs []domain.ReviewRun, prURL, targetSHA string) string {
	failedAutoRuns := 0
	for _, run := range runs {
		if run.PRURL != prURL || run.TargetSHA != targetSHA {
			continue
		}
		if run.Status.IsActive() {
			return "review_running"
		}
		if run.Status == domain.ReviewRunCancelled {
			return "cancelled_same_sha"
		}
		if run.Verdict == domain.VerdictApproved {
			return "already_approved"
		}
		if run.Verdict == domain.VerdictChangesRequested {
			return "changes_requested_same_sha"
		}
		if run.Status == domain.ReviewRunFailed && !run.FailureReason.AutoRetryable() {
			// A failed preflight needs a person; an unconfirmed cancel may still
			// have a reviewer working. Neither is retried automatically.
			return "failed_not_retryable"
		}
		if run.Status == domain.ReviewRunFailed && run.TriggerSource == domain.ReviewTriggerAuto {
			failedAutoRuns++
		}
	}
	if failedAutoRuns >= autoReviewFailedRetryLimit {
		return "failed_same_sha_retry_limit"
	}
	return ""
}

// reviewerConfig is the reviewer config a worker's review resolves from: its
// project's, or an empty config for standalone workers so explicit session
// reviewer settings still apply.
func (c *Coordinator) reviewerConfig(ctx context.Context, session domain.SessionRecord) (domain.ProjectConfig, bool, error) {
	if session.ProjectID == "" {
		return domain.ProjectConfig{}, true, nil
	}
	project, found, err := c.store.GetProject(ctx, string(session.ProjectID))
	if err != nil || !found {
		return domain.ProjectConfig{}, false, err
	}
	return project.Config, true, nil
}

func effectiveReviewerHarness(session domain.SessionRecord, config domain.ProjectConfig) domain.ReviewerHarness {
	if session.ReviewerHarness != "" {
		return session.ReviewerHarness
	}
	return config.ResolveReviewerHarness(session.Harness)
}

func ineligibleReason(prs []domain.PullRequest, url string) string {
	for _, pr := range prs {
		if pr.URL != url {
			continue
		}
		switch {
		case pr.Draft:
			return "draft_pr"
		case pr.Merged:
			return "merged_pr"
		case pr.Closed:
			return "closed_pr"
		case pr.HeadSHA == "":
			return "missing_head_sha"
		default:
			return "planner_ineligible"
		}
	}
	return "planner_ineligible"
}

func sessionGate(session domain.SessionRecord, now time.Time, threshold time.Duration) string {
	if session.IsTerminated {
		return "terminated"
	}
	if !session.AutoReviewEnabled {
		return "disabled"
	}
	if session.Kind != domain.KindWorker {
		return "not_worker"
	}
	if session.Activity.State != domain.ActivityIdle {
		return "not_idle"
	}
	if session.Activity.LastActivityAt.IsZero() || now.Sub(session.Activity.LastActivityAt) < threshold {
		return "idle_threshold_not_met"
	}
	return ""
}

// Sweep evaluates every live session, isolating per-session failures.
func (c *Coordinator) Sweep(ctx context.Context) error {
	sessions, err := c.store.ListLiveSessions(ctx)
	if err != nil {
		return err
	}
	live := make(map[domain.SessionID]struct{}, len(sessions))
	for _, session := range sessions {
		if reason := sessionGate(session, c.clock(), c.idleThreshold); reason != "" {
			if reason == "terminated" {
				c.deleteDecision(session.ID)
				continue
			}
			if reason == "disabled" {
				c.clearTriggerFailures(session.ID)
			}
			if session.Kind == domain.KindWorker {
				live[session.ID] = struct{}{}
				c.recordDecision(session.ID, nonRunPolicyFingerprint(session, "", domain.ProjectConfig{}, nil), Decision{
					Code:        reason,
					Reason:      humanDecisionReason(reason),
					EvaluatedAt: c.clock(),
				})
			}
			continue
		}
		live[session.ID] = struct{}{}
		if _, err := c.EvaluateSession(ctx, session.ID); err != nil {
			c.logger.Error("auto-review: evaluate session failed", "session_id", session.ID, "err", err)
		}
	}
	c.pruneDecisions(live)
	return nil
}

// Start evaluates persisted session and PR facts on the configured cadence
// until ctx is cancelled.
func (c *Coordinator) Start(ctx context.Context) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(c.sweepInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if err := c.Sweep(ctx); err != nil {
					c.logger.Error("auto-review: sweep failed", "err", err)
				}
			}
		}
	}()
	return done
}

func nonRunPolicyFingerprint(session domain.SessionRecord, harness domain.ReviewerHarness, config domain.ProjectConfig, prs []domain.PullRequest) string {
	var b strings.Builder
	b.WriteString(string(harness))
	b.WriteByte('|')
	b.WriteString(session.ReviewerConfig.Model)
	b.WriteByte(':')
	b.WriteString(session.ReviewerConfig.Mode)
	b.WriteByte(':')
	b.WriteString(session.ReviewerConfig.Effort)
	b.WriteByte(':')
	b.WriteString(string(session.ReviewerConfig.Permissions))
	for _, r := range config.Reviewers {
		b.WriteByte('|')
		b.WriteString(string(r.Harness))
		b.WriteByte(':')
		b.WriteString(r.AgentConfig.Model)
		b.WriteByte(':')
		b.WriteString(r.AgentConfig.Mode)
		b.WriteByte(':')
		b.WriteString(r.AgentConfig.Effort)
		b.WriteByte(':')
		b.WriteString(string(r.AgentConfig.Permissions))
	}
	if len(config.Reviewers) == 0 {
		inheritedHarness, inherited := config.DefaultWorkerReviewer()
		b.WriteString("|inherited:")
		b.WriteString(string(inheritedHarness))
		b.WriteByte(':')
		b.WriteString(inherited.Model)
		b.WriteByte(':')
		b.WriteString(inherited.Effort)
	}
	b.WriteByte('|')
	if session.AutoReviewEnabled {
		b.WriteByte('1')
	} else {
		b.WriteByte('0')
	}
	b.WriteByte('|')
	b.WriteString(string(session.Activity.State))
	b.WriteByte('|')
	b.WriteString(session.Activity.LastActivityAt.UTC().Format(time.RFC3339Nano))
	for _, pr := range prs {
		b.WriteByte('|')
		b.WriteString(pr.URL)
		b.WriteByte('@')
		b.WriteString(pr.HeadSHA)
		if pr.Draft {
			b.WriteString(":draft")
		}
		if pr.Merged {
			b.WriteString(":merged")
		}
		if pr.Closed {
			b.WriteString(":closed")
		}
	}
	return b.String()
}

func policyFingerprint(nonRun string, runs []domain.ReviewRun) string {
	var b strings.Builder
	b.WriteString(nonRun)
	for _, run := range runs {
		b.WriteByte('|')
		b.WriteString(run.ID)
		b.WriteByte(':')
		b.WriteString(string(run.Status))
		b.WriteByte(':')
		b.WriteString(string(run.Verdict))
		b.WriteByte(':')
		b.WriteString(run.TargetSHA)
	}
	return b.String()
}

func isDecisionError(code string) bool {
	return code == "missing_reviewer_harness" || triggerFailureCode(code) || code == "error"
}

func humanDecisionReason(code string) string {
	switch code {
	case "disabled":
		return "Auto-review is off"
	case "not_worker":
		return "Auto-review applies only to worker sessions"
	case "terminated":
		return "Session is terminated"
	case "not_idle":
		return "Waiting for worker to become idle"
	case "idle_threshold_not_met":
		return "Waiting for idle threshold before starting review"
	case "session_not_found":
		return "Session not found"
	case "missing_reviewer_harness":
		return "No reviewer agent configured"
	case "no_pr":
		return "No open pull request to review"
	case "review_running":
		return "A review is already running"
	case "already_approved":
		return "Current commit is already approved"
	case "changes_requested_same_sha":
		return "Current commit already has changes requested"
	case "cancelled_same_sha":
		return "Automatic review was cancelled for the current commit"
	case "failed_not_retryable":
		return "Last automatic review failed and requires manual retry"
	case "failed_same_sha_retry_limit":
		return "Automatic review retry limit reached for the current commit"
	case "draft_pr":
		return "Pull request is a draft"
	case "merged_pr":
		return "Pull request is already merged"
	case "closed_pr":
		return "Pull request is closed"
	case "missing_head_sha":
		return "Pull request head commit is not available yet"
	case "eligible_pending_sweep":
		return "Waiting for next auto-review check"
	case "triggered":
		return "Automatic review triggered"
	case "trigger_paused":
		return "Automatic review paused after repeated failed starts"
	case "planner_ineligible", "planner_up_to_date":
		return "No eligible pull request changes to review"
	default:
		return "Auto-review skipped (" + code + ")"
	}
}

var (
	urlUserInfoPattern = regexp.MustCompile(`https?://[^/\s:@]+:[^/\s@]+@`)
	authHeaderPattern  = regexp.MustCompile(`(?i)\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]+`)
	prefixedSecret     = regexp.MustCompile(`\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{8,})\b`)
	kvSecretPattern    = regexp.MustCompile(`(?i)\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIAL)[A-Z0-9_]*)\s*=\s*(?:"[^"]*"|'[^']*'|\S+)`)
)

func sanitizeTriggerError(err error) string {
	if err == nil {
		return ""
	}
	msg := strings.ReplaceAll(err.Error(), "\r", " ")
	msg = strings.ReplaceAll(msg, "\n", " ")
	msg = domain.SanitizeControlChars(msg)
	msg = urlUserInfoPattern.ReplaceAllString(msg, "https://[redacted]@")
	msg = authHeaderPattern.ReplaceAllString(msg, "$1 [redacted]")
	msg = prefixedSecret.ReplaceAllString(msg, "[redacted]")
	msg = kvSecretPattern.ReplaceAllString(msg, "$1=[redacted]")
	msg = strings.Join(strings.Fields(msg), " ")
	const maxLen = 200
	if runes := []rune(msg); len(runes) > maxLen {
		msg = string(runes[:maxLen-1]) + "…"
	}
	if msg == "" {
		return "unexpected error"
	}
	return msg
}

// Package review is the daemon's HTTP-facing code-review service boundary. The
// core orchestration lives in internal/review; this layer is the thin contract
// the API controller depends on and delegates to the engine, so the same engine
// can also back a future in-process CLI trigger.
package review

import (
	"context"
	"fmt"
	"log/slog"
	"net/url"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/reqid"
	reviewcore "github.com/aoagents/agent-orchestrator/backend/internal/review"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

// errRunSuperseded marks a run that became terminal before its result arrived.
// SubmitMany treats it as stale input so it cannot strand valid sibling results
// in the same reviewer submission.
var errRunSuperseded = errors.New("review: run is no longer running")

// ErrInvalid and ErrNotFound re-export the engine sentinels so the HTTP
// controller maps service failures to 422/404 without importing the core.
var (
	ErrInvalid              = reviewcore.ErrInvalid
	ErrNotFound             = reviewcore.ErrNotFound
	ErrConflict             = reviewcore.ErrConflict
	ErrReviewAlreadyRunning = reviewcore.ErrReviewAlreadyRunning
	ErrHeadAlreadyReviewed  = reviewcore.ErrHeadAlreadyReviewed
	ErrPROwnedElsewhere     = reviewcore.ErrPROwnedElsewhere
	ErrAgentBinaryNotFound  = ports.ErrAgentBinaryNotFound
)

// reviewErrorKind reduces a trigger failure to a safe category. Raw error text
// can carry repository paths and agent binary locations, so only the kind and a
// stable code ever leave the process.
func reviewErrorKind(err error) string {
	// The engine returns its own sentinels (reviewcore.ErrInvalid / ErrNotFound)
	// and ports.ErrAgentBinaryNotFound, wrapped with %w. Those are mapped to API
	// error kinds only at the HTTP controller boundary, after Trigger has already
	// returned here, so telemetrymeta.ErrorKindAndCode (which only classifies
	// *apierr.Error) would collapse every trigger failure to "internal" and the
	// field could never say why a trigger failed. Classify the sentinels first.
	switch {
	case errors.Is(err, reviewcore.ErrInvalid):
		return "invalid"
	case errors.Is(err, reviewcore.ErrNotFound):
		return "not_found"
	case errors.Is(err, reviewcore.ErrConflict):
		return "conflict"
	case errors.Is(err, ports.ErrAgentBinaryNotFound):
		return "agent_unavailable"
	}
	kind, _ := telemetrymeta.ErrorKindAndCode(err)
	return kind
}

// Manager is the reviews surface the HTTP controller depends on.
type Manager interface {
	RecoverChatReviewers(ctx context.Context) error
	// ReviewerObserver is the review side of the runtime reaper: the reaper
	// probes reviewers serving an in-progress run and this reduces each pass
	// into review-run transitions.
	ReviewerObserver() ports.ReviewerObserver
	TriggerRequested(ctx context.Context, workerID domain.SessionID, req TriggerRequest) (TriggerOutcome, error)
	RequestRereview(ctx context.Context, workerID domain.SessionID, prURL, reviewer string) error
	ResolveReviewComment(ctx context.Context, workerID domain.SessionID, prURL, commentURL string) error
	TriggerAuto(ctx context.Context, workerID domain.SessionID, harness domain.ReviewerHarness) (reviewcore.TriggerResult, error)
	Cancel(ctx context.Context, workerID domain.SessionID) (reviewcore.CancelResult, error)
	TerminateReviewer(ctx context.Context, workerID domain.SessionID, body string) error
	ArchiveReviewer(ctx context.Context, workerID domain.SessionID) error
	TeardownReviewerTerminal(ctx context.Context, workerID domain.SessionID) error
	RestoreReviewer(ctx context.Context, workerID domain.SessionID) error
	SwitchReviewer(ctx context.Context, workerID domain.SessionID, harness domain.ReviewerHarness, config domain.AgentConfig) (reviewcore.SessionReviews, error)
	ApplyReviewActivitySignal(ctx context.Context, reviewSessionID string, signal ActivitySignal) error
	Submit(ctx context.Context, workerID domain.SessionID, runID string, verdict domain.ReviewVerdict, body, githubReviewID string) (domain.ReviewRun, error)
	SubmitMany(ctx context.Context, workerID domain.SessionID, reviews []SubmittedReview) ([]domain.ReviewRun, error)
	List(ctx context.Context, workerID domain.SessionID) (reviewcore.SessionReviews, error)
	UnsubmittedMessages(ctx context.Context, workerID domain.SessionID) ([]domain.UnsubmittedReviewMessage, error)
}

// Service is the API-facing review service. It delegates to the core engine.
type Service struct {
	engine             *reviewcore.Engine
	store              Store
	requester          ports.SCMReviewRequester
	resolver           ports.SCMReviewResolver
	publisher          ports.SCMReviewPublisher
	clock              func() time.Time
	telemetry          ports.EventSink
	codexOperationGate ports.CodexOperationGate
	notifications      reviewNotificationSink
	prRefresher        PRRefresher
	reviewRefresher    ThreadRefresher
	doneNotifier       DoneNotifier
	// engineTrigger indirects the engine's source-tagged trigger so the
	// instrumented path can be exercised without standing up a full engine and
	// its eighteen-method store. Defaulted in New; only tests replace it.
	engineTrigger func(context.Context, domain.SessionID, reviewcore.TriggerOptions) (reviewcore.TriggerResult, error)
}

type reviewNotificationSink interface {
	Notify(context.Context, ports.NotificationIntent) error
}

var _ Manager = (*Service)(nil)

// RecoverChatReviewers restores durable reviewer-owned Chat controllers after
// daemon startup. It is intentionally part of the required manager contract so
// startup wiring cannot silently omit it.
func (s *Service) RecoverChatReviewers(ctx context.Context) error {
	return s.engine.RecoverChatReviewers(ctx)
}

// ReviewerObserver returns the engine as the runtime reaper's reviewer
// observer.
func (s *Service) ReviewerObserver() ports.ReviewerObserver {
	return s.engine
}

// Store is the review_run persistence surface owned by the service submit path.
type Store interface {
	GetReviewByID(ctx context.Context, id string) (domain.Review, bool, error)
	UpdateReviewActivity(ctx context.Context, id string, state domain.ActivityState, agentSessionID, launchID string) (bool, error)
	GetReviewRun(ctx context.Context, id string) (domain.ReviewRun, bool, error)
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	SetSessionAutoInjectReview(ctx context.Context, id domain.SessionID, autoInject bool, updatedAt time.Time) (bool, error)
	TransitionReviewRun(ctx context.Context, id string, from []domain.ReviewRunStatus, to domain.ReviewRunStatus, patch domain.ReviewRunPatch) (bool, error)
	ResubmitReviewRunAfterFailedPublish(ctx context.Context, id, body string, findings []domain.ReviewFinding) (bool, error)
	ClaimReviewRunPublication(ctx context.Context, id string) (bool, error)
	FinishReviewRunPublication(ctx context.Context, id string, state domain.ReviewPublishState, publishError, githubReviewID string) error
	ListPRsBySession(ctx context.Context, id domain.SessionID) ([]domain.PullRequest, error)
	ListPRReviews(ctx context.Context, prURL string) ([]domain.PullRequestReview, error)
	ListPRComments(ctx context.Context, prURL string) ([]domain.PullRequestComment, error)
	// MarkPRReviewThreadResolved records a thread resolved along with all its
	// comments; the PR summary reads a thread's state from the thread row.
	MarkPRReviewThreadResolved(ctx context.Context, prURL, threadID string) error
	ListUnsubmittedReviewMessages(ctx context.Context, id domain.SessionID) ([]domain.UnsubmittedReviewMessage, error)
}

// PRRefresher fetches one pull request fresh from its provider and records it
// on the worker session. It attaches a PR the session does not track yet, but
// never takes one over from another active session.
type PRRefresher interface {
	RefreshPR(ctx context.Context, workerID domain.SessionID, prURL string) error
}

// BranchPRFinder finds open PRs from the worker's own branch that AO does not
// track yet, so a review requested right after opening a PR can attach it
// instead of failing until the SCM observer's next poll.
type BranchPRFinder interface {
	FindBranchPRs(ctx context.Context, workerID domain.SessionID) (BranchPRs, error)
}

// BranchPRs are the open PR URLs a branch lookup found, split by who opened
// them.
type BranchPRs struct {
	// Own are the PRs opened by the account AO is signed in with.
	Own []string
	// OtherAuthor are the PRs another account opened on the same branch; they
	// are attached only when named with --pr.
	OtherAuthor []string
}

// prRefreshTimeout bounds the provider fetch a trigger waits for before
// falling back to the PR facts AO already has.
const prRefreshTimeout = 10 * time.Second

const reviewPublishTimeout = 20 * time.Second

// Option customizes the review service.
type Option func(*Service)

// WithPRRefresher refreshes a worker's PRs from the provider before a
// requested review, so the pass covers the commit actually on the PR.
func WithPRRefresher(r PRRefresher) Option {
	return func(s *Service) { s.prRefresher = r }
}

// ThreadRefresher asks SCM observation to read one PR's review threads now
// rather than on its next scheduled poll. It must not block.
type ThreadRefresher interface {
	RequestReviewRefresh(prURL string)
}

// WithThreadRefresher refreshes a PR's review threads as soon as an AO review
// posted to the provider is submitted, so its comments reach the worker
// without waiting for the poller to notice them.
func WithThreadRefresher(r ThreadRefresher) Option {
	return func(s *Service) { s.reviewRefresher = r }
}

// DoneNotifier sends the requesting session its pending "review done" messages.
// Lifecycle owns delivery so the message follows forwarded review comments.
type DoneNotifier interface {
	DeliverReviewDoneNotices(ctx context.Context, workerID domain.SessionID) error
}

// WithReviewDoneNotifier tells the worker right away when a pass it is owed a
// message for ends here (submit or cancel). Other endings are picked up by
// the notifier's own sweep.
func WithReviewDoneNotifier(n DoneNotifier) Option {
	return func(s *Service) { s.doneNotifier = n }
}

// WithClock overrides the service clock for tests.
func WithClock(clock func() time.Time) Option {
	return func(s *Service) { s.clock = clock }
}

// WithReviewRequester wires provider-backed re-review requests.
func WithReviewRequester(requester ports.SCMReviewRequester) Option {
	return func(s *Service) { s.requester = requester }
}

// WithReviewPublisher lets the daemon post submitted reviews to the PR with its
// own credentials, so a reviewer needs no write access.
func WithReviewPublisher(publisher ports.SCMReviewPublisher) Option {
	return func(s *Service) { s.publisher = publisher }
}

// WithReviewResolver wires provider-backed review-thread resolution.
func WithReviewResolver(resolver ports.SCMReviewResolver) Option {
	return func(s *Service) { s.resolver = resolver }
}

// WithTelemetry records review outcomes.
//
// Code review is a headline feature with no telemetry at all, so there is no way
// to answer whether reviewers are used, whether they approve or request changes,
// or how long a pass takes. Optional so the service still works unwired, which
// is how every existing test constructs it.
func WithTelemetry(sink ports.EventSink) Option {
	return func(s *Service) { s.telemetry = sink }
}

// WithNotificationSink publishes durable review results after their run has
// reached complete. The run id is the dedupe key, so submit retries are safe.
func WithNotificationSink(sink reviewNotificationSink) Option {
	return func(s *Service) { s.notifications = sink }
}

// WithCodexAccountOperationGate prevents new Codex reviewer controllers from
// entering while the device-global Codex credential is changing.
func WithCodexAccountOperationGate(gate ports.CodexOperationGate) Option {
	return func(s *Service) { s.codexOperationGate = gate }
}

// emit reports an event when a sink is wired.
//
// Only enum-like fields are ever passed in. Never the review body, the PR URL,
// or the target SHA: the body is reviewer prose about someone's code, and the URL
// and SHA identify the repository. The daemon's remote allowlist would drop
// unknown keys anyway, but the intent belongs at the call site.
func (s *Service) emit(ctx context.Context, name string, sessionID domain.SessionID, payload map[string]any) {
	if s.telemetry == nil {
		return
	}
	session := sessionID
	s.telemetry.Emit(context.Background(), ports.TelemetryEvent{
		Name:       name,
		Source:     "review_service",
		OccurredAt: s.clock(),
		Level:      ports.TelemetryLevelInfo,
		SessionID:  &session,
		RequestID:  reqid.FromContext(ctx),
		Payload:    payload,
	})
}

// New wraps a core review engine as the API-facing service.
func New(engine *reviewcore.Engine, store Store, opts ...Option) *Service {
	s := &Service{
		engine: engine,
		store:  store,
		clock:  func() time.Time { return time.Now().UTC() },
	}
	for _, opt := range opts {
		opt(s)
	}
	if s.engineTrigger == nil {
		s.engineTrigger = func(ctx context.Context, workerID domain.SessionID, opts reviewcore.TriggerOptions) (reviewcore.TriggerResult, error) {
			return s.engine.TriggerWithOptions(ctx, workerID, opts)
		}
	}
	return s
}

// RequestRereview asks the SCM provider to request another review from reviewer
// on one of the worker session's tracked PRs.
func (s *Service) RequestRereview(ctx context.Context, workerID domain.SessionID, prURL, reviewer string) error {
	reviewer = strings.TrimSpace(strings.TrimPrefix(reviewer, "@"))
	if workerID == "" {
		return errors.Errorf("%w: worker session id is required", ErrInvalid)
	}
	if reviewer == "" {
		return errors.Errorf("%w: reviewer is required", ErrInvalid)
	}
	if s.requester == nil {
		return errors.Errorf("%w: review request provider is unavailable", ErrInvalid)
	}
	prs, err := s.store.ListPRsBySession(ctx, workerID)
	if err != nil {
		return err
	}
	if len(prs) == 0 {
		return errors.Errorf("%w: worker %q has no PR", ErrInvalid, workerID)
	}
	pr, ok := selectRereviewPR(prs, prURL)
	if !ok {
		return errors.Errorf("%w: pull request is not tracked for worker %q", ErrNotFound, workerID)
	}
	if pr.Closed || pr.Merged {
		return errors.Errorf("%w: pull request is not open", ErrInvalid)
	}
	if !reviewerReviewedPR(ctx, s.store, pr.URL, reviewer) {
		return errors.Errorf("%w: reviewer %q has not reviewed this PR", ErrInvalid, reviewer)
	}
	ref, err := reviewRequestRef(pr)
	if err != nil {
		return errors.Errorf("%w: %w", ErrInvalid, err)
	}
	if err := s.requester.RequestReview(ctx, ports.SCMReviewRequest{PR: ref, Reviewer: reviewer}); err != nil {
		if errors.Is(err, ports.ErrSCMNotFound) {
			return errors.Errorf("%w: %w", ErrNotFound, err)
		}
		if errors.Is(err, ports.ErrSCMUnsupported) {
			return errors.Errorf("%w: %w", ErrInvalid, err)
		}
		return err
	}
	s.emit(ctx, "ao.review.rereview_requested", workerID, map[string]any{
		"provider": pr.Provider,
	})
	return nil
}

func selectRereviewPR(prs []domain.PullRequest, prURL string) (domain.PullRequest, bool) {
	want := strings.TrimSpace(prURL)
	if want == "" && len(prs) == 1 {
		return prs[0], true
	}
	for _, pr := range prs {
		if pr.URL == want || pr.HTMLURL == want {
			return pr, true
		}
	}
	return domain.PullRequest{}, false
}

func reviewerReviewedPR(ctx context.Context, store Store, prURL, reviewer string) bool {
	reviews, err := store.ListPRReviews(ctx, prURL)
	if err != nil {
		return false
	}
	for _, review := range reviews {
		if strings.EqualFold(strings.TrimPrefix(strings.TrimSpace(review.Author), "@"), reviewer) {
			return true
		}
	}
	comments, err := store.ListPRComments(ctx, prURL)
	if err != nil {
		return false
	}
	for _, comment := range comments {
		if strings.EqualFold(strings.TrimPrefix(strings.TrimSpace(comment.Author), "@"), reviewer) {
			return true
		}
	}
	return false
}

func reviewRequestRef(pr domain.PullRequest) (ports.SCMPRRef, error) {
	repo := ports.SCMRepo{Provider: pr.Provider, Host: pr.Host, Repo: pr.Repo}
	if repo.Provider == "" {
		repo.Provider = providerFromPRURL(pr.URL)
	}
	if repo.Host == "" {
		repo.Host = hostFromPRURL(pr.URL)
	}
	if repo.Repo != "" {
		parts := strings.SplitN(repo.Repo, "/", 2)
		if len(parts) == 2 {
			repo.Owner = parts[0]
			repo.Name = parts[1]
		}
	}
	if repo.Provider == "github" && (repo.Owner == "" || repo.Name == "") {
		owner, name := githubOwnerRepoFromPRURL(pr.URL)
		repo.Owner, repo.Name = owner, name
		if repo.Repo == "" && owner != "" && name != "" {
			repo.Repo = owner + "/" + name
		}
	}
	if pr.Number <= 0 || repo.Provider == "" || repo.Owner == "" || repo.Name == "" {
		return ports.SCMPRRef{}, errors.Errorf("invalid pull request reference")
	}
	return ports.SCMPRRef{Repo: repo, Number: pr.Number, URL: pr.URL}, nil
}

func providerFromPRURL(raw string) string {
	if strings.Contains(raw, "/-/merge_requests/") {
		return "gitlab"
	}
	if strings.Contains(raw, "/pull/") {
		return "github"
	}
	return ""
}

func hostFromPRURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return u.Hostname()
}

func githubOwnerRepoFromPRURL(raw string) (string, string) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", ""
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) >= 4 && parts[2] == "pull" {
		return parts[0], parts[1]
	}
	return "", ""
}

// ResolveReviewComment resolves the provider review thread that owns the given
// unresolved review comment.
func (s *Service) ResolveReviewComment(ctx context.Context, workerID domain.SessionID, prURL, commentURL string) error {
	commentURL = strings.TrimSpace(commentURL)
	if workerID == "" {
		return errors.Errorf("%w: worker session id is required", ErrInvalid)
	}
	if commentURL == "" {
		return errors.Errorf("%w: comment URL is required", ErrInvalid)
	}
	if s.resolver == nil {
		return errors.Errorf("%w: review resolver provider is unavailable", ErrInvalid)
	}
	prs, err := s.store.ListPRsBySession(ctx, workerID)
	if err != nil {
		return err
	}
	pr, ok := selectRereviewPR(prs, prURL)
	if !ok {
		return errors.Errorf("%w: pull request is not tracked for worker %q", ErrNotFound, workerID)
	}
	comments, err := s.store.ListPRComments(ctx, pr.URL)
	if err != nil {
		return err
	}
	var target domain.PullRequestComment
	for _, comment := range comments {
		if comment.URL == commentURL {
			target = comment
			break
		}
	}
	if target.ThreadID == "" {
		return errors.Errorf("%w: review comment is not tracked for this PR", ErrNotFound)
	}
	if target.Resolved {
		// Already resolved on the provider; make sure the thread row agrees.
		return s.store.MarkPRReviewThreadResolved(ctx, pr.URL, target.ThreadID)
	}
	ref, err := reviewRequestRef(pr)
	if err != nil {
		return errors.Errorf("%w: %w", ErrInvalid, err)
	}
	if err := s.resolver.ResolveReviewThread(ctx, ports.SCMReviewResolveRequest{PR: ref, ThreadID: target.ThreadID}); err != nil {
		if errors.Is(err, ports.ErrSCMNotFound) {
			return errors.Errorf("%w: %w", ErrNotFound, err)
		}
		if errors.Is(err, ports.ErrSCMUnsupported) {
			return errors.Errorf("%w: %w", ErrInvalid, err)
		}
		return err
	}
	// Mark the whole thread, not just this comment: the summary takes a thread's
	// state from its row, so a comment-only mark left the card open until the next poll.
	if err := s.store.MarkPRReviewThreadResolved(ctx, pr.URL, target.ThreadID); err != nil {
		return err
	}
	s.emit(ctx, "ao.review.comment_resolved", workerID, map[string]any{"provider": pr.Provider})
	return nil
}

// TriggerRequest is a client-requested review pass with its same-commit and
// feedback policy.
type TriggerRequest struct {
	Harness domain.ReviewerHarness
	Config  domain.AgentConfig
	// Source is manual (a person) or agent (an AO session through the CLI).
	// Automatic passes come only from the daemon through TriggerAuto.
	RequesterSessionID domain.SessionID
	Source             domain.ReviewTriggerSource
	InterfaceMode      domain.ReviewerInterfaceMode
	// PRURL restricts the pass to one PR, attaching it to the worker first when
	// AO does not track it yet.
	PRURL              string
	RejectReviewedHead bool
	Rerun              bool
	// EnableAutoInject turns on the worker session's review auto-inject once a
	// pass has started, so the reviewer's PR review comments reach the worker.
	EnableAutoInject bool
	// Instructions focus this pass only.
	Instructions string
}

// TriggerOutcome is the trigger result plus whether this request turned the
// session's review auto-inject on.
type TriggerOutcome struct {
	reviewcore.TriggerResult
	AutoInjectEnabled bool
}

// TriggerRequested starts a client-requested review pass.
func (s *Service) TriggerRequested(ctx context.Context, workerID domain.SessionID, req TriggerRequest) (TriggerOutcome, error) {
	source := req.Source
	if source == "" {
		source = domain.ReviewTriggerManual
	}
	if source != domain.ReviewTriggerManual && source != domain.ReviewTriggerAgent {
		return TriggerOutcome{}, errors.Errorf("%w: review trigger source must be %q or %q", ErrInvalid, domain.ReviewTriggerManual, domain.ReviewTriggerAgent)
	}
	if mode := req.InterfaceMode; mode != "" && mode != domain.ReviewerInterfaceChat && mode != domain.ReviewerInterfaceTUI {
		return TriggerOutcome{}, errors.Errorf("%w: unknown reviewer interface mode %q", ErrInvalid, mode)
	}
	if req.Rerun && req.RejectReviewedHead {
		return TriggerOutcome{}, errors.Errorf("%w: rerun cannot be combined with rejecting an already-reviewed head", ErrInvalid)
	}
	if _, err := domain.NormalizeReviewInstructions(req.Instructions); err != nil {
		return TriggerOutcome{}, errors.Errorf("%w: %w", ErrInvalid, err)
	}
	branchLookupFoundNone, err := s.refreshPRs(ctx, workerID, strings.TrimSpace(req.PRURL))
	if err != nil {
		return TriggerOutcome{}, err
	}
	result, err := s.triggerWithOptions(ctx, workerID, reviewcore.TriggerOptions{
		Harness:                 req.Harness,
		Config:                  req.Config,
		Source:                  source,
		RequesterSessionID:      req.RequesterSessionID,
		InterfaceMode:           req.InterfaceMode,
		PRURL:                   strings.TrimSpace(req.PRURL),
		RejectReviewedHead:      req.RejectReviewedHead,
		Rerun:                   req.Rerun,
		BranchPRLookupFoundNone: branchLookupFoundNone,
		Instructions:            req.Instructions,
	})
	if err != nil {
		return TriggerOutcome{}, err
	}
	outcome := TriggerOutcome{TriggerResult: result}
	if !req.EnableAutoInject {
		return outcome, nil
	}
	// Only after a pass exists: a rejected or failed trigger must not change
	// the session's feedback policy. Delivery reads the session's live setting
	// when the result arrives, so turning it on now covers this pass.
	session, ok, err := s.store.GetSession(ctx, workerID)
	if err != nil {
		return TriggerOutcome{}, err
	}
	if !ok {
		return TriggerOutcome{}, errors.Errorf("%w: worker session %q", ErrNotFound, workerID)
	}
	if session.AutoInjectReview {
		return outcome, nil
	}
	updated, err := s.store.SetSessionAutoInjectReview(ctx, workerID, true, s.clock())
	if err != nil {
		return TriggerOutcome{}, errors.Errorf("enable review auto-inject: %w", err)
	}
	outcome.AutoInjectEnabled = updated
	return outcome, nil
}

// refreshPRs fetches the worker's PRs fresh from the provider before a
// requested review, so the pass reviews the commit really on the PR rather than
// whatever the SCM observer last saw. A named PR is attached first when AO does
// not track it yet; failing to fetch it is an error, because there is nothing
// else to review. Refreshing already-tracked PRs is best effort: on failure the
// trigger proceeds with the facts AO has, and its same-commit checks still
// report a push AO has not observed. It reports whether a lookup of the
// worker's branch ran and found no open PR.
func (s *Service) refreshPRs(ctx context.Context, workerID domain.SessionID, prURL string) (bool, error) {
	if s.prRefresher == nil {
		return false, nil
	}
	ctx, cancel := context.WithTimeout(ctx, prRefreshTimeout)
	defer cancel()
	tracked, err := s.store.ListPRsBySession(ctx, workerID)
	if err != nil {
		return false, err
	}
	if prURL == "" && !hasOpenPR(tracked) {
		return s.attachBranchPR(ctx, workerID)
	}
	if prURL != "" {
		known := false
		for _, pr := range tracked {
			if pr.URL == prURL || pr.HTMLURL == prURL {
				known = true
				break
			}
		}
		if err := s.prRefresher.RefreshPR(ctx, workerID, prURL); err != nil && !known {
			return false, err
		} else if err != nil {
			slog.Default().WarnContext(ctx, "review trigger: refresh named PR failed; using stored facts", "session", workerID, "err", err)
		}
		return false, nil
	}
	for _, pr := range tracked {
		if pr.Merged || pr.Closed {
			continue
		}
		if err := s.prRefresher.RefreshPR(ctx, workerID, firstNonEmpty(pr.HTMLURL, pr.URL)); err != nil {
			slog.Default().WarnContext(ctx, "review trigger: refresh PR failed; using stored facts", "session", workerID, "err", err)
		}
	}
	return false, nil
}

// hasOpenPR reports whether any tracked PR is still open. A session whose
// only tracked PRs are closed or merged may have opened a new one on the same
// branch.
func hasOpenPR(prs []domain.PullRequest) bool {
	for _, pr := range prs {
		if !pr.Merged && !pr.Closed {
			return true
		}
	}
	return false
}

// attachBranchPR attaches the one open PR from the worker's branch when AO
// tracks no open PR yet, typically because the PR was opened moments ago. Finding
// nothing leaves the engine to report that no PR is tracked, and is reported
// as true so the engine can say the branch has none; a failed lookup, several
// candidates, and a PR another account opened are reported with the exact
// retry command. Another account's PR is never attached without --pr, the
// same rule the SCM observer follows.
func (s *Service) attachBranchPR(ctx context.Context, workerID domain.SessionID) (bool, error) {
	finder, ok := s.prRefresher.(BranchPRFinder)
	if !ok {
		return false, nil
	}
	found, err := finder.FindBranchPRs(ctx, workerID)
	if err != nil {
		// Nothing is tracked, so the review cannot go ahead; say the lookup
		// failed rather than that the branch has no PR.
		slog.Default().WarnContext(ctx, "review trigger: find PR on worker branch failed", "session", workerID, "err", err)
		return false, errors.Errorf("%w: Orchestrator is not tracking an open PR for worker %q yet and could not look up open PRs from its branch (%w); if you just opened one, run `ao review trigger %s --pr <url>` with that PR's URL", ErrInvalid, workerID, err, workerID)
	}
	switch len(found.Own) {
	case 0:
		if len(found.OtherAuthor) > 0 {
			return false, errors.Errorf("%w: Orchestrator is not tracking an open PR for worker %q yet; found a PR from another author on its branch, which Orchestrator does not attach automatically; to review it anyway, run %s", ErrInvalid, workerID, retryCommands(workerID, found.OtherAuthor))
		}
		return true, nil
	case 1:
		// The PR may have closed since the lookup, seconds ago; say it was
		// found, so a not-found or not-open error does not read as a miss.
		prURL := found.Own[0]
		if err := s.prRefresher.RefreshPR(ctx, workerID, prURL); err != nil {
			return false, errors.Errorf("found PR %s on worker %q's branch but could not attach it: %w; run `ao review trigger %s --pr %s` to try again", prURL, workerID, err, workerID, prURL)
		}
		return false, nil
	}
	return false, errors.Errorf("%w: worker %q has %d open PRs from its branch that Orchestrator does not track yet; name one: %s", ErrInvalid, workerID, len(found.Own), retryCommands(workerID, found.Own))
}

// retryCommands lists the `ao review trigger --pr` command for each URL.
func retryCommands(workerID domain.SessionID, urls []string) string {
	cmds := make([]string, len(urls))
	for i, prURL := range urls {
		cmds[i] = fmt.Sprintf("`ao review trigger %s --pr %s`", workerID, prURL)
	}
	return strings.Join(cmds, ", ")
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// TriggerAuto starts a daemon-initiated review pass.
func (s *Service) TriggerAuto(ctx context.Context, workerID domain.SessionID, harness domain.ReviewerHarness) (reviewcore.TriggerResult, error) {
	return s.triggerWithOptions(ctx, workerID, reviewcore.TriggerOptions{Harness: harness, Source: domain.ReviewTriggerAuto})
}

// triggerWithOptions is the single instrumented trigger path. Every entry
// point routes through it so an automatic pass is never invisible: before
// this, only the manual Trigger emitted, which made auto-review
// indistinguishable from manual review in every downstream funnel even though
// the two answer completely different product questions.
func (s *Service) triggerWithOptions(
	ctx context.Context,
	workerID domain.SessionID,
	opts reviewcore.TriggerOptions,
) (reviewcore.TriggerResult, error) {
	harness, config, source := opts.Harness, opts.Config, opts.Source
	triggeredPayload := map[string]any{"trigger": string(source), "rerun": opts.Rerun}
	if err := config.Validate(); err != nil {
		err = errors.Errorf("%w: reviewer config: %w", ErrInvalid, err)
		s.emit(ctx, "ao.reviews.trigger_failed", workerID, map[string]any{
			"error_kind": reviewErrorKind(err),
			"trigger":    string(source),
		})
		return reviewcore.TriggerResult{}, err
	}
	usesCodex := s.codexReviewUsesCodex(ctx, workerID, harness)
	var release func()
	if usesCodex && s.codexOperationGate != nil {
		var err error
		release, err = s.codexOperationGate.AcquireSharedWait(ctx)
		if err != nil {
			return reviewcore.TriggerResult{}, err
		}
		defer release()
	}
	result, err := s.engineTrigger(ctx, workerID, opts)
	if err != nil {
		kind := reviewErrorKind(err)
		s.emit(ctx, "ao.reviews.trigger_failed", workerID, map[string]any{
			"error_kind": kind,
			"error_type": telemetrymeta.ErrorType(err),
			"trigger":    string(source),
		})
		// A manual or agent trigger answers over HTTP, whose 5xx already
		// reaches Sentry; an automatic one has no request to carry it.
		if kind == "internal" && source == domain.ReviewTriggerAuto {
			sentryobs.CaptureBackground(ctx, err, "review", "review_trigger", map[string]string{"agent": string(harness)})
		}
		return result, err
	}
	if result.Run.Harness != "" {
		triggeredPayload["harness"] = string(result.Run.Harness)
	}
	// A created run or a restarted pass is an actual review. Reused and skipped
	// automatic attempts can recur on every sweep and are not new reviews.
	createdOrRestarted := result.Created || len(result.CreatedRuns) > 0
	if !createdOrRestarted {
		return result, nil
	}
	triggeredPayload["created_runs"] = len(result.CreatedRuns)
	s.emit(ctx, "ao.reviews.triggered", workerID, triggeredPayload)
	return result, nil
}

// Cancel stops the live reviewer pane and marks running review passes as failed.
func (s *Service) Cancel(ctx context.Context, workerID domain.SessionID) (reviewcore.CancelResult, error) {
	result, err := s.engine.Cancel(ctx, workerID)
	if err != nil {
		return result, err
	}
	s.emit(ctx, "ao.reviews.cancelled", workerID, map[string]any{
		"cancelled_runs": len(result.CancelledRuns),
	})
	s.notifyReviewDone(ctx, result.CancelledRuns)
	return result, nil
}

// notifyReviewDone attempts prompt delivery. The durable sweep retries outstanding notices.
func (s *Service) notifyReviewDone(ctx context.Context, runs []domain.ReviewRun) {
	if s.doneNotifier == nil {
		return
	}
	seen := make(map[domain.SessionID]bool)
	for _, run := range runs {
		id := run.RequesterSessionID
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		if err := s.doneNotifier.DeliverReviewDoneNotices(ctx, id); err != nil {
			slog.Default().WarnContext(ctx, "review done notice delivery failed", "session", id, "err", err)
		}
	}
}

// TerminateReviewer hard-destroys the reviewer pane for worker lifecycle
// teardown and marks any running review runs as cancelled.
func (s *Service) TerminateReviewer(ctx context.Context, workerID domain.SessionID, body string) error {
	_, err := s.engine.TerminateReviewer(ctx, workerID, body)
	return err
}

// TeardownReviewerTerminal removes reviewer panes during recovery-oriented
// worker shutdown while preserving review rows and native reviewer session ids.
func (s *Service) TeardownReviewerTerminal(ctx context.Context, workerID domain.SessionID) error {
	return s.engine.TeardownReviewerTerminal(ctx, workerID)
}

// RestoreReviewer relaunches an idle reviewer pane after its worker has been restored.
func (s *Service) RestoreReviewer(ctx context.Context, workerID domain.SessionID) error {
	release, err := s.acquireReviewerCodexAdmission(ctx, workerID, "")
	if err != nil {
		return err
	}
	defer release()
	_, err = s.engine.RestoreReviewer(ctx, workerID)
	return err
}

// SwitchReviewer atomically persists a worker's reviewer preference and returns
// the authoritative post-switch review state.
func (s *Service) SwitchReviewer(ctx context.Context, workerID domain.SessionID, harness domain.ReviewerHarness, config domain.AgentConfig) (reviewcore.SessionReviews, error) {
	release, err := s.acquireReviewerCodexAdmission(ctx, workerID, harness)
	if err != nil {
		return reviewcore.SessionReviews{}, err
	}
	defer release()
	return s.engine.SwitchReviewer(ctx, workerID, harness, config)
}

func (s *Service) codexReviewUsesCodex(ctx context.Context, workerID domain.SessionID, harness domain.ReviewerHarness) bool {
	if harness == domain.ReviewerCodex {
		return true
	}
	if harness != "" {
		return false
	}
	rec, ok, err := s.store.GetSession(ctx, workerID)
	return err == nil && ok && (rec.Harness == domain.HarnessCodex || rec.ReviewerHarness == domain.ReviewerCodex)
}

func (s *Service) acquireReviewerCodexAdmission(ctx context.Context, workerID domain.SessionID, harness domain.ReviewerHarness) (func(), error) {
	if s.codexOperationGate == nil || !s.codexReviewUsesCodex(ctx, workerID, harness) {
		return func() {}, nil
	}
	return s.codexOperationGate.AcquireSharedWait(ctx)
}

// ActivitySignal is reviewer-owned hook metadata.
type ActivitySignal struct {
	Event          string
	State          domain.ActivityState
	AgentSessionID string
	LaunchID       string
}

// ApplyReviewActivitySignal records reviewer-owned hook facts without touching
// the worker session lifecycle row.
func (s *Service) ApplyReviewActivitySignal(ctx context.Context, reviewSessionID string, signal ActivitySignal) error {
	if reviewSessionID == "" {
		return errors.Errorf("%w: review session id is required", ErrInvalid)
	}
	review, ok, err := s.store.GetReviewByID(ctx, reviewSessionID)
	if err != nil {
		return err
	} else if !ok {
		return errors.Errorf("%w: review session %q", ErrNotFound, reviewSessionID)
	}
	if signal.AgentSessionID == "" && signal.State == "" {
		return nil
	}
	updated, err := s.store.UpdateReviewActivity(ctx, reviewSessionID, signal.State, signal.AgentSessionID, signal.LaunchID)
	if err != nil {
		return err
	}
	if !updated {
		// A live reviewer row is reused across launches. Once it carries a launch
		// generation, a delayed hook from an older reviewer must not clobber the
		// replacement's activity state. Treat that as a successful no-op.
		if review.ReviewerLaunchID != "" && signal.LaunchID != review.ReviewerLaunchID {
			return nil
		}
		return errors.Errorf("%w: review session %q", ErrNotFound, reviewSessionID)
	}
	if s.engine != nil && signal.State != "" {
		// Activity is evidence for the run lifecycle, never run state itself.
		review.ReviewerActivityState = signal.State
		if signal.LaunchID != "" {
			review.ReviewerLaunchID = signal.LaunchID
		}
		return s.engine.ObserveReviewActivity(ctx, review, signal.LaunchID, signal.State)
	}
	return nil
}

// SubmittedReview is one review result supplied by the reviewer CLI.
type SubmittedReview struct {
	RunID          string
	Verdict        domain.ReviewVerdict
	Body           string
	Findings       []domain.ReviewFinding
	GithubReviewID string
}

// Submit records a reviewer's result for a specific worker review pass.
func (s *Service) Submit(ctx context.Context, workerID domain.SessionID, runID string, verdict domain.ReviewVerdict, body, githubReviewID string) (domain.ReviewRun, error) {
	runs, err := s.SubmitMany(ctx, workerID, []SubmittedReview{{
		RunID:          runID,
		Verdict:        verdict,
		Body:           body,
		GithubReviewID: githubReviewID,
	}})
	if err != nil {
		return domain.ReviewRun{}, err
	}
	if len(runs) == 0 {
		return domain.ReviewRun{}, errors.Errorf("%w: no review result submitted", ErrInvalid)
	}
	return runs[0], nil
}

// SubmitMany records one reviewer CLI submission containing results for one or
// more PR-scoped runs. Delivery is scoped to the runs in this submission, so a
// missing/stuck result for another PR in the same trigger cannot block feedback.
func (s *Service) SubmitMany(ctx context.Context, workerID domain.SessionID, reviews []SubmittedReview) ([]domain.ReviewRun, error) {
	if workerID == "" {
		return nil, errors.Errorf("%w: worker session id is required", ErrInvalid)
	}
	if len(reviews) == 0 {
		return nil, errors.Errorf("%w: at least one review result is required", ErrInvalid)
	}
	if s.store == nil {
		return nil, errors.Errorf("review service store is not configured")
	}
	// Posting a batch can outlast the request; every outcome must still be recorded and returned.
	submitCtx := context.WithoutCancel(ctx)
	runs := make([]domain.ReviewRun, 0, len(reviews))
	var supersededRunIDs []string
	for _, review := range reviews {
		run, err := s.submitOne(submitCtx, workerID, review)
		if err != nil {
			// A newer trigger or lifecycle cancellation may have made one queued
			// run terminal while the reviewer was working. That run is no longer
			// submittable, but it must not prevent valid siblings from delivery.
			if errors.Is(err, errRunSuperseded) {
				supersededRunIDs = append(supersededRunIDs, review.RunID)
				continue
			}
			return nil, err
		}
		runs = append(runs, run)
	}
	if len(runs) == 0 {
		if len(supersededRunIDs) > 0 {
			return nil, errors.Errorf("%w: no submittable review runs in submission (superseded: %s)", ErrInvalid, strings.Join(supersededRunIDs, ", "))
		}
		return nil, errors.Errorf("%w: no submittable review runs in submission", ErrInvalid)
	}
	s.notifyReviewDone(ctx, runs)
	return runs, nil
}

func (s *Service) submitOne(ctx context.Context, workerID domain.SessionID, review SubmittedReview) (domain.ReviewRun, error) {
	runID := review.RunID
	verdict := review.Verdict
	body := review.Body
	githubReviewID := review.GithubReviewID
	if runID == "" {
		return domain.ReviewRun{}, errors.Errorf("%w: review run id is required", ErrInvalid)
	}
	if !verdict.Valid() {
		return domain.ReviewRun{}, errors.Errorf("%w: verdict must be %q or %q", ErrInvalid, domain.VerdictApproved, domain.VerdictChangesRequested)
	}
	if verdict == domain.VerdictChangesRequested && strings.TrimSpace(body) == "" {
		return domain.ReviewRun{}, errors.Errorf("%w: a changes_requested review requires a body", ErrInvalid)
	}
	run, ok, err := s.store.GetReviewRun(ctx, runID)
	if err != nil {
		return domain.ReviewRun{}, err
	}
	if !ok {
		return domain.ReviewRun{}, errors.Errorf("%w: review run %q", ErrNotFound, runID)
	}
	if run.SessionID != workerID {
		return domain.ReviewRun{}, errors.Errorf("%w: review run %q does not belong to worker %q", ErrInvalid, runID, workerID)
	}

	switch run.Status {
	case domain.ReviewRunLaunching, domain.ReviewRunRunning:
		// A fast reviewer can submit before the trigger records that its prompt
		// was delivered; that submit also proves the delivery.
		session, found, err := s.store.GetSession(ctx, workerID)
		if err != nil {
			return domain.ReviewRun{}, err
		}
		if !found {
			return domain.ReviewRun{}, errors.Errorf("%w: worker session %q", ErrNotFound, workerID)
		}
		now := s.clock()
		publishState := domain.ReviewPublishNone
		switch {
		case githubReviewID != "":
			publishState = domain.ReviewPublishPublished
		case s.publisher != nil && run.Harness.SubmitsOnly():
			publishState = domain.ReviewPublishPending
		}
		patch := domain.ReviewRunPatch{
			Verdict:          verdict,
			Body:             &body,
			GithubReviewID:   &githubReviewID,
			Findings:         review.Findings,
			PublishState:     publishState,
			AutoInjectReview: &session.AutoInjectReview,
			EndedAt:          &now,
		}
		if run.StartedAt == nil {
			patch.StartedAt = &now
		}
		updated, err := s.store.TransitionReviewRun(ctx, run.ID, []domain.ReviewRunStatus{domain.ReviewRunLaunching, domain.ReviewRunRunning}, domain.ReviewRunCompleted, patch)
		if err != nil {
			return domain.ReviewRun{}, err
		}
		if !updated {
			return domain.ReviewRun{}, errors.Errorf("%w: review run %q is not running", errRunSuperseded, runID)
		}
		run.Status = domain.ReviewRunCompleted
		run.EndedAt = &now
		run.Verdict = verdict
		run.Body = body
		run.GithubReviewID = githubReviewID
		run.Findings = review.Findings
		run.PublishState = publishState
		run.AutoInjectReview = session.AutoInjectReview
		if githubReviewID != "" && s.reviewRefresher != nil {
			s.reviewRefresher.RequestReviewRefresh(run.PRURL)
		}
		s.publish(ctx, &run)
		// Only on the real running -> completed transition. Re-submitting an
		// already-completed run returns early below, so telemetry stays idempotent
		// the same way the store does.
		s.emit(ctx, "ao.reviews.submitted", workerID, map[string]any{
			"harness":            string(run.Harness),
			"verdict":            string(verdict),
			"duration_ms":        s.clock().Sub(run.CreatedAt).Milliseconds(),
			"posted_to_provider": run.GithubReviewID != "",
			// Which pass produced this verdict. A manual and an automatic review
			// mean different things about how the feature is being used, and the
			// verdict split between them is the whole question.
			"trigger": string(run.TriggerSource),
			// A size, never the text. Review depth is otherwise unobservable: a
			// changes-requested verdict with a two-line body and one with a full
			// findings list are the same event without it.
			"body_bytes": len(body),
			// Whether the session policy will let this result reach the worker at
			// all, recorded at the moment it is snapshotted onto the run.
			"auto_inject": session.AutoInjectReview,
		})
	case domain.ReviewRunCompleted:
		if run.Verdict != verdict {
			return domain.ReviewRun{}, errors.Errorf("%w: review run %q already recorded verdict %q", ErrInvalid, runID, run.Verdict)
		}
		if run.PublishState == domain.ReviewPublishFailed && githubReviewID == "" {
			if body == "" {
				body = run.Body
			}
			if _, err := s.store.ResubmitReviewRunAfterFailedPublish(ctx, run.ID, body, review.Findings); err != nil {
				return domain.ReviewRun{}, err
			}
			run.PublishState, run.PublishError = domain.ReviewPublishPending, ""
			s.publish(ctx, &run)
			break
		}
		if body != "" && body != run.Body {
			return domain.ReviewRun{}, errors.Errorf("%w: review run %q already recorded a different body", ErrInvalid, runID)
		}
		if githubReviewID != "" && githubReviewID != run.GithubReviewID {
			return domain.ReviewRun{}, errors.Errorf("%w: review run %q already recorded GitHub review id %q", ErrInvalid, runID, run.GithubReviewID)
		}
		s.publish(ctx, &run)
	default:
		return domain.ReviewRun{}, errors.Errorf("%w: review run %q is not running", errRunSuperseded, runID)
	}
	s.emitReviewNotification(ctx, run)
	return run, nil
}

// publish posts a run whose publication is pending. Only the caller that claims the
// run posts, and an unclear provider answer is recorded as uncertain instead of
// being retried, so a review is never posted twice.
func (s *Service) publish(ctx context.Context, run *domain.ReviewRun) {
	if s.publisher == nil || run.PublishState != domain.ReviewPublishPending {
		return
	}
	claimed, err := s.store.ClaimReviewRunPublication(ctx, run.ID)
	if err != nil {
		return
	}
	// The stored run may carry a newer submission's body and findings than this caller's.
	stored, ok, err := s.store.GetReviewRun(ctx, run.ID)
	if err == nil && ok {
		*run = stored
	}
	if !claimed {
		return
	}
	state, publishErr, reviewID := domain.ReviewPublishFailed, "could not read the recorded review", ""
	if err == nil && ok {
		state, publishErr, reviewID = s.postReview(ctx, *run)
	}
	if err := s.store.FinishReviewRunPublication(ctx, run.ID, state, publishErr, reviewID); err != nil {
		slog.Warn("record review publication", "run", run.ID, "err", err)
		return
	}
	run.PublishState, run.PublishError = state, publishErr
	if reviewID == "" {
		return
	}
	run.GithubReviewID = reviewID
	if s.reviewRefresher != nil {
		s.reviewRefresher.RequestReviewRefresh(run.PRURL)
	}
}

func (s *Service) postReview(ctx context.Context, run domain.ReviewRun) (domain.ReviewPublishState, string, string) {
	ctx, cancel := context.WithTimeout(ctx, reviewPublishTimeout)
	defer cancel()
	prs, err := s.store.ListPRsBySession(ctx, run.SessionID)
	if err != nil {
		return domain.ReviewPublishFailed, err.Error(), ""
	}
	pr, ok := selectRereviewPR(prs, run.PRURL)
	if !ok {
		return domain.ReviewPublishFailed, "the pull request is not tracked for this worker", ""
	}
	ref, err := reviewRequestRef(pr)
	if err != nil {
		return domain.ReviewPublishFailed, err.Error(), ""
	}
	body := strings.TrimSpace(run.Body)
	if body == "" {
		body = "Approved."
	}
	if !domain.HasReviewRunMarker(body) {
		body += "\n\n" + domain.ReviewRunMarker(run.ID)
	}
	result, err := s.publisher.PublishReview(ctx, ports.SCMReviewPostRequest{PR: ref, CommitID: run.TargetSHA, Body: body, Findings: run.Findings})
	switch {
	case err == nil:
		return domain.ReviewPublishPublished, "", result.ID
	case errors.Is(err, ports.ErrSCMUnsupported):
		return domain.ReviewPublishNone, "", ""
	case errors.Is(err, ports.ErrSCMOutcomeUnknown):
		return domain.ReviewPublishUncertain, err.Error(), ""
	default:
		return domain.ReviewPublishFailed, err.Error(), ""
	}
}

func (s *Service) emitReviewNotification(ctx context.Context, run domain.ReviewRun) {
	if s.notifications == nil {
		return
	}
	session, ok, err := s.store.GetSession(ctx, run.SessionID)
	if err != nil || !ok {
		slog.Default().WarnContext(ctx, "review notification session lookup failed", "session", run.SessionID, "run", run.ID, "err", err)
		return
	}
	intent := ports.NotificationIntent{
		SessionID: session.ID, ProjectID: session.ProjectID, PRURL: run.PRURL,
		SessionDisplayName: session.DisplayName, CreatedAt: s.clock(), SourceKey: "review_run:" + run.ID,
	}
	if run.Verdict == domain.VerdictChangesRequested {
		intent.Type = domain.NotificationReviewChangesRequested
	} else {
		intent.Type = domain.NotificationReviewCompleted
	}
	prs, listErr := s.store.ListPRsBySession(ctx, run.SessionID)
	if listErr == nil {
		for _, pr := range prs {
			if pr.URL == run.PRURL || pr.HTMLURL == run.PRURL {
				intent.PRNumber, intent.PRTitle = pr.Number, pr.Title
				break
			}
		}
	}
	if err := s.notifications.Notify(ctx, intent); err != nil {
		slog.Default().WarnContext(ctx, "review notification failed", "session", run.SessionID, "run", run.ID, "err", err)
	}
}

// List returns a worker's review state.
func (s *Service) List(ctx context.Context, workerID domain.SessionID) (reviewcore.SessionReviews, error) {
	return s.engine.List(ctx, workerID)
}

// UnsubmittedMessages returns reviewer messages that are not review results.
func (s *Service) UnsubmittedMessages(ctx context.Context, workerID domain.SessionID) ([]domain.UnsubmittedReviewMessage, error) {
	return s.store.ListUnsubmittedReviewMessages(ctx, workerID)
}

// ArchiveReviewer retires the reviewer surface while preserving its history.
func (s *Service) ArchiveReviewer(ctx context.Context, workerID domain.SessionID) error {
	return s.engine.ArchiveReviewer(ctx, workerID)
}

package session

import (
	"context"
	"fmt"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var (
	// ErrInvalidPRRef is returned when a claim request does not name a PR/MR URL or positive PR number.
	ErrInvalidPRRef = errors.New("session: invalid pr ref")
	// ErrPRNotFound is returned when the SCM provider has no matching pull request.
	ErrPRNotFound = errors.New("session: pr not found")
	// ErrPRNotOpen is returned when a PR is merged or closed and therefore cannot be claimed.
	// Draft PRs are open work and remain claimable.
	ErrPRNotOpen = errors.New("session: pr not open")
	// ErrSCMUnavailable is returned when live SCM facts cannot be fetched.
	ErrSCMUnavailable = errors.New("session: scm unavailable")
	// ErrProjectMismatch is returned when the PR repository does not match the session project repository.
	ErrProjectMismatch = errors.New("session: pr project mismatch")
	// ErrSessionNotClaimable is returned when a session is not allowed to claim a PR.
	ErrSessionNotClaimable = errors.New("session: not claimable")
	// ErrSessionNoWorkspace is returned when a session has no workspace path to associate with PR work.
	ErrSessionNoWorkspace = errors.New("session: no workspace")
	// ErrPRNotOpenedBySession is returned when a PR a session's command reported opening cannot be one it opened.
	ErrPRNotOpenedBySession = errors.New("session: pr not opened by session")
)

// ClaimPROptions controls PR claim conflict behavior.
type ClaimPROptions struct {
	AllowTakeover bool
	// KeepReviewOnly leaves a review-only attachment as it is. A review
	// trigger refreshing an existing PR sets it. Any other claim makes the
	// session the PR's owner (#6810).
	KeepReviewOnly bool
	// ReviewOnly attaches a new review target without a visible ownership interval.
	ReviewOnly bool
	// OpenedBySession marks a PR the session's own command reported opening.
	// One created before the session existed, or authored by another account
	// than the one AO is signed in as, cannot be that PR and is refused with
	// ErrPRNotOpenedBySession.
	OpenedBySession bool
}

// reviewOnlyStore is the optional part of the PR claimer that knows about
// review-only attachments (#6810).
type reviewOnlyStore interface {
	SetPRReviewOnly(ctx context.Context, prURL string, sessionID domain.SessionID, reviewOnly bool) (bool, error)
}

// claimPostingLogin resolves the account the SCM provider is signed in as for
// repo, which is the one AO's reviewer posts with. If unavailable, no-inject
// suppression mutes every author within the review window (#6810).
func (s *Service) claimPostingLogin(repo ports.SCMRepo, prURL string) func(context.Context) (string, error) {
	return func(ctx context.Context) (string, error) {
		resolver, ok := s.scm.(ports.ScopedIdentityResolver)
		if !ok {
			return "", errors.Errorf("the %s provider does not report the signed-in account, needed to keep a --no-inject review on %s from being delivered", repo.Provider, prURL)
		}
		identity, err := resolver.AuthenticatedIdentityForProvider(ctx, repo.Provider, repo.Host)
		return identity.Login, err
	}
}

// ClaimPRResult is the session PR read model returned after a claim.
type ClaimPRResult struct {
	PRs                []domain.PRFacts
	BranchChanged      bool
	TakenOverFrom      []domain.SessionID
	DonorWasTerminated bool
}

// ListPRs returns all PRs currently owned by a session, ordered for display.
func (s *Service) ListPRs(ctx context.Context, id domain.SessionID) ([]domain.PRFacts, error) {
	_, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return nil, errors.Errorf("get %s: %w", id, err)
	}
	if !ok {
		return nil, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return s.listPRFacts(ctx, id)
}

// ClaimPR attaches a live pull request (GitHub PR or GitLab MR) to a worker session and persists the current SCM facts atomically.
func (s *Service) ClaimPR(ctx context.Context, id domain.SessionID, ref string, opts ClaimPROptions) (ClaimPRResult, error) {
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return ClaimPRResult{}, errors.Errorf("get %s: %w", id, err)
	}
	if !ok {
		return ClaimPRResult{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if rec.IsTerminated {
		return ClaimPRResult{}, sessionmanagerAPIError("SESSION_TERMINATED", "Session is terminated")
	}
	if rec.Kind == domain.KindOrchestrator || rec.Kind == domain.KindSubagent {
		return ClaimPRResult{}, ErrSessionNotClaimable
	}
	if strings.TrimSpace(rec.Metadata.WorkspacePath) == "" {
		return ClaimPRResult{}, ErrSessionNoWorkspace
	}
	var claimOrigin string
	var requireRepository func(prURL string) error
	project, ok, err := s.store.GetProject(ctx, string(rec.ProjectID))
	if err != nil {
		return ClaimPRResult{}, errors.Errorf("project %s: %w", rec.ProjectID, err)
	}
	if !ok {
		return ClaimPRResult{}, apierr.Invalid("PROJECT_NOT_RESOLVABLE", "Project is not registered or has no repo — register it with `ao project add`", nil)
	}
	if project.Kind.WithDefault() == domain.ProjectKindScratch {
		return ClaimPRResult{}, ErrSessionNotClaimable
	}
	if err := project.Config.ValidateCanonicalRepository(project.RepoOriginURL); err != nil {
		return ClaimPRResult{}, apierr.Invalid("INVALID_PROJECT_CONFIG", err.Error(), nil)
	}
	claimOrigin = firstNonEmpty(project.Config.CanonicalRepoURL, project.RepoOriginURL)
	requireRepository = func(prURL string) error { return s.requireProjectPRRepository(ctx, project, prURL) }
	prURL, number, err := normalizePRRef(ref, claimOrigin)
	if err != nil {
		return ClaimPRResult{}, err
	}
	if err := requireRepository(prURL); err != nil {
		return ClaimPRResult{}, err
	}
	if s.scm == nil || s.prClaimer == nil {
		return ClaimPRResult{}, ErrSCMUnavailable
	}
	repo, err := scmRepoForClaim(prURL)
	if err != nil {
		return ClaimPRResult{}, err
	}
	refSpec := ports.SCMPRRef{Repo: repo, Number: number, URL: prURL}
	obs, err := s.fetchClaimObservation(ctx, refSpec)
	if err != nil {
		s.recordClaimed(ctx, id, domain.PullRequest{URL: prURL, Number: number}, actionStatusForError(err), err)
		return ClaimPRResult{}, err
	}
	if obs.PR.Number == 0 {
		obs.PR.Number = number
	}
	if obs.PR.URL == "" {
		obs.PR.URL = prURL
	}
	// Draft PRs are still open work: workers must be able to claim them without
	// first marking the PR ready for review. Only terminal states are rejected;
	// the draft fact itself is preserved on the persisted PR row below.
	if obs.PR.Merged || obs.PR.Closed {
		s.recordClaimed(ctx, id, domain.PullRequest{URL: prURL, Number: number, Title: obs.PR.Title}, domain.ActivityStatusFailed, ErrPRNotOpen)
		return ClaimPRResult{}, ErrPRNotOpen
	}
	if opts.OpenedBySession && !s.couldHaveOpened(ctx, rec, repo, obs.PR) {
		return ClaimPRResult{}, ErrPRNotOpenedBySession
	}
	reviewMode, err := s.enrichClaimReviews(ctx, refSpec, &obs)
	if err != nil {
		s.recordClaimed(ctx, id, domain.PullRequest{URL: prURL, Number: number, Title: obs.PR.Title}, actionStatusForError(err), err)
		return ClaimPRResult{}, err
	}
	now := s.clock().UTC()
	pr, checks, reviews, threads, comments := claimRowsFromSCM(id, obs, reviewMode, now, rec)
	pr.ReviewOnly = opts.ReviewOnly
	if src, ok := s.prClaimer.(domain.NoInjectReviewSource); ok {
		// Rows snapshot the session's auto-inject setting and keep it once
		// stored; a --no-inject AO review on this PR must still never be
		// delivered, so match its rows the same way the SCM observer does.
		if err := domain.SuppressNoInjectAOReviews(ctx, src, s.claimPostingLogin(repo, prURL), pr, now, reviews, comments); err != nil {
			s.recordClaimed(ctx, id, pr, actionStatusForError(err), err)
			return ClaimPRResult{}, err
		}
	}
	reviewOnly, hasReviewOnly := s.prClaimer.(reviewOnlyStore)
	outcome, err := s.prClaimer.ClaimPR(ctx, pr, checks, reviews, threads, comments, reviewMode, opts.AllowTakeover)
	if err != nil {
		s.recordClaimed(ctx, id, pr, actionStatusForError(err), err)
		return ClaimPRResult{}, err
	}
	// The PR has changed hands: tell the previous owner now, before anything
	// below can fail, so it never keeps acting on a PR it no longer owns.
	tookOver := outcome.PreviousOwner != "" && outcome.PreviousOwner != id
	if tookOver && s.prMoved != nil && !outcome.OwnerTerminated {
		s.prMoved(context.WithoutCancel(ctx), outcome.PreviousOwner, id, pr)
	}
	if hasReviewOnly && !opts.KeepReviewOnly && !opts.ReviewOnly {
		if _, err := reviewOnly.SetPRReviewOnly(ctx, pr.URL, id, false); err != nil {
			s.recordClaimed(ctx, id, pr, actionStatusForError(err), err)
			return ClaimPRResult{}, err
		}
	}
	s.recordClaimed(ctx, id, pr, domain.ActivityStatusCompleted, nil)
	// Reconcile immediately rather than waiting for the artifact-output
	// poller's next tick: a session that already produced artifacts must move
	// to pr OutputType (and out of the artifact Kanban placement) with the
	// same latency claiming a PR always had. A reconcile failure must not
	// fail an otherwise-successful claim.
	if s.outputTypeReconciler != nil {
		if err := s.outputTypeReconciler.ReconcileSessionOutputType(ctx, id); err != nil && s.logger != nil {
			s.logger.Warn("claim: reconcile output type failed", "session", id, "err", err)
		}
	}
	prs, err := s.listPRFacts(ctx, id)
	if err != nil {
		return ClaimPRResult{}, err
	}
	prs = claimedFirst(prs, prURL)
	// TODO: implement workspace branch checkout. Until then, leave BranchChanged
	// false and have CLI output report that the workspace was unchanged, without
	// assuming the session was already on the PR branch.
	res := ClaimPRResult{PRs: prs, BranchChanged: false, DonorWasTerminated: outcome.OwnerTerminated}
	if tookOver {
		res.TakenOverFrom = []domain.SessionID{outcome.PreviousOwner}
	}
	return res, nil
}

// createdPRClaimTimeout bounds the background claim of one created PR,
// retries included.
const createdPRClaimTimeout = 45 * time.Second

// createdPRClaimRetryDelays are the waits before a claim is tried again after
// the provider could not be read or did not show the new PR yet.
var createdPRClaimRetryDelays = [...]time.Duration{3 * time.Second, 10 * time.Second}

// ClaimCreatedPRs attaches the pull requests a session's agent just opened,
// as read from a successful `gh pr create` or `glab mr create`. It returns at
// once and claims in the background, so neither a chat event nor an agent hook
// waits on the provider.
//
// Each claim is ownership only and never takes a PR from another active
// session: such a PR stays with its owner. A PR older than the session or
// authored by another account is refused, and so is everything a manual claim
// would be refused for, such as a URL outside the session's repositories or a
// PR that is no longer open.
func (s *Service) ClaimCreatedPRs(id domain.SessionID, urls []string) {
	if id == "" || len(urls) == 0 {
		return
	}
	urls = slices.Clone(urls)
	work := func() {
		for _, prURL := range urls {
			s.claimCreatedPR(id, prURL)
		}
	}
	if s.runBackground != nil {
		s.runBackground(work)
		return
	}
	go work()
}

// couldHaveOpened applies the rule the SCM observer attributes PRs under to a
// PR a session's command reported opening: created no earlier than the
// session, and authored by the account AO is signed in as. It guards against
// output that names other PRs, such as a listing run in the same command. A
// fact the provider did not report, or an account that cannot be resolved,
// refuses nothing.
func (s *Service) couldHaveOpened(ctx context.Context, rec domain.SessionRecord, repo ports.SCMRepo, pr ports.SCMPRObservation) bool {
	// GitHub reports whole seconds, so the session's creation time is cut to one.
	if !pr.CreatedAtProvider.IsZero() && pr.CreatedAtProvider.Before(rec.CreatedAt.Truncate(time.Second)) {
		return false
	}
	if s.githubIdentity == nil || strings.TrimSpace(pr.Author) == "" {
		return true
	}
	identity, err := s.githubIdentity.AuthenticatedIdentityForProvider(ctx, repo.Provider, repo.Host)
	return err != nil || !identity.Human || strings.TrimSpace(identity.Login) == "" || identity.Authored(pr.Author)
}

func (s *Service) claimCreatedPR(id domain.SessionID, prURL string) {
	// A chat command and an agent hook can report the same PR at once.
	inFlight := string(id) + "\n" + prURL
	if _, running := s.createdPRClaims.LoadOrStore(inFlight, struct{}{}); running {
		return
	}
	defer s.createdPRClaims.Delete(inFlight)
	parent := s.backgroundContext
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithTimeout(parent, createdPRClaimTimeout)
	defer cancel()
	// Already on the session: the SCM observer found it by branch, or the
	// agent claimed it itself. Claiming again would only rewrite its facts.
	if owned, err := s.store.ListPRsBySession(ctx, id); err == nil && slices.ContainsFunc(owned, func(pr domain.PullRequest) bool { return pr.URL == prURL && !pr.ReviewOnly }) {
		return
	}
	_, err := s.ClaimPR(ctx, id, prURL, ClaimPROptions{AllowTakeover: false, OpenedBySession: true})
	for _, wait := range createdPRClaimRetryDelays {
		if !errors.Is(err, ErrSCMUnavailable) && !errors.Is(err, ErrPRNotFound) {
			break
		}
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		}
		if ctx.Err() != nil {
			break
		}
		_, err = s.ClaimPR(ctx, id, prURL, ClaimPROptions{AllowTakeover: false, OpenedBySession: true})
	}
	if s.logger == nil {
		return
	}
	var conflict ports.PRClaimedByActiveSessionError
	switch {
	case err == nil:
		s.logger.Info("claimed the pull request the session created", "session", id, "pr", prURL)
	case errors.As(err, &conflict):
		s.logger.Info("created pull request belongs to another active session; left with it", "session", id, "pr", prURL, "owner", conflict.Owner)
	case errors.Is(err, ErrPRNotOpenedBySession):
		s.logger.Info("reported pull request was not opened by the session; left alone", "session", id, "pr", prURL)
	default:
		s.logger.Warn("could not claim the pull request the session created", "session", id, "pr", prURL, "err", err)
	}
}

func (s *Service) requireProjectPRRepository(ctx context.Context, project domain.ProjectRecord, prURL string) error {
	originErr := requireSameRepo(prURL, project.RepoOriginURL)
	if originErr == nil || (project.Config.CanonicalRepoURL != "" && requireSameRepo(prURL, project.Config.CanonicalRepoURL) == nil) {
		return nil
	}
	if s.sameRenamedGitHubRepo(ctx, prURL, project.RepoOriginURL) {
		return nil
	}
	if project.Kind.WithDefault() != domain.ProjectKindWorkspace {
		return originErr
	}
	repos, err := s.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return errors.Errorf("list workspace repositories for project %s: %w", project.ID, err)
	}
	for _, repo := range repos {
		// A workspace root and local-only children may have no SCM identity.
		// Only registered, parseable origins authorize a child repository;
		// arbitrary checkout remotes never grant claim permission.
		if requireSameRepo(prURL, repo.RepoOriginURL) == nil {
			return nil
		}
	}
	return ErrProjectMismatch
}

// sameRenamedGitHubRepo reports whether GitHub resolves the github.com origin
// and the PR's repository to the same repository id, as it does after the
// origin's owner or name was renamed or transferred. The PR is on the very
// repository the origin's git remote already reaches through GitHub's
// redirect, so this grants no trust beyond the origin itself. Any lookup
// failure, other host, or different id keeps the mismatch.
func (s *Service) sameRenamedGitHubRepo(ctx context.Context, prURL, origin string) bool {
	if s.githubRepos == nil {
		return false
	}
	prHost, prOwner, prRepo, _, err := parsePRURL(prURL)
	if err != nil || !strings.EqualFold(prHost, "github.com") {
		return false
	}
	originID, err := domain.ParseRepositoryIdentity(strings.TrimSpace(origin))
	if err != nil || originID.Host != "github.com" {
		return false
	}
	fromOrigin, err := s.githubRepos.ResolveGitHubRepository(ctx, originID.Namespace, originID.Name)
	if err != nil || fromOrigin.ID == 0 {
		return false
	}
	fromPR, err := s.githubRepos.ResolveGitHubRepository(ctx, prOwner, prRepo)
	if err != nil {
		return false
	}
	return fromPR.ID == fromOrigin.ID
}

func (s *Service) fetchClaimObservation(ctx context.Context, ref ports.SCMPRRef) (ports.SCMObservation, error) {
	batch, err := s.scm.FetchPullRequests(ctx, []ports.SCMPRRef{ref})
	if err != nil {
		if errors.Is(err, ports.ErrSCMNotFound) {
			return ports.SCMObservation{}, ErrPRNotFound
		}
		return ports.SCMObservation{}, errors.Errorf("%w: %w", ErrSCMUnavailable, err)
	}
	if len(batch) == 0 {
		return ports.SCMObservation{}, ErrPRNotFound
	}
	obs := batch[0]
	if errors.Is(obs.Error, ports.ErrSCMNotFound) {
		return ports.SCMObservation{}, ErrPRNotFound
	}
	if !obs.Fetched {
		return ports.SCMObservation{}, ErrSCMUnavailable
	}
	return obs, nil
}

func (s *Service) enrichClaimReviews(ctx context.Context, ref ports.SCMPRRef, obs *ports.SCMObservation) (ports.ReviewWriteMode, error) {
	review, err := s.scm.FetchReviewThreads(ctx, ref)
	if err != nil {
		if errors.Is(err, ports.ErrSCMNotFound) {
			return ports.ReviewWritePreserve, ErrPRNotFound
		}
		// Review thread fetch failed but the PR itself was observed — proceed
		// with ReviewWritePreserve so the claim still succeeds.  Review
		// threads will be retried on the next observer poll.
		if s.logger != nil {
			s.logger.Warn("claim: review thread fetch failed, proceeding without threads",
				"pr", ref.URL,
				"error", err,
			)
		}
		return ports.ReviewWritePreserve, nil
	}
	if review.Decision != "" {
		obs.Review.Decision = review.Decision
	}
	obs.Review.Threads = review.Threads
	obs.Review.Reviews = review.Reviews
	obs.Review.Partial = review.Partial
	if review.Partial {
		return ports.ReviewWriteMerge, nil
	}
	return ports.ReviewWriteReplace, nil
}

func scmRepoForClaim(prURL string) (ports.SCMRepo, error) {
	host, owner, name, _, err := parsePRURL(prURL)
	if err != nil {
		return ports.SCMRepo{}, ErrInvalidPRRef
	}
	return ports.SCMRepo{Provider: providerKey(host), Host: host, Owner: owner, Name: name, Repo: owner + "/" + name}, nil
}

// providerKey maps a hostname to the normalized provider key used by the
// multi-provider dispatcher. GitHub hosts return "github"; everything else is
// treated as GitLab to match the multi-provider's registration order.
func providerKey(host string) string {
	return domain.RepositoryProvider(host)
}

func claimRowsFromSCM(sessionID domain.SessionID, obs ports.SCMObservation, reviewMode ports.ReviewWriteMode, now time.Time, sessionRecord domain.SessionRecord) (domain.PullRequest, []domain.PullRequestCheck, []domain.PullRequestReview, []domain.PullRequestReviewThread, []domain.PullRequestComment) {
	observedAt := obs.ObservedAt
	if observedAt.IsZero() {
		observedAt = now
	}
	// Review completeness follows the claim's own review fetch: a preserved
	// (failed) review fetch passes a zero ReviewObservedAt so the upsert keeps
	// the stored pair instead of publishing claim-time certainty it does not
	// have. enrichClaimReviews fills obs.Review.Partial only on success.
	reviewObservedAt := time.Time{}
	reviewPartial := false
	if reviewMode != ports.ReviewWritePreserve {
		reviewObservedAt = observedAt
		reviewPartial = obs.Review.Partial
	}
	pr := domain.PullRequest{
		URL:                      firstNonEmpty(obs.PR.URL, obs.PR.HTMLURL),
		SessionID:                sessionID,
		Number:                   obs.PR.Number,
		Draft:                    obs.PR.Draft,
		Merged:                   obs.PR.Merged,
		Closed:                   obs.PR.Closed,
		CI:                       domain.CIState(firstNonEmpty(obs.CI.Summary, string(domain.CIUnknown))),
		Review:                   domain.ReviewDecision(firstNonEmpty(obs.Review.Decision, string(domain.ReviewNone))),
		Mergeability:             domain.Mergeability(firstNonEmpty(obs.Mergeability.State, string(domain.MergeUnknown))),
		UpdatedAt:                now,
		Provider:                 obs.Provider,
		Host:                     obs.Host,
		Repo:                     obs.Repo,
		SourceBranch:             obs.PR.SourceBranch,
		TargetBranch:             obs.PR.TargetBranch,
		HeadFromFork:             obs.PR.HeadFromFork,
		HeadIsDefaultBranch:      obs.PR.HeadIsDefaultBranch,
		HeadSHA:                  obs.PR.HeadSHA,
		Title:                    obs.PR.Title,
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
		ObservedAt:               observedAt,
		CIObservedAt:             observedAt,
		ReviewObservedAt:         reviewObservedAt,
		ReviewPartial:            reviewPartial,
	}
	checks := make([]domain.PullRequestCheck, 0, len(obs.CI.Checks))
	for _, ch := range obs.CI.Checks {
		checks = append(checks, domain.PullRequestCheck{Name: ch.Name, CommitHash: obs.CI.HeadSHA, Status: domain.PRCheckStatus(ch.Status), Conclusion: ch.Conclusion, URL: ch.URL, Details: ch.ProviderID, LogTail: ch.LogTail, CreatedAt: now})
	}
	reviews := make([]domain.PullRequestReview, 0, len(obs.Review.Reviews))
	for _, review := range obs.Review.Reviews {
		submittedAt := review.SubmittedAt
		if submittedAt.IsZero() {
			submittedAt = now
		}
		reviews = append(reviews, domain.PullRequestReview{
			ID:               review.ID,
			Author:           review.Author,
			State:            domain.ReviewDecision(firstNonEmpty(review.State, string(domain.ReviewNone))),
			URL:              review.URL,
			Body:             review.Body,
			IsBot:            review.IsBot,
			TargetSHA:        review.TargetSHA,
			SubmittedAt:      submittedAt,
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
		threads = append(threads, domain.PullRequestReviewThread{ThreadID: th.ID, Path: th.Path, Line: th.Line, Side: th.Side, Resolved: th.Resolved, IsBot: th.IsBot, UpdatedAt: now})
		for _, c := range th.Comments {
			comments = append(comments, domain.PullRequestComment{ThreadID: th.ID, ReviewID: c.ReviewID, ID: c.ID, Author: c.Author, File: th.Path, Line: th.Line, Body: c.Body, URL: c.URL, Resolved: th.Resolved, IsBot: c.IsBot, CreatedAt: commentCreatedAt(c.CreatedAt, now), AutoInjectReview: sessionRecord.AutoInjectReview})
		}
	}
	return pr, checks, reviews, threads, comments
}

func sessionmanagerAPIError(code, message string) error {
	return apierr.Conflict(code, message, nil)
}

func (s *Service) listPRFacts(ctx context.Context, id domain.SessionID) ([]domain.PRFacts, error) {
	prs, err := s.store.ListPRsBySession(ctx, id)
	if err != nil {
		return nil, err
	}
	groups := groupPullRequestAliases(prs)
	facts := make([]domain.PRFacts, 0, len(groups))
	for _, group := range groups {
		var comments []domain.PullRequestComment
		for _, pr := range group.aliases {
			prComments, err := s.store.ListPRComments(ctx, pr.URL)
			if err != nil {
				return nil, err
			}
			comments = append(comments, prComments...)
		}
		facts = append(facts, pullRequestFacts(group.primary, comments))
	}
	sortPRFacts(facts)
	return facts, nil
}

func pullRequestFacts(pr domain.PullRequest, comments []domain.PullRequestComment) domain.PRFacts {
	unresolved := false
	for _, c := range comments {
		if !c.Resolved {
			unresolved = true
			break
		}
	}
	return domain.PRFacts{URL: pr.URL, Number: pr.Number, Draft: pr.Draft, Merged: pr.Merged, Closed: pr.Closed, CI: pr.CI, Review: pr.Review, Mergeability: pr.Mergeability, ReviewComments: unresolved, SourceBranch: pr.SourceBranch, TargetBranch: pr.TargetBranch, HeadSHA: pr.HeadSHA, UpdatedAt: pr.UpdatedAt, Title: pr.Title, Additions: pr.Additions, Deletions: pr.Deletions, ChangedFiles: pr.ChangedFiles}
}

func sortPRFacts(prs []domain.PRFacts) {
	sort.SliceStable(prs, func(i, j int) bool {
		ia, ja := prActive(prs[i]), prActive(prs[j])
		if ia != ja {
			return ia
		}
		return prs[i].UpdatedAt.After(prs[j].UpdatedAt)
	})
}

func prActive(pr domain.PRFacts) bool { return !pr.Merged && !pr.Closed }

func claimedFirst(prs []domain.PRFacts, prURL string) []domain.PRFacts {
	idx := -1
	for i, pr := range prs {
		if pr.URL == prURL {
			idx = i
			break
		}
	}
	if idx <= 0 {
		return prs
	}
	claimed := prs[idx]
	copy(prs[1:idx+1], prs[0:idx])
	prs[0] = claimed
	return prs
}

func normalizePRRef(ref, repoOrigin string) (string, int, error) {
	ref = strings.TrimPrefix(strings.TrimSpace(ref), "#")
	if ref == "" {
		return "", 0, ErrInvalidPRRef
	}
	if n, err := strconv.Atoi(ref); err == nil && n > 0 {
		host, owner, repo, err := repoFromURL(repoOrigin)
		if err != nil {
			return "", 0, ErrInvalidPRRef
		}
		return prURLFromParts(host, owner, repo, n), n, nil
	}
	host, owner, repo, n, err := parsePRURL(ref)
	if err != nil || host == "" || owner == "" || repo == "" || n <= 0 {
		return "", 0, ErrInvalidPRRef
	}
	return prURLFromParts(host, owner, repo, n), n, nil
}

// prURLFromParts constructs the canonical PR/MR URL for a provider.
// GitHub uses /pull/N; GitLab uses /-/merge_requests/N.
func prURLFromParts(host, owner, repo string, number int) string {
	if providerKey(host) == "github" {
		return fmt.Sprintf("https://%s/%s/%s/pull/%d", host, owner, repo, number)
	}
	return fmt.Sprintf("https://%s/%s/%s/-/merge_requests/%d", host, owner, repo, number)
}

func requireSameRepo(prURL, repoOrigin string) error {
	if strings.TrimSpace(repoOrigin) == "" {
		return ErrProjectMismatch
	}
	prHost, prOwner, prRepo, _, err := parsePRURL(prURL)
	if err != nil {
		return ErrInvalidPRRef
	}
	originHost, originOwner, originRepo, err := repoFromURL(repoOrigin)
	if err != nil {
		return ErrInvalidPRRef
	}
	// Compare provider (derived from host) + host + full namespace. Same
	// owner/repo name on GitHub and GitLab must not validate, and a
	// gitlab.com origin must not accept a self-managed GitLab MR (review
	// finding #6).
	if !strings.EqualFold(prHost, originHost) {
		return ErrProjectMismatch
	}
	if !strings.EqualFold(prOwner, originOwner) || !strings.EqualFold(prRepo, originRepo) {
		return ErrProjectMismatch
	}
	return nil
}

func parsePRURL(raw string) (host, owner, name string, number int, err error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", "", "", 0, err
	}
	if !strings.EqualFold(u.Scheme, "https") || u.Hostname() == "" || u.User != nil || u.RawPath != "" {
		return "", "", "", 0, ErrInvalidPRRef
	}
	host = u.Host
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")

	// GitHub: /owner/repo/pull/N → 4 parts, parts[2] == "pull"
	if providerKey(host) == "github" && len(parts) == 4 && parts[2] == "pull" {
		n, parseErr := strconv.Atoi(parts[3])
		if parseErr != nil || n <= 0 {
			return "", "", "", 0, ErrInvalidPRRef
		}
		if _, err := domain.ParseRepositoryIdentity("https://" + host + "/" + strings.Join(parts[:2], "/")); err != nil {
			return "", "", "", 0, ErrInvalidPRRef
		}
		return host, parts[0], strings.TrimSuffix(parts[1], ".git"), n, nil
	}

	// GitLab: /owner/repo/-/merge_requests/N → parts[2] == "-", parts[3] == "merge_requests"
	// Supports nested groups: /group/subgroup/repo/-/merge_requests/N
	if providerKey(host) == "gitlab" && len(parts) >= 5 && parts[len(parts)-2] == "merge_requests" && parts[len(parts)-3] == "-" {
		n, parseErr := strconv.Atoi(parts[len(parts)-1])
		if parseErr != nil || n <= 0 {
			return "", "", "", 0, ErrInvalidPRRef
		}
		// owner = everything before "-"; name = the last segment before "-"
		repoParts := parts[:len(parts)-3]
		if len(repoParts) < 2 {
			return "", "", "", 0, ErrInvalidPRRef
		}
		if _, err := domain.ParseRepositoryIdentity("https://" + host + "/" + strings.Join(repoParts, "/")); err != nil {
			return "", "", "", 0, ErrInvalidPRRef
		}
		owner = strings.Join(repoParts[:len(repoParts)-1], "/")
		name = strings.TrimSuffix(repoParts[len(repoParts)-1], ".git")
		return host, owner, name, n, nil
	}

	return "", "", "", 0, ErrInvalidPRRef
}

func repoFromURL(raw string) (host, owner, name string, err error) {
	identity, err := domain.ParseRepositoryIdentity(raw)
	if err != nil {
		return "", "", "", ErrInvalidPRRef
	}
	return identity.Host, identity.Namespace, identity.Name, nil
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// commentCreatedAt prefers the provider's comment timestamp and falls back to
// the observation time for providers that do not report one.
func commentCreatedAt(provider, observed time.Time) time.Time {
	if !provider.IsZero() {
		return provider
	}
	return observed
}

// branchPRLister lists a repository's open PRs from one branch, filtered by
// the provider. The production SCM provider implements it; it stays optional
// so claim-only fakes keep working.
type branchPRLister interface {
	ListOpenPRsByBranch(ctx context.Context, repo ports.SCMRepo, branch string) ([]ports.SCMPRObservation, error)
}

// BranchPRs are the open PRs from a session's branch, split by who opened
// them.
type BranchPRs struct {
	// Own are the PRs opened by the account AO is signed in with.
	Own []string
	// OtherAuthor are the PRs another account opened on the same branch. AO
	// never attaches them on its own, the same rule the SCM observer follows.
	OtherAuthor []string
}

// FindBranchPRs returns the web URLs of open PRs whose source branch is the
// session's branch, so a caller can attach a PR the SCM observer has not
// discovered yet. It looks in the project's canonical/origin repository and,
// for a workspace project, in every registered child repository, the same
// repositories ClaimPR accepts. PRs from forks are skipped, and PRs another
// account opened are returned apart from the signed-in account's own. It
// returns nothing when the session has no branch or the provider cannot list;
// a repository whose provider does not support branch listing is skipped.
func (s *Service) FindBranchPRs(ctx context.Context, id domain.SessionID) (BranchPRs, error) {
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return BranchPRs{}, errors.Errorf("get %s: %w", id, err)
	}
	if !ok {
		return BranchPRs{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	branch := strings.TrimSpace(rec.Metadata.Branch)
	lister, canList := s.scm.(branchPRLister)
	if branch == "" || !canList {
		return BranchPRs{}, nil
	}
	var repos []ports.SCMRepo
	project, ok, err := s.store.GetProject(ctx, string(rec.ProjectID))
	if err != nil {
		return BranchPRs{}, errors.Errorf("project %s: %w", rec.ProjectID, err)
	}
	if !ok {
		return BranchPRs{}, nil
	}
	if repos, err = s.branchPRRepos(ctx, project); err != nil {
		return BranchPRs{}, err
	}
	var found BranchPRs
	seen := map[string]bool{}
	identities := map[string]ports.SCMIdentity{}
	for _, repo := range repos {
		pulls, err := lister.ListOpenPRsByBranch(ctx, repo, branch)
		if errors.Is(err, ports.ErrSCMUnsupported) {
			continue
		}
		if err != nil {
			return BranchPRs{}, errors.Errorf("list open PRs for %s/%s: %w", repo.Owner, repo.Name, err)
		}
		for _, pr := range pulls {
			if pr.SourceBranch != branch || pr.Merged || pr.Closed {
				continue
			}
			if pr.HeadRepo != "" && pr.BaseRepo != "" && !strings.EqualFold(pr.HeadRepo, pr.BaseRepo) {
				continue
			}
			prURL := firstNonEmpty(pr.HTMLURL, pr.URL)
			if prURL == "" || seen[prURL] {
				continue
			}
			seen[prURL] = true
			identity, err := s.branchPRIdentity(ctx, identities, repo, prURL)
			if err != nil {
				return BranchPRs{}, err
			}
			if identity.Authored(pr.Author) {
				found.Own = append(found.Own, prURL)
			} else {
				found.OtherAuthor = append(found.OtherAuthor, prURL)
			}
		}
	}
	return found, nil
}

// branchPRIdentity resolves the signed-in account for repo's provider and host
// once per lookup. Without a person's account AO cannot tell whether prURL is
// the session's own PR, so the lookup fails rather than guess.
func (s *Service) branchPRIdentity(ctx context.Context, cache map[string]ports.SCMIdentity, repo ports.SCMRepo, prURL string) (ports.SCMIdentity, error) {
	key := strings.ToLower(repo.Provider + "|" + repo.Host)
	if identity, ok := cache[key]; ok {
		return identity, nil
	}
	resolver, ok := s.scm.(ports.ScopedIdentityResolver)
	if !ok {
		return ports.SCMIdentity{}, errors.Errorf("cannot check who opened %s: the %s provider does not report the signed-in account", prURL, repo.Provider)
	}
	identity, err := resolver.AuthenticatedIdentityForProvider(ctx, repo.Provider, repo.Host)
	if err != nil {
		return ports.SCMIdentity{}, errors.Errorf("cannot check who opened %s: resolve the signed-in %s account: %w", prURL, repo.Provider, err)
	}
	if !identity.Human || strings.TrimSpace(identity.Login) == "" {
		return ports.SCMIdentity{}, errors.Errorf("cannot check who opened %s: the signed-in %s account is not a user account", prURL, repo.Provider)
	}
	cache[key] = identity
	return identity, nil
}

// branchPRRepos lists the repositories a session's PR can live in: the
// canonical/origin repository and, for a workspace project, each registered
// child repository with a parseable origin.
func (s *Service) branchPRRepos(ctx context.Context, project domain.ProjectRecord) ([]ports.SCMRepo, error) {
	origins := []string{firstNonEmpty(project.Config.CanonicalRepoURL, project.RepoOriginURL)}
	if project.Kind.WithDefault() != domain.ProjectKindWorkspace {
		return s.parseSCMRepos(origins), nil
	}
	children, err := s.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return nil, errors.Errorf("list workspace repositories for project %s: %w", project.ID, err)
	}
	for _, child := range children {
		if strings.TrimSpace(child.RepoOriginURL) != "" {
			origins = append(origins, child.RepoOriginURL)
		}
	}
	return s.parseSCMRepos(origins), nil
}

// parseSCMRepos parses each origin the SCM provider supports, once each.
func (s *Service) parseSCMRepos(origins []string) []ports.SCMRepo {
	var repos []ports.SCMRepo
	seen := map[string]bool{}
	for _, origin := range origins {
		repo, ok := s.scm.ParseRepository(origin)
		if !ok {
			continue
		}
		key := strings.ToLower(repo.Provider + "|" + repo.Host + "|" + repo.Repo)
		if seen[key] {
			continue
		}
		seen[key] = true
		repos = append(repos, repo)
	}
	return repos
}

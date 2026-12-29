package session

import (
	"context"
	"encoding/hex"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

type prSubscriptionStore interface {
	CreatePRSubscription(ctx context.Context, sub domain.PRSubscription) (domain.PRSubscription, error)
	GetPRSubscription(ctx context.Context, id string) (domain.PRSubscription, bool, error)
	ListPRSubscriptionsBySession(ctx context.Context, sessionID domain.SessionID, includeClosed bool) ([]domain.PRSubscription, error)
	ClosePRSubscription(ctx context.Context, id string, status domain.PRSubscriptionStatus, firedEvent domain.PRSubscriptionEvent, firedSummary string, at time.Time) (bool, error)
	GetPR(ctx context.Context, prURL string) (domain.PullRequest, bool, error)
	FindPR(ctx context.Context, pr domain.PullRequest) (domain.PullRequest, bool, error)
}

type prSubscriptionDetailsReader interface {
	GetPRDetails(ctx context.Context, prURL string) (domain.PullRequestDetails, bool, error)
}

// CreatePRSubscriptionInput is a request to watch a PR; an empty PR means the session's own.
type CreatePRSubscriptionInput struct {
	PR      string
	Events  []domain.PRSubscriptionEvent
	Note    string
	HeadSHA string
}

// CreatePRSubscriptionResult is the new watch with the PR's state when it was created.
type CreatePRSubscriptionResult struct {
	Subscription        domain.PRSubscription
	PROwnerSessionID    domain.SessionID
	CurrentCI           domain.CIState
	CurrentReview       domain.ReviewDecision
	CurrentMergeability domain.Mergeability
	CurrentHeadSHA      string
}

// SetBackgroundCIEnabled wires the Background CI setting that gates new watches.
func (s *Service) SetBackgroundCIEnabled(enabled func(context.Context) bool) {
	s.backgroundCI = enabled
}

// CreatePRSubscription starts a watch, refusing while Background CI is off.
func (s *Service) CreatePRSubscription(ctx context.Context, id domain.SessionID, in CreatePRSubscriptionInput) (CreatePRSubscriptionResult, error) {
	if s.backgroundCI == nil || !s.backgroundCI(ctx) {
		return CreatePRSubscriptionResult{}, apierr.Conflict("BACKGROUND_CI_DISABLED", "Background CI is disabled on this machine. Keep waiting in the foreground if a result is required.", nil)
	}
	subStore, ok := s.store.(prSubscriptionStore)
	if !ok {
		return CreatePRSubscriptionResult{}, apierr.Internal("PR_SUBSCRIPTIONS_UNAVAILABLE", "PR subscriptions are not available")
	}
	rec, found, err := s.store.GetSession(ctx, id)
	if err != nil {
		return CreatePRSubscriptionResult{}, errors.Errorf("get %s: %w", id, err)
	}
	if !found {
		return CreatePRSubscriptionResult{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if rec.IsTerminated {
		return CreatePRSubscriptionResult{}, sessionmanagerAPIError("SESSION_TERMINATED", "Session is terminated")
	}

	events, err := domain.NormalizePRSubscriptionEvents(in.Events)
	if err != nil {
		return CreatePRSubscriptionResult{}, apierr.Invalid("INVALID_PR_SUBSCRIPTION", "At least one valid event is required (ci_passed, ci_failed, ci_finished, approved, changes_requested, review_comment, merge_conflict, ready_to_merge, new_commits, review_addressed, merged, closed)", nil)
	}
	note := strings.TrimSpace(in.Note)
	if utf8.RuneCountInString(note) > domain.MaxPRSubscriptionNoteChars {
		return CreatePRSubscriptionResult{}, apierr.Invalid("INVALID_PR_SUBSCRIPTION", fmt.Sprintf("Note must be %d characters or fewer", domain.MaxPRSubscriptionNoteChars), nil)
	}

	pr, err := s.resolvePRForSubscription(ctx, subStore, rec, strings.TrimSpace(in.PR))
	if err != nil {
		return CreatePRSubscriptionResult{}, err
	}
	if pr.Provider == "gitlab" && slices.Contains(events, domain.PREventReviewAddressed) {
		return CreatePRSubscriptionResult{}, apierr.Invalid("INVALID_PR_SUBSCRIPTION", "review_addressed works only on GitHub pull requests. Use new_commits or review_comment.", nil)
	}

	expectedHeadSHA := strings.ToLower(strings.TrimSpace(in.HeadSHA))
	if expectedHeadSHA != "" {
		if _, err := hex.DecodeString(expectedHeadSHA); err != nil || (len(expectedHeadSHA) != 40 && len(expectedHeadSHA) != 64) {
			return CreatePRSubscriptionResult{}, apierr.Invalid("INVALID_PR_SUBSCRIPTION", "headSha must be a full hexadecimal commit SHA", nil)
		}
	}
	baseline, err := s.buildPRSubscriptionBaseline(ctx, pr, events)
	if err != nil {
		return CreatePRSubscriptionResult{}, err
	}
	baseline.ExplicitHead = expectedHeadSHA != ""
	if expectedHeadSHA != "" && pr.HeadSHA != "" && expectedHeadSHA != pr.HeadSHA {
		roots := s.sessionCheckouts(ctx, rec)
		if pr.SessionID != id {
			if owner, found, err := s.store.GetSession(ctx, pr.SessionID); err == nil && found {
				roots = append(roots, s.sessionCheckouts(ctx, owner)...)
			}
		}
		compared := false
		for _, root := range roots {
			if !gitCommitExists(ctx, root, expectedHeadSHA) || !gitCommitExists(ctx, root, pr.HeadSHA) {
				continue
			}
			if gitIsAncestor(ctx, root, expectedHeadSHA, pr.HeadSHA) {
				return CreatePRSubscriptionResult{}, apierr.Invalid("INVALID_PR_SUBSCRIPTION", "headSha was already superseded: the PR now points to "+pr.HeadSHA, nil)
			}
			compared = true
			break
		}
		if !compared {
			return CreatePRSubscriptionResult{}, apierr.Invalid("INVALID_PR_SUBSCRIPTION", "headSha could not be compared with the PR's current commit "+pr.HeadSHA+". Fetch the PR branch and try again, or leave headSha out.", nil)
		}
	}
	if expectedHeadSHA == "" && pr.SessionID == id && pr.SourceBranch != "" {
		if pushed := s.detectPushedHeadSHA(ctx, rec, pr.SourceBranch, pr.HeadSHA); pushed != "" && pushed != pr.HeadSHA {
			expectedHeadSHA = pushed
		}
	}
	if expectedHeadSHA != "" && expectedHeadSHA == pr.HeadSHA {
		baseline.SawExpectedHead = true
	}

	now := s.clock().UTC()
	sub := domain.PRSubscription{
		ID:        "sub_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12],
		SessionID: id,
		PRURL:     pr.URL,
		PRNumber:  pr.Number,
		Events:    events,
		Note:      note,
		HeadSHA:   expectedHeadSHA,
		Baseline:  baseline,
		Status:    domain.PRSubscriptionActive,
		CreatedAt: now,
	}
	created, err := subStore.CreatePRSubscription(ctx, sub)
	if errors.Is(err, domain.ErrPRSubscriptionLimitReached) {
		return CreatePRSubscriptionResult{}, apierr.Conflict("PR_SUBSCRIPTION_LIMIT_REACHED", fmt.Sprintf("Too many active PR subscriptions (limit %d). Cancel unused watches first.", domain.MaxActivePRSubscriptions), nil)
	}
	if err != nil {
		return CreatePRSubscriptionResult{}, err
	}
	if created.WantsEvent(domain.PREventReviewAddressed) {
		if err := replaceAutomaticReviewWatch(ctx, subStore, created); err != nil {
			return CreatePRSubscriptionResult{}, err
		}
	}
	return CreatePRSubscriptionResult{
		Subscription:        created,
		PROwnerSessionID:    pr.SessionID,
		CurrentCI:           pr.CI,
		CurrentReview:       pr.Review,
		CurrentMergeability: pr.Mergeability,
		CurrentHeadSHA:      pr.HeadSHA,
	}, nil
}

// replaceAutomaticReviewWatch closes the watch Orchestrator set for the same review, so the session is woken once.
func replaceAutomaticReviewWatch(ctx context.Context, store prSubscriptionStore, created domain.PRSubscription) error {
	open, err := store.ListPRSubscriptionsBySession(ctx, created.SessionID, false)
	if err != nil {
		return err
	}
	for _, sub := range open {
		if sub.ID == created.ID || sub.PRURL != created.PRURL || !sub.Baseline.Review.Automatic {
			continue
		}
		if _, err := store.ClosePRSubscription(ctx, sub.ID, domain.PRSubscriptionCanceled, "", "", created.CreatedAt); err != nil {
			return err
		}
	}
	return nil
}

// ListPRSubscriptions returns the session's watches, even while Background CI is off.
func (s *Service) ListPRSubscriptions(ctx context.Context, id domain.SessionID, includeClosed bool) ([]domain.PRSubscription, error) {
	subStore, ok := s.store.(prSubscriptionStore)
	if !ok {
		return nil, apierr.Internal("PR_SUBSCRIPTIONS_UNAVAILABLE", "PR subscriptions are not available")
	}
	if _, found, err := s.store.GetSession(ctx, id); err != nil {
		return nil, errors.Errorf("get %s: %w", id, err)
	} else if !found {
		return nil, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return subStore.ListPRSubscriptionsBySession(ctx, id, includeClosed)
}

// CancelPRSubscription cancels an open watch and returns a closed one unchanged.
func (s *Service) CancelPRSubscription(ctx context.Context, id domain.SessionID, subscriptionID string) (domain.PRSubscription, error) {
	subStore, ok := s.store.(prSubscriptionStore)
	if !ok {
		return domain.PRSubscription{}, apierr.Internal("PR_SUBSCRIPTIONS_UNAVAILABLE", "PR subscriptions are not available")
	}
	if _, found, err := s.store.GetSession(ctx, id); err != nil {
		return domain.PRSubscription{}, errors.Errorf("get %s: %w", id, err)
	} else if !found {
		return domain.PRSubscription{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	subscriptionID = strings.TrimSpace(subscriptionID)
	sub, found, err := subStore.GetPRSubscription(ctx, subscriptionID)
	if err != nil {
		return domain.PRSubscription{}, err
	}
	if !found || sub.SessionID != id {
		return domain.PRSubscription{}, apierr.NotFound("PR_SUBSCRIPTION_NOT_FOUND", "Unknown PR subscription")
	}
	if sub.Status != domain.PRSubscriptionActive && sub.Status != domain.PRSubscriptionPending {
		return sub, nil
	}
	now := s.clock().UTC()
	summary := ""
	if sub.WantsEvent(domain.PREventReviewAddressed) {
		summary = domain.PRSubscriptionDeclined
	}
	if _, err := subStore.ClosePRSubscription(ctx, sub.ID, domain.PRSubscriptionCanceled, "", summary, now); err != nil {
		return domain.PRSubscription{}, err
	}
	updated, found, err := subStore.GetPRSubscription(ctx, sub.ID)
	if err != nil {
		return domain.PRSubscription{}, err
	}
	if !found {
		sub.Status = domain.PRSubscriptionCanceled
		sub.ClosedAt = now
		return sub, nil
	}
	return updated, nil
}

func (s *Service) resolvePRForSubscription(
	ctx context.Context,
	subStore prSubscriptionStore,
	rec domain.SessionRecord,
	ref string,
) (domain.PullRequest, error) {
	ownPRs, err := s.store.ListPRsBySession(ctx, rec.ID)
	if err != nil {
		return domain.PullRequest{}, errors.Errorf("list PRs for %s: %w", rec.ID, err)
	}
	if ref == "" {
		var open []domain.PullRequest
		for _, pr := range ownPRs {
			if !pr.Merged && !pr.Closed {
				open = append(open, pr)
			}
		}
		if len(open) == 1 {
			return open[0], nil
		}
		if len(open) == 0 {
			return domain.PullRequest{}, apierr.Invalid("PR_REQUIRED", "No open tracked PR on this session. Attach it with pr_claim (or ao session claim-pr) first, or pass pr.", nil)
		}
		nums := make([]string, len(open))
		for i, pr := range open {
			nums[i] = "#" + strconv.Itoa(pr.Number)
		}
		return domain.PullRequest{}, apierr.Invalid("PR_AMBIGUOUS", "Multiple open PRs on this session ("+strings.Join(nums, ", ")+"). Pass pr to choose one.", nil)
	}

	rawNum := strings.TrimPrefix(ref, "#")
	num, numErr := strconv.Atoi(rawNum)
	for _, pr := range ownPRs {
		if pr.URL == ref || (pr.HTMLURL != "" && pr.HTMLURL == ref) || (numErr == nil && num > 0 && pr.Number == num) {
			return pr, nil
		}
	}

	if pr, found, err := subStore.GetPR(ctx, ref); err != nil {
		return domain.PullRequest{}, err
	} else if found {
		return pr, nil
	}

	var origin string
	if project, ok, err := s.store.GetProject(ctx, string(rec.ProjectID)); err == nil && ok {
		origin = firstNonEmpty(project.Config.CanonicalRepoURL, project.RepoOriginURL)
	}
	if normalizedURL, parsedNum, err := normalizePRRef(ref, origin); err == nil {
		if pr, found, err := subStore.GetPR(ctx, normalizedURL); err != nil {
			return domain.PullRequest{}, err
		} else if found {
			return pr, nil
		}
		if repo, repoErr := scmRepoForClaim(normalizedURL); repoErr == nil && parsedNum > 0 {
			if pr, found, err := subStore.FindPR(ctx, domain.PullRequest{
				URL:      normalizedURL,
				Provider: repo.Provider,
				Host:     repo.Host,
				Repo:     repo.Repo,
				Number:   parsedNum,
			}); err != nil {
				return domain.PullRequest{}, err
			} else if found {
				return pr, nil
			}
		}
	}

	return domain.PullRequest{}, apierr.NotFound("PR_NOT_TRACKED", "Pull request is not tracked by Orchestrator yet. If this is your PR, attach it with pr_claim (or ao session claim-pr) first.")
}

func (s *Service) buildPRSubscriptionBaseline(ctx context.Context, pr domain.PullRequest, events []domain.PRSubscriptionEvent) (domain.PRSubscriptionBaseline, error) {
	baseline := domain.PRSubscriptionBaseline{
		HeadSHA:   strings.TrimSpace(pr.HeadSHA),
		Draft:     pr.Draft,
		InitialCI: pr.CI,
	}
	if pr.Draft && (slices.Contains(events, domain.PREventCIPassed) || slices.Contains(events, domain.PREventCIFinished) || slices.Contains(events, domain.PREventReadyToMerge)) {
		checks, err := s.store.ListChecks(ctx, pr.URL)
		if err != nil {
			return baseline, err
		}
		seen := make(map[string]bool, len(checks))
		for _, ch := range checks {
			name := strings.TrimSpace(ch.Name)
			if name != "" && !seen[name] {
				seen[name] = true
				baseline.InitialCheckNames = append(baseline.InitialCheckNames, name)
			}
		}
		slices.Sort(baseline.InitialCheckNames)
	}
	if slices.Contains(events, domain.PREventReviewAddressed) {
		baseline.Review.SinceHead = baseline.HeadSHA
	}
	if !slices.Contains(events, domain.PREventReviewComment) {
		return baseline, nil
	}
	if reviews, err := s.store.ListPRReviews(ctx, pr.URL); err != nil {
		return baseline, err
	} else if len(reviews) > 0 {
		baseline.ReviewIDs = make([]string, 0, len(reviews))
		for _, r := range reviews {
			if r.ID != "" {
				baseline.ReviewIDs = append(baseline.ReviewIDs, r.ID)
			}
		}
	}
	if comments, err := s.store.ListPRComments(ctx, pr.URL); err != nil {
		return baseline, err
	} else if len(comments) > 0 {
		baseline.CommentIDs = make([]string, 0, len(comments))
		for _, c := range comments {
			cid := strings.TrimSpace(c.ID)
			if cid == "" {
				cid = strings.TrimSpace(c.ThreadID)
			}
			if cid != "" {
				baseline.CommentIDs = append(baseline.CommentIDs, cid)
			}
		}
	}
	if reader, ok := s.store.(prSubscriptionDetailsReader); ok {
		if details, found, err := reader.GetPRDetails(ctx, pr.URL); err != nil {
			return baseline, err
		} else if found && len(details.Conversation) > 0 {
			baseline.ConversationCommentIDs = make([]string, 0, len(details.Conversation))
			for _, c := range details.Conversation {
				if c.ID != "" {
					baseline.ConversationCommentIDs = append(baseline.ConversationCommentIDs, c.ID)
				}
			}
		}
	}
	return baseline, nil
}

// detectPushedHeadSHA returns a push the observer has not seen yet: a tracking ref that contains the PR's known head,
// or one force-pushed over it. Any other ref may be out of date and returns nothing.
func (s *Service) detectPushedHeadSHA(ctx context.Context, rec domain.SessionRecord, sourceBranch, knownHead string) string {
	ref := "refs/remotes/origin/" + sourceBranch
	for _, root := range s.sessionCheckouts(ctx, rec) {
		branchOut, err := gitWorkspaceOutput(ctx, root, "rev-parse", "--abbrev-ref", "HEAD")
		if err != nil || strings.TrimSpace(branchOut) != sourceBranch {
			continue
		}
		shaOut, err := gitWorkspaceOutput(ctx, root, "rev-parse", "--verify", ref)
		sha := strings.TrimSpace(shaOut)
		if err != nil || sha == "" {
			continue
		}
		if knownHead != "" && !gitIsAncestor(ctx, root, knownHead, sha) && !gitRefWasAt(ctx, root, ref, knownHead) {
			return ""
		}
		return sha
	}
	return ""
}

func gitRefWasAt(ctx context.Context, root, ref, sha string) bool {
	log, err := gitWorkspaceOutput(ctx, root, "reflog", "show", "--format=%H", ref)
	return err == nil && slices.Contains(strings.Fields(log), sha)
}

func (s *Service) sessionCheckouts(ctx context.Context, rec domain.SessionRecord) []string {
	var roots []string
	if worktrees, err := s.store.ListSessionWorktrees(ctx, rec.ID); err == nil {
		for _, wt := range worktrees {
			if strings.TrimSpace(wt.WorktreePath) != "" {
				roots = append(roots, wt.WorktreePath)
			}
		}
	}
	if root := strings.TrimSpace(rec.Metadata.WorkspacePath); root != "" {
		roots = append(roots, root)
	}
	return roots
}

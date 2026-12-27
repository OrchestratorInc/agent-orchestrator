package pr

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/scm"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

// detailsStore reads and stores a PR's details on their own.
type detailsStore interface {
	GetPRDetails(ctx context.Context, prURL string) (domain.PullRequestDetails, bool, error)
	SavePRDetails(ctx context.Context, prURL string, providerUpdatedAt time.Time, details domain.PullRequestDetails) error
}

// LoadDetails reads a tracked PR's details from its provider when none are
// stored. The observer reads details only for the open PRs it follows, so a PR
// that merged or closed before they were read would never get them, and its
// tab would show them loading for good. Stored details are left alone: the
// observer keeps an open PR's details current.
func (s *ActionService) LoadDetails(ctx context.Context, prID, prURL string) error {
	if s.details == nil || s.reader == nil {
		return errors.New("pr: details loading is not configured")
	}
	tracked, repo, err := s.loadStackPR(ctx, prID, prURL)
	if err != nil {
		return err
	}
	if _, stored, err := s.details.GetPRDetails(ctx, tracked.URL); err != nil {
		return errors.Errorf("load stored pull request details: %w", err)
	} else if stored {
		return nil
	}
	obs, err := s.readDetails(ctx, tracked, repo, false)
	if err != nil {
		return err
	}
	fresh := obs.PR
	// As the observer does: details are as of the read that carried them, and
	// a view treats details with no time as not read yet.
	details := *fresh.Details
	details.ObservedAt = obs.ObservedAt.UTC()
	if obs.ObservedAt.IsZero() {
		details.ObservedAt = s.clock().UTC()
	}
	if err := s.details.SavePRDetails(ctx, tracked.URL, fresh.UpdatedAtProvider, details); err != nil {
		return errors.Errorf("store pull request details: %w", err)
	}
	return nil
}

func (s *ActionService) readDetails(ctx context.Context, tracked domain.PullRequest, repo ports.SCMRepo, resolveMergeability bool) (ports.SCMObservation, error) {
	// A ref with no stored details' updatedAt asks the provider for them.
	observations, err := s.reader.FetchPullRequests(ctx, []ports.SCMPRRef{{Repo: repo, Number: tracked.Number, URL: tracked.URL, ResolveMergeability: resolveMergeability}})
	if err != nil {
		if errors.Is(err, ports.ErrSCMNotFound) {
			return ports.SCMObservation{}, errors.Errorf("%w: %w", ErrPRNotFound, err)
		}
		return ports.SCMObservation{}, errors.Errorf("read pull request details: %w", err)
	}
	if len(observations) != 1 {
		return ports.SCMObservation{}, ErrPRNotFound
	}
	// A miss says why: a transient failure (a timeout, a rate limit) is not the
	// PR being gone, and a retry can still read it.
	if err := observations[0].Error; err != nil {
		if errors.Is(err, ports.ErrSCMNotFound) {
			return ports.SCMObservation{}, errors.Errorf("%w: %w", ErrPRNotFound, err)
		}
		return ports.SCMObservation{}, errors.Errorf("read pull request details: %w", err)
	}
	if !observations[0].Fetched || observations[0].PR.Number != tracked.Number {
		return ports.SCMObservation{}, ErrPRNotFound
	}
	fresh := observations[0].PR
	if fresh.Details == nil {
		return ports.SCMObservation{}, errors.Errorf("read pull request details: %s sent none for #%d", tracked.Provider, tracked.Number)
	}
	return observations[0], nil
}

func (s *ActionService) RefreshDetails(ctx context.Context, prID, prURL string) (contract.PullRequestSummary, error) {
	if s.reader == nil {
		return contract.PullRequestSummary{}, ErrUnsupported
	}
	tracked, repo, err := s.loadStackPR(ctx, prID, prURL)
	if err != nil {
		return contract.PullRequestSummary{}, err
	}
	obs, err := s.readDetails(ctx, tracked, repo, true)
	if err != nil {
		return contract.PullRequestSummary{}, err
	}
	if tracked.ProviderID != "" && obs.PR.ProviderID != "" && tracked.ProviderID != obs.PR.ProviderID {
		return contract.PullRequestSummary{}, errors.New("inconsistent pull request identity")
	}
	if tracked.Merged && !obs.PR.Merged || !obs.PR.UpdatedAtProvider.IsZero() && obs.PR.UpdatedAtProvider.Before(tracked.UpdatedAtProvider) {
		return contract.PullRequestSummary{}, errors.New("provider returned an older pull request")
	}
	if obs.PR.HeadSHA == "" || obs.CI.HeadSHA != obs.PR.HeadSHA {
		return contract.PullRequestSummary{}, errors.New("inconsistent pull request head")
	}
	if commits := obs.PR.Details.Commits; len(commits) > 0 && commits[len(commits)-1].SHA != obs.PR.HeadSHA {
		return contract.PullRequestSummary{}, errors.New("inconsistent pull request commits")
	}
	reviews, err := s.reader.FetchReviewThreads(ctx, ports.SCMPRRef{Repo: repo, Number: tracked.Number, URL: tracked.URL, ExpectedHeadSHA: obs.PR.HeadSHA})
	if err != nil {
		return contract.PullRequestSummary{}, errors.Errorf("read pull request reviews: %w", err)
	}
	if reviews.Decision == "" {
		reviews.Decision = obs.Review.Decision
	}
	if (reviews.Partial || obs.CI.Partial || obs.PR.ProviderMergeStateStatus == "") && obs.Mergeability.State == string(domain.MergeMergeable) {
		obs.Mergeability.State = string(domain.MergeUnknown)
	}
	obs.Review = reviews
	obs.PR.URL = tracked.URL
	obs.ObservedAt = s.clock().UTC()
	pr, checks, reviewRows, threads, comments := scm.ProjectObservation(obs)
	// The panel gets this read immediately. The observer owns the stored
	// summary and lifecycle, so only ask it to catch up when facts changed.
	if !tracked.Merged && (tracked.HeadSHA != pr.HeadSHA || tracked.Draft != pr.Draft || tracked.Closed != pr.Closed || pr.Merged ||
		tracked.Mergeability != pr.Mergeability || tracked.CI != pr.CI || tracked.Review != pr.Review ||
		tracked.Additions != pr.Additions || tracked.Deletions != pr.Deletions || tracked.ChangedFiles != pr.ChangedFiles ||
		pr.UpdatedAtProvider.After(tracked.UpdatedAtProvider)) {
		s.requestRefresh(tracked.URL)
	}
	return session.FreshPRSummary(pr, checks, reviewRows, threads, comments), nil
}

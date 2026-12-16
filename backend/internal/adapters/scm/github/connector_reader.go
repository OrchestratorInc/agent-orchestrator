package github

import (
	"context"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/external"
)

const subscriptionBatchSize = 25

var meQualifier = regexp.MustCompile(`(?i):@me(\s|,|$)`)

// prReader polls GitHub for Orchestrator V2 subscriptions.
type prReader struct {
	provider *Provider
	now      func() time.Time

	viewerMu sync.Mutex
	viewer   string

	mu    sync.Mutex
	items map[string]subscriptionItemCache
}

type subscriptionItemCache struct {
	updatedAt        time.Time
	detailsUpdatedAt time.Time
	reviewers        []string
	reviews          []prReview
	threads          []prThread
	threadsReadAt    time.Time
}

func newPRReader(p *Provider, now func() time.Time) *prReader {
	if now == nil {
		now = time.Now
	}
	return &prReader{provider: p, now: now, items: map[string]subscriptionItemCache{}}
}

// search returns a search query's pull requests, and whether the query names the signed-in user.
func (s *prReader) search(ctx context.Context, target string, limit int) ([]string, bool, error) {
	if err := s.requireCredentials(ctx); err != nil {
		return nil, false, err
	}
	viewer, err := s.viewerLogin(ctx)
	if err != nil {
		return nil, false, err
	}
	if limit <= 0 {
		limit = domain.DefaultMaxQueryResults
	}
	query := meQualifier.ReplaceAllString(target, ":"+viewer+"${1}")
	found, err := s.provider.searchPullRequests(ctx, query, limit)
	if err != nil {
		return nil, false, errors.Errorf("github subscriptions: search: %w", err)
	}
	refs := make([]string, 0, len(found))
	for _, pr := range found {
		if !slices.Contains(refs, pr.Ref()) {
			refs = append(refs, pr.Ref())
		}
	}
	return refs, namesViewer(target, viewer), nil
}

// prSnapshot is the current state of pull requests and the signed-in user's login.
type prSnapshot struct {
	Viewer  string
	Items   map[string]prItem
	Missing []string
}

// read reads the current state of the pull requests, reading threads and reviews only when they can have changed.
func (s *prReader) read(ctx context.Context, refs []string, threadsMaxAge time.Duration) (prSnapshot, error) {
	if err := s.requireCredentials(ctx); err != nil {
		return prSnapshot{}, err
	}
	viewer, err := s.viewerLogin(ctx)
	if err != nil {
		return prSnapshot{}, err
	}
	result := prSnapshot{Viewer: viewer, Items: map[string]prItem{}}
	var keys []string
	var prRefs []ports.SCMPRRef
	for _, ref := range refs {
		ref = strings.TrimSpace(ref)
		if slices.Contains(keys, ref) || slices.Contains(result.Missing, ref) {
			continue
		}
		owner, name, number, ok := parsePRRef(ref)
		if !ok {
			result.Missing = append(result.Missing, ref)
			continue
		}
		keys = append(keys, ref)
		prRefs = append(prRefs, ports.SCMPRRef{
			Repo:             ports.SCMRepo{Provider: "github", Host: "github.com", Owner: owner, Name: name, Repo: owner + "/" + name},
			Number:           number,
			DetailsUpdatedAt: s.cached(ref).detailsUpdatedAt,
		})
	}
	for start := 0; start < len(prRefs); start += subscriptionBatchSize {
		end := min(start+subscriptionBatchSize, len(prRefs))
		observations, err := s.provider.FetchPullRequests(ctx, prRefs[start:end])
		if err != nil {
			return prSnapshot{}, errors.Errorf("github subscriptions: read pull requests: %w", err)
		}
		for i, obs := range observations {
			ref := keys[start+i]
			if obs.Error != nil {
				if errors.Is(obs.Error, ports.ErrSCMNotFound) {
					result.Missing = append(result.Missing, ref)
					continue
				}
				return prSnapshot{}, errors.Errorf("github subscriptions: read %s: %w", ref, obs.Error)
			}
			state, err := s.itemState(ctx, ref, prRefs[start+i], obs, threadsMaxAge)
			if errors.Is(err, ports.ErrSCMNotFound) {
				result.Missing = append(result.Missing, ref)
				continue
			}
			if err != nil {
				return prSnapshot{}, err
			}
			result.Items[ref] = state
		}
	}
	return result, nil
}

func (s *prReader) itemState(ctx context.Context, ref string, prRef ports.SCMPRRef, obs ports.SCMObservation, threadsMaxAge time.Duration) (prItem, error) {
	cache := s.cached(ref)
	now := s.now()
	updatedAt := obs.PR.UpdatedAtProvider
	if obs.PR.Details != nil {
		cache.reviewers = requestedReviewers(obs.PR.Details)
		cache.detailsUpdatedAt = updatedAt
	}
	if cache.threadsReadAt.IsZero() || !cache.updatedAt.Equal(updatedAt) || now.Sub(cache.threadsReadAt) >= threadsMaxAge {
		review, err := s.provider.FetchReviewThreads(ctx, prRef)
		if err != nil {
			return prItem{}, errors.Errorf("github subscriptions: read review threads of %s: %w", ref, err)
		}
		cache.reviews = externalReviews(review.Reviews)
		cache.threads = externalThreads(review.Threads)
		cache.threadsReadAt = now
	}
	cache.updatedAt = updatedAt
	s.mu.Lock()
	s.items[ref] = cache
	s.mu.Unlock()
	return prItem{
		Ref:                ref,
		URL:                obs.PR.URL,
		Title:              obs.PR.Title,
		Author:             obs.PR.Author,
		UpdatedAt:          updatedAt,
		HeadSHA:            obs.PR.HeadSHA,
		State:              externalPRState(obs.PR),
		Conflict:           obs.Mergeability.Conflict,
		ReviewDecision:     strings.ToLower(obs.Review.Decision),
		CI:                 obs.CI.Summary,
		RequestedReviewers: slices.Clone(cache.reviewers),
		Reviews:            slices.Clone(cache.reviews),
		Threads:            slices.Clone(cache.threads),
	}, nil
}

func (s *prReader) cached(ref string) subscriptionItemCache {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.items[ref]
}

func (s *prReader) requireCredentials(ctx context.Context) error {
	ok, err := s.provider.SCMCredentialsAvailable(ctx)
	if err != nil {
		return errors.Errorf("github subscriptions: %w", err)
	}
	if !ok {
		return errors.Errorf("github subscriptions: %w", external.ErrCredentialsMissing)
	}
	return nil
}

func (s *prReader) viewerLogin(ctx context.Context) (string, error) {
	s.viewerMu.Lock()
	defer s.viewerMu.Unlock()
	if s.viewer != "" {
		return s.viewer, nil
	}
	login, err := s.provider.viewerLogin(ctx)
	if err != nil {
		return "", errors.Errorf("github subscriptions: read viewer: %w", err)
	}
	s.viewer = login
	return login, nil
}

func namesViewer(query, viewer string) bool {
	if meQualifier.MatchString(query) {
		return true
	}
	return viewer != "" && regexp.MustCompile(`(?i):`+regexp.QuoteMeta(viewer)+`(\s|,|$)`).MatchString(query)
}

func externalPRState(pr ports.SCMPRObservation) string {
	switch {
	case pr.Merged:
		return prMerged
	case pr.Closed:
		return prClosed
	case pr.Draft:
		return prDraft
	default:
		return prOpen
	}
}

func requestedReviewers(details *domain.PullRequestDetails) []string {
	out := make([]string, 0, len(details.RequestedReviewers))
	for _, r := range details.RequestedReviewers {
		out = append(out, r.Login)
	}
	slices.Sort(out)
	return out
}

func externalReviews(reviews []ports.SCMReviewSummaryObservation) []prReview {
	out := make([]prReview, 0, len(reviews))
	for _, r := range reviews {
		out = append(out, prReview{ID: r.ID, Author: r.Author, State: r.State, Commit: r.TargetSHA, SubmittedAt: r.SubmittedAt})
	}
	return out
}

func externalThreads(threads []ports.SCMReviewThreadObservation) []prThread {
	out := make([]prThread, 0, len(threads))
	for _, th := range threads {
		thread := prThread{ID: th.ID, Resolved: th.Resolved, Outdated: th.Outdated}
		for _, c := range th.Comments {
			thread.Comments = append(thread.Comments, prComment{ID: c.ID, Author: c.Author})
		}
		if len(thread.Comments) > 0 {
			thread.RootAuthor = thread.Comments[0].Author
		}
		out = append(out, thread)
	}
	return out
}

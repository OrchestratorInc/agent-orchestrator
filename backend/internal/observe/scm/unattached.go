package scm

import (
	"context"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// watchedPRLifecycle is optional so focused lifecycle fakes need not have it.
type watchedPRLifecycle interface {
	ApplyWatchedPR(ctx context.Context, obs ports.SCMObservation) error
}

func unattachedKey(prURL string) string { return "unattached " + prURL }

// unattachedPRs lists the watched PRs that no session has attached and that are due a read, at most one per review
// interval each. They have no stored row, so everything a watch needs is read for it here.
func (o *Observer) unattachedPRs(ctx context.Context, now time.Time) []ports.SCMPRRef {
	subStore, ok := o.store.(subscribedPRSubjectStore)
	if !ok {
		return nil
	}
	urls, err := subStore.ListActiveSubscribedPRURLs(ctx)
	if err != nil {
		o.logger.Debug("scm observer: list active subscribed PR URLs failed", "err", err)
		return nil
	}
	var refs []ports.SCMPRRef
	for _, prURL := range urls {
		if last := o.Cache.LastPRFetchAt[unattachedKey(prURL)]; !last.IsZero() && now.Sub(last) < o.reviewInterval {
			continue
		}
		if _, found, err := subStore.GetPR(ctx, prURL); err != nil || found {
			continue
		}
		subs, err := subStore.ListActivePRSubscriptionsByPR(ctx, prURL)
		if err != nil || len(subs) == 0 || subs[0].PRNumber <= 0 {
			continue
		}
		origin, _, isGitHub := strings.Cut(prURL, "/pull/")
		if repo, ok := o.provider.ParseRepository(origin); isGitHub && ok {
			refs = append(refs, ports.SCMPRRef{Repo: repo, Number: subs[0].PRNumber, URL: prURL})
		}
	}
	return refs
}

func (o *Observer) observeUnattachedPRs(ctx context.Context, refs []ports.SCMPRRef, now time.Time) {
	lifecycle, ok := o.lifecycle.(watchedPRLifecycle)
	if !ok {
		return
	}
	for start := 0; start < len(refs) && ctx.Err() == nil; start += BatchSize {
		batch := refs[start:min(start+BatchSize, len(refs))]
		if o.inRateLimitCooldown(now, batch[0].Repo.Provider) {
			return
		}
		started := time.Now()
		observations, err := o.provider.FetchPullRequests(ctx, batch)
		fetchErr := batchFetchError(err, observations)
		o.logProviderRequest("fetch_unattached_pull_requests", repoNames(batch), started, fetchErr)
		for _, ref := range batch {
			o.cacheSetTime(o.Cache.LastPRFetchAt, &o.Cache.lastPRFetchOrder, unattachedKey(ref.URL), now)
		}
		if cooldown, ok := rateLimitCooldown(now, fetchErr); ok {
			o.setRateLimitCooldown(now, batch[0].Repo.Provider, cooldown)
		}
		if err != nil {
			o.logger.Warn("scm observer: read unattached watched PRs failed", "err", err)
			continue
		}
		for i, ref := range batch {
			if i < len(observations) && observations[i].Fetched {
				o.observeUnattachedPR(ctx, lifecycle, ref, observations[i], now)
			}
		}
	}
}

func (o *Observer) observeUnattachedPR(ctx context.Context, lifecycle watchedPRLifecycle, ref ports.SCMPRRef, obs ports.SCMObservation, now time.Time) {
	obs.ObservedAt = now
	obs.PR.URL = ref.URL
	if !obs.PR.Merged && !obs.PR.Closed && !o.inRateLimitCooldown(now, ref.Repo.Provider) {
		started := time.Now()
		review, err := o.provider.FetchReviewThreads(ctx, ref)
		o.logProviderRequest("fetch_review_threads", repoFullName(ref.Repo), started, err)
		if err != nil {
			if cooldown, ok := rateLimitCooldown(now, err); ok {
				o.setRateLimitCooldown(now, ref.Repo.Provider, cooldown)
			}
			o.logger.Warn("scm observer: read review of unattached watched PR failed", "pr", ref.URL, "err", err)
		} else {
			obs.Review = review
		}
	}
	lifecycleCtx, cancel := context.WithTimeout(ctx, o.lifecycleTimeout)
	defer cancel()
	if err := lifecycle.ApplyWatchedPR(lifecycleCtx, obs); err != nil {
		o.logger.Error("scm observer: watches on unattached PR failed", "pr", ref.URL, "err", err)
	}
}

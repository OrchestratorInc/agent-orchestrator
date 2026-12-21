package daemon

import (
	"context"
	"log/slog"
	"sync"
	"time"

	scmgithub "github.com/aoagents/agent-orchestrator/backend/internal/adapters/scm/github"
	scmgitlab "github.com/aoagents/agent-orchestrator/backend/internal/adapters/scm/gitlab"
	scmmulti "github.com/aoagents/agent-orchestrator/backend/internal/adapters/scm/multi"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/tracker/httpkit"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/lifecycle"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/prwatch"
	scmobserve "github.com/aoagents/agent-orchestrator/backend/internal/observe/scm"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	reviewsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/review"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// startSCMObserver wires the provider-neutral SCM observer with both GitHub
// and GitLab providers via a multi Provider dispatcher. Missing credentials
// for one provider do not prevent the other from starting; the observer is
// disabled only when no provider has usable credentials.
func startSCMObserver(ctx context.Context, store *sqlite.Store, lcm *lifecycle.Manager, branchStates scmobserve.BranchStateReconciler, gitlabCfg config.GitLabConfig, gitlabCooldown *httpkit.HostCooldownGate, reviewRefresher *scmReviewRefresher, telemetry ports.EventSink, prWatch prWatchWiring, logger *slog.Logger) <-chan struct{} {
	var named []scmmulti.NamedProvider

	ghProvider, ghErr := newGitHubSCMProvider(logger)
	if ghErr != nil {
		logSCMProviderDisabled(logger, "github", ghErr)
	} else {
		named = append(named, scmmulti.NamedProvider{Key: "github", Provider: ghProvider})
	}

	glProvider, glErr := newGitLabSCMProviderWithCooldown(gitlabCfg, gitlabCooldown, logger)
	if glErr != nil {
		logSCMProviderDisabled(logger, "gitlab", glErr)
	} else {
		named = append(named, scmmulti.NamedProvider{Key: "gitlab", Provider: glProvider})
	}

	if len(named) == 0 {
		logger.Warn("scm observer disabled: no usable SCM provider")
		return closedDone()
	}
	provider := scmmulti.New(named...)
	var observer *scmobserve.Observer
	var watcher *prwatch.Watcher
	var afterPoll func()
	if ghErr == nil && prWatch.allowed {
		watcher = prwatch.New(prwatch.Deps{
			Provider: ghProvider, Store: store, Enabled: prWatch.enabled, Matched: prWatch.matched, Logger: logger,
			WorkersLimited: func() bool { return observer.RateLimited("github") },
		})
		afterPoll = watcher.AfterWorkerPoll
	}
	observer = scmobserve.New(provider, store, lcm, scmobserve.Config{StartDelay: 2 * time.Second, Logger: logger, ScopedIdentityResolver: provider, BranchStates: branchStates, Telemetry: telemetry, AfterPoll: afterPoll})
	lcm.SetReviewThreadReader(observer)
	reviewRefresher.Bind(observer)
	if watcher == nil {
		return observer.Start(ctx)
	}
	watchDone := watcher.Start(ctx)
	prWatch.watching(watcher.Baseline)
	pollDone := observer.Start(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		<-pollDone
		<-watchDone
	}()
	return done
}

// prWatchWiring connects the watcher of orchestrators' PRs, which runs behind the observer.
type prWatchWiring struct {
	// allowed is false when AO_PR_WATCH=off.
	allowed bool
	enabled func(context.Context) bool
	matched func()
	// watching is told that watched PRs are looked at from now on.
	watching func(func(context.Context, domain.PRWatchRef, domain.FollowUpEvent) (string, error))
}

func newGitHubSCMProvider(logger *slog.Logger) (*scmgithub.Provider, error) {
	tokens := scmgithub.FallbackTokenSource{
		scmgithub.EnvTokenSource{EnvVars: []string{"AO_GITHUB_TOKEN"}},
		&scmgithub.GHTokenSource{},
	}
	return scmgithub.NewProvider(scmgithub.ProviderOptions{Token: tokens, SkipTokenPreflight: true, Logger: logger})
}

// newGitHubRepoResolver returns the resolver that follows github.com repository
// renames and transfers, sharing AO's GitHub auth. It returns a nil interface
// (not a typed nil) when the provider cannot be built, so callers degrade to
// exact origin matching.
func newGitHubRepoResolver(logger *slog.Logger) ports.GitHubRepositoryResolver {
	gh, err := newGitHubSCMProvider(logger)
	if err != nil {
		return nil
	}
	return scmgithub.NewRepoResolver(gh)
}

func newGitLabSCMProvider(gitlabCfg config.GitLabConfig, logger *slog.Logger) (*scmgitlab.Provider, error) {
	return newGitLabSCMProviderWithCooldown(gitlabCfg, nil, logger)
}

func newGitLabSCMProviderWithCooldown(gitlabCfg config.GitLabConfig, cooldown *httpkit.HostCooldownGate, logger *slog.Logger) (*scmgitlab.Provider, error) {
	tokens := scmgitlab.FallbackTokenSource{
		scmgitlab.EnvTokenSource{EnvVars: []string{"AO_GITLAB_TOKEN"}},
		&scmgitlab.GLabTokenSource{},
	}
	hostTokens := make(map[string]scmgitlab.TokenSource, len(gitlabCfg.HostTokens))
	for host, token := range gitlabCfg.HostTokens {
		hostTokens[host] = scmgitlab.StaticTokenSource(token)
	}
	return scmgitlab.NewProvider(scmgitlab.ProviderOptions{
		Token:              tokens,
		SkipTokenPreflight: true,
		Logger:             logger,
		AllowedHosts:       gitlabCfg.AllowedHosts,
		HostTokens:         hostTokens,
		Cooldown:           cooldown,
	})
}

func logSCMProviderDisabled(logger *slog.Logger, provider string, err error) {
	if errors.Is(err, scmgithub.ErrNoToken) || errors.Is(err, scmgithub.ErrAuthFailed) ||
		errors.Is(err, scmgitlab.ErrNoToken) || errors.Is(err, scmgitlab.ErrAuthFailed) {
		logger.Warn("scm provider disabled: no usable token", "provider", provider, "err", err)
	} else {
		logger.Warn("scm provider disabled: setup failed", "provider", provider, "err", err)
	}
}

// newMultiSCMProvider builds a multi-provider for use outside the polling
// observer (e.g. session service PR claiming). Returns nil when no provider
// has usable credentials — callers must tolerate a nil SCM.
func newMultiSCMProvider(gitlabCfg config.GitLabConfig, logger *slog.Logger) *scmmulti.Provider {
	return newMultiSCMProviderWithCooldown(gitlabCfg, nil, logger)
}

func newMultiSCMProviderWithCooldown(gitlabCfg config.GitLabConfig, cooldown *httpkit.HostCooldownGate, logger *slog.Logger) *scmmulti.Provider {
	var named []scmmulti.NamedProvider
	if gh, err := newGitHubSCMProvider(logger); err == nil {
		named = append(named, scmmulti.NamedProvider{Key: "github", Provider: gh})
	}
	if gl, err := newGitLabSCMProviderWithCooldown(gitlabCfg, cooldown, logger); err == nil {
		named = append(named, scmmulti.NamedProvider{Key: "gitlab", Provider: gl})
	}
	if len(named) == 0 {
		return nil
	}
	return scmmulti.New(named...)
}

// newMultiSCMMergerWithCooldown builds a multi-merger for PR merge actions, registering
// both GitHub and GitLab providers. When one provider is unavailable (missing
// token), the multi-merger still routes to the healthy one — same
// degrade-gracefully pattern as newMultiSCMProvider. Returns nil when no
// provider has usable credentials.
func newMultiSCMMergerWithCooldown(gitlabCfg config.GitLabConfig, cooldown *httpkit.HostCooldownGate, logger *slog.Logger) *scmmulti.Merger {
	var named []scmmulti.NamedMerger
	if gh, err := newGitHubSCMProvider(logger); err == nil {
		named = append(named, scmmulti.NamedMerger{Key: "github", Merger: gh})
	}
	if gl, err := newGitLabSCMProviderWithCooldown(gitlabCfg, cooldown, logger); err == nil {
		named = append(named, scmmulti.NamedMerger{Key: "gitlab", Merger: gl})
	}
	if len(named) == 0 {
		return nil
	}
	return scmmulti.NewMerger(named...)
}

// scmRefreshTarget is what the running observer offers early-refresh callers.
type scmRefreshTarget interface {
	reviewsvc.ThreadRefresher
	RequestSessionRefresh(sessionID domain.SessionID)
}

// scmReviewRefresher hands early-refresh requests to the SCM observer once it
// is running. Before then, or without any SCM provider, a request is dropped
// and the observer's regular poll picks the change up.
type scmReviewRefresher struct {
	mu     sync.RWMutex
	target scmRefreshTarget
}

// Bind attaches the running observer.
func (r *scmReviewRefresher) Bind(target scmRefreshTarget) {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.target = target
	r.mu.Unlock()
}

// RequestReviewRefresh forwards to the bound observer without blocking.
func (r *scmReviewRefresher) RequestReviewRefresh(prURL string) {
	if r == nil {
		return
	}
	r.mu.RLock()
	target := r.target
	r.mu.RUnlock()
	if target != nil {
		target.RequestReviewRefresh(prURL)
	}
}

// RequestSessionRefresh forwards to the bound observer without blocking.
func (r *scmReviewRefresher) RequestSessionRefresh(id domain.SessionID) {
	r.mu.RLock()
	target := r.target
	r.mu.RUnlock()
	if target != nil {
		target.RequestSessionRefresh(id)
	}
}

func closedDone() <-chan struct{} {
	done := make(chan struct{})
	close(done)
	return done
}

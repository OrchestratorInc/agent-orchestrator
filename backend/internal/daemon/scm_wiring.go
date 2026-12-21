package daemon

import (
	"context"
	"log/slog"
	"strings"
	"sync"
	"time"

	scmgithub "github.com/aoagents/agent-orchestrator/backend/internal/adapters/scm/github"
	scmgitlab "github.com/aoagents/agent-orchestrator/backend/internal/adapters/scm/gitlab"
	scmmulti "github.com/aoagents/agent-orchestrator/backend/internal/adapters/scm/multi"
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
func startSCMObserver(ctx context.Context, store *sqlite.Store, lcm *lifecycle.Manager, branchStates scmobserve.BranchStateReconciler, gitlabCfg config.GitLabConfig, reviewRefresher *scmReviewRefresher, telemetry ports.EventSink, prWatch prWatchWiring, logger *slog.Logger) <-chan struct{} {
	var named []scmmulti.NamedProvider

	ghProvider, ghErr := newGitHubSCMProvider(logger)
	if ghErr != nil {
		logSCMProviderDisabled(logger, "github", ghErr)
	} else {
		named = append(named, scmmulti.NamedProvider{Key: "github", Provider: ghProvider})
	}

	glProvider, glErr := newGitLabSCMProvider(gitlabCfg, logger)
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
	tokens := gitlabDotComTokenSource()
	hostTokens := gitlabHostTokenSources(gitlabCfg)
	return scmgitlab.NewProvider(scmgitlab.ProviderOptions{
		Token:              tokens,
		SkipTokenPreflight: true,
		Logger:             logger,
		AllowedHosts:       gitlabCfg.AllowedHosts,
		HostTokens:         hostTokens,
	})
}

// gitlabDotComTokenSource is the token chain for the default client
// (gitlab.com): the shared env vars, then glab scoped to gitlab.com. glab's own
// default host is never consulted unscoped — its status output is only trusted
// for the host it attributes a token to (scmgitlab.glabAuthTokenWith), because
// a token that cannot be attributed to gitlab.com may belong to an internal
// instance and must not be disclosed to a third party.
//
// `ao doctor` resolves the same chain for its gitlab.com probe (checkGitLabTokens
// in cli/doctor.go), so the two agree on which token gitlab.com is probed and
// polled with.
func gitlabDotComTokenSource() scmgitlab.TokenSource {
	return scmgitlab.DotComTokenSource()
}

// gitlabHostTokenSources maps every allowlisted self-managed host to the token
// source the provider should use for it: the explicit AO_GITLAB_HOST_TOKENS
// override when configured, otherwise a chain that asks glab for that host
// specifically. Without the per-host entry a multi-instance glab setup answers
// with whichever host it happens to list first.
//
// An entry with an empty token (`host=` in AO_GITLAB_HOST_TOKENS, which
// config.Load preserves) is not an override: binding it would leave the host
// with a token source that can only ever fail, silently disabling it. Such an
// entry falls through to the host chain instead.
func gitlabHostTokenSources(gitlabCfg config.GitLabConfig) map[string]scmgitlab.TokenSource {
	hostTokens := make(map[string]scmgitlab.TokenSource, len(gitlabCfg.HostTokens)+len(gitlabCfg.AllowedHosts))
	for _, host := range gitlabCfg.AllowedHosts {
		if host = scmgitlab.NormalizeHost(host); host != "" {
			hostTokens[host] = scmgitlab.HostTokenSource(host)
		}
	}
	for host, token := range gitlabCfg.HostTokens {
		host = scmgitlab.NormalizeHost(host)
		if host == "" || strings.TrimSpace(token) == "" {
			continue
		}
		hostTokens[host] = scmgitlab.StaticTokenSource(token)
	}
	return hostTokens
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
	var named []scmmulti.NamedProvider
	if gh, err := newGitHubSCMProvider(logger); err == nil {
		named = append(named, scmmulti.NamedProvider{Key: "github", Provider: gh})
	}
	if gl, err := newGitLabSCMProvider(gitlabCfg, logger); err == nil {
		named = append(named, scmmulti.NamedProvider{Key: "gitlab", Provider: gl})
	}
	if len(named) == 0 {
		return nil
	}
	return scmmulti.New(named...)
}

// newMultiSCMMerger builds a multi-merger for PR merge actions, registering
// both GitHub and GitLab providers. When one provider is unavailable (missing
// token), the multi-merger still routes to the healthy one — same
// degrade-gracefully pattern as newMultiSCMProvider. Returns nil when no
// provider has usable credentials.
func newMultiSCMMerger(gitlabCfg config.GitLabConfig, logger *slog.Logger) *scmmulti.Merger {
	var named []scmmulti.NamedMerger
	if gh, err := newGitHubSCMProvider(logger); err == nil {
		named = append(named, scmmulti.NamedMerger{Key: "github", Merger: gh})
	}
	if gl, err := newGitLabSCMProvider(gitlabCfg, logger); err == nil {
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

// Package multi provides a composite SCM provider that dispatches to
// per-host sub-providers based on the SCMRepo.Provider key set by
// ParseRepository. This allows the SCM observer to poll both GitHub and
// GitLab (and future providers) through a single Provider instance.
package multi

import (
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	scmobserve "github.com/aoagents/agent-orchestrator/backend/internal/observe/scm"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// NamedProvider pairs a routing key with a provider. The Key must match the
// string that the provider's ParseRepository sets in SCMRepo.Provider (e.g.
// "github", "gitlab").
type NamedProvider struct {
	Key      string
	Provider scmobserve.Provider
}

// Provider routes calls to the correct sub-provider based on
// SCMRepo.Provider. Registration order determines ParseRepository priority.
type Provider struct {
	ordered []NamedProvider
	byName  map[string]scmobserve.Provider
}

// New creates a Provider from one or more named sub-providers.
func New(providers ...NamedProvider) *Provider {
	m := &Provider{
		ordered: providers,
		byName:  make(map[string]scmobserve.Provider, len(providers)),
	}
	for _, p := range providers {
		m.byName[p.Key] = p.Provider
	}
	return m
}

func (m *Provider) resolve(key string) (scmobserve.Provider, error) {
	if p, ok := m.byName[key]; ok {
		return p, nil
	}
	return nil, errors.Errorf("scm multi: unknown provider %q", key)
}

// ParseRepository tries each sub-provider in registration order. The first
// match wins; each sub-provider returns false for hosts it doesn't own.
func (m *Provider) ParseRepository(remote string) (ports.SCMRepo, bool) {
	for _, np := range m.ordered {
		if repo, ok := np.Provider.ParseRepository(remote); ok {
			return repo, true
		}
	}
	return ports.SCMRepo{}, false
}

// RepoPRListGuard delegates to the sub-provider matching repo.Provider.
func (m *Provider) RepoPRListGuard(ctx context.Context, repo ports.SCMRepo, etag string) (ports.SCMGuardResult, error) {
	p, err := m.resolve(repo.Provider)
	if err != nil {
		return ports.SCMGuardResult{}, err
	}
	return p.RepoPRListGuard(ctx, repo, etag)
}

// ListPRsByRepo delegates to the sub-provider matching repo.Provider.
func (m *Provider) ListPRsByRepo(ctx context.Context, repo ports.SCMRepo, updatedAfter time.Time) ([]ports.SCMPRObservation, error) {
	p, err := m.resolve(repo.Provider)
	if err != nil {
		return nil, err
	}
	return p.ListPRsByRepo(ctx, repo, updatedAfter)
}

// ListOpenPRsByBranch delegates to the sub-provider matching repo.Provider
// when it supports a branch-filtered listing.
func (m *Provider) ListOpenPRsByBranch(ctx context.Context, repo ports.SCMRepo, branch string) ([]ports.SCMPRObservation, error) {
	p, err := m.resolve(repo.Provider)
	if err != nil {
		return nil, err
	}
	lister, ok := p.(branchPRLister)
	if !ok {
		return nil, errors.Errorf("%w: branch PR listing for provider %q", ports.ErrSCMUnsupported, repo.Provider)
	}
	return lister.ListOpenPRsByBranch(ctx, repo, branch)
}

// CommitChecksGuard delegates to the sub-provider matching repo.Provider.
func (m *Provider) CommitChecksGuard(ctx context.Context, repo ports.SCMRepo, headSHA, etag string) (ports.SCMGuardResult, error) {
	p, err := m.resolve(repo.Provider)
	if err != nil {
		return ports.SCMGuardResult{}, err
	}
	return p.CommitChecksGuard(ctx, repo, headSHA, etag)
}

// FetchPullRequests partitions refs by provider key, batches each group to
// the corresponding sub-provider, and merges the results back in order.
//
// Provider failures are scoped to their own refs: a GitLab timeout must not
// suppress successful GitHub observations. A failing provider leaves
// Fetched=false placeholders for its refs; healthy-provider results continue
// through persistence. A nil error is always returned: each failed
// placeholder carries its provider's error in obs.Error, and the observer's
// per-observation routing classifies rate-limit vs non-rate-limit per
// provider. Returning a top-level error would cause the observer to apply
// one error classification to ALL refs across ALL providers.
func (m *Provider) FetchPullRequests(ctx context.Context, refs []ports.SCMPRRef) ([]ports.SCMObservation, error) {
	// Partition refs by provider key.
	groups := make(map[string][]indexedRef)
	for i, r := range refs {
		groups[r.Repo.Provider] = append(groups[r.Repo.Provider], indexedRef{idx: i, ref: r})
	}

	results := make([]ports.SCMObservation, len(refs))
	groupErrs := make(map[string]error)

	for key, irefs := range groups {
		p, err := m.resolve(key)
		if err != nil {
			groupErrs[key] = err
			for _, ir := range irefs {
				results[ir.idx] = ports.SCMObservation{
					Fetched:  false,
					Provider: key,
					Host:     ir.ref.Repo.Host,
					Repo:     repoFullNameFromRef(ir.ref.Repo),
					PR:       ports.SCMPRObservation{Number: ir.ref.Number, URL: ir.ref.URL},
				}
			}
			continue
		}
		batch := make([]ports.SCMPRRef, len(irefs))
		for j, ir := range irefs {
			batch[j] = ir.ref
		}
		obs, err := p.FetchPullRequests(ctx, batch)
		if err != nil {
			groupErrs[key] = err
		}
		for j, ir := range irefs {
			if j < len(obs) {
				results[ir.idx] = obs[j]
			} else {
				// Provider returned fewer observations than refs — leave a
				// Fetched=false placeholder so the observer rejects it.
				results[ir.idx] = ports.SCMObservation{
					Fetched:  false,
					Provider: key,
					Host:     ir.ref.Repo.Host,
					Repo:     repoFullNameFromRef(ir.ref.Repo),
					PR:       ports.SCMPRObservation{Number: ir.ref.Number, URL: ir.ref.URL},
				}
			}
			// Attach the failed provider's error as transient per-observation
			// metadata so the observer can route rate-limit errors to
			// per-provider cooldown and non-rate-limit errors to
			// refresh-incomplete, without discarding the classification
			// (review Item 7). The observer nils this out before persistence.
			// Only attach to Fetched=false observations — a partial batch may
			// contain Fetched=true observations that must not carry the error.
			if err != nil && !results[ir.idx].Fetched {
				results[ir.idx].Error = err
			}
		}
	}

	// Always return a nil top-level error when groupErrs is non-empty.
	// Each failed placeholder already carries its provider's error in
	// obs.Error, and the observer's per-observation routing at the
	// !obs.Fetched branch classifies rate-limit vs non-rate-limit per
	// observation. The "missing from chunk" loop calls markRepoRefreshFailed
	// for all Fetched=false observations. Returning an arbitrary map-iteration
	// error here would cause the observer's chunk loop to discard ALL results
	// and apply one error classification to ALL refs across ALL providers —
	// e.g. treating a GitLab auth error as a GitHub rate-limit cooldown.
	//
	// This covers both the partial-batch case (some Fetched=true, some
	// Fetched=false) and the all-fail case (no Fetched=true in any group).
	// In the all-fail case, every placeholder has obs.Error set, so the
	// observer enters per-provider cooldown or marks refresh-incomplete for
	// each provider individually — never cross-provider.
	return results, nil
}

// FetchFailedCheckLogTail delegates to the sub-provider matching repo.Provider.
func (m *Provider) FetchFailedCheckLogTail(ctx context.Context, repo ports.SCMRepo, check ports.SCMCheckObservation) (string, error) {
	p, err := m.resolve(repo.Provider)
	if err != nil {
		return "", err
	}
	return p.FetchFailedCheckLogTail(ctx, repo, check)
}

// FetchReviewThreads delegates to the sub-provider matching ref.Repo.Provider.
func (m *Provider) FetchReviewThreads(ctx context.Context, ref ports.SCMPRRef) (ports.SCMReviewObservation, error) {
	p, err := m.resolve(ref.Repo.Provider)
	if err != nil {
		return ports.SCMReviewObservation{}, err
	}
	return p.FetchReviewThreads(ctx, ref)
}

// FetchReviewThreadsByID delegates to the sub-provider matching
// ref.Repo.Provider when that provider can read threads by id.
func (m *Provider) FetchReviewThreadsByID(ctx context.Context, ref ports.SCMPRRef, ids []string) ([]ports.SCMReviewThreadObservation, error) {
	p, err := m.resolve(ref.Repo.Provider)
	if err != nil {
		return nil, err
	}
	reader, ok := p.(ports.SCMReviewThreadsByID)
	if !ok {
		return nil, fmt.Errorf("%w: review threads by id for provider %q", ports.ErrSCMUnsupported, ref.Repo.Provider)
	}
	return reader.FetchReviewThreadsByID(ctx, ref, ids)
}

// FetchBranchChecks delegates to the sub-provider matching repo.Provider when
// that provider can read a branch's checks.
func (m *Provider) FetchBranchChecks(ctx context.Context, repo ports.SCMRepo, branch string) (ports.SCMBranchCheckSet, error) {
	reader, err := m.branchChecks(repo)
	if err != nil {
		return ports.SCMBranchCheckSet{}, err
	}
	return reader.FetchBranchChecks(ctx, repo, branch)
}

// FetchCommitChecks delegates like FetchBranchChecks.
func (m *Provider) FetchCommitChecks(ctx context.Context, repo ports.SCMRepo, sha string) (ports.SCMBranchCheckSet, error) {
	reader, err := m.branchChecks(repo)
	if err != nil {
		return ports.SCMBranchCheckSet{}, err
	}
	return reader.FetchCommitChecks(ctx, repo, sha)
}

// FetchCheckRunFailures delegates like FetchBranchChecks.
func (m *Provider) FetchCheckRunFailures(ctx context.Context, repo ports.SCMRepo, runID string) ([]string, error) {
	reader, err := m.branchChecks(repo)
	if err != nil {
		return nil, err
	}
	return reader.FetchCheckRunFailures(ctx, repo, runID)
}

func (m *Provider) branchChecks(repo ports.SCMRepo) (ports.SCMBranchChecks, error) {
	p, err := m.resolve(repo.Provider)
	if err != nil {
		return nil, err
	}
	reader, ok := p.(ports.SCMBranchChecks)
	if !ok {
		return nil, fmt.Errorf("%w: branch checks for provider %q", ports.ErrSCMUnsupported, repo.Provider)
	}
	return reader, nil
}

// RequestReview delegates to the sub-provider matching request.PR.Repo.Provider
// when that provider supports review-request mutations.
func (m *Provider) RequestReview(ctx context.Context, request ports.SCMReviewRequest) error {
	if m == nil {
		return errors.Errorf("%w: review request provider is unavailable", ports.ErrSCMUnsupported)
	}
	p, err := m.resolve(request.PR.Repo.Provider)
	if err != nil {
		return err
	}
	requester, ok := p.(ports.SCMReviewRequester)
	if !ok {
		return errors.Errorf("%w: review requests for provider %q", ports.ErrSCMUnsupported, request.PR.Repo.Provider)
	}
	return requester.RequestReview(ctx, request)
}

// ResolveReviewThread delegates to the sub-provider matching request.PR.Repo.Provider
// when that provider supports review-thread resolve mutations.
func (m *Provider) ResolveReviewThread(ctx context.Context, request ports.SCMReviewResolveRequest) error {
	if m == nil {
		return errors.Errorf("%w: review thread resolver is unavailable", ports.ErrSCMUnsupported)
	}
	p, err := m.resolve(request.PR.Repo.Provider)
	if err != nil {
		return err
	}
	resolver, ok := p.(ports.SCMReviewResolver)
	if !ok {
		return errors.Errorf("%w: review thread resolve for provider %q", ports.ErrSCMUnsupported, request.PR.Repo.Provider)
	}
	return resolver.ResolveReviewThread(ctx, request)
}

// ChangePullRequestState delegates to the sub-provider matching
// request.PR.Repo.Provider when that provider supports PR state mutations.
func (m *Provider) ChangePullRequestState(ctx context.Context, request ports.SCMPRStateRequest) error {
	if m == nil {
		return errors.Errorf("%w: pull request state provider is unavailable", ports.ErrSCMUnsupported)
	}
	p, err := m.resolve(request.PR.Repo.Provider)
	if err != nil {
		return err
	}
	changer, ok := p.(ports.SCMPRStateChanger)
	if !ok {
		return errors.Errorf("%w: pull request state changes for provider %q", ports.ErrSCMUnsupported, request.PR.Repo.Provider)
	}
	return changer.ChangePullRequestState(ctx, request)
}

// mergeQueuer returns the sub-provider for name when it has merge queues.
func (m *Provider) mergeQueuer(name string) (ports.SCMMergeQueuer, error) {
	if m == nil {
		return nil, errors.Errorf("%w: merge queue provider is unavailable", ports.ErrSCMUnsupported)
	}
	p, err := m.resolve(name)
	if err != nil {
		return nil, err
	}
	queuer, ok := p.(ports.SCMMergeQueuer)
	if !ok {
		return nil, errors.Errorf("%w: merge queues for provider %q", ports.ErrSCMUnsupported, name)
	}
	return queuer, nil
}

// EnqueuePullRequest delegates to the sub-provider matching request.PR.Repo.Provider.
func (m *Provider) EnqueuePullRequest(ctx context.Context, request ports.SCMEnqueueRequest) (domain.MergeQueueEntry, error) {
	queuer, err := m.mergeQueuer(request.PR.Repo.Provider)
	if err != nil {
		return domain.MergeQueueEntry{}, err
	}
	return queuer.EnqueuePullRequest(ctx, request)
}

// DequeuePullRequest delegates to the sub-provider matching request.PR.Repo.Provider.
func (m *Provider) DequeuePullRequest(ctx context.Context, request ports.SCMDequeueRequest) error {
	queuer, err := m.mergeQueuer(request.PR.Repo.Provider)
	if err != nil {
		return err
	}
	return queuer.DequeuePullRequest(ctx, request)
}

// stacker returns the sub-provider for name when it supports stacks.
func (m *Provider) stacker(name string) (ports.SCMStacker, error) {
	if m == nil {
		return nil, errors.Errorf("%w: stack provider is unavailable", ports.ErrSCMUnsupported)
	}
	p, err := m.resolve(name)
	if err != nil {
		return nil, err
	}
	stacker, ok := p.(ports.SCMStacker)
	if !ok {
		return nil, errors.Errorf("%w: stacks for provider %q", ports.ErrSCMUnsupported, name)
	}
	return stacker, nil
}

// PullRequestStack delegates to the sub-provider matching ref.Repo.Provider.
func (m *Provider) PullRequestStack(ctx context.Context, ref ports.SCMPRRef) (ports.SCMStack, bool, error) {
	stacker, err := m.stacker(ref.Repo.Provider)
	if err != nil {
		return ports.SCMStack{}, false, err
	}
	return stacker.PullRequestStack(ctx, ref)
}

// FindOpenPullRequest delegates to the sub-provider matching repo.Provider.
func (m *Provider) FindOpenPullRequest(ctx context.Context, repo ports.SCMRepo, branch string) (ports.SCMPRRef, bool, error) {
	stacker, err := m.stacker(repo.Provider)
	if err != nil {
		return ports.SCMPRRef{}, false, err
	}
	return stacker.FindOpenPullRequest(ctx, repo, branch)
}

// RegisterStacked delegates to the sub-provider matching request.Repo.Provider.
func (m *Provider) RegisterStacked(ctx context.Context, request ports.SCMStackRegisterRequest) (ports.SCMStack, error) {
	stacker, err := m.stacker(request.Repo.Provider)
	if err != nil {
		return ports.SCMStack{}, err
	}
	return stacker.RegisterStacked(ctx, request)
}

// MergeStack delegates to the sub-provider matching request.PR.Repo.Provider.
func (m *Provider) MergeStack(ctx context.Context, request ports.SCMStackMergeRequest) (ports.SCMStackMergeStatus, error) {
	stacker, err := m.stacker(request.PR.Repo.Provider)
	if err != nil {
		return "", err
	}
	return stacker.MergeStack(ctx, request)
}

// CommitsBehind delegates to the sub-provider matching repo.Provider.
func (m *Provider) CommitsBehind(ctx context.Context, repo ports.SCMRepo, base, head string) (int, error) {
	stacker, err := m.stacker(repo.Provider)
	if err != nil {
		return 0, err
	}
	return stacker.CommitsBehind(ctx, repo, base, head)
}

// HeadChecks delegates to the sub-provider matching repo.Provider when that
// provider can read a commit's checks.
func (m *Provider) HeadChecks(ctx context.Context, repo ports.SCMRepo, sha string) (ports.SCMHeadChecks, error) {
	if m == nil {
		return ports.SCMHeadChecks{}, errors.Errorf("%w: head checks provider is unavailable", ports.ErrSCMUnsupported)
	}
	p, err := m.resolve(repo.Provider)
	if err != nil {
		return ports.SCMHeadChecks{}, err
	}
	reader, ok := p.(ports.SCMHeadChecksReader)
	if !ok {
		return ports.SCMHeadChecks{}, errors.Errorf("%w: head checks for provider %q", ports.ErrSCMUnsupported, repo.Provider)
	}
	return reader.HeadChecks(ctx, repo, sha)
}

// CanMergeAsAdmin delegates to the sub-provider matching pr.Repo.Provider when
// that provider can tell whether the account may bypass branch rules.
func (m *Provider) CanMergeAsAdmin(ctx context.Context, pr ports.SCMPRRef) (bool, error) {
	if m == nil {
		return false, errors.Errorf("%w: admin merge provider is unavailable", ports.ErrSCMUnsupported)
	}
	p, err := m.resolve(pr.Repo.Provider)
	if err != nil {
		return false, err
	}
	checker, ok := p.(ports.SCMAdminMergeChecker)
	if !ok {
		return false, errors.Errorf("%w: admin merge for provider %q", ports.ErrSCMUnsupported, pr.Repo.Provider)
	}
	return checker.CanMergeAsAdmin(ctx, pr)
}

// PostComment delegates to the sub-provider matching request.PR.Repo.Provider
// when that provider supports posting comments.
func (m *Provider) PostComment(ctx context.Context, request ports.SCMCommentRequest) (ports.SCMCommentResult, error) {
	if m == nil {
		return ports.SCMCommentResult{}, errors.Errorf("%w: comment provider is unavailable", ports.ErrSCMUnsupported)
	}
	p, err := m.resolve(request.PR.Repo.Provider)
	if err != nil {
		return ports.SCMCommentResult{}, err
	}
	commenter, ok := p.(ports.SCMCommenter)
	if !ok {
		return ports.SCMCommentResult{}, errors.Errorf("%w: comments for provider %q", ports.ErrSCMUnsupported, request.PR.Repo.Provider)
	}
	return commenter.PostComment(ctx, request)
}

// attachmentStore returns the sub-provider for name when it stores comment
// attachments.
func (m *Provider) attachmentStore(name string) (ports.SCMAttachmentStore, error) {
	if m == nil {
		return nil, errors.Errorf("%w: attachment provider is unavailable", ports.ErrSCMUnsupported)
	}
	p, err := m.resolve(name)
	if err != nil {
		return nil, err
	}
	store, ok := p.(ports.SCMAttachmentStore)
	if !ok {
		return nil, errors.Errorf("%w: attachments for provider %q", ports.ErrSCMUnsupported, name)
	}
	return store, nil
}

// AttachmentAccess delegates to the sub-provider matching pr.Repo.Provider.
func (m *Provider) AttachmentAccess(ctx context.Context, pr ports.SCMPRRef) (ports.SCMAttachmentAccess, error) {
	store, err := m.attachmentStore(pr.Repo.Provider)
	if err != nil {
		return ports.SCMAttachmentAccess{}, err
	}
	return store.AttachmentAccess(ctx, pr)
}

// StoreAttachments delegates to the sub-provider matching batch.PR.Repo.Provider.
func (m *Provider) StoreAttachments(ctx context.Context, batch ports.SCMAttachmentBatch) (ports.SCMStoredAttachments, error) {
	store, err := m.attachmentStore(batch.PR.Repo.Provider)
	if err != nil {
		return ports.SCMStoredAttachments{}, err
	}
	return store.StoreAttachments(ctx, batch)
}

// DiscardAttachments delegates to the sub-provider matching pr.Repo.Provider.
func (m *Provider) DiscardAttachments(ctx context.Context, pr ports.SCMPRRef, handle string) error {
	store, err := m.attachmentStore(pr.Repo.Provider)
	if err != nil {
		return err
	}
	return store.DiscardAttachments(ctx, pr, handle)
}

type branchPRLister interface {
	ListOpenPRsByBranch(ctx context.Context, repo ports.SCMRepo, branch string) ([]ports.SCMPRObservation, error)
}

type credentialChecker interface {
	SCMCredentialsAvailable(ctx context.Context) (bool, error)
}

// identityResolver is the type assertion used by
// AuthenticatedIdentityForProvider to delegate to a sub-provider's existing
// AuthenticatedIdentity method. Sub-providers that are not host-scoped
// (e.g. GitHub) satisfy this interface.
type identityResolver interface {
	AuthenticatedIdentity(ctx context.Context) (ports.SCMIdentity, error)
}

// hostScopedIdentityResolver is the type assertion used by
// AuthenticatedIdentityForProvider to delegate to a sub-provider's
// per-host identity method (e.g. GitLab's AuthenticatedIdentityForHost).
// Host-scoped sub-providers satisfy this interface in addition to, or
// instead of, identityResolver.
type hostScopedIdentityResolver interface {
	AuthenticatedIdentityForHost(ctx context.Context, host string) (ports.SCMIdentity, error)
}

// SCMCredentialsAvailable returns true if ANY sub-provider has usable credentials.
// When no provider reports usable credentials, the first real error (if any)
// is returned so CheckCredentialsOnce retries on the next poll rather than
// definitively disabling SCM observation until daemon restart (review Item 8).
// A healthy provider's success always wins and suppresses transient errors
// from other providers.
func (m *Provider) SCMCredentialsAvailable(ctx context.Context) (bool, error) {
	var firstErr error
	for _, np := range m.ordered {
		cc, ok := np.Provider.(credentialChecker)
		if !ok {
			continue
		}
		avail, err := cc.SCMCredentialsAvailable(ctx)
		if avail {
			return true, nil
		}
		if err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return false, firstErr
}

type indexedRef struct {
	idx int
	ref ports.SCMPRRef
}

// repoFullNameFromRef returns the display repository name from a ref's
// SCMRepo, preferring the pre-filled Repo field and falling back to
// Owner + "/" + Name when Repo is empty. This ensures Fetched=false
// placeholders retain the repository context of the ref they represent.
func repoFullNameFromRef(repo ports.SCMRepo) string {
	if repo.Repo != "" {
		return repo.Repo
	}
	return repo.Owner + "/" + repo.Name
}

// AuthenticatedIdentityForProvider resolves the authenticated identity for the
// sub-provider matching the given provider key. The host parameter is passed
// through to host-scoped sub-providers (e.g. GitLab) so that self-managed
// hosts resolve identity against the correct client. Sub-providers that are
// not host-scoped (e.g. GitHub) ignore the host parameter. It satisfies
// ports.ScopedIdentityResolver.
func (m *Provider) AuthenticatedIdentityForProvider(ctx context.Context, provider, host string) (ports.SCMIdentity, error) {
	p, err := m.resolve(provider)
	if err != nil {
		return ports.SCMIdentity{}, err
	}
	// Prefer the host-scoped path when the sub-provider supports it (GitLab).
	if hs, ok := p.(hostScopedIdentityResolver); ok {
		return hs.AuthenticatedIdentityForHost(ctx, host)
	}
	// Fall back to the non-host-scoped path (GitHub).
	resolver, ok := p.(identityResolver)
	if !ok {
		return ports.SCMIdentity{}, errors.Errorf("scm multi: provider %q does not implement AuthenticatedIdentity", provider)
	}
	return resolver.AuthenticatedIdentity(ctx)
}

// This file defines provider-neutral SCM DTOs used at the boundary between the
// SCM observer, persistence layer, and lifecycle manager. Provider adapters fill
// these structs with normalized facts so downstream code does not depend on raw
// GitHub payloads or GitHub-specific enum names.
package ports

import (
	"context"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// ErrSCMNotFound is the provider-neutral sentinel for successful SCM lookups
// that found no matching resource, such as a branch with no open pull request.
var ErrSCMNotFound = errors.New("scm: not found")

// SCMRepo identifies a repository without assuming a provider-specific URL
// shape. Repo is conventionally "owner/name" for providers that expose an
// owner namespace, while Owner/Name are kept split for provider calls.
type SCMRepo struct {
	// Provider is the normalized SCM provider name, e.g. "github".
	Provider string
	// Host is the SCM host, e.g. "github.com" or a GitHub Enterprise host.
	Host string
	// Owner is the provider-specific namespace/organization/user.
	Owner string
	// Name is the repository name without the owner namespace.
	Name string
	// Repo is the display/stable full repository name, usually "owner/name".
	Repo string
}

// SCMPRRef identifies a pull request within a provider-neutral repository.
type SCMPRRef struct {
	// Repo is the normalized repository that owns the pull request.
	Repo SCMRepo
	// Number is the provider's pull request number within the repository.
	Number int
	// URL is the canonical browser URL when already known locally.
	URL string
	// DetailsUpdatedAt is the provider updatedAt of the PR state the caller's
	// stored details were read from. While the PR's updatedAt still equals it,
	// a provider may leave the observation's PR.Details nil instead of reading
	// them again. Zero asks for the details unconditionally.
	DetailsUpdatedAt time.Time
}

// SCMGuardResult is an ETag-style cache guard result. NotModified maps to HTTP
// 304 for providers that support it.
type SCMGuardResult struct {
	// ETag is the latest provider cache validator for this guard endpoint.
	ETag string
	// NotModified is true when the provider reported no change since the ETag.
	NotModified bool
}

// SCMObservation is the provider-neutral pull-request observation emitted by
// the SCM observer and consumed by lifecycle. Provider adapters normalize their
// SCM-specific payloads into this DTO before the observer persists/notifies.
type SCMObservation struct {
	// Fetched is true only when the provider refresh succeeded and the nested
	// facts are authoritative for this poll.
	Fetched bool
	// ObservedAt is the observer timestamp for this normalized snapshot.
	ObservedAt time.Time

	// Provider is the normalized SCM provider name, e.g. "github".
	Provider string
	// Host is the SCM host that served this observation.
	Host string
	// Repo is the full repository name shown to AO users, usually "owner/name".
	Repo string

	// PR contains pull-request metadata such as branches, title, state, and diff stats.
	PR SCMPRObservation
	// CI contains the rolled-up CI state, checks, failing fingerprint, and log tail.
	CI SCMCIObservation
	// Review contains review decision plus normalized review threads/comments.
	Review SCMReviewObservation
	// Mergeability contains AO's mergeability verdict and blockers.
	Mergeability SCMMergeabilityObservation
	// Viewer is the login AO's SCM credentials act as on this provider and
	// host, the account the agent posts with; empty when unknown.
	Viewer string

	// Error classifies a Fetched=false result, including a permanent not-found
	// miss or a transient per-observation failure from a composite provider. It
	// is NOT durable state: callers inspect it before persistence, then discard
	// it so the storage layer never sees provider-error classification. A
	// non-nil Error always implies Fetched=false.
	Error error

	// Changed marks which semantic buckets changed compared with the DB snapshot.
	Changed SCMChanged

	// Trigger names what made the observer read this PR (SCMTrigger*), for
	// latency telemetry. Empty when the observation came from elsewhere.
	Trigger string `json:"-"`
}

// What made the SCM observer read a PR, reported as trigger on
// ao.pr_feedback.delivered.
const (
	// SCMTriggerTick is the regular poll cadence.
	SCMTriggerTick = "tick"
	// SCMTriggerForcedReview is a poll asked for by an AO review submission.
	SCMTriggerForcedReview = "forced_review"
	// SCMTriggerSessionRefresh is an early refresh after a local command that
	// probably changed the PR (gh pr merge, git push).
	SCMTriggerSessionRefresh = "session_refresh"
)

// SCMChanged marks which semantic state buckets changed in the successful poll.
type SCMChanged struct {
	// Metadata is true when PR metadata or mergeability facts changed.
	Metadata bool
	// CI is true when check/CI facts or failure logs changed.
	CI bool
	// Review is true when review decision, threads, or comments changed.
	Review bool
}

// SCMIdentity describes the account authenticated with the SCM provider.
type SCMIdentity struct {
	// Login is the provider login/name of the authenticated account.
	Login string
	// Human is true when the provider identifies the account as a human user.
	Human bool
}

// Authored reports whether author is this account: a human account whose
// login matches, ignoring case and surrounding space. AO attaches a PR to a
// session automatically only when the account authored it, so another
// developer's PR on a matching branch is never attached.
func (id SCMIdentity) Authored(author string) bool {
	login := strings.TrimSpace(id.Login)
	return id.Human && login != "" && strings.EqualFold(strings.TrimSpace(author), login)
}

// ScopedIdentityResolver resolves the authenticated identity for a specific
// provider key and host. Multi-provider implementations use this to delegate
// to the matching sub-provider's identity method, passing host through so
// that self-managed GitLab hosts resolve identity against the correct client.
// GitHub sub-providers ignore host (their identity is not host-scoped).
type ScopedIdentityResolver interface {
	AuthenticatedIdentityForProvider(ctx context.Context, provider, host string) (SCMIdentity, error)
}

// SCMPRObservation carries provider-neutral PR metadata.
type SCMPRObservation struct {
	// ProviderID is the provider-owned immutable identifier for this PR/MR.
	// Consumers scope it by the observation's provider and host.
	ProviderID string
	// URL is the canonical PR URL used as the persistence key.
	URL string
	// URLAlias is the previously requested URL when it resolved to URL.
	URLAlias string
	// Number is the provider's PR number in the repository.
	Number int
	// State is AO's normalized PR state: draft, open, merged, or closed.
	State string
	// Draft is true when the PR is marked draft/work-in-progress.
	Draft bool
	// Merged is true when the PR has been merged.
	Merged bool
	// Closed is true when the PR is closed without being merged.
	Closed bool
	// SourceBranch is the PR head/source branch name.
	SourceBranch string
	// HeadRepo is the full name (owner/name) of the repository the PR head
	// branch lives in. It matches the base repo for same-repo PRs and differs
	// for PRs opened from a fork, so branch-prefix attribution can ignore forks.
	HeadRepo string
	// BaseRepo is the provider's current full name of the base repository.
	BaseRepo string
	// HeadFromFork is true when the head branch lives in another repository
	// than the base, so its name says nothing about the base's branches.
	// HeadIsDefaultBranch is true when the head is the repository's default
	// branch, as in a main -> release sync PR. A provider that cannot tell
	// leaves them false. Both are omitted from the metadata hash when false,
	// so adding them did not change the hash of an ordinary PR.
	HeadFromFork        bool `json:",omitempty"`
	HeadIsDefaultBranch bool `json:",omitempty"`
	// TargetBranch is the PR base/target branch name.
	TargetBranch string
	// HeadSHA is the current head commit SHA for the PR.
	HeadSHA string
	// Title is the provider PR title.
	Title string
	// Additions is the provider-reported added line count.
	Additions int
	// Deletions is the provider-reported deleted line count.
	Deletions int
	// ChangedFiles is the provider-reported changed file count.
	ChangedFiles int
	// Author is the provider login/name of the PR author.
	Author string
	// AuthorAvatarURL is the provider-hosted profile image URL for the PR author.
	// It is optional because not every provider or historical record supplies one.
	AuthorAvatarURL string
	// BaseSHA is the current base branch SHA when the provider supplies it.
	BaseSHA string
	// MergeCommitSHA is the merge commit SHA when the PR has one.
	MergeCommitSHA string

	// ProviderState preserves the provider's raw PR state enum/string.
	ProviderState string
	// ProviderMergeable preserves the provider's raw mergeable enum/string.
	ProviderMergeable string
	// ProviderMergeStateStatus preserves provider-specific merge status detail.
	ProviderMergeStateStatus string
	// HTMLURL is the provider browser URL; it usually matches URL.
	HTMLURL string
	// MergeQueueRequired says the base branch merges through a merge queue.
	MergeQueueRequired bool
	// MergeQueue is the PR's merge queue entry, nil while it isn't queued.
	MergeQueue *domain.MergeQueueEntry

	// CreatedAtProvider is the provider's PR creation timestamp.
	CreatedAtProvider time.Time
	// UpdatedAtProvider is the provider's last PR update timestamp.
	UpdatedAtProvider time.Time
	// MergedAtProvider is the provider's merge timestamp when merged.
	MergedAtProvider time.Time
	// ClosedAtProvider is the provider's close timestamp when closed.
	ClosedAtProvider time.Time

	// Details is the PR's description, labels, requested reviewers, commits and
	// conversation comments.
	// Nil when the provider did not read them, so the stored ones are kept.
	// It is left out of the observer's metadata hash (json:"-"): a provider
	// reads details only when they are missing or the PR's updatedAt moved,
	// which the hash already covers, so a pass that skipped them must not look
	// like a change.
	Details *domain.PullRequestDetails `json:"-"`
	// DetailsPending is set when the provider needed the details (none were
	// stored, or the PR's updatedAt moved) but could not read them. The
	// observer then keeps the PR's refresh incomplete, so the repository's
	// cursor doesn't advance past it and the next poll reads them again.
	DetailsPending bool `json:"-"`
}

// SCMCIObservation carries aggregate CI state plus failing-check details.
type SCMCIObservation struct {
	// Summary is AO's normalized aggregate CI state: unknown, pending, passing, or failing.
	Summary string
	// Finished is Summary once every check has ended; empty when the provider leaves it to Checks.
	Finished string
	// NoChecks means the provider confirmed HeadSHA has no checks.
	NoChecks bool
	// HeadSHA is the commit SHA that the check data applies to.
	HeadSHA string
	// FailedFingerprint is a stable semantic signature of current failing checks.
	FailedFingerprint string
	// Checks contains all normalized visible check/status contexts.
	Checks []SCMCheckObservation
	// FailedChecks contains only failing/cancelled checks that may need agent action.
	FailedChecks []SCMCheckObservation
	// FailureLogTail is the combined tail of newly fetched failed-check logs.
	FailureLogTail string
	// Partial is true when the CI check listing was truncated by the
	// provider's pagination cap (e.g. more than 1,000 pipeline jobs). When
	// true, Checks/FailedChecks are a bounded snapshot, not an authoritative
	// complete CI state — the observer must not overwrite durable checks as
	// Fetched=true complete (review Item 13). Mirrors SCMReviewObservation.Partial.
	Partial bool
}

// ApplyStoredLogTails fills the failed checks' log tails from stored checks of
// the same head commit, so a re-read of an unchanged failure carries the same
// tails as the observation that fetched them (the CI nudge's dedup signature
// includes them). It reports false, changing nothing it cannot complete, when a
// failed check has no stored tail.
func (ci *SCMCIObservation) ApplyStoredLogTails(checks []domain.PullRequestCheck) bool {
	tailsByName := map[string]string{}
	for _, ch := range checks {
		if ci.HeadSHA != "" && ch.CommitHash != "" && ch.CommitHash != ci.HeadSHA {
			continue
		}
		if ch.LogTail != "" && ch.Status == domain.PRCheckFailed {
			tailsByName[ch.Name] = ch.LogTail
		}
	}
	if len(tailsByName) == 0 {
		return false
	}
	tails := make([]string, 0, len(ci.FailedChecks))
	for i := range ci.FailedChecks {
		tail := tailsByName[ci.FailedChecks[i].Name]
		if tail == "" {
			return false
		}
		tails = append(tails, tail)
	}
	for i := range ci.FailedChecks {
		ci.FailedChecks[i].LogTail = tailsByName[ci.FailedChecks[i].Name]
	}
	for i := range ci.Checks {
		if tail := tailsByName[ci.Checks[i].Name]; tail != "" {
			ci.Checks[i].LogTail = tail
		}
	}
	ci.FailureLogTail = strings.Join(tails, "\n---\n")
	return true
}

// SCMCheckObservation is one normalized check/status context. ProviderID is an
// optional provider-owned identifier (for GitHub, Actions job/check-run id) used
// by the provider to fetch logs; consumers should not attach meaning to it.
type SCMCheckObservation struct {
	// Name is the check run name or commit status context name.
	Name string
	// Status is AO's normalized check status.
	Status string
	// Conclusion is the provider conclusion/state string preserved for detail.
	Conclusion string
	// URL is a provider link to the check/status details.
	URL string
	// LogTail is the last 20 lines of a failed job log when fetched.
	LogTail string
	// ProviderID is an opaque provider id used for follow-up provider calls.
	ProviderID string
	// CompletedAt is when the provider finished the check (a status context's
	// createdAt); zero while running or when unknown. It feeds latency
	// telemetry only, so it stays out of the CI hash (json:"-"): a re-run must
	// not read as a CI change, and adding it left stored hashes unchanged.
	CompletedAt time.Time `json:"-"`
}

// SCMReviewObservation carries normalized review-decision and review-thread facts.
type SCMReviewObservation struct {
	// Decision is AO's normalized review decision.
	Decision string
	// Reviews contains submitted review summaries fetched on the slower review cadence.
	Reviews []SCMReviewSummaryObservation
	// Threads contains normalized review threads fetched on the slower review cadence.
	Threads []SCMReviewThreadObservation
	// Partial is true when the provider intentionally fetched and persisted a
	// bounded review-thread window instead of a complete PR-lifetime snapshot.
	// Consumers should treat Threads as a merge/update set in that case.
	Partial bool
}

// SCMReviewSummaryObservation is one submitted review with its provider summary URL.
type SCMReviewSummaryObservation struct {
	// ID is the provider's stable submitted-review identifier.
	ID string
	// Author is the provider login/name of the reviewer.
	Author string
	// State is AO's normalized review decision for this review.
	State string
	// URL is a provider link to the submitted review summary.
	URL string
	// Body is the reviewer's submitted summary text, empty when the provider
	// review carried no body.
	Body string
	// TargetSHA is the PR head commit SHA this provider review was submitted
	// against, when the provider exposes it.
	TargetSHA string
	// IsBot is true when the provider identifies the reviewer as a bot.
	IsBot bool
	// SubmittedAt is the provider's review submission timestamp.
	SubmittedAt time.Time
}

// SCMReviewThreadObservation is a normalized review thread with comments.
type SCMReviewThreadObservation struct {
	// ID is the provider's stable review thread identifier.
	ID string
	// Path is the file path the thread is anchored to.
	Path string
	// Line is the line number the thread is anchored to when supplied.
	Line int
	// Side is "LEFT" when Line counts in the old file (a comment on a deleted
	// line), and empty otherwise. Left out of the JSON when empty: the review
	// hash reads this struct, and an unchanged thread must keep its hash.
	Side string `json:",omitempty"`
	// Resolved is true when the provider marks the thread resolved.
	Resolved bool
	// IsBot is true when the thread's comments are all/primarily bot-authored.
	IsBot bool
	// Comments contains normalized comments in this review thread.
	Comments []SCMReviewCommentObservation
}

// SCMReviewCommentObservation is one normalized review comment.
type SCMReviewCommentObservation struct {
	// ID is the provider's stable review comment identifier.
	ID string
	// ReviewID is the provider's stable identifier for the parent review.
	ReviewID string
	// Author is the provider login/name of the commenter.
	Author string
	// Body is the review comment text.
	Body string
	// URL is a provider link to the comment.
	URL string
	// IsBot is true when the provider identifies the author as a bot.
	IsBot bool
	// CreatedAt is the provider's comment creation time; zero when unknown.
	CreatedAt time.Time
}

// SCMMergeabilityObservation is the normalized mergeability verdict.
type SCMMergeabilityObservation struct {
	// State is AO's normalized mergeability state.
	State string
	// Mergeable is true when the PR is currently mergeable.
	Mergeable bool
	// Conflict is true when merge conflicts block merging.
	Conflict bool
	// BehindBase is true when the head branch is behind the base branch.
	BehindBase bool
	// Blockers lists normalized reasons preventing merge.
	Blockers []string
}

// SCMMergeabilityFromProviderFacts normalizes provider mergeability, CI, and review facts.
func SCMMergeabilityFromProviderFacts(providerMergeable, providerMergeState, ci, review string, draft bool) SCMMergeabilityObservation {
	state := strings.ToUpper(strings.TrimSpace(providerMergeState))
	mergeable := strings.ToUpper(strings.TrimSpace(providerMergeable))
	out := SCMMergeabilityObservation{State: string(domain.MergeUnknown)}
	addBlocker := func(b string) { out.Blockers = append(out.Blockers, b) }
	if state == "DIRTY" || mergeable == "CONFLICTING" {
		out.State = string(domain.MergeConflicting)
		out.Conflict = true
		addBlocker("conflicts")
		return out
	}
	if state == "BEHIND" || state == "BEHIND_BASE" {
		out.BehindBase = true
		addBlocker("behind_base")
	}
	if state == "BLOCKED" {
		out.State = string(domain.MergeBlocked)
		addBlocker("blocked_by_provider")
	}
	// UNSTABLE outranks draft / CI / review (doc.go rule 3, and the
	// mergeabilityFromGraphQL sibling): GitHub reports UNSTABLE when the PR
	// *is* mergeable but a non-required check failed or is pending. Such a PR
	// also has a FAILURE rollup (-> ci == failing), so leaving this below the
	// blockers downgraded every genuinely-mergeable UNSTABLE PR to blocked.
	if state == "UNSTABLE" {
		out.State = string(domain.MergeUnstable)
		return out
	}
	if draft {
		out.State = string(domain.MergeBlocked)
		addBlocker("draft")
	}
	if ci == string(domain.CIFailing) {
		out.State = string(domain.MergeBlocked)
		addBlocker("ci_failing")
	}
	switch review {
	case string(domain.ReviewChangesRequest):
		out.State = string(domain.MergeBlocked)
		addBlocker("changes_requested")
	case string(domain.ReviewRequired):
		out.State = string(domain.MergeBlocked)
		addBlocker("review_required")
	}
	if out.State == string(domain.MergeBlocked) {
		return out
	}
	if mergeable == "MERGEABLE" && (state == "CLEAN" || state == "HAS_HOOKS" || state == "") &&
		(review == "" || review == string(domain.ReviewApproved) || review == string(domain.ReviewNone)) && !draft {
		out.State = string(domain.MergeMergeable)
		out.Mergeable = true
		return out
	}
	return out
}

// GitHubRepository is GitHub's current identity for a repository. ID survives
// renames and transfers; FullName is the current owner/name. OwnerAvatarURL
// is the owner's id-based avatar on avatars.githubusercontent.com, or "".
type GitHubRepository struct {
	ID             int64
	FullName       string
	OwnerAvatarURL string
}

// GitHubRepositoryResolver looks up a github.com repository by owner/name,
// following renames and transfers to its current identity.
type GitHubRepositoryResolver interface {
	ResolveGitHubRepository(ctx context.Context, owner, name string) (GitHubRepository, error)
}

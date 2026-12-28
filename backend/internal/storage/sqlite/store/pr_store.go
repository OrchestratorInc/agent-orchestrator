package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"log/slog"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// The pr / pr_checks / pr_comment rows are modelled by domain.PullRequest /
// domain.PullRequestCheck / domain.PullRequestComment — flat tables, one shared type per table.
// This layer only maps those to/from the sqlc gen.* params: the bool PR flags
// become the single pr.pr_state column, empty enums default to their
// "nothing known yet" value (matching the CHECK constraints), and ints widen to
// int64.

// Compile-time proof that *Store satisfies both ports it is wired into, so a
// drift between either interface and this implementation fails here at the point
// of definition rather than later at the call sites in lifecycle_wiring / tests.
var (
	_ ports.PRWriter  = (*Store)(nil)
	_ ports.SCMWriter = (*Store)(nil)
	_ ports.PRClaimer = (*Store)(nil)
)

// WritePR persists a legacy PR observation — scalar facts, check runs, and the
// replacement comment set — in one write transaction, so the rows and the
// change_log events their triggers emit are committed all-or-nothing. The scalar
// PR upsert runs first so the checks'/comments' CDC triggers can resolve the
// session id from the pr row within the same transaction. It intentionally does
// not touch pr_review_threads: those rows are owned by WriteSCMObservation's
// slower review-thread refresh path.
func (s *Store) WritePR(ctx context.Context, pr domain.PullRequest, checks []domain.PullRequestCheck, comments []domain.PullRequestComment) error {
	return s.writePR(ctx, pr, checks, nil, nil, comments, ports.ReviewWritePreserve, true)
}

// WriteSCMObservation persists a provider-neutral SCM observation in one write
// transaction. It upserts the full PR metadata row and CI checks. Review threads
// and comments are preserved, replaced, or merged according to reviewMode
// because review polling runs at a slower and sometimes intentionally bounded
// cadence than metadata/CI polling.
func (s *Store) WriteSCMObservation(ctx context.Context, pr domain.PullRequest, checks []domain.PullRequestCheck, reviews []domain.PullRequestReview, threads []domain.PullRequestReviewThread, comments []domain.PullRequestComment, reviewMode ports.ReviewWriteMode) error {
	return s.writePR(ctx, pr, checks, reviews, threads, comments, reviewMode, false)
}

// MarkPRMerged records the authoritative success returned by the provider's
// merge endpoint without replacing concurrently refreshed CI or review facts.
// The pr_cdc_update trigger emits the corresponding pr_updated event.
func (s *Store) MarkPRMerged(ctx context.Context, prURL, mergeCommitSHA string, mergedAt time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qr.MarkPRMerged(ctx, gen.MarkPRMergedParams{
		MergeCommitSha: mergeCommitSHA,
		StateChangedAt: sql.NullTime{Time: mergedAt, Valid: true},
		UpdatedAt:      mergedAt,
		ObservedAt:     sql.NullTime{Time: mergedAt, Valid: true},
		URL:            prURL,
	})
	if err != nil {
		return errors.Errorf("mark pr merged %s: %w", prURL, err)
	}
	if rows != 1 {
		return errors.Errorf("mark pr merged %s: updated %d rows", prURL, rows)
	}
	if err := s.qw.RecordWorkerPRUsage(ctx, gen.RecordWorkerPRUsageParams{PRURL: prURL, ExportAllowed: s.usageAllowed()}); err != nil {
		slog.Warn("record merged pr usage failed", "error", err)
	}
	return nil
}

// MarkPRMergeQueue records a provider-confirmed merge queue change: entry is
// the PR's place after joining the queue, or nil once it left. The observer's
// next fetch reconciles it. A merged PR is never rewritten.
func (s *Store) MarkPRMergeQueue(ctx context.Context, prURL string, entry *domain.MergeQueueEntry, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.MarkPRMergeQueue(ctx, gen.MarkPRMergeQueueParams{
		MergeQueueEntry: encodeMergeQueueEntry(entry),
		UpdatedAt:       at,
		URL:             prURL,
	})
	if err != nil {
		return errors.Errorf("mark pr merge queue %s: %w", prURL, err)
	}
	if rows != 1 {
		return errors.Errorf("mark pr merge queue %s: updated %d rows", prURL, rows)
	}
	return nil
}

// MarkPRState records the authoritative result of a provider close, reopen,
// ready-for-review, or convert-to-draft mutation without replacing
// concurrently refreshed CI or review facts. A merged PR is never rewritten.
// The pr_cdc_update trigger emits the corresponding pr_updated event.
func (s *Store) MarkPRState(ctx context.Context, prURL string, state domain.PRState, changedAt time.Time) error {
	switch state {
	case domain.PRStateOpen, domain.PRStateDraft, domain.PRStateClosed:
	default:
		return errors.Errorf("mark pr state %s: unsupported state %q", prURL, state)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	// Closing keeps a draft a draft, as the providers do, so reopening it brings
	// back a draft; the other states say outright whether the PR is one.
	draft := state == domain.PRStateDraft
	if state == domain.PRStateClosed {
		current, err := s.qw.GetPR(ctx, prURL)
		if errors.Is(err, sql.ErrNoRows) {
			return errors.Errorf("mark pr state %s: updated 0 rows", prURL)
		}
		if err != nil {
			return errors.Errorf("mark pr state %s: %w", prURL, err)
		}
		draft = current.IsDraft != 0
	}
	rows, err := s.qw.MarkPRState(ctx, gen.MarkPRStateParams{
		PRState:        state,
		IsDraft:        boolInt(draft),
		IsClosed:       boolInt(state == domain.PRStateClosed),
		StateChangedAt: sql.NullTime{Time: changedAt, Valid: true},
		UpdatedAt:      changedAt,
		URL:            prURL,
	})
	if err != nil {
		return errors.Errorf("mark pr state %s: %w", prURL, err)
	}
	if rows != 1 {
		return errors.Errorf("mark pr state %s: updated %d rows", prURL, rows)
	}
	return nil
}

// UpsertPRReviewComment stores one just-posted review-thread reply so the view
// shows it before the next review observation, which reconciles it.
func (s *Store) UpsertPRReviewComment(ctx context.Context, prURL string, comment domain.PullRequestComment) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.UpsertPRComment(ctx, genCommentParams(prURL, comment)); err != nil {
		return errors.Errorf("upsert pr review comment %s/%s: %w", prURL, comment.ID, err)
	}
	return nil
}

// ClaimPR moves (or creates) a PR row to pr.SessionID and applies the live SCM
// observation in the same transaction. The session_id update is what fires the
// pr_session_changed CDC trigger added in migration 0005.
func (s *Store) ClaimPR(ctx context.Context, pr domain.PullRequest, checks []domain.PullRequestCheck, reviews []domain.PullRequestReview, threads []domain.PullRequestReviewThread, comments []domain.PullRequestComment, reviewMode ports.ReviewWriteMode, allowActiveTakeover bool) (ports.ClaimOutcome, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	pr = normalizedPRIdentity(pr)
	var outcome ports.ClaimOutcome
	err := s.inTx(ctx, "claim pr", func(q *gen.Queries) error {
		var err error
		pr, err = resolveWeakPRAlias(ctx, q, pr)
		if err != nil {
			return err
		}
		candidates, err := findPRIdentityCandidates(ctx, q, pr)
		if err != nil {
			return err
		}
		for _, candidate := range candidates {
			owner, err := q.GetPRClaimAndOwner(ctx, candidate.URL)
			if err != nil {
				return err
			}
			if owner.SessionID == pr.SessionID {
				// A review through a renamed URL must not disown an existing PR.
				pr.ReviewOnly = candidate.ReviewOnly
				continue
			}
			if outcome.PreviousOwner != "" && outcome.PreviousOwner != owner.SessionID {
				return errors.Errorf("pr identity resolves to multiple sessions: %s and %s", outcome.PreviousOwner, owner.SessionID)
			}
			outcome.PreviousOwner = owner.SessionID
			outcome.OwnerTerminated = owner.IsTerminated
			if owner.SessionID != pr.SessionID && !owner.IsTerminated && !allowActiveTakeover {
				return ports.PRClaimedByActiveSessionError{Owner: owner.SessionID}
			}
		}
		if err := q.ClaimPRForSession(ctx, gen.ClaimPRForSessionParams{
			URL: pr.URL, SessionID: pr.SessionID, Number: int64(pr.Number), PRState: prState(pr),
			ReviewDecision: reviewOrDefault(pr.Review), CIState: ciOrDefault(pr.CI), Mergeability: mergeabilityOrDefault(pr.Mergeability), UpdatedAt: pr.UpdatedAt,
			StateChangedAt: nullTime(initialPRStateChangedAt(pr)), ID: pr.SessionID,
		}); err != nil {
			return err
		}
		return writePRRows(ctx, q, pr, checks, reviews, threads, comments, reviewMode, false, false, s.usageAllowed())
	})
	return outcome, err
}

func (s *Store) writePR(ctx context.Context, pr domain.PullRequest, checks []domain.PullRequestCheck, reviews []domain.PullRequestReview, threads []domain.PullRequestReviewThread, comments []domain.PullRequestComment, reviewMode ports.ReviewWriteMode, replaceLegacyComments bool) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "write pr observation", func(q *gen.Queries) error {
		return writePRRows(ctx, q, pr, checks, reviews, threads, comments, reviewMode, replaceLegacyComments, true, s.usageAllowed())
	})
}

func writePRRows(ctx context.Context, q *gen.Queries, pr domain.PullRequest, checks []domain.PullRequestCheck, reviews []domain.PullRequestReview, threads []domain.PullRequestReviewThread, comments []domain.PullRequestComment, reviewMode ports.ReviewWriteMode, replaceLegacyComments, rejectReassignment, exportAllowed bool) error {
	pr = normalizedPRIdentity(pr)
	var err error
	pr, err = resolveWeakPRAlias(ctx, q, pr)
	if err != nil {
		return err
	}
	if replaceLegacyComments {
		if rejectReassignment {
			existing, err := q.GetPR(ctx, pr.URL)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			if err == nil && existing.SessionID != pr.SessionID {
				return errors.Errorf("pr %s already belongs to session %s", pr.URL, existing.SessionID)
			}
		}
		if err := q.UpsertLegacyPR(ctx, genLegacyPRParams(pr)); err != nil {
			return err
		}
	} else {
		if err := upsertPRWithIdentity(ctx, q, pr, rejectReassignment); err != nil {
			return err
		}
	}
	if err := writePRDetails(ctx, q, pr.URL, pr.UpdatedAtProvider, pr.Details); err != nil {
		return err
	}
	if err := q.UpgradeWorkerPRUsageIdentity(ctx, pr.URL); err != nil {
		slog.Warn("upgrade worker pr usage identity failed", "error", err)
	}
	if err := q.RecordWorkerPRUsage(ctx, gen.RecordWorkerPRUsageParams{PRURL: pr.URL, ExportAllowed: exportAllowed}); err != nil {
		slog.Warn("record worker pr usage failed", "error", err)
	}
	// The table has one row per PR, job name, and head. If two workflows use
	// the same job name, retain an actionable check (and its link) over a
	// passing sibling; the next all-passing observation replaces it normally.
	for _, actionable := range []bool{false, true} {
		for _, c := range checks {
			isActionable := c.Status == domain.PRCheckFailed || c.Status == domain.PRCheckCancelled
			if isActionable != actionable {
				continue
			}
			if err := q.UpsertPRCheck(ctx, genCheckParams(pr.URL, c)); err != nil {
				return err
			}
		}
	}
	if replaceLegacyComments {
		if err := q.DeleteLegacyPRComments(ctx, pr.URL); err != nil {
			return err
		}
	}
	if reviewMode == ports.ReviewWriteReplace || reviewMode == ports.ReviewWriteMerge {
		for _, review := range reviews {
			if err := q.UpsertPRReview(ctx, genReviewParams(pr.URL, review)); err != nil {
				return errors.Errorf("review %q: %w", review.ID, err)
			}
		}
	}
	// Preserve reviews that are still present so their original injection
	// decision survives the upsert. Only reviews no longer returned by the SCM
	// are removed in replace mode.
	if reviewMode == ports.ReviewWriteReplace {
		observed := make(map[string]struct{}, len(reviews))
		for _, review := range reviews {
			observed[review.ID] = struct{}{}
		}
		existing, err := q.ListPRReviews(ctx, pr.URL)
		if err != nil {
			return errors.Errorf("list reviews for prune %s: %w", pr.URL, err)
		}
		for _, row := range existing {
			if _, ok := observed[row.ReviewID]; ok {
				continue
			}
			if err := q.DeletePRReview(ctx, gen.DeletePRReviewParams{PRURL: pr.URL, ReviewID: row.ReviewID}); err != nil {
				return errors.Errorf("prune review %q: %w", row.ReviewID, err)
			}
		}
	}
	if reviewMode == ports.ReviewWriteReplace || reviewMode == ports.ReviewWriteMerge {
		for _, th := range threads {
			if err := q.UpsertPRReviewThread(ctx, genReviewThreadParams(pr.URL, th)); err != nil {
				return errors.Errorf("review thread %q: %w", th.ThreadID, err)
			}
		}
	}
	// Replace mode prunes orphans (threads no longer observed in the upstream
	// listing) AFTER the upserts above, so that threads present in both the
	// pre- and post-state hit ON CONFLICT DO UPDATE and fire the UPDATE trigger
	// (e.g. pr_review_thread_resolved when resolved flips). The old
	// delete-everything-first approach made every poll look like a fresh INSERT
	// and the UPDATE trigger was unreachable for the common Replace path.
	if reviewMode == ports.ReviewWriteReplace {
		observed := make(map[string]struct{}, len(threads))
		for _, th := range threads {
			observed[th.ThreadID] = struct{}{}
		}
		existing, err := q.ListPRReviewThreads(ctx, pr.URL)
		if err != nil {
			return errors.Errorf("list review threads for prune %s: %w", pr.URL, err)
		}
		for _, row := range existing {
			if _, ok := observed[row.ThreadID]; ok {
				continue
			}
			if err := q.DeletePRReviewThread(ctx, gen.DeletePRReviewThreadParams{PRURL: pr.URL, ThreadID: row.ThreadID}); err != nil {
				return errors.Errorf("prune review thread %q: %w", row.ThreadID, err)
			}
		}
	}
	if reviewMode == ports.ReviewWriteReplace || reviewMode == ports.ReviewWriteMerge {
		for _, c := range comments {
			if err := q.UpsertPRComment(ctx, genCommentParams(pr.URL, c)); err != nil {
				return errors.Errorf("comment %q: %w", c.ID, err)
			}
		}
		observed := make(map[string]struct{}, len(comments))
		for _, c := range comments {
			observed[c.ID] = struct{}{}
		}
		touchedThreads := map[string]struct{}{}
		if reviewMode == ports.ReviewWriteMerge {
			for _, threadID := range reviewThreadIDs(threads, comments) {
				touchedThreads[threadID] = struct{}{}
			}
		}
		existing, err := q.ListPRComments(ctx, pr.URL)
		if err != nil {
			return errors.Errorf("list comments for prune %s: %w", pr.URL, err)
		}
		for _, row := range existing {
			if _, ok := observed[row.CommentID]; ok {
				continue
			}
			if reviewMode == ports.ReviewWriteMerge {
				if _, touched := touchedThreads[row.ThreadID]; !touched {
					continue
				}
			}
			if err := q.DeletePRComment(ctx, gen.DeletePRCommentParams{PRURL: pr.URL, CommentID: row.CommentID}); err != nil {
				return errors.Errorf("prune comment %q: %w", row.CommentID, err)
			}
		}
	} else if replaceLegacyComments {
		for _, c := range comments {
			if err := q.InsertLegacyPRComment(ctx, genLegacyCommentParams(pr.URL, c)); err != nil {
				return errors.Errorf("legacy comment %q: %w", c.ID, err)
			}
		}
	}
	return nil
}

func normalizedPRIdentity(pr domain.PullRequest) domain.PullRequest {
	pr.Provider = strings.ToLower(strings.TrimSpace(pr.Provider))
	pr.Host = strings.ToLower(strings.TrimSpace(pr.Host))
	pr.ProviderID = strings.TrimSpace(pr.ProviderID)
	pr.URLAlias = strings.TrimSpace(pr.URLAlias)
	return pr
}

func resolveWeakPRAlias(ctx context.Context, q *gen.Queries, pr domain.PullRequest) (domain.PullRequest, error) {
	if pr.ProviderID != "" || pr.URLAlias != "" {
		return pr, nil
	}
	existing, err := q.GetPRByURLOrAlias(ctx, pr.URL)
	if errors.Is(err, sql.ErrNoRows) {
		return pr, nil
	}
	if err != nil {
		return domain.PullRequest{}, err
	}
	if existing.URL == pr.URL {
		return pr, nil
	}
	pr.URLAlias = pr.URL
	pr.URL = existing.URL
	if pr.Provider == "" {
		pr.Provider = existing.Provider
	}
	if pr.Host == "" {
		pr.Host = existing.Host
	}
	if pr.Repo == "" {
		pr.Repo = existing.Repo
	}
	pr.ProviderID = existing.ProviderID
	return pr, nil
}

func upsertPRWithIdentity(ctx context.Context, q *gen.Queries, pr domain.PullRequest, rejectReassignment bool) error {
	if pr.ProviderID == "" && pr.URLAlias == "" {
		return q.UpsertPR(ctx, genPRParams(pr))
	}
	candidates, err := findPRIdentityCandidates(ctx, q, pr)
	if err != nil {
		return err
	}
	for _, existing := range candidates {
		if existing.SessionID == pr.SessionID && existing.ReviewOnly {
			pr.ReviewOnly = true
		}
		if rejectReassignment && existing.SessionID != pr.SessionID {
			return errors.Errorf("pr %s already belongs to session %s", existing.URL, existing.SessionID)
		}
		if existing.URL != pr.URL && existing.ProviderID != "" {
			if err := q.ClearPRProviderIdentity(ctx, existing.URL); err != nil {
				return err
			}
		}
	}
	if err := q.UpsertPR(ctx, genPRParams(pr)); err != nil {
		return err
	}
	if err := q.DeletePRAlias(ctx, pr.URL); err != nil {
		return err
	}
	for previousURL := range candidates {
		if previousURL == pr.URL {
			continue
		}
		if err := movePRAliasRows(ctx, q, previousURL, pr.URL); err != nil {
			return err
		}
		if err := q.RepointPRAliases(ctx, gen.RepointPRAliasesParams{CanonicalURL: pr.URL, PreviousURL: previousURL}); err != nil {
			return err
		}
		if err := q.DeletePRByURL(ctx, previousURL); err != nil {
			return err
		}
		if err := q.UpsertPRAlias(ctx, gen.UpsertPRAliasParams{AliasURL: previousURL, CanonicalURL: pr.URL}); err != nil {
			return err
		}
	}
	if pr.URLAlias != "" && pr.URLAlias != pr.URL {
		if err := q.UpsertPRAlias(ctx, gen.UpsertPRAliasParams{AliasURL: pr.URLAlias, CanonicalURL: pr.URL}); err != nil {
			return err
		}
	}
	return nil
}

func findPRIdentityCandidates(ctx context.Context, q *gen.Queries, pr domain.PullRequest) (map[string]gen.PR, error) {
	candidates := map[string]gen.PR{}
	addCandidate := func(row gen.PR, err error) error {
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		candidates[row.URL] = row
		return nil
	}
	if err := addCandidate(q.GetPR(ctx, pr.URL)); err != nil {
		return nil, err
	}
	if pr.URLAlias != "" && pr.URLAlias != pr.URL {
		if err := addCandidate(q.GetPRByURLOrAlias(ctx, pr.URLAlias)); err != nil {
			return nil, err
		}
	}
	if pr.ProviderID != "" && pr.Provider != "" && pr.Host != "" {
		if err := addCandidate(q.GetPRByProviderIdentity(ctx, gen.GetPRByProviderIdentityParams{
			Provider: pr.Provider, Host: pr.Host, ProviderID: pr.ProviderID,
		})); err != nil {
			return nil, err
		}
	}
	return candidates, nil
}

func movePRAliasRows(ctx context.Context, q *gen.Queries, previousURL, canonicalURL string) error {
	if err := q.MovePRAliasChecks(ctx, gen.MovePRAliasChecksParams{CanonicalURL: canonicalURL, PreviousURL: previousURL}); err != nil {
		return err
	}
	if err := q.DeletePRAliasChecks(ctx, previousURL); err != nil {
		return err
	}
	if err := q.MovePRAliasReviews(ctx, gen.MovePRAliasReviewsParams{CanonicalURL: canonicalURL, PreviousURL: previousURL}); err != nil {
		return err
	}
	if err := q.DeletePRAliasReviews(ctx, previousURL); err != nil {
		return err
	}
	if err := q.MovePRAliasReviewThreads(ctx, gen.MovePRAliasReviewThreadsParams{CanonicalURL: canonicalURL, PreviousURL: previousURL}); err != nil {
		return err
	}
	if err := q.DeletePRAliasReviewThreads(ctx, previousURL); err != nil {
		return err
	}
	if err := q.MovePRAliasComments(ctx, gen.MovePRAliasCommentsParams{CanonicalURL: canonicalURL, PreviousURL: previousURL}); err != nil {
		return err
	}
	if err := q.DeletePRAliasComments(ctx, previousURL); err != nil {
		return err
	}
	if err := q.ResolveConflictingPRAliasNotifications(ctx, gen.ResolveConflictingPRAliasNotificationsParams{CanonicalURL: canonicalURL, PreviousURL: previousURL}); err != nil {
		return err
	}
	if err := q.MovePRAliasNotifications(ctx, gen.MovePRAliasNotificationsParams{CanonicalURL: canonicalURL, PreviousURL: previousURL}); err != nil {
		return err
	}
	if err := q.MovePRAliasReviewState(ctx, gen.MovePRAliasReviewStateParams{CanonicalURL: canonicalURL, PreviousURL: previousURL}); err != nil {
		return err
	}
	if err := q.MovePRAliasReviewRuns(ctx, gen.MovePRAliasReviewRunsParams{CanonicalURL: canonicalURL, PreviousURL: previousURL}); err != nil {
		return err
	}
	return q.DeletePRAliasReviewRuns(ctx, previousURL)
}

func reviewThreadIDs(threads []domain.PullRequestReviewThread, comments []domain.PullRequestComment) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(threads))
	for _, th := range threads {
		if th.ThreadID == "" || seen[th.ThreadID] {
			continue
		}
		seen[th.ThreadID] = true
		out = append(out, th.ThreadID)
	}
	for _, c := range comments {
		if c.ThreadID == "" || seen[c.ThreadID] {
			continue
		}
		seen[c.ThreadID] = true
		out = append(out, c.ThreadID)
	}
	return out
}

// GetPRLastNudgeSignature returns the persisted nudge-dedup JSON payload for a
// PR (empty string when the PR has no row or no signatures yet). The payload is
// written by lifecycle.Manager; Kanban queries read its review-delivery entries.
func (s *Store) GetPRLastNudgeSignature(ctx context.Context, url string) (string, error) {
	sig, err := s.qr.GetPRLastNudgeSignature(ctx, url)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errors.Errorf("get pr nudge signature %s: %w", url, err)
	}
	return sig, nil
}

// UpdatePRLastNudgeSignature overwrites the persisted nudge-dedup JSON payload
// for a PR. A no-op when the URL has no pr row yet.
func (s *Store) UpdatePRLastNudgeSignature(ctx context.Context, url, payload string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.UpdatePRLastNudgeSignature(ctx, gen.UpdatePRLastNudgeSignatureParams{LastNudgeSignature: payload, URL: url}); err != nil {
		return errors.Errorf("update pr nudge signature %s: %w", url, err)
	}
	return nil
}

// RecordSCMViewerLogin remembers a login AO's SCM credentials act as on scope.
func (s *Store) RecordSCMViewerLogin(ctx context.Context, scope, login string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.RecordSCMViewerLogin(ctx, gen.RecordSCMViewerLoginParams{Scope: scope, Login: login}); err != nil {
		return errors.Errorf("record scm viewer login for %s: %w", scope, err)
	}
	return nil
}

// RecordRepositoryRename stores the provider's current name for a renamed or
// transferred repository.
func (s *Store) RecordRepositoryRename(ctx context.Context, r domain.RepositoryRename) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.UpsertRepositoryRename(ctx, gen.UpsertRepositoryRenameParams(r)); err != nil {
		return errors.Errorf("record repository rename %s/%s: %w", r.Host, r.OldName, err)
	}
	return nil
}

// ListRepositoryRenames returns every known repository rename.
func (s *Store) ListRepositoryRenames(ctx context.Context) ([]domain.RepositoryRename, error) {
	rows, err := s.qr.ListRepositoryRenames(ctx)
	if err != nil {
		return nil, errors.Errorf("list repository renames: %w", err)
	}
	out := make([]domain.RepositoryRename, len(rows))
	for i, row := range rows {
		out[i] = domain.RepositoryRename(row)
	}
	return out, nil
}

// GetPR returns the PR facts for a URL, or ok=false if absent.
func (s *Store) GetPR(ctx context.Context, url string) (domain.PullRequest, bool, error) {
	p, err := s.qr.GetPRByURLOrAlias(ctx, url)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.PullRequest{}, false, nil
	}
	if err != nil {
		return domain.PullRequest{}, false, errors.Errorf("get pr %s: %w", url, err)
	}
	return prRowFromGen(p), true, nil
}

// FindPR returns the stored row for pr, matched by URL or, after a repository rename, by provider identity.
func (s *Store) FindPR(ctx context.Context, pr domain.PullRequest) (domain.PullRequest, bool, error) {
	row, ok, err := s.GetPR(ctx, pr.URL)
	if ok || err != nil {
		return row, ok, err
	}
	pr = normalizedPRIdentity(pr)
	p, err := s.qr.GetPRByProviderIdentity(ctx, gen.GetPRByProviderIdentityParams{
		Provider: pr.Provider, Host: pr.Host, ProviderID: pr.ProviderID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.PullRequest{}, false, nil
	}
	if err != nil {
		return domain.PullRequest{}, false, errors.Errorf("get pr by provider identity %s: %w", pr.ProviderID, err)
	}
	return prRowFromGen(p), true, nil
}

// GetPRByNumber returns the best matching tracked PR for the /prs/{id} path.
// Active rows are preferred over terminal rows, then the newest observation
// wins when the same provider number appears in more than one repository.
func (s *Store) GetPRByNumber(ctx context.Context, number int) (domain.PullRequest, bool, error) {
	if number <= 0 {
		return domain.PullRequest{}, false, nil
	}
	p, err := s.qr.GetPRByNumber(ctx, int64(number))
	if errors.Is(err, sql.ErrNoRows) {
		return domain.PullRequest{}, false, nil
	}
	if err != nil {
		return domain.PullRequest{}, false, errors.Errorf("get pr by number %d: %w", number, err)
	}
	return prRowFromGen(p), true, nil
}

// CountActivePRsByNumber reports whether a numeric resolve path is ambiguous
// across simultaneously tracked repositories.
func (s *Store) CountActivePRsByNumber(ctx context.Context, number int) (int, error) {
	if number <= 0 {
		return 0, nil
	}
	count, err := s.qr.CountActivePRsByNumber(ctx, int64(number))
	if err != nil {
		return 0, errors.Errorf("count active prs by number %d: %w", number, err)
	}
	return int(count), nil
}

// ListPRsBySession returns every PR owned by a session, newest first.
func (s *Store) ListPRsBySession(ctx context.Context, sessionID domain.SessionID) ([]domain.PullRequest, error) {
	rows, err := s.qr.ListPRsBySession(ctx, sessionID)
	if err != nil {
		return nil, errors.Errorf("list prs for %s: %w", sessionID, err)
	}
	out := make([]domain.PullRequest, 0, len(rows))
	for _, p := range rows {
		out = append(out, prRowFromGen(p))
	}
	return out, nil
}

// ListChecks returns every recorded check run for a PR.
func (s *Store) ListChecks(ctx context.Context, prURL string) ([]domain.PullRequestCheck, error) {
	rows, err := s.qr.ListChecksByPR(ctx, prURL)
	if err != nil {
		return nil, errors.Errorf("list checks %s: %w", prURL, err)
	}
	out := make([]domain.PullRequestCheck, 0, len(rows))
	for _, c := range rows {
		out = append(out, checkRowFromGen(c))
	}
	return out, nil
}

// ListPRComments returns a PR's review comments, oldest first.
func (s *Store) ListPRComments(ctx context.Context, prURL string) ([]domain.PullRequestComment, error) {
	rows, err := s.qr.ListPRComments(ctx, prURL)
	if err != nil {
		return nil, errors.Errorf("list pr comments %s: %w", prURL, err)
	}
	out := make([]domain.PullRequestComment, 0, len(rows))
	for _, c := range rows {
		out = append(out, commentFromGen(c))
	}
	return out, nil
}

// MarkPRReviewThreadResolved records a provider-resolved review thread and
// all of its comments locally. The two updates share the writer lock so a
// concurrent observation cannot interleave with the targeted state change.
func (s *Store) MarkPRReviewThreadResolved(ctx context.Context, prURL, threadID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "mark pr review thread resolved", func(q *gen.Queries) error {
		if _, err := q.MarkPRReviewThreadResolved(ctx, gen.MarkPRReviewThreadResolvedParams{PRURL: prURL, ThreadID: threadID}); err != nil {
			return errors.Errorf("mark pr review thread resolved %s/%s: %w", prURL, threadID, err)
		}
		if _, err := q.MarkPRCommentsResolvedForThread(ctx, gen.MarkPRCommentsResolvedForThreadParams{PRURL: prURL, ThreadID: threadID}); err != nil {
			return errors.Errorf("mark pr review comments resolved %s/%s: %w", prURL, threadID, err)
		}
		return nil
	})
}

// ListPRReviewThreads returns a PR's review threads, oldest first.
func (s *Store) ListPRReviewThreads(ctx context.Context, prURL string) ([]domain.PullRequestReviewThread, error) {
	rows, err := s.qr.ListPRReviewThreads(ctx, prURL)
	if err != nil {
		return nil, errors.Errorf("list pr review threads %s: %w", prURL, err)
	}
	out := make([]domain.PullRequestReviewThread, 0, len(rows))
	for _, th := range rows {
		out = append(out, reviewThreadFromGen(th))
	}
	return out, nil
}

// ListPRReviews returns a PR's submitted reviews, oldest first.
func (s *Store) ListPRReviews(ctx context.Context, prURL string) ([]domain.PullRequestReview, error) {
	rows, err := s.qr.ListPRReviews(ctx, prURL)
	if err != nil {
		return nil, errors.Errorf("list pr reviews %s: %w", prURL, err)
	}
	out := make([]domain.PullRequestReview, 0, len(rows))
	for _, review := range rows {
		out = append(out, reviewFromGen(review))
	}
	return out, nil
}

// ---- domain <-> gen mapping ----

// prState collapses the PR's bools into the single pr.state column value.
func prState(r domain.PullRequest) domain.PRState {
	switch {
	case r.Merged:
		return domain.PRStateMerged
	case r.Closed:
		return domain.PRStateClosed
	case r.Draft:
		return domain.PRStateDraft
	default:
		return domain.PRStateOpen
	}
}

func genPRParams(r domain.PullRequest) gen.UpsertPRParams {
	return gen.UpsertPRParams{
		ReviewOnly:               r.ReviewOnly,
		URL:                      r.URL,
		SessionID:                r.SessionID,
		Number:                   int64(r.Number),
		PRState:                  prState(r),
		ReviewDecision:           reviewOrDefault(r.Review),
		CIState:                  ciOrDefault(r.CI),
		Mergeability:             mergeabilityOrDefault(r.Mergeability),
		UpdatedAt:                r.UpdatedAt,
		StateChangedAt:           nullTime(initialPRStateChangedAt(r)),
		Provider:                 r.Provider,
		Host:                     r.Host,
		Repo:                     r.Repo,
		ProviderID:               r.ProviderID,
		SourceBranch:             r.SourceBranch,
		TargetBranch:             r.TargetBranch,
		HeadFromFork:             r.HeadFromFork,
		HeadIsDefaultBranch:      r.HeadIsDefaultBranch,
		HeadSha:                  r.HeadSHA,
		Title:                    r.Title,
		Additions:                int64(r.Additions),
		Deletions:                int64(r.Deletions),
		ChangedFiles:             int64(r.ChangedFiles),
		Author:                   r.Author,
		AuthorAvatarURL:          r.AuthorAvatarURL,
		BaseSha:                  r.BaseSHA,
		MergeCommitSha:           r.MergeCommitSHA,
		IsDraft:                  boolInt(r.Draft),
		IsMerged:                 boolInt(r.Merged),
		IsClosed:                 boolInt(r.Closed),
		ProviderState:            r.ProviderState,
		ProviderMergeable:        r.ProviderMergeable,
		ProviderMergeStateStatus: r.ProviderMergeStateStatus,
		HtmlURL:                  r.HTMLURL,
		CreatedAtProvider:        nullTime(r.CreatedAtProvider),
		UpdatedAtProvider:        nullTime(r.UpdatedAtProvider),
		MergedAtProvider:         nullTime(r.MergedAtProvider),
		ClosedAtProvider:         nullTime(r.ClosedAtProvider),
		MetadataHash:             r.MetadataHash,
		CIHash:                   r.CIHash,
		ReviewHash:               r.ReviewHash,
		ObservedAt:               nullTime(r.ObservedAt),
		CIObservedAt:             nullTime(r.CIObservedAt),
		ReviewObservedAt:         nullTime(r.ReviewObservedAt),
		ReviewPartial:            r.ReviewPartial,
		MergeQueueRequired:       r.MergeQueueRequired,
		MergeQueueEntry:          encodeMergeQueueEntry(r.MergeQueue),
		ID:                       r.SessionID,
	}
}

// encodeMergeQueueEntry stores a merge queue entry as JSON, empty for none.
func encodeMergeQueueEntry(entry *domain.MergeQueueEntry) string {
	if entry == nil {
		return ""
	}
	b, err := json.Marshal(entry)
	if err != nil {
		return ""
	}
	return string(b)
}

// decodeMergeQueueEntry reads a stored entry; an empty or unreadable one is none.
func decodeMergeQueueEntry(raw string) *domain.MergeQueueEntry {
	if raw == "" {
		return nil
	}
	var entry domain.MergeQueueEntry
	if err := json.Unmarshal([]byte(raw), &entry); err != nil || entry.State == "" {
		return nil
	}
	return &entry
}

func genLegacyPRParams(r domain.PullRequest) gen.UpsertLegacyPRParams {
	return gen.UpsertLegacyPRParams{
		URL:              r.URL,
		SessionID:        r.SessionID,
		Number:           int64(r.Number),
		PRState:          prState(r),
		ReviewDecision:   reviewOrDefault(r.Review),
		CIState:          ciOrDefault(r.CI),
		Mergeability:     mergeabilityOrDefault(r.Mergeability),
		UpdatedAt:        r.UpdatedAt,
		StateChangedAt:   nullTime(initialPRStateChangedAt(r)),
		IsDraft:          boolInt(r.Draft),
		IsMerged:         boolInt(r.Merged),
		IsClosed:         boolInt(r.Closed),
		ReviewObservedAt: nullTime(r.ReviewObservedAt),
		ReviewPartial:    r.ReviewPartial,
		ID:               r.SessionID,
	}
}

func reviewOrDefault(v domain.ReviewDecision) domain.ReviewDecision {
	if v == "" {
		return domain.ReviewNone
	}
	return v
}

func ciOrDefault(v domain.CIState) domain.CIState {
	if v == "" {
		return domain.CIUnknown
	}
	return v
}

func mergeabilityOrDefault(v domain.Mergeability) domain.Mergeability {
	if v == "" {
		return domain.MergeUnknown
	}
	return v
}

func initialPRStateChangedAt(r domain.PullRequest) time.Time {
	if !r.StateChangedAt.IsZero() {
		return r.StateChangedAt
	}
	switch prState(r) {
	case domain.PRStateMerged:
		return r.MergedAtProvider
	case domain.PRStateClosed:
		return r.ClosedAtProvider
	case domain.PRStateDraft, domain.PRStateOpen:
		return r.CreatedAtProvider
	default:
		return time.Time{}
	}
}

func prRowFromGen(p gen.PR) domain.PullRequest {
	return domain.PullRequest{
		URL:                      p.URL,
		SessionID:                p.SessionID,
		Number:                   int(p.Number),
		Draft:                    p.PRState == domain.PRStateDraft || p.IsDraft != 0,
		Merged:                   p.PRState == domain.PRStateMerged || p.IsMerged != 0,
		Closed:                   p.PRState == domain.PRStateClosed || p.IsClosed != 0,
		CI:                       p.CIState,
		Review:                   p.ReviewDecision,
		Mergeability:             p.Mergeability,
		UpdatedAt:                p.UpdatedAt,
		StateChangedAt:           timeFromNull(p.StateChangedAt),
		Provider:                 p.Provider,
		Host:                     p.Host,
		Repo:                     p.Repo,
		ProviderID:               p.ProviderID,
		SourceBranch:             p.SourceBranch,
		TargetBranch:             p.TargetBranch,
		HeadFromFork:             p.HeadFromFork,
		HeadIsDefaultBranch:      p.HeadIsDefaultBranch,
		HeadSHA:                  p.HeadSha,
		Title:                    p.Title,
		Additions:                int(p.Additions),
		Deletions:                int(p.Deletions),
		ChangedFiles:             int(p.ChangedFiles),
		Author:                   p.Author,
		AuthorAvatarURL:          p.AuthorAvatarURL,
		BaseSHA:                  p.BaseSha,
		MergeCommitSHA:           p.MergeCommitSha,
		ProviderState:            p.ProviderState,
		ProviderMergeable:        p.ProviderMergeable,
		ProviderMergeStateStatus: p.ProviderMergeStateStatus,
		HTMLURL:                  p.HtmlURL,
		CreatedAtProvider:        timeFromNull(p.CreatedAtProvider),
		UpdatedAtProvider:        timeFromNull(p.UpdatedAtProvider),
		MergedAtProvider:         timeFromNull(p.MergedAtProvider),
		ClosedAtProvider:         timeFromNull(p.ClosedAtProvider),
		MetadataHash:             p.MetadataHash,
		CIHash:                   p.CIHash,
		ReviewHash:               p.ReviewHash,
		ObservedAt:               timeFromNull(p.ObservedAt),
		CIObservedAt:             timeFromNull(p.CIObservedAt),
		ReviewObservedAt:         timeFromNull(p.ReviewObservedAt),
		ReviewPartial:            p.ReviewPartial,
		AutoInjectCI:             p.AutoInjectCI,
		ReviewOnly:               p.ReviewOnly,
		MergeQueueRequired:       p.MergeQueueRequired,
		MergeQueue:               decodeMergeQueueEntry(p.MergeQueueEntry),
	}
}

func genCheckParams(prURL string, c domain.PullRequestCheck) gen.UpsertPRCheckParams {
	status := c.Status
	if status == "" {
		status = domain.PRCheckUnknown
	}
	return gen.UpsertPRCheckParams{
		PRURL: prURL, Name: c.Name, CommitHash: c.CommitHash,
		Status: status, URL: c.URL, LogTail: c.LogTail, CreatedAt: c.CreatedAt,
		Conclusion: c.Conclusion, Details: c.Details,
	}
}

func checkRowFromGen(c gen.PRCheck) domain.PullRequestCheck {
	return domain.PullRequestCheck{
		Name: c.Name, CommitHash: c.CommitHash, Status: c.Status,
		Conclusion: c.Conclusion, URL: c.URL, Details: c.Details,
		LogTail: c.LogTail, CreatedAt: c.CreatedAt,
	}
}

func genCommentParams(prURL string, c domain.PullRequestComment) gen.UpsertPRCommentParams {
	return gen.UpsertPRCommentParams{
		PRURL: prURL, CommentID: c.ID, Author: c.Author, File: c.File,
		Line: int64(c.Line), Body: c.Body, Resolved: c.Resolved, CreatedAt: c.CreatedAt,
		ThreadID: c.ThreadID, ReviewID: c.ReviewID, URL: c.URL, IsBot: boolInt(c.IsBot), AutoInjectReview: c.AutoInjectReview,
	}
}

func genLegacyCommentParams(prURL string, c domain.PullRequestComment) gen.InsertLegacyPRCommentParams {
	return gen.InsertLegacyPRCommentParams{
		PRURL: prURL, CommentID: c.ID, Author: c.Author, File: c.File,
		Line: int64(c.Line), Body: c.Body, Resolved: c.Resolved, CreatedAt: c.CreatedAt,
		ThreadID: "", ReviewID: c.ReviewID, URL: "", IsBot: 0,
	}
}

func commentFromGen(c gen.PRComment) domain.PullRequestComment {
	return domain.PullRequestComment{
		ThreadID: c.ThreadID, ReviewID: c.ReviewID, ID: c.CommentID, Author: c.Author,
		File: c.File, Line: int(c.Line), Body: c.Body, URL: c.URL,
		Resolved: c.Resolved, IsBot: c.IsBot != 0, CreatedAt: c.CreatedAt,
		AutoInjectReview: c.AutoInjectReview,
	}
}

func genReviewThreadParams(prURL string, th domain.PullRequestReviewThread) gen.UpsertPRReviewThreadParams {
	return gen.UpsertPRReviewThreadParams{
		PRURL: prURL, ThreadID: th.ThreadID, Path: th.Path,
		Line: int64(th.Line), Side: th.Side, Resolved: boolInt(th.Resolved),
		IsBot: boolInt(th.IsBot), SemanticHash: th.SemanticHash,
		UpdatedAt: th.UpdatedAt,
	}
}

func reviewThreadFromGen(th gen.PRReviewThread) domain.PullRequestReviewThread {
	return domain.PullRequestReviewThread{
		ThreadID: th.ThreadID, Path: th.Path, Line: int(th.Line), Side: th.Side,
		Resolved: th.Resolved != 0, IsBot: th.IsBot != 0,
		SemanticHash: th.SemanticHash, UpdatedAt: th.UpdatedAt,
	}
}

func genReviewParams(prURL string, review domain.PullRequestReview) gen.UpsertPRReviewParams {
	id := review.ID
	if id == "" {
		id = review.URL
	}
	return gen.UpsertPRReviewParams{
		PRURL:            prURL,
		ReviewID:         id,
		Author:           review.Author,
		State:            string(reviewOrDefault(review.State)),
		URL:              review.URL,
		IsBot:            boolInt(review.IsBot),
		SubmittedAt:      review.SubmittedAt,
		Body:             review.Body,
		TargetSha:        review.TargetSHA,
		AutoInjectReview: review.AutoInjectReview,
	}
}

func reviewFromGen(review gen.PRReview) domain.PullRequestReview {
	return domain.PullRequestReview{
		ID:               review.ReviewID,
		Author:           review.Author,
		State:            domain.ReviewDecision(review.State),
		URL:              review.URL,
		Body:             review.Body,
		IsBot:            review.IsBot != 0,
		TargetSHA:        review.TargetSha,
		SubmittedAt:      review.SubmittedAt,
		AutoInjectReview: review.AutoInjectReview,
	}
}

func boolInt(v bool) int64 {
	if v {
		return 1
	}
	return 0
}

func timeFromNull(t sql.NullTime) time.Time {
	if !t.Valid {
		return time.Time{}
	}
	return t.Time
}

// SetPRReviewOnly marks or clears prURL as a review-only attachment of
// sessionID. It reports false when the PR does not belong to that session.
func (s *Store) SetPRReviewOnly(ctx context.Context, prURL string, sessionID domain.SessionID, reviewOnly bool) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.SetPRReviewOnly(ctx, gen.SetPRReviewOnlyParams{ReviewOnly: reviewOnly, URL: prURL, SessionID: sessionID})
	if err != nil {
		return false, errors.Errorf("set review-only for pr %s: %w", prURL, err)
	}
	return n > 0, nil
}

// NoInjectAOReviewPRURLs returns every URL the store knows pr under: its own,
// the row a weak alias of it points to, and the rows its provider identity
// matches. A --no-inject lookup made before the write that moves review runs
// to pr.URL (a repo rename or transfer) still finds them (#6810).
func (s *Store) NoInjectAOReviewPRURLs(ctx context.Context, pr domain.PullRequest) ([]string, error) {
	pr = normalizedPRIdentity(pr)
	urls := []string{}
	seen := map[string]bool{}
	add := func(url string) {
		if url != "" && !seen[url] {
			seen[url] = true
			urls = append(urls, url)
		}
	}
	add(pr.URL)
	resolved, err := resolveWeakPRAlias(ctx, s.qr, pr)
	if err != nil {
		return nil, errors.Errorf("resolve pr identity for %s: %w", pr.URL, err)
	}
	add(resolved.URL)
	candidates, err := findPRIdentityCandidates(ctx, s.qr, resolved)
	if err != nil {
		return nil, errors.Errorf("resolve pr identity for %s: %w", pr.URL, err)
	}
	for url := range candidates {
		add(url)
	}
	return urls, nil
}

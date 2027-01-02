package lifecycle

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
	"github.com/aoagents/agent-orchestrator/backend/pkg/githubci"
)

const (
	prSubscriptionNoChecksGrace = domain.PRSubscriptionNoChecksGrace
	prSubscriptionReadyGrace    = domain.PRSubscriptionReadyGrace
)

type prSubscriptionStore interface {
	CreatePRSubscription(ctx context.Context, sub domain.PRSubscription) (domain.PRSubscription, error)
	ListPRSubscriptionsBySession(ctx context.Context, sessionID domain.SessionID, includeClosed bool) ([]domain.PRSubscription, error)
	ReservePRSubscription(ctx context.Context, sub domain.PRSubscription) (bool, error)
	ListPRSubscriptionDelivery(ctx context.Context, deliveryID string) ([]domain.PRSubscription, error)
	SettlePRSubscriptionDelivery(ctx context.Context, id domain.SessionID, deliveryID string, acceptedAt time.Time) error
	ListActivePRSubscriptionsByPR(ctx context.Context, prURL string) ([]domain.PRSubscription, error)
	UpdatePRSubscriptionBaseline(ctx context.Context, id string, baseline domain.PRSubscriptionBaseline) error
	ClosePRSubscription(ctx context.Context, id string, status domain.PRSubscriptionStatus, firedEvent domain.PRSubscriptionEvent, firedSummary string, at time.Time) (bool, error)
}

type prSubscriptionDetailsReader interface {
	GetPRDetails(ctx context.Context, prURL string) (domain.PullRequestDetails, bool, error)
}

func (m *Manager) collectPRSubscriptionNudges(
	ctx context.Context,
	ownerID domain.SessionID,
	o ports.PRObservation,
	scm *ports.SCMObservation,
) ([]pendingNudge, map[domain.SessionID][]pendingNudge, error) {
	store, ok := m.store.(prSubscriptionStore)
	if !ok || strings.TrimSpace(o.URL) == "" {
		return nil, nil, nil
	}
	now := m.clock().UTC()
	if err := m.watchOwnReview(ctx, store, ownerID, o, scm, now); err != nil {
		slog.Default().WarnContext(ctx, "lifecycle: set review_addressed watch", "session", ownerID, "pr", o.URL, "err", err)
	}
	subs, err := store.ListActivePRSubscriptionsByPR(ctx, o.URL)
	if err != nil {
		return nil, nil, errors.Errorf("list active PR subscriptions for %s: %w", o.URL, err)
	}
	if len(subs) == 0 {
		return nil, nil, nil
	}

	var (
		prRow      domain.PullRequest
		prFound    bool
		reviews    []domain.PullRequestReview
		comments   []domain.PullRequestComment
		details    *domain.PullRequestDetails
		ready      bool
		needReview bool
		needReady  bool
	)
	for _, sub := range subs {
		if sub.WantsEvent(domain.PREventApproved) || sub.WantsEvent(domain.PREventChangesRequested) || sub.WantsEvent(domain.PREventReviewComment) || sub.WantsEvent(domain.PREventReviewAddressed) {
			needReview = true
		}
		if sub.WantsEvent(domain.PREventReadyToMerge) {
			needReady = true
		}
	}
	if pr, found, err := m.store.GetPR(ctx, o.URL); err == nil && found {
		prRow, prFound = pr, true
	}
	if needReview {
		if reviews, err = m.store.ListPRReviews(ctx, o.URL); err != nil {
			return nil, nil, errors.Errorf("list reviews of %s for its watches: %w", o.URL, err)
		}
		if list, err := m.store.ListPRComments(ctx, o.URL); err == nil {
			comments = list
		}
		if reader, ok := m.store.(prSubscriptionDetailsReader); ok {
			if d, found, err := reader.GetPRDetails(ctx, o.URL); err == nil && found {
				details = &d
			}
		}
		if details == nil && scm != nil {
			details = scm.PR.Details
		}
	}
	if needReady && !o.Merged && !o.Closed {
		if scm != nil {
			if r, err := m.scmObservationReadyToMerge(ctx, *scm); err == nil {
				ready = r
			}
		} else {
			list := comments
			if !needReview {
				if c, err := m.store.ListPRComments(ctx, o.URL); err == nil {
					list = c
				}
			}
			prFacts := domain.PullRequest{
				Draft:        o.Draft,
				Merged:       o.Merged,
				Closed:       o.Closed,
				CI:           o.CI,
				Review:       o.Review,
				Mergeability: o.Mergeability,
			}
			ready = domain.MergeReadinessOf(prFacts, hasActionableUnresolvedComments(list)).ReadyToMerge()
		}
	}

	headSHA := ""
	if scm != nil && strings.TrimSpace(scm.PR.HeadSHA) != "" {
		headSHA = strings.TrimSpace(scm.PR.HeadSHA)
	} else if prFound {
		headSHA = strings.TrimSpace(prRow.HeadSHA)
	}

	if o.Merged || o.Closed {
		m.noteOpenChecks(o.URL, "", false)
	} else if scm != nil && !scm.CI.Partial {
		m.noteOpenChecks(o.URL, headSHA, subscriptionFinishedCI(scm, o.CI) == domain.CIPending)
	}

	self := ""
	if scm != nil && strings.TrimSpace(scm.Viewer) != "" {
		self = scm.Viewer
	} else if prFound {
		self = prRow.Author
	}

	var ownerNudges []pendingNudge
	var otherNudges map[domain.SessionID][]pendingNudge

	for _, sub := range subs {
		rec, found, err := m.store.GetSession(ctx, sub.SessionID)
		if err != nil {
			return ownerNudges, otherNudges, err
		}
		// A session that took the PR over as its own work is no longer its reviewer.
		ownWork := sub.SessionID == ownerID && !rec.ReviewsOnly() && sub.WantsEvent(domain.PREventReviewAddressed)
		if ownWork {
			sub.Events = slices.DeleteFunc(slices.Clone(sub.Events), func(e domain.PRSubscriptionEvent) bool { return e == domain.PREventReviewAddressed })
		}
		if !found || rec.IsTerminated || (ownWork && len(sub.Events) == 0) {
			if _, closeErr := store.ClosePRSubscription(ctx, sub.ID, domain.PRSubscriptionCanceled, "", "", now); closeErr != nil {
				slog.Default().Warn("lifecycle: cancel PR subscription its session no longer needs", "subscription", sub.ID, "session", sub.SessionID, "err", closeErr)
			}
			continue
		}
		if sub.WantsEvent(domain.PREventReviewAddressed) && !o.Merged && !o.Closed {
			if review := trackReview(sub.Baseline.Review, scm, headSHA, details, now); review != sub.Baseline.Review {
				sub.Baseline.Review = review
				if err := store.UpdatePRSubscriptionBaseline(ctx, sub.ID, sub.Baseline); err != nil {
					slog.Default().Warn("lifecycle: update PR subscription baseline", "subscription", sub.ID, "err", err)
				}
			}
		}
		// Quitting the app stops an agent without ending its session: the watch fires once the agent is back.
		if rec.Activity.State == domain.ActivityExited {
			continue
		}

		if sub.Status == domain.PRSubscriptionPending {
			waiting, err := m.recoverSubscription(ctx, store, sub, rec.Activity.State == domain.ActivityActive)
			if err != nil {
				return ownerNudges, otherNudges, err
			}
			if waiting {
				continue
			}
		}
		if err := m.refreshKnown(ctx, store, &sub, o, headSHA, reviews); err != nil {
			return ownerNudges, otherNudges, err
		}
		firedEvent, summary, updatedBaseline, cancelSilently := evaluatePRSubscription(
			sub, ownerID, o, scm, headSHA, reviews, comments, details, ready, self, now,
		)
		if cancelSilently {
			if _, closeErr := store.ClosePRSubscription(ctx, sub.ID, domain.PRSubscriptionCanceled, "", "", now); closeErr != nil {
				slog.Default().Warn("lifecycle: cancel PR subscription that ended", "subscription", sub.ID, "err", closeErr)
			}
			continue
		}
		if firedEvent == "" {
			if updatedBaseline != nil {
				if err := store.UpdatePRSubscriptionBaseline(ctx, sub.ID, *updatedBaseline); err != nil {
					slog.Default().Warn("lifecycle: update PR subscription baseline", "subscription", sub.ID, "err", err)
				}
			}
			continue
		}

		if reported := reportedBy(firedEvent, reviews); len(reported) > 0 {
			sub.Baseline.Reported = reported
			if err := store.UpdatePRSubscriptionBaseline(ctx, sub.ID, sub.Baseline); err != nil {
				slog.Default().Warn("lifecycle: update PR subscription baseline", "subscription", sub.ID, "err", err)
			}
		}
		sub.DeliveryHead, sub.DeliveryCI = headSHA, o.CI
		sub.FiredEvent, sub.FiredSummary = firedEvent, summary
		nudge := pendingNudge{
			key:     "sub:" + o.URL + ":" + sub.ID,
			sig:     string(firedEvent) + ":" + headSHA,
			msg:     formatPRSubscriptionMessage(sub, firedEvent, summary, o, headSHA),
			watches: []domain.PRSubscription{sub},
		}
		if sub.SessionID == ownerID {
			ownerNudges = append(ownerNudges, nudge)
		} else {
			if otherNudges == nil {
				otherNudges = map[domain.SessionID][]pendingNudge{}
			}
			otherNudges[sub.SessionID] = append(otherNudges[sub.SessionID], nudge)
		}
	}

	return ownerNudges, otherNudges, nil
}

func (m *Manager) dispatchOtherPRSubscriptionNudges(
	ctx context.Context,
	prURL, ident string,
	otherNudges map[domain.SessionID][]pendingNudge,
) error {
	var errs error
	for sessionID, nudges := range otherNudges {
		if len(nudges) == 0 {
			continue
		}
		if err := m.queueFeedback(ctx, sessionID, prURL, ident, nudges); err != nil {
			errs = errors.Join(errs, err)
		}
	}
	return errs
}

func subscriptionFinishedCI(scm *ports.SCMObservation, fallback domain.CIState) domain.CIState {
	if scm == nil || scm.CI.Partial {
		return domain.CIUnknown
	}
	if scm.CI.Finished != "" {
		return domain.CIState(scm.CI.Finished)
	}
	checks := make([]githubci.Check, 0, len(scm.CI.Checks))
	for _, ch := range scm.CI.Checks {
		checks = append(checks, githubci.Check{State: contract.PRCheckStatus(ch.Status), Stale: strings.EqualFold(ch.Conclusion, "stale")})
	}
	return githubci.Finished(checks, fallback, false)
}

func evaluatePRSubscription(
	sub domain.PRSubscription,
	ownerID domain.SessionID,
	o ports.PRObservation,
	scm *ports.SCMObservation,
	headSHA string,
	reviews []domain.PullRequestReview,
	comments []domain.PullRequestComment,
	details *domain.PullRequestDetails,
	readyToMerge bool,
	self string,
	now time.Time,
) (domain.PRSubscriptionEvent, string, *domain.PRSubscriptionBaseline, bool) {
	prLabel := prIdentity(o)
	if sub.Baseline.Review.Automatic && (o.Merged || o.Closed || (scm != nil && scm.Review.Own != nil && automaticWatchOver(sub.Baseline.Review, scm.Review.Own))) {
		return "", "", nil, true
	}
	if o.Merged || o.Closed {
		if o.Merged && sub.WantsEvent(domain.PREventMerged) {
			return domain.PREventMerged, prLabel + " was merged.", nil, false
		}
		if sub.WantsEvent(domain.PREventClosed) {
			if o.Merged {
				return domain.PREventClosed, prLabel + " was merged.", nil, false
			}
			return domain.PREventClosed, prLabel + " was closed without merging.", nil, false
		}
		if o.Merged && sub.SessionID == ownerID {
			return "", "", nil, true
		}
		if o.Merged {
			return domain.PREventMerged, fmt.Sprintf("%s was merged while watching for %s.", prLabel, joinPRSubscriptionEvents(sub.Events)), nil, false
		}
		return domain.PREventClosed, fmt.Sprintf("%s was closed without merging while watching for %s.", prLabel, joinPRSubscriptionEvents(sub.Events)), nil, false
	}

	baseline := sub.Baseline
	baselineChanged := false
	waitingForExpectedHead := false
	if baseline.ExplicitHead && headSHA != sub.HeadSHA {
		if headSHA != "" && baseline.HeadSHA == "" && !baseline.SawExpectedHead {
			baseline.HeadSHA = headSHA
			return "", "", &baseline, false
		}
		if headSHA != "" && (baseline.SawExpectedHead || headSHA != baseline.HeadSHA) {
			return domain.PREventSuperseded, fmt.Sprintf("%s now points to %s. The watched commit %s was superseded.", prLabel, shortCommitSHA(headSHA), shortCommitSHA(sub.HeadSHA)), nil, false
		}
		return "", "", nil, false
	}
	if baseline.HeadSHA == "" && headSHA != "" && sub.WantsEvent(domain.PREventNewCommits) {
		baseline.HeadSHA = headSHA
		baselineChanged = true
	}
	if sub.HeadSHA != "" && !baseline.SawExpectedHead {
		if headSHA != "" && (headSHA == sub.HeadSHA || (baseline.HeadSHA != "" && headSHA != baseline.HeadSHA)) {
			baseline.SawExpectedHead = true
			baselineChanged = true
		} else {
			waitingForExpectedHead = true
		}
	}

	if scm != nil && scm.CI.HeadSHA != "" && scm.CI.HeadSHA != headSHA {
		waitingForExpectedHead = true
	}
	if !waitingForExpectedHead && (o.CI == domain.CIPending || o.CI == domain.CIFailing) && !baseline.SawNonPassingCI {
		baseline.SawNonPassingCI = true
		baselineChanged = true
	}

	waitingForReadyCI := false
	if !waitingForExpectedHead && sub.WaitsForReadyCI() && baseline.Draft && !baseline.SawNonPassingCI && headSHA == baseline.HeadSHA {
		if o.Draft {
			if baseline.InitialCI == domain.CIPassing {
				waitingForReadyCI = true
			}
		} else if o.CI == domain.CIPassing && !hasNewChecksSinceBaseline(scm, baseline.InitialCheckNames) {
			if baseline.ReadyObservedAt.IsZero() {
				baseline.ReadyObservedAt = now
				baselineChanged = true
				waitingForReadyCI = true
			} else if now.Sub(baseline.ReadyObservedAt) < prSubscriptionReadyGrace {
				waitingForReadyCI = true
			}
		}
	}

	if o.Review != domain.ReviewChangesRequest && !baseline.ReviewTextWaitAt.IsZero() {
		baseline.ReviewTextWaitAt = time.Time{}
		baselineChanged = true
	}

	noChecksTimedOut := false
	if !waitingForExpectedHead && sub.WantsEvent(domain.PREventCIFinished) {
		if o.CI == domain.CIUnknown && headSHA != "" && scm != nil && scm.CI.NoChecks && !scm.CI.Partial && len(scm.CI.Checks) == 0 {
			if baseline.NoChecksHead != headSHA {
				baseline.NoChecksHead = headSHA
				baseline.NoChecksAt = now
				baselineChanged = true
			} else if !baseline.NoChecksAt.IsZero() && now.Sub(baseline.NoChecksAt) >= prSubscriptionNoChecksGrace {
				noChecksTimedOut = true
			}
		} else if baseline.NoChecksHead != "" {
			baseline.NoChecksHead = ""
			baseline.NoChecksAt = time.Time{}
			baselineChanged = true
		}
	}

	for _, event := range sub.Events {
		switch event {
		case domain.PREventReadyToMerge:
			if !waitingForExpectedHead && !waitingForReadyCI && readyToMerge {
				return domain.PREventReadyToMerge, prLabel + " is ready to merge (all checks passing, mergeable, no unresolved blockers).", nil, false
			}
		case domain.PREventCIPassed:
			if !waitingForExpectedHead && !waitingForReadyCI && o.CI == domain.CIPassing {
				return domain.PREventCIPassed, formatSubCIPassedSummary(prLabel, scm), nil, false
			}
		case domain.PREventCIFailed:
			if !waitingForExpectedHead && o.CI == domain.CIFailing {
				return domain.PREventCIFailed, formatSubCIFailedSummary(prLabel, o), nil, false
			}
		case domain.PREventCIFinished:
			if !waitingForExpectedHead {
				finished := subscriptionFinishedCI(scm, o.CI)
				switch {
				case !waitingForReadyCI && finished == domain.CIPassing:
					return domain.PREventCIFinished, formatSubCIPassedSummary(prLabel, scm), nil, false
				case finished == domain.CIFailing:
					return domain.PREventCIFinished, formatSubCIFailedSummary(prLabel, o), nil, false
				case noChecksTimedOut:
					return domain.PREventCIFinished, fmt.Sprintf("No CI checks ran on %s (commit %s).", prLabel, shortCommitSHA(headSHA)), nil, false
				}
			}
		case domain.PREventApproved:
			if o.Review == domain.ReviewApproved {
				if news, ok := untoldReviews(baseline.Known, o.URL, event, reviews); ok {
					return domain.PREventApproved, formatSubApprovedSummary(prLabel, news), nil, false
				}
			}
		case domain.PREventChangesRequested:
			if o.Review == domain.ReviewChangesRequest {
				news, ok := untoldReviews(baseline.Known, o.URL, event, reviews)
				if ok && len(news) == 0 && baseline.ReviewTextWaitAt.IsZero() {
					baseline.ReviewTextWaitAt = now
					baselineChanged = true
				}
				if ok && (len(news) > 0 || now.Sub(baseline.ReviewTextWaitAt) >= domain.PRSubscriptionReviewTextGrace) {
					return domain.PREventChangesRequested, formatSubChangesRequestedSummary(prLabel, news), nil, false
				}
			}
		case domain.PREventReviewComment:
			if summary, ok := detectNewPRCommentSummary(prLabel, baseline, reviews, comments, details, self); ok {
				return domain.PREventReviewComment, summary, nil, false
			}
		case domain.PREventMergeConflict:
			if o.Mergeability == domain.MergeConflicting && !slices.Contains(baseline.Known, string(event)) && !slices.Contains(baseline.Known, mergeConflictKey(o.URL)) {
				return domain.PREventMergeConflict, prLabel + " has merge conflicts.", nil, false
			}
		case domain.PREventReviewAddressed:
			if summary := reviewAddressed(prLabel, baseline.Review, now); summary != "" {
				return domain.PREventReviewAddressed, summary, nil, false
			}
		case domain.PREventNewCommits:
			if headSHA != "" && baseline.HeadSHA != "" && headSHA != baseline.HeadSHA {
				return domain.PREventNewCommits, fmt.Sprintf("New commits were pushed to %s (head is now %s).", prLabel, shortCommitSHA(headSHA)), nil, false
			}
		}
	}

	if baselineChanged {
		return "", "", &baseline, false
	}
	return "", "", nil, false
}

func formatPRSubscriptionMessage(
	sub domain.PRSubscription,
	event domain.PRSubscriptionEvent,
	summary string,
	o ports.PRObservation,
	headSHA string,
) string {
	var b strings.Builder
	fmt.Fprintf(&b, "PR watch fired (%s): %s", event, summary)
	if o.URL != "" {
		b.WriteString("\nPR: ")
		b.WriteString(domain.SanitizeControlChars(o.URL))
	}
	var status []string
	if headSHA != "" {
		status = append(status, "Head: "+shortCommitSHA(headSHA))
	}
	if o.CI != "" {
		status = append(status, "CI: "+string(o.CI))
	}
	if o.Review != "" {
		status = append(status, "Review: "+string(o.Review))
	}
	if o.Mergeability != "" {
		status = append(status, "Mergeability: "+string(o.Mergeability))
	}
	if len(status) > 0 {
		b.WriteString("\n")
		b.WriteString(strings.Join(status, " | "))
	}
	if note := strings.TrimSpace(sub.Note); note != "" {
		b.WriteString("\nYour note: ")
		b.WriteString(domain.SanitizeControlChars(note))
	}
	if event == domain.PREventReviewAddressed {
		b.WriteString("\n")
		b.WriteString(reviewAgainInstruction)
	}
	return b.String()
}

func formatSubCIPassedSummary(prLabel string, scm *ports.SCMObservation) string {
	if scm != nil && len(scm.CI.Checks) > 0 {
		for _, ch := range scm.CI.Checks {
			if ch.Status != string(domain.PRCheckPassed) {
				return "CI passed on " + prLabel + "."
			}
		}
		return fmt.Sprintf("All %d CI checks passed on %s.", len(scm.CI.Checks), prLabel)
	}
	return "CI checks passed on " + prLabel + "."
}

func formatSubCIFailedSummary(prLabel string, o ports.PRObservation) string {
	failed := failedPRChecks(o.Checks)
	if len(failed) == 0 {
		return "CI checks failed on " + prLabel + "."
	}
	names := make([]string, 0, min(len(failed), 5))
	for _, ch := range failed[:min(len(failed), 5)] {
		if ch.Name != "" {
			names = append(names, domain.SanitizeControlChars(ch.Name))
		}
	}
	if len(names) == 0 {
		return fmt.Sprintf("%d CI check(s) failed on %s.", len(failed), prLabel)
	}
	more := ""
	if len(failed) > len(names) {
		more = fmt.Sprintf(" (+%d more)", len(failed)-len(names))
	}
	return fmt.Sprintf("CI failed on %s: %s%s.", prLabel, strings.Join(names, ", "), more)
}

func formatSubApprovedSummary(prLabel string, reviews []domain.PullRequestReview) string {
	var approvers []string
	for _, r := range reviews {
		if r.State == domain.ReviewApproved && strings.TrimSpace(r.Author) != "" {
			author := domain.SanitizeControlChars(r.Author)
			if !slices.Contains(approvers, author) {
				approvers = append(approvers, author)
			}
		}
	}
	if len(approvers) > 0 {
		return fmt.Sprintf("%s was approved by %s.", prLabel, strings.Join(approvers, ", "))
	}
	return prLabel + " was approved."
}

func formatSubChangesRequestedSummary(prLabel string, reviews []domain.PullRequestReview) string {
	var reviewers []string
	for _, r := range reviews {
		if r.State == domain.ReviewChangesRequest && strings.TrimSpace(r.Author) != "" {
			author := domain.SanitizeControlChars(r.Author)
			if !slices.Contains(reviewers, author) {
				reviewers = append(reviewers, author)
			}
		}
	}
	if len(reviewers) > 0 {
		return fmt.Sprintf("Changes requested on %s by %s.", prLabel, strings.Join(reviewers, ", "))
	}
	return "Changes were requested on " + prLabel + "."
}

func detectNewPRCommentSummary(
	prLabel string,
	baseline domain.PRSubscriptionBaseline,
	reviews []domain.PullRequestReview,
	comments []domain.PullRequestComment,
	details *domain.PullRequestDetails,
	self string,
) (string, bool) {
	selfNorm := normalizeCommentAuthor(self)
	seenReviews := make(map[string]bool, len(baseline.ReviewIDs))
	for _, id := range baseline.ReviewIDs {
		seenReviews[id] = true
	}
	seenComments := make(map[string]bool, len(baseline.CommentIDs))
	for _, id := range baseline.CommentIDs {
		seenComments[id] = true
	}
	seenConv := make(map[string]bool, len(baseline.ConversationCommentIDs))
	for _, id := range baseline.ConversationCommentIDs {
		seenConv[id] = true
	}

	newCount := 0
	var authors []string
	addAuthor := func(a string) {
		a = domain.SanitizeControlChars(strings.TrimSpace(a))
		if a != "" && !slices.Contains(authors, a) {
			authors = append(authors, a)
		}
	}

	for _, c := range comments {
		id := strings.TrimSpace(c.ID)
		if id == "" {
			id = strings.TrimSpace(c.ThreadID)
		}
		if id == "" || seenComments[id] || c.Resolved {
			continue
		}
		if selfNorm != "" && normalizeCommentAuthor(c.Author) == selfNorm {
			continue
		}
		newCount++
		addAuthor(c.Author)
	}
	for _, r := range reviews {
		if r.ID == "" || seenReviews[r.ID] || strings.TrimSpace(r.Body) == "" {
			continue
		}
		if selfNorm != "" && normalizeCommentAuthor(r.Author) == selfNorm {
			continue
		}
		newCount++
		addAuthor(r.Author)
	}
	if details != nil {
		for _, c := range details.Conversation {
			if c.ID == "" || seenConv[c.ID] {
				continue
			}
			if selfNorm != "" && normalizeCommentAuthor(c.Author) == selfNorm {
				continue
			}
			newCount++
			addAuthor(c.Author)
		}
	}
	if newCount == 0 {
		return "", false
	}
	if len(authors) > 0 {
		return fmt.Sprintf("%d new comment(s) on %s from %s.", newCount, prLabel, strings.Join(authors, ", ")), true
	}
	return fmt.Sprintf("%d new comment(s) on %s.", newCount, prLabel), true
}

func hasNewChecksSinceBaseline(scm *ports.SCMObservation, initialNames []string) bool {
	if scm == nil || len(scm.CI.Checks) == 0 {
		return false
	}
	if len(initialNames) == 0 {
		return true
	}
	known := make(map[string]bool, len(initialNames))
	for _, name := range initialNames {
		known[name] = true
	}
	for _, ch := range scm.CI.Checks {
		name := strings.TrimSpace(ch.Name)
		if name != "" && !known[name] {
			return true
		}
	}
	return false
}

func hasActionableUnresolvedComments(comments []domain.PullRequestComment) bool {
	for _, c := range comments {
		if contract.IsActionableReviewComment(c.Resolved, c.IsBot, c.File, c.Line) {
			return true
		}
	}
	return false
}

func shortCommitSHA(sha string) string {
	sha = strings.TrimSpace(sha)
	if len(sha) > 10 {
		return sha[:10]
	}
	return sha
}

func joinPRSubscriptionEvents(events []domain.PRSubscriptionEvent) string {
	names := make([]string, len(events))
	for i, e := range events {
		names[i] = string(e)
	}
	return strings.Join(names, ", ")
}

package lifecycle

import (
	"context"
	"fmt"
	"log/slog"
	"regexp"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionguard"
	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

// The PR observer reacts to a PR only when its facts change, and sendOnce
// raises each item once. An agent told about a merge conflict, a CI failure or
// a review thread that then stopped without dealing with it was never reminded:
// delivered is not resolved. SweepPRFollowUps, run every minute by the daemon,
// reads the stored facts of each live session's open PRs instead, so the work
// is picked up again without waiting for the PR to change.

// followUpAfter is how long an item may sit after AO last raised it before
// AO raises it again. A never-raised item waits as long from when it
// appeared, which leaves the observer's own reaction time to deliver it first.
const followUpAfter = 20 * time.Minute

// followUpResumeAttempts bounds how often the sweep starts a stopped agent for
// the same work: one that will not stay up is left for a person.
const followUpResumeAttempts = 3

// allSessionsLister is the store capability the sweep reads sessions through.
type allSessionsLister interface {
	ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error)
}

// followUpWork is one item of open work on a PR's head.
type followUpWork struct{ prURL, key, head string }

// takeResumes counts a start of the stopped agent against the budget of each
// item on its head, and returns the items it counted and those whose budget
// had already run out. The count is written before the start, so a restart
// while the agent starts does not hand the work a fresh budget.
func (m *Manager) takeResumes(ctx context.Context, work []followUpWork) (charged, spent []followUpWork, err error) {
	now := m.clock().UTC()
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	prURLs := map[string]bool{}
	for _, w := range work {
		resumes := m.react.resumes[w.key]
		if resumes.Head != w.head {
			resumes = domain.FollowUp{Head: w.head}
		}
		if resumes.Count >= followUpResumeAttempts {
			spent = append(spent, w)
			continue
		}
		resumes.Count++
		resumes.At = now
		m.react.resumes[w.key] = resumes
		charged = append(charged, w)
		prURLs[w.prURL] = true
	}
	errs := make([]error, 0, len(prURLs))
	for prURL := range prURLs {
		errs = append(errs, m.persistPRSignaturesLocked(ctx, prURL))
	}
	return charged, spent, errors.Join(errs...)
}

// refundResumes gives back what takeResumes counted for a start that did not
// happen.
func (m *Manager) refundResumes(ctx context.Context, charged []followUpWork) error {
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	prURLs := map[string]bool{}
	for _, w := range charged {
		if resumes := m.react.resumes[w.key]; resumes.Head == w.head && resumes.Count > 0 {
			resumes.Count--
			m.react.resumes[w.key] = resumes
			prURLs[w.prURL] = true
		}
	}
	errs := make([]error, 0, len(prURLs))
	for prURL := range prURLs {
		errs = append(errs, m.persistPRSignaturesLocked(ctx, prURL))
	}
	return errors.Join(errs...)
}

// ErrResumeRefused marks a resume the session refused without starting
// anything (another operation holds the session, a move is pending): the
// sweep does not count it against the work's budget, and tries again later.
var ErrResumeRefused = errors.New("lifecycle: resume refused, nothing started")

// followUpItem is one piece of open work on a PR.
type followUpItem struct {
	pr       domain.PullRequest
	key, sig string
	// text is how the item reads in the reminder.
	text string
	// raised reports that AO already told the agent about this item (sig).
	raised bool
	// since is when AO last raised the item, or when a never-raised item
	// appeared; zero when unknown, which counts as long ago.
	since time.Time
	// count is how often the item was raised again on the PR's current head.
	count    int
	threadID string
}

// actionable reports an item AO may still raise again on this head.
func (i followUpItem) actionable() bool {
	return i.count < domain.PRFollowUpLimit
}

// due reports an actionable item that has waited long enough.
func (i followUpItem) due(now time.Time) bool {
	return i.actionable() && (i.since.IsZero() || now.Sub(i.since) >= followUpAfter)
}

// conflictToRaise is a merge conflict on a head the agent was never told about.
type conflictToRaise struct {
	prURL, head, key, sig, msg string
}

// SweepPRFollowUps picks up the open work on each live session's open PRs,
// drafts and PRs stacked on another included: a merge conflict
// ("Automatically fix CI failures" on), failing CI (same switch) and unresolved review threads the
// agent has not replied in ("Automatically address review comments" on). A
// working agent, and one waiting on its person, is left alone. An idle agent is
// told about a conflict on a new head at once, and is reminded in one message
// of every item AO raised at least followUpAfter ago with no push since, at
// most domain.PRFollowUpLimit times per item and head; after that the board
// asks a person to look. A push starts the count again. A stopped agent with
// such work, including one whose host a restart lost, is started again with
// resume first, and is reminded once it is back.
func (m *Manager) SweepPRFollowUps(ctx context.Context, resume func(context.Context, domain.SessionID) error) error {
	lister, ok := m.store.(allSessionsLister)
	if !ok || m.guard == nil {
		return nil
	}
	started := m.clock()
	recs, err := lister.ListAllSessions(ctx)
	if err != nil {
		return errors.Errorf("sweep pr follow-ups: list sessions: %w", err)
	}
	var errs []error
	claims, err := m.reportClaims(ctx, recs)
	if err != nil {
		errs = append(errs, err)
	}
	plans := map[string]domain.FollowUpPlan{}
	// Every live session's PRs, read first: telling which PR fixes a base
	// branch's failure looks across them.
	listedBy := map[domain.SessionID][]domain.PullRequest{}
	var all []domain.PullRequest
	for _, rec := range recs {
		if rec.IsTerminated || rec.IsTaskPreparation {
			continue
		}
		listed, err := m.store.ListPRsBySession(ctx, rec.ID)
		if err != nil {
			errs = append(errs, errors.Errorf("sweep pr follow-ups %s: %w", rec.ID, err))
			continue
		}
		listedBy[rec.ID] = listed
		all = append(all, listed...)
	}
	live := make(map[domain.SessionID]bool, len(recs))
	for _, rec := range recs {
		if !rec.IsTerminated {
			live[rec.ID] = true
		}
	}
	deps, err := m.prDependencies(ctx, all, live)
	if err != nil {
		errs = append(errs, err)
	}
	// After the read: a declared PR that merged this pass still gets its
	// one-time rebase notice.
	m.pruneDeclared(ctx, live)
	parents := stackParents(all)
	m.recordStackParents(parents)
	skips := map[string]conflictSkip{}
	for _, rec := range recs {
		listed, ok := listedBy[rec.ID]
		if !ok {
			continue
		}
		if err := m.followUpSession(ctx, rec, listed, all, deps, parents, waitsOnPersonsAnswer(rec, claims[rec.ID]), plans, skips, resume); err != nil {
			errs = append(errs, errors.Errorf("sweep pr follow-ups %s: %w", rec.ID, err))
		}
	}
	m.logConflictSkips(skips)
	planDependencies(plans, deps)
	m.noticeBaseFailures(ctx, recs, all, plans)
	m.followUpPlans.Lock()
	m.followUpPlans.byPR = plans
	m.followUpPlans.Unlock()
	slog.Default().Debug("lifecycle: PR follow-up pass", "sessions", len(listedBy), "prs", len(all),
		"planned", len(plans), "errors", len(errs), "took", m.clock().Sub(started))
	return errors.Join(errs...)
}

// FollowUpPlan reports what the follow-up sweep will next do about the PR at
// prURL, as of its last pass; false when it has nothing scheduled for it.
func (m *Manager) FollowUpPlan(prURL string) (domain.FollowUpPlan, bool) {
	m.followUpPlans.Lock()
	defer m.followUpPlans.Unlock()
	plan, ok := m.followUpPlans.byPR[prURL]
	return plan, ok
}

// othersWaitOn reports another open PR stacked on the PR at url, or
// declaring that it waits on it.
func othersWaitOn(url string, parents map[string]domain.PullRequest, deps map[string]prDeps) bool {
	for _, parent := range parents {
		if parent.URL == url {
			return true
		}
	}
	for _, d := range deps {
		for _, dep := range d.open {
			if dep.URL == url {
				return true
			}
		}
	}
	return false
}

// dependencyNumbers names the PRs a PR waits on: "#9550", "#1, #2".
func dependencyNumbers(deps []domain.PRDependency) string {
	names := make([]string, len(deps))
	for i, dep := range deps {
		names[i] = dependencyName(dep)
	}
	return strings.Join(names, ", ")
}

// conflictSkip is why a pass left alone a conflicting PR whose agent is
// stopped.
type conflictSkip struct {
	session      domain.SessionID
	head, reason string
}

// logConflictSkips logs each conflicting PR whose stopped agent the sweep
// leaves alone, once per head and reason, so daemon.log says why nothing
// happens to it.
func (m *Manager) logConflictSkips(skips map[string]conflictSkip) {
	m.conflictSkips.Lock()
	defer m.conflictSkips.Unlock()
	for url, skip := range skips {
		if m.conflictSkips.byPR[url] != skip {
			slog.Default().Info("lifecycle: PR follow-up skips a conflicting PR whose agent is stopped",
				"session", skip.session, "pr", url, "head", skip.head, "reason", skip.reason)
		}
	}
	m.conflictSkips.byPR = skips
}

func (m *Manager) followUpSession(ctx context.Context, rec domain.SessionRecord, listed, all []domain.PullRequest, deps map[string]prDeps, parents map[string]domain.PullRequest, heldForPerson bool, plans map[string]domain.FollowUpPlan, skips map[string]conflictSkip, resume func(context.Context, domain.SessionID) error) error {
	// A working agent, and one waiting on its person (asking on screen, or
	// in a question or stuck report it has not moved past), is left alone,
	// and so is a session whose move to AO Cloud is still pending (a person's
	// to finish or roll back). Its PRs' finished work is still forgotten now,
	// so a count that ran out does not outlive the work it was for.
	leftAlone := heldForPerson
	switch rec.Activity.State {
	case domain.ActivityActive, domain.ActivityWaitingInput, domain.ActivityBlocked:
		leftAlone = true
	case domain.ActivityExited:
		leftAlone = leftAlone || rec.MoveStarted != ""
	}
	now := m.clock()
	var conflicts []conflictToRaise
	var due []followUpItem
	// later holds, per PR, when its earliest item not due now comes due, so
	// the plan can move on once this pass sends what is due.
	later := map[string]time.Time{}
	for _, row := range listed {
		// A draft is followed up too: one its agent stopped on is unfinished
		// work, not a choice to wait.
		if row.Merged || row.Closed {
			continue
		}
		// The stored row carries the switches, read as the reactions read them.
		pr, found, err := m.store.GetPR(ctx, row.URL)
		if err != nil {
			return err
		}
		// The fresh row decides: a PR merged, closed or claimed by another
		// session since the list was read is not this session's work.
		if !found || pr.Merged || pr.Closed || pr.SessionID != "" && pr.SessionID != rec.ID {
			continue
		}
		if err := m.loadPRNudges(ctx, pr.URL); err != nil {
			return err
		}
		skip := func(reason string) {
			if rec.Activity.State == domain.ActivityExited && pr.Mergeability == domain.MergeConflicting {
				skips[pr.URL] = conflictSkip{session: rec.ID, head: pr.HeadSHA, reason: reason}
			}
		}
		// A PR waiting on another to merge is not followed up meanwhile,
		// except for a merge conflict with its own base while another PR waits
		// on it (stacked on it, or depending on it): that one blocks them now.
		// Otherwise the rebase its agent is told to do once one it waited on
		// merges clears the conflict too, one rebase instead of two. That news
		// reaches an idle agent held for a person's answer too, like the
		// base-fixed notice below.
		waits := deps[pr.URL]
		news, err := m.dependencyNews(ctx, pr, waits)
		if err != nil {
			return err
		}
		if !leftAlone || heldForPerson && rec.Activity.State == domain.ActivityIdle {
			conflicts = append(conflicts, news...)
		}
		waiting := len(waits.open) > 0
		holdConflict := waiting && !othersWaitOn(pr.URL, parents, deps)
		// Failing CI its base branch fails too is not the PR's to fix: no
		// follow-ups. One recorded earlier that the base passes again is told
		// once, to rebase onto it.
		var inherited domain.BaseFailure
		var baseFixed *conflictToRaise
		if pr.CI == domain.CIFailing && !waiting {
			verdict, failure := m.judgeAgainstBase(ctx, pr, all)
			m.logBaseVerdict(pr, verdict, failure)
			switch verdict {
			case baseInherited, baseWaiting:
				inherited = failure
			case baseFixedNow:
				// Told once per PR head.
				if pr.AutoInjectCI {
					if baseFixed = baseFixedRaise(pr, failure); m.seenSig(baseFixed.key) == baseFixed.sig {
						baseFixed = nil
					}
				}
			case baseOwn:
			}
		}
		// A stacked PR's conflict with a parent still moving is not raised:
		// it would have to rebase again. What was spent on it meanwhile is
		// given back, and it is told once the parent settles.
		var settling domain.ParentSettling
		if parent, stacked := parents[pr.URL]; stacked && pr.Mergeability == domain.MergeConflicting {
			if reason := m.parentMoving(parent, now); reason != "" {
				settling = domain.ParentSettling{Number: parent.Number, URL: parent.URL, SessionID: parent.SessionID, Reason: reason}
				if err := m.forgetConflictRaised(ctx, pr.URL); err != nil {
					return err
				}
			}
		}
		// One-time notices not sent yet are open work: a stopped agent started
		// for one keeps that start counted until it is told.
		pending := make([]string, 0, len(news)+1)
		for _, n := range news {
			pending = append(pending, n.key)
		}
		if baseFixed != nil {
			pending = append(pending, baseFixed.key)
		}
		conflict, open, err := m.prOpenWork(ctx, rec, pr, waiting || inherited.Check != "" || baseFixed != nil, settling.Number != 0 || holdConflict, pending...)
		if err != nil {
			return err
		}
		if waiting {
			kept := open[:0]
			for _, item := range open {
				if item.key == mergeConflictKey(pr.URL) {
					kept = append(kept, item)
				}
			}
			open = kept
		}
		if leftAlone {
			if heldForPerson {
				skip("its session waits on a person's answer")
			} else {
				skip("its move to AO Cloud is pending")
			}
			// The one-time notice that its base passes again still reaches an
			// idle agent held for a person's answer: it is news, not a
			// reminder, and may be what it waits on (immybot-430 was stuck on
			// master's failure).
			if baseFixed != nil && heldForPerson && rec.Activity.State == domain.ActivityIdle {
				conflicts = append(conflicts, *baseFixed)
			}
			continue
		}
		plan := domain.FollowUpPlan{StartsAgent: rec.Activity.State == domain.ActivityExited, BaseFailure: inherited, ParentSettling: settling}
		if inherited.Check != "" && !inherited.Pending {
			plan.BaseFailure.FixPR = m.fixingPR(ctx, all, pr, inherited)
			for _, other := range all {
				if plan.BaseFailure.FixPR > 0 && other.Number == plan.BaseFailure.FixPR && other.Repo == pr.Repo && other.Host == pr.Host {
					plan.BaseFailure.FixSession = other.SessionID
				}
			}
		}
		dueNow := conflict != nil || baseFixed != nil || len(news) > 0
		switch {
		case conflict != nil:
			conflicts = append(conflicts, *conflict)
		case !pr.AutoInjectCI:
			skip("automatic CI fixing is off for it")
		case settling.Number != 0:
			skip(fmt.Sprintf("it is stacked on #%d, which is still moving (%s)", settling.Number, settling.Reason))
		case holdConflict:
			skip("it waits on " + dependencyNumbers(waits.open) + " to merge and no other PR waits on it; the rebase after that merge clears it")
		case m.followUpsRanOut(mergeConflictKey(pr.URL), pr.HeadSHA):
			skip("AO stopped following it up on this head; a person has to look")
		}
		if baseFixed != nil {
			conflicts = append(conflicts, *baseFixed)
		}
		for _, item := range open {
			if !item.actionable() {
				continue
			}
			if item.key == mergeConflictKey(pr.URL) && !item.due(now) {
				skip("its agent was told already; the reminder is due at " + item.since.Add(followUpAfter).UTC().Format(time.RFC3339))
			}
			plan.Reminders = max(plan.Reminders, item.count)
			if item.due(now) {
				due = append(due, item)
				dueNow = true
				continue
			}
			if at := item.since.Add(followUpAfter); later[pr.URL].IsZero() || at.Before(later[pr.URL]) {
				later[pr.URL] = at
			}
		}
		plan.DueAt = later[pr.URL]
		if dueNow {
			plan.DueAt = now
		}
		if !plan.DueAt.IsZero() || plan.BaseFailure.Check != "" || plan.ParentSettling.Number != 0 {
			plans[pr.URL] = plan
		}
	}
	if leftAlone && len(conflicts) == 0 || len(conflicts) == 0 && len(due) == 0 {
		return nil
	}
	if rec.Activity.State == domain.ActivityExited {
		if resume == nil {
			return nil
		}
		// Only threads the provider still has open are worth starting it for.
		due = m.withoutResolvedThreads(ctx, due)
		work := make([]followUpWork, 0, len(conflicts)+len(due))
		for _, c := range conflicts {
			work = append(work, followUpWork{prURL: c.prURL, key: c.key, head: c.head})
		}
		for _, item := range due {
			work = append(work, followUpWork{prURL: item.pr.URL, key: item.key, head: item.pr.HeadSHA})
		}
		if len(work) == 0 {
			return nil
		}
		// Each item has its own budget on its head. The agent is started while
		// any has one left; an item whose budget ran out means the agent does
		// not stay up for it, so a person has to look: recorded as follow-ups
		// that ran out, which puts the card in Needs attention.
		charged, spent, err := m.takeResumes(ctx, work)
		errs := []error{err}
		if len(spent) > 0 {
			errs = append(errs, m.exhaustFollowUps(ctx, spent))
		}
		if err != nil {
			// A start the record does not count could outlast a restart
			// uncounted: start nothing, and give the count back for a later pass.
			errs = append(errs, m.refundResumes(ctx, charged))
		} else if len(charged) > 0 {
			err := resume(ctx, rec.ID)
			slog.Default().Info("lifecycle: PR follow-up starts a stopped agent", "session", rec.ID, "items", len(charged), "err", err)
			if errors.Is(err, ErrResumeRefused) {
				err = m.refundResumes(ctx, charged)
			}
			errs = append(errs, err)
		}
		return errors.Join(errs...)
	}
	if rec.Activity.State != domain.ActivityIdle {
		// Not reported since the agent started: look again next pass.
		return nil
	}
	if held, err := m.chatQueueHeld(ctx, rec); err != nil || held {
		return err
	}
	var errs []error
	for _, c := range conflicts {
		told := m.seenSig(c.key) == c.sig
		outcome, err := m.sendOnce(ctx, rec.ID, c.prURL, c.key, c.sig, c.msg, 0, true, feedbackFacts{})
		errs = append(errs, err)
		// Sent now, even when its record then failed to save: what follows
		// the notice happens with it, or the next pass, finding it sent,
		// never does it.
		sent := !told && m.seenSig(c.key) == c.sig
		if sent {
			kind, _, _ := strings.Cut(c.key, ":")
			slog.Default().Info("lifecycle: PR follow-up notice sent", "session", rec.ID, "pr", c.prURL, "kind", kind, "head", c.head)
			// Told its base passes again: its CI work starts a fresh budget.
			if c.key == baseFixedKey(c.prURL) {
				errs = append(errs, m.freshCIBudget(ctx, c.prURL, c.head))
			}
		}
		if err == nil && outcome == sendOnceAccounted || sent {
			movePlanOn(plans, later, c.prURL, now, 0)
		}
	}
	due = m.withoutResolvedThreads(ctx, due)
	if len(due) > 0 {
		sent, err := m.sendFollowUps(ctx, rec.ID, due)
		errs = append(errs, err)
		if sent {
			slog.Default().Info("lifecycle: PR follow-up reminders sent", "session", rec.ID, "items", len(due))
			for _, item := range due {
				reminders := 0
				if item.raised {
					reminders = item.count + 1
				}
				movePlanOn(plans, later, item.pr.URL, now, reminders)
			}
		}
	}
	return errors.Join(errs...)
}

// reportClaimsReader is the store capability that reads sessions' report
// claims.
type reportClaimsReader interface {
	ListReportClaims(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]domain.ReportClaims, error)
}

// reportClaims reads the report claims of the sessions the sweep looks at.
func (m *Manager) reportClaims(ctx context.Context, recs []domain.SessionRecord) (map[domain.SessionID]domain.ReportClaims, error) {
	reader, ok := m.store.(reportClaimsReader)
	if !ok {
		return nil, nil
	}
	ids := make([]domain.SessionID, 0, len(recs))
	for _, rec := range recs {
		if !rec.IsTerminated && !rec.IsTaskPreparation {
			ids = append(ids, rec.ID)
		}
	}
	claims, err := reader.ListReportClaims(ctx, ids)
	if err != nil {
		return nil, errors.Errorf("sweep pr follow-ups: read report claims: %w", err)
	}
	return claims, nil
}

// waitsOnPersonsAnswer reports an agent whose question or stuck report is
// still open: it is waiting on a person, not leaving its work, as the board
// reads it (contract.OpenReportHold).
func waitsOnPersonsAnswer(rec domain.SessionRecord, claims domain.ReportClaims) bool {
	report := func(r domain.ReportRecord) contract.KanbanReport {
		return contract.KanbanReport{State: contract.ReportState(r.State), Note: r.Note, At: r.CreatedAt}
	}
	hold := report(claims.Hold)
	hold.Answered = claims.Answered
	_, held := contract.OpenReportHold(report(claims.Latest), hold, rec.Metadata.LatestUserPromptAt)
	return held
}

// chatQueueHolds is the store capability that reads a Chat conversation's
// queue hold.
type chatQueueHolds interface {
	ConversationForSession(ctx context.Context, id domain.SessionID) (domain.ConversationRecord, error)
	ConversationQueueHeld(ctx context.Context, conversationID string, now time.Time) (bool, error)
}

// chatQueueHeld reports a Chat session whose queue a usage limit holds. A
// message sent then waits in the queue instead of reaching the agent, so the
// sweep sends nothing, and counts nothing, until the hold lifts.
func (m *Manager) chatQueueHeld(ctx context.Context, rec domain.SessionRecord) (bool, error) {
	holds, ok := m.store.(chatQueueHolds)
	if !ok || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
		return false, nil
	}
	conversation, err := holds.ConversationForSession(ctx, rec.ID)
	if errors.Is(err, domain.ErrNoConversation) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return holds.ConversationQueueHeld(ctx, conversation.ID, m.clock())
}

// movePlanOn records that this pass raised a PR's due work: its next follow-up
// is followUpAfter from now, or sooner for an item not due yet.
func movePlanOn(plans map[string]domain.FollowUpPlan, later map[string]time.Time, prURL string, now time.Time, reminders int) {
	plan, ok := plans[prURL]
	if !ok {
		return
	}
	plan.DueAt = now.Add(followUpAfter)
	if next := later[prURL]; !next.IsZero() && next.Before(plan.DueAt) {
		plan.DueAt = next
	}
	plan.Reminders = max(plan.Reminders, reminders)
	plans[prURL] = plan
}

// prOpenWork lists a PR's open work: a merge conflict never raised on its
// head, and the items AO may remind the agent about.
func (m *Manager) prOpenWork(ctx context.Context, rec domain.SessionRecord, pr domain.PullRequest, skipCI, skipConflict bool, pendingNotices ...string) (*conflictToRaise, []followUpItem, error) {
	if err := m.loadPRNudges(ctx, pr.URL); err != nil {
		return nil, nil, err
	}
	if err := m.retryUnpersistedNudges(ctx, pr.URL); err != nil {
		return nil, nil, err
	}
	ident := prIdentity(ports.PRObservation{URL: pr.URL, Number: pr.Number, Title: pr.Title, SourceBranch: pr.SourceBranch, TargetBranch: pr.TargetBranch})
	var conflict *conflictToRaise
	var items []followUpItem
	// open holds the keys of the work not yet done, so the follow-ups of work
	// that is done can be forgotten. It reads the PR, not the switches: work
	// AO is not delivering is not done, and a conflict or failing CI that is
	// being checked again (mergeability recomputing, CI rerunning) is not
	// gone until the provider says so.
	open := map[string]bool{}
	for _, key := range pendingNotices {
		open[key] = true
	}
	if !mergeabilityClearsConflict(pr.Mergeability, pr.ProviderMergeable, pr.ProviderMergeStateStatus) {
		open[mergeConflictKey(pr.URL)] = true
	}
	if pr.CI != domain.CIPassing {
		open["ci:"+pr.URL] = true
	}
	// A PR stacked on another open PR included: its conflict is with the
	// parent's branch, and rebasing onto that branch clears it.
	if pr.AutoInjectCI && pr.Mergeability == domain.MergeConflicting && !skipConflict {
		key, sig := mergeConflictKey(pr.URL), mergeConflictSignature(domain.MergeConflicting, pr.HeadSHA)
		switch {
		case m.followUpsRanOut(key, pr.HeadSHA):
			// Left to a person on this head.
		case m.seenSig(key) != sig:
			conflict = &conflictToRaise{prURL: pr.URL, head: pr.HeadSHA, key: key, sig: sig, msg: mergeConflictMessage(ident, pr.TargetBranch, pr.URL)}
		default:
			item, err := m.followUpItemFor(ctx, pr, key, sig, conflictFollowUpText(pr.TargetBranch), true, time.Time{}, "")
			if err != nil {
				return nil, nil, err
			}
			items = append(items, item)
		}
	}
	if pr.AutoInjectCI && pr.CI == domain.CIFailing && !skipCI {
		key := "ci:" + pr.URL
		sig := m.seenSig(key)
		// The CI signature names the head its checks ran on, when they say.
		raised := sig != "" && (pr.HeadSHA == "" || strings.Contains(sig, pr.HeadSHA)) || pr.HeadSHA != "" && m.sentHead(key) == pr.HeadSHA
		item, err := m.followUpItemFor(ctx, pr, key, sig, "CI is failing.", raised, pr.CIObservedAt, "")
		if err != nil {
			return nil, nil, err
		}
		items = append(items, item)
	}
	comments, err := m.store.ListPRComments(ctx, pr.URL)
	if err != nil {
		return nil, nil, err
	}
	for _, last := range openThreads(comments, pr.Author) {
		observed := prCommentObservations([]domain.PullRequestComment{last})
		key := commentNudgeKey(pr.URL, observed[0])
		open[key] = true
		if rec.AutoInjectReview && last.AutoInjectReview {
			sig := reviewCommentsSignature(observed)
			raised := m.seenSig(key) == sig
			// A thread relayed to a Chat session is settled here first: one the
			// agent has not taken yet, or a person cancelled, is not followed
			// up, and one it took counts as raised even before the observer
			// settles it.
			switch relay, err := m.chatReviewRelay(ctx, rec, pr.URL, key, sig, raised); {
			case err != nil:
				return nil, nil, err
			case relay == chatRelayQueued || relay == chatRelayCancelled:
				continue
			case relay == chatRelayTaken:
				raised = true
			}
			item, err := m.followUpItemFor(ctx, pr, key, sig, threadFollowUpText(last), raised, last.CreatedAt, last.ThreadID)
			if err != nil {
				return nil, nil, err
			}
			items = append(items, item)
		}
	}
	if err := m.forgetFinishedFollowUps(ctx, pr.URL, open); err != nil {
		return nil, nil, err
	}
	return conflict, items, nil
}

// forgetFinishedFollowUps drops the follow-up and resume counts of the PR's
// work that is no longer open (a thread resolved or answered, CI passing, a
// conflict gone), so the board's "AO stopped following this up" reads only
// work still left, and work that comes back gets a fresh budget.
func (m *Manager) forgetFinishedFollowUps(ctx context.Context, prURL string, open map[string]bool) error {
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	dropped := false
	for _, counts := range []map[string]domain.FollowUp{m.react.followUps, m.react.resumes} {
		for key := range counts {
			if !open[key] && reactionKeyTargetsPR(key, prURL) {
				delete(counts, key)
				dropped = true
			}
		}
	}
	for key := range m.react.inherited {
		if !open[key] && reactionKeyTargetsPR(key, prURL) {
			delete(m.react.inherited, key)
			dropped = true
		}
	}
	if !dropped {
		return nil
	}
	return m.persistPRSignaturesLocked(ctx, prURL)
}

// followUpItemFor reads an item's follow-up state. appeared is when a
// never-raised item showed up. A push since AO last raised the item means the
// agent acted: the count starts again on the new head, and the item waits
// followUpAfter from now.
func (m *Manager) followUpItemFor(ctx context.Context, pr domain.PullRequest, key, sig, text string, raised bool, appeared time.Time, threadID string) (followUpItem, error) {
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	item := followUpItem{pr: pr, key: key, sig: sig, text: text, raised: raised, threadID: threadID}
	followUp := m.react.followUps[key]
	if !raised {
		item.since = latest(appeared, m.react.sentAt[key], followUp.At)
		// Work given up on before it was ever raised (its agent would not stay
		// up) stays given up on this head.
		if followUp.Head != "" && followUp.Head == pr.HeadSHA {
			item.count = followUp.Count
		}
		return item, nil
	}
	lastHead := m.react.sentHead[key]
	if followUp.Head != "" {
		lastHead = followUp.Head
	}
	if lastHead != "" && pr.HeadSHA != "" && lastHead != pr.HeadSHA {
		followUp = domain.FollowUp{Head: pr.HeadSHA, At: m.clock().UTC()}
		m.react.followUps[key] = followUp
		if err := m.persistPRSignaturesLocked(ctx, pr.URL); err != nil {
			return item, err
		}
	}
	item.since = latest(m.react.sentAt[key], followUp.At)
	if followUp.Head == pr.HeadSHA {
		item.count = followUp.Count
	}
	return item, nil
}

// conflictFollowUpText names a merge conflict in the reminder, and the branch
// to rebase onto when known.
func conflictFollowUpText(base string) string {
	if base == "" {
		return "Merge conflicts with the base branch: rebase onto it and resolve them."
	}
	return "Merge conflicts with its base branch, " + domain.SanitizeControlChars(base) + ": rebase onto it and resolve them."
}

// openThreads returns the last comment of each unresolved review thread whose
// conversation is waiting on the agent: its last comment is actionable and not
// the agent's own reply. The agent posts with the PR author's account, so a
// thread it answered after AO raised it, including one it declined, is left.
func openThreads(comments []domain.PullRequestComment, prAuthor string) []domain.PullRequestComment {
	author := normalizeCommentAuthor(prAuthor)
	last := map[string]domain.PullRequestComment{}
	var order []string
	for _, comment := range comments {
		thread := strings.TrimSpace(comment.ThreadID)
		if thread == "" || comment.Resolved {
			continue
		}
		current, ok := last[thread]
		if !ok {
			order = append(order, thread)
		}
		if !ok || !comment.CreatedAt.Before(current.CreatedAt) {
			last[thread] = comment
		}
	}
	var open []domain.PullRequestComment
	for _, thread := range order {
		comment := last[thread]
		if author != "" && normalizeCommentAuthor(comment.Author) == author {
			continue
		}
		if !contract.IsActionableReviewComment(comment.Resolved, comment.IsBot, comment.File) {
			continue
		}
		open = append(open, comment)
	}
	return open
}

var htmlComment = regexp.MustCompile(`(?s)<!--.*?-->`)

// threadFollowUpText names a review thread in the reminder: who, where, the
// start of what they asked, and the link.
func threadFollowUpText(c domain.PullRequestComment) string {
	where := domain.SanitizeControlChars(c.File)
	if c.Line > 0 {
		where = fmt.Sprintf("%s:%d", where, c.Line)
	}
	body := strings.Join(strings.Fields(htmlComment.ReplaceAllString(c.Body, " ")), " ")
	if runes := []rune(body); len(runes) > 160 {
		body = string(runes[:160]) + "…"
	}
	text := fmt.Sprintf("Review thread from @%s on %s: %s", domain.SanitizeControlChars(c.Author), where, domain.SanitizeControlChars(body))
	if c.URL != "" {
		text += "\n  " + domain.SanitizeControlChars(c.URL)
	}
	return text
}

// withoutResolvedThreads re-reads the review threads of the PRs it reminds
// about and keeps only threads the provider still reports unresolved: stored
// rows from a partial read can outlive a thread resolved since. A PR whose
// threads cannot be re-read loses its thread items. A dropped thread waits
// followUpAfter before it is looked at again, so a stale row does not cost a
// provider read every pass.
func (m *Manager) withoutResolvedThreads(ctx context.Context, items []followUpItem) []followUpItem {
	m.mu.Lock()
	reader := m.reviewThreads
	m.mu.Unlock()
	if reader == nil {
		return items
	}
	ids := map[string][]string{}
	prs := map[string]domain.PullRequest{}
	for _, item := range items {
		if item.threadID != "" {
			ids[item.pr.URL] = append(ids[item.pr.URL], item.threadID)
			prs[item.pr.URL] = item.pr
		}
	}
	open := map[string]map[string]bool{}
	for prURL, threadIDs := range ids {
		open[prURL] = openReviewThreads(ctx, reader, prs[prURL], threadIDs)
	}
	var kept, dropped []followUpItem
	for _, item := range items {
		if item.threadID == "" || open[item.pr.URL][item.threadID] {
			kept = append(kept, item)
		} else {
			dropped = append(dropped, item)
		}
	}
	if len(dropped) > 0 {
		m.deferFollowUps(ctx, dropped)
	}
	return kept
}

// reviewThreadsByID is the reader's optional by-id re-read.
type reviewThreadsByID interface {
	ReviewThreadsByID(ctx context.Context, o ports.SCMObservation, ids []string) ([]ports.SCMReviewThreadObservation, error)
}

// openReviewThreads reports which of ids pr's provider still has waiting on
// the agent: unresolved, and not answered by it since (see openThreads). A
// thread a partial read did not reach is re-read by id, as the SCM observer
// does. A failed read reports none.
func openReviewThreads(ctx context.Context, reader reviewThreadReader, pr domain.PullRequest, ids []string) map[string]bool {
	obs := ports.SCMObservation{
		Provider: pr.Provider, Host: pr.Host, Repo: pr.Repo,
		PR: ports.SCMPRObservation{URL: pr.URL, Number: pr.Number},
	}
	readCtx, cancel := context.WithTimeout(ctx, reviewThreadRereadTimeout)
	defer cancel()
	review, err := reader.ReviewThreads(readCtx, obs)
	if err != nil {
		slog.Default().Warn("lifecycle: re-read review threads before a follow-up", "pr", pr.URL, "err", err)
		return nil
	}
	open := map[string]bool{}
	read := map[string]bool{}
	for _, th := range review.Threads {
		read[th.ID] = true
		if waitsOnAgent(th, pr.Author) {
			open[th.ID] = true
		}
	}
	byID, ok := reader.(reviewThreadsByID)
	if !review.Partial || !ok {
		return open
	}
	var missing []string
	for _, id := range ids {
		if !read[id] {
			missing = append(missing, id)
		}
	}
	if len(missing) == 0 {
		return open
	}
	threads, err := byID.ReviewThreadsByID(readCtx, obs, missing)
	if err != nil {
		if !errors.Is(err, ports.ErrSCMUnsupported) {
			slog.Default().Warn("lifecycle: re-read review threads by id before a follow-up", "pr", pr.URL, "err", err)
		}
		return open
	}
	for _, th := range threads {
		if waitsOnAgent(th, pr.Author) {
			open[th.ID] = true
		}
	}
	return open
}

// waitsOnAgent reports a thread the provider has unresolved whose newest
// comment is not the agent's: the agent posts with the PR author's account,
// so a reply from it since the stored snapshot answers the thread.
func waitsOnAgent(th ports.SCMReviewThreadObservation, prAuthor string) bool {
	if th.Resolved {
		return false
	}
	author := normalizeCommentAuthor(prAuthor)
	if author == "" || len(th.Comments) == 0 {
		return true
	}
	last := th.Comments[0]
	for _, c := range th.Comments[1:] {
		if !c.CreatedAt.Before(last.CreatedAt) {
			last = c
		}
	}
	return normalizeCommentAuthor(last.Author) != author
}

// deferFollowUps restarts the wait of items AO chose not to raise now.
func (m *Manager) deferFollowUps(ctx context.Context, items []followUpItem) {
	now := m.clock().UTC()
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	prURLs := map[string]bool{}
	for _, item := range items {
		followUp := m.react.followUps[item.key]
		if followUp.Head != item.pr.HeadSHA {
			followUp = domain.FollowUp{Head: item.pr.HeadSHA}
		}
		followUp.At = now
		m.react.followUps[item.key] = followUp
		prURLs[item.pr.URL] = true
	}
	for prURL := range prURLs {
		if err := m.persistPRSignaturesLocked(ctx, prURL); err != nil {
			slog.Default().Warn("lifecycle: record a deferred follow-up", "pr", prURL, "err", err)
		}
	}
}

// sendFollowUps tells the agent about its due items in one message and
// records each: a never-raised item as raised, any other as one more
// follow-up on the PR's head.
func (m *Manager) sendFollowUps(ctx context.Context, id domain.SessionID, items []followUpItem) (bool, error) {
	// Checked again at the write: an agent that started a turn since the
	// sweep looked is not reminded mid-turn.
	outcome, err := m.guard.NudgeCoordination(ctx, id, followUpMessage(items), nil)
	if outcome != sessionguard.Sent || err != nil {
		// Nothing is recorded for a send that failed: the items stay due.
		return false, err
	}
	now := m.clock().UTC()
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	prURLs := map[string]bool{}
	for _, item := range items {
		head := item.pr.HeadSHA
		if item.key == "ci:"+item.pr.URL {
			delete(m.react.ciResend, item.pr.URL)
		}
		if !item.raised {
			if item.sig != "" {
				m.react.seen[item.key] = item.sig
			}
			m.react.attempts[item.key]++
			m.recordSentLocked(item.key, head)
		} else {
			followUp := m.react.followUps[item.key]
			if followUp.Head != head {
				followUp = domain.FollowUp{Head: head}
			}
			followUp.Count++
			followUp.At = now
			m.react.followUps[item.key] = followUp
		}
		m.react.recordToldLocked(item.key, id)
		prURLs[item.pr.URL] = true
	}
	errs := make([]error, 0, len(prURLs))
	for prURL := range prURLs {
		errs = append(errs, m.persistPRSignaturesLocked(ctx, prURL))
	}
	return true, errors.Join(errs...)
}

// followUpMessage lists the outstanding items, PR by PR. An agent busy with
// other work is told plainly that these come first, and how many reminders
// each has had, since after domain.PRFollowUpLimit a person takes over.
func followUpMessage(items []followUpItem) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Still outstanding on your PRs. Deal with these before any other work, or reply on a review thread to say why you are leaving it. After %d reminders on the same commit, a person is asked to take over.\n", domain.PRFollowUpLimit)
	var order []string
	byPR := map[string][]followUpItem{}
	for _, item := range items {
		if _, ok := byPR[item.pr.URL]; !ok {
			order = append(order, item.pr.URL)
		}
		byPR[item.pr.URL] = append(byPR[item.pr.URL], item)
	}
	for _, prURL := range order {
		pr := byPR[prURL][0].pr
		fmt.Fprintf(&b, "\n%s:\n", prIdentity(ports.PRObservation{URL: pr.URL, Number: pr.Number, Title: pr.Title, SourceBranch: pr.SourceBranch, TargetBranch: pr.TargetBranch}))
		for _, item := range byPR[prURL] {
			if item.raised {
				fmt.Fprintf(&b, "- %s (reminder %d of %d)\n", item.text, item.count+1, domain.PRFollowUpLimit)
			} else {
				fmt.Fprintf(&b, "- %s\n", item.text)
			}
		}
		if prURL != "" {
			fmt.Fprintf(&b, "PR: %s\n", domain.SanitizeControlChars(prURL))
		}
	}
	return strings.TrimRight(b.String(), "\n")
}

// loadPRNudges merges the PR's persisted nudge record into memory once.
func (m *Manager) loadPRNudges(ctx context.Context, prURL string) error {
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	if prURL == "" || m.react.loaded[prURL] {
		return nil
	}
	if err := m.loadPRSignaturesLocked(ctx, prURL); err != nil {
		return err
	}
	m.react.loaded[prURL] = true
	return nil
}

// retryUnpersistedNudges writes again a PR's nudge record whose last write
// failed. The nudge itself was sent and is not sent again; without this the
// record (when a conflict was raised, follow-up counts) would stay missing on
// disk until some other nudge on the PR happened to write it.
func (m *Manager) retryUnpersistedNudges(ctx context.Context, prURL string) error {
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	if !m.react.unpersisted[prURL] {
		return nil
	}
	return m.persistPRSignaturesLocked(ctx, prURL)
}

// followUpsRanOut reports an item AO stopped following up on head.
func (m *Manager) followUpsRanOut(key, head string) bool {
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	followUp := m.react.followUps[key]
	return head != "" && followUp.Head == head && followUp.Count >= domain.PRFollowUpLimit
}

// exhaustFollowUps records work an agent does not stay up for as followed up
// as often as AO will on its head, so the board asks a person to look and the
// sweep stops starting the agent for it.
func (m *Manager) exhaustFollowUps(ctx context.Context, work []followUpWork) error {
	now := m.clock().UTC()
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	prURLs := map[string]bool{}
	for _, w := range work {
		if followUp := m.react.followUps[w.key]; followUp.Head == w.head && followUp.Count >= domain.PRFollowUpLimit {
			continue
		}
		m.react.followUps[w.key] = domain.FollowUp{Head: w.head, Count: domain.PRFollowUpLimit, At: now}
		prURLs[w.prURL] = true
	}
	errs := make([]error, 0, len(prURLs))
	for prURL := range prURLs {
		errs = append(errs, m.persistPRSignaturesLocked(ctx, prURL))
	}
	return errors.Join(errs...)
}

func (m *Manager) seenSig(key string) string {
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	return m.react.seen[key]
}

func (m *Manager) sentHead(key string) string {
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	return m.react.sentHead[key]
}

func latest(times ...time.Time) time.Time {
	var out time.Time
	for _, t := range times {
		if t.After(out) {
			out = t
		}
	}
	return out
}

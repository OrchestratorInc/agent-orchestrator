package lifecycle

import (
	"context"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionguard"
)

// PR feedback is sent per session, not per PR or per item: everything due across
// a session's PRs goes to the agent together, at the first moment it can.
//
//   - Terminal: one paste joining every item.
//   - Chat: each item is relayed parked (queued, not started), so the Chat
//     queue carries them as one turn: with the user's next message, or when
//     released here. The Chat queue keeps each item's own delivery tracking.

// draftRetryDelay is how often a terminal batch refused for an unsent draft or
// a starting agent is tried again. The submit hook usually flushes it first.
const draftRetryDelay = 10 * time.Second

// conflictFirst opens a batch that carries a merge conflict with other items.
const conflictFirst = "Resolve the merge conflict first and push the fix, then address the items below."

// chatQueue is the Chat service's queue, late-bound like the other services
// that depend on this reducer.
type chatQueue interface {
	ReleaseQueued(ctx context.Context, id domain.SessionID) error
	HasComposerDraft(id domain.SessionID) bool
}

// batchState is the PR feedback each session still owes its agent.
type batchState struct {
	mu       sync.Mutex
	sessions map[domain.SessionID]*sessionBatch
	// window is how long a session's flush waits after a PR check, so PRs
	// checked in the same pass go together. Zero flushes inline (tests).
	window time.Duration
	chat   chatQueue
}

type sessionBatch struct {
	prs   []prBatch // in the order their PRs first had items
	timer *time.Timer
	// parked is set while Chat items wait in the queue for the user, so a
	// cleared draft or a resumed agent releases them.
	parked bool
}

type prBatch struct {
	url, ident string
	nudges     []pendingNudge
}

// SetChatQueue wires the Chat queue PR feedback parks in.
func (m *Manager) SetChatQueue(q chatQueue) {
	m.batch.mu.Lock()
	defer m.batch.mu.Unlock()
	m.batch.chat = q
}

// SetBatchWindow sets how long a session's PR feedback waits after a PR check
// for its other PRs. Zero (the default) sends at once.
func (m *Manager) SetBatchWindow(d time.Duration) {
	m.batch.mu.Lock()
	defer m.batch.mu.Unlock()
	m.batch.window = d
}

// queueFeedback replaces prURL's items in id's batch with nudges (none removes
// the PR) and schedules the session's flush. Inline, the flush's error is the
// caller's.
func (m *Manager) queueFeedback(ctx context.Context, id domain.SessionID, prURL, ident string, nudges []pendingNudge) error {
	m.batch.mu.Lock()
	if m.batch.sessions == nil {
		m.batch.sessions = map[domain.SessionID]*sessionBatch{}
	}
	sb := m.batch.sessions[id]
	if sb == nil {
		sb = &sessionBatch{}
		m.batch.sessions[id] = sb
	}
	i := slices.IndexFunc(sb.prs, func(p prBatch) bool { return p.url == prURL })
	switch {
	case len(nudges) == 0 && i >= 0:
		sb.prs = slices.Delete(sb.prs, i, i+1)
	case len(nudges) > 0 && i >= 0:
		sb.prs[i].nudges, sb.prs[i].ident = nudges, ident
	case len(nudges) > 0:
		sb.prs = append(sb.prs, prBatch{url: prURL, ident: ident, nudges: nudges})
	}
	window := m.batch.window
	m.batch.mu.Unlock()
	if window <= 0 {
		return m.flushFeedback(ctx, id)
	}
	m.scheduleFlush(id, window)
	return nil
}

// scheduleFlush flushes id after delay, replacing an earlier schedule.
func (m *Manager) scheduleFlush(id domain.SessionID, delay time.Duration) {
	m.batch.mu.Lock()
	defer m.batch.mu.Unlock()
	sb := m.batch.sessions[id]
	if sb == nil {
		return
	}
	if sb.timer != nil {
		sb.timer.Stop()
	}
	sb.timer = time.AfterFunc(delay, func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		if err := m.flushFeedback(ctx, id); err != nil {
			slog.Default().WarnContext(ctx, "lifecycle: PR feedback not delivered", "session", id, "err", err)
		}
	})
}

// KickFeedback flushes id's waiting PR feedback, if any: its agent changed
// state, or its Chat draft was sent or cleared. It waits the batch window
// first, so a draft cleared by Send lets the user's message, which may land a
// moment later, carry the parked feedback instead of a release racing it.
func (m *Manager) KickFeedback(id domain.SessionID) {
	m.batch.mu.Lock()
	sb := m.batch.sessions[id]
	waiting := sb != nil && (len(sb.prs) > 0 || sb.parked)
	window := m.batch.window
	m.batch.mu.Unlock()
	if waiting {
		m.scheduleFlush(id, window)
	}
}

// flushFeedback sends what id's batch still owes. Items that went out leave the
// batch; the rest wait for the next flush.
func (m *Manager) flushFeedback(ctx context.Context, id domain.SessionID) error {
	m.batch.mu.Lock()
	sb := m.batch.sessions[id]
	var prs []prBatch
	parked := false
	if sb != nil {
		prs, parked = slices.Clone(sb.prs), sb.parked
	}
	chat := m.batch.chat
	m.batch.mu.Unlock()

	rec, found, err := m.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	if !found || rec.IsTerminated || rec.Activity.State == domain.ActivityExited {
		m.batch.mu.Lock()
		delete(m.batch.sessions, id)
		m.batch.mu.Unlock()
		return nil
	}
	conflict := slices.ContainsFunc(prs, func(p prBatch) bool { return slices.ContainsFunc(p.nudges, isConflict) })
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat && chat != nil {
		return m.flushChat(ctx, rec, prs, parked || len(prs) > 0, conflict, chat)
	}
	return m.flushTerminal(ctx, rec, prs, conflict)
}

func isConflict(n pendingNudge) bool { return n.urgent }

// conflictsFirst orders a PR's items with its merge conflict first.
func conflictsFirst(nudges []pendingNudge) []pendingNudge {
	ordered := slices.Clone(nudges)
	slices.SortStableFunc(ordered, func(a, b pendingNudge) int {
		switch {
		case a.urgent == b.urgent:
			return 0
		case a.urgent:
			return -1
		}
		return 1
	})
	return ordered
}

// forget drops the items of prs that went out (sent reports them by key) from
// id's batch, unless a newer check already replaced that PR's items.
func (m *Manager) forget(id domain.SessionID, prs []prBatch, sent map[string]bool, parked bool) {
	m.batch.mu.Lock()
	defer m.batch.mu.Unlock()
	sb := m.batch.sessions[id]
	if sb == nil {
		return
	}
	sb.parked = parked
	for _, flushed := range prs {
		i := slices.IndexFunc(sb.prs, func(p prBatch) bool { return p.url == flushed.url })
		if i < 0 {
			continue
		}
		sb.prs[i].nudges = slices.DeleteFunc(sb.prs[i].nudges, func(n pendingNudge) bool { return sent[n.key] })
		if len(sb.prs[i].nudges) == 0 {
			sb.prs = slices.Delete(sb.prs, i, i+1)
		}
	}
	if len(sb.prs) == 0 && !sb.parked {
		if sb.timer != nil {
			sb.timer.Stop()
		}
		delete(m.batch.sessions, id)
	}
}

// flushChat relays every item parked, then starts one turn with them unless
// the user is typing or the agent waits on the user without a conflict to fix.
// "Review done" notices relay parked with them.
func (m *Manager) flushChat(ctx context.Context, rec domain.SessionRecord, prs []prBatch, release, conflict bool, chat chatQueue) error {
	id := rec.ID
	parkedCtx := ports.WithParked(ctx)
	sent := map[string]bool{}
	for _, pr := range prs {
		for _, n := range conflictsFirst(pr.nudges) {
			msg := n.msg
			if n.urgent && len(prs) > 0 && (len(pr.nudges) > 1 || len(prs) > 1) {
				msg = conflictFirst + "\n\n" + msg
			}
			outcome, err := m.sendOnce(parkedCtx, id, pr.url, n.key, n.sig, msg, n.maxAttempts, false, n.fb)
			if err != nil {
				m.forget(id, prs, sent, true)
				return err
			}
			if outcome == sendOnceAccounted {
				sent[n.key] = true
			}
		}
	}
	if err := m.DeliverReviewDoneNotices(parkedCtx, id); err != nil {
		slog.Default().WarnContext(ctx, "lifecycle: deliver review done notices", "session", id, "err", err)
	}
	hold := chat.HasComposerDraft(id) || (rec.Activity.State.NeedsInput() && !conflict)
	m.forget(id, prs, sent, hold)
	if !release || hold {
		return nil
	}
	return chat.ReleaseQueued(ctx, id)
}

// flushTerminal sends everything due as one paste. One item goes exactly as
// before batching; nothing due leaves only the "review done" notices, sent as
// before.
func (m *Manager) flushTerminal(ctx context.Context, rec domain.SessionRecord, prs []prBatch, conflict bool) error {
	id := rec.ID
	type item struct {
		pr prBatch
		n  pendingNudge
	}
	var due []item
	sent := map[string]bool{}
	for _, pr := range prs {
		for _, n := range conflictsFirst(pr.nudges) {
			ok, _, err := m.nudgeDue(ctx, pr.url, n.key, n.sig, n.maxAttempts)
			if err != nil {
				return err
			}
			if ok {
				due = append(due, item{pr, n})
			} else {
				sent[n.key] = true // already delivered or out of attempts
			}
		}
	}
	m.reviewNoticeMu.Lock()
	notices, noticeTexts, err := m.readyReviewNotices(ctx, id)
	m.reviewNoticeMu.Unlock()
	if err != nil {
		return err
	}
	switch {
	case len(due) == 0:
		m.forget(id, prs, sent, false)
		if err := m.DeliverReviewDoneNotices(ctx, id); err != nil {
			slog.Default().WarnContext(ctx, "lifecycle: deliver review done notices", "session", id, "err", err)
		}
		return nil
	case len(due) == 1 && len(notices) == 0:
		d := due[0]
		outcome, err := m.sendOnce(ctx, id, d.pr.url, d.n.key, d.n.sig, d.n.msg, d.n.maxAttempts, d.n.urgent, d.n.fb)
		if err == nil && outcome == sendOnceAccounted {
			sent[d.n.key] = true
		}
		m.forget(id, prs, sent, false)
		// The guard refuses a waiting-on-the-user session for good until it
		// changes state; anything else refused (a starting agent) is passing.
		m.retryRefused(id, outcome == sendOnceSuppressed && !rec.Activity.State.NeedsInput(), err)
		return err
	}

	// Lock every key in one order, so a concurrent flush of the same items
	// waits instead of interleaving or deadlocking.
	keys := make([]string, 0, len(due))
	for _, d := range due {
		keys = append(keys, d.n.key)
	}
	slices.Sort(keys)
	var unlocks []func()
	for _, key := range slices.Compact(keys) {
		unlocks = append(unlocks, m.react.lockKey(key))
	}
	defer func() {
		for _, unlock := range slices.Backward(unlocks) {
			unlock()
		}
	}()
	for _, d := range due {
		if ok, _, err := m.nudgeDue(ctx, d.pr.url, d.n.key, d.n.sig, d.n.maxAttempts); err != nil || !ok {
			return err // a concurrent flush delivered it; the next flush sees the rest
		}
	}

	groups := 0
	var texts []string
	var body strings.Builder
	lastPR := ""
	for _, d := range due {
		if d.pr.url != lastPR {
			groups++
			lastPR = d.pr.url
		}
		texts = append(texts, d.n.msg)
	}
	texts = append(texts, noticeTexts...)
	lastPR = ""
	for i, d := range due {
		if groups > 1 && d.pr.url != lastPR {
			body.WriteString("\n## " + d.pr.ident + "\n\n")
			lastPR = d.pr.url
		} else if i > 0 {
			body.WriteString("\n\n---\n\n")
		}
		body.WriteString(d.n.msg)
	}
	for _, text := range noticeTexts {
		body.WriteString("\n\n---\n\n" + text)
	}
	header := strconv.Itoa(len(texts)) + " updates"
	if groups > 1 {
		header += " on " + strconv.Itoa(groups) + " PRs:"
	} else {
		header += " on " + due[0].pr.ident + ":"
	}
	text := header + "\n\n" + strings.TrimLeft(body.String(), "\n")
	if m.dataDir != "" && rec.Metadata.WorkspacePath != "" {
		fitted, err := attachmentstore.New(m.dataDir).FitAgentText(ctx, id, rec.Metadata.WorkspacePath,
			attachmentstore.OverflowName(strconv.FormatInt(m.clock().UnixNano(), 10)), text, texts)
		if err != nil {
			slog.Default().WarnContext(ctx, "lifecycle: PR feedback stays inline; overflow file write failed", "session", id, "err", err)
		} else {
			text = fitted
		}
	}
	if conflict {
		text = conflictFirst + "\n\n" + text
	}

	nudge := m.guard.Nudge
	if conflict {
		nudge = func(ctx context.Context, id domain.SessionID, msg string) (sessionguard.Outcome, error) {
			return m.guard.NudgeUrgent(ctx, id, msg, m.urgentNudgeWaitingInputSafe)
		}
	}
	outcome, err := nudge(ctx, id, text)
	if err != nil || outcome != sessionguard.Sent {
		for _, d := range due {
			m.feedbackNotSent(d.n.key, d.n.sig, "", outcome, d.n.fb)
		}
		m.forget(id, prs, sent, false)
		m.retryRefused(id, outcome == sessionguard.SuppressedStartupPending, err)
		return err
	}
	m.react.mu.Lock()
	persisted := map[string]bool{}
	var persistErr error
	for _, d := range due {
		m.react.seen[d.n.key] = d.n.sig
		m.react.attempts[d.n.key]++
		sent[d.n.key] = true
		if d.pr.url != "" && !persisted[d.pr.url] {
			persisted[d.pr.url] = true
			persistErr = errors.Join(persistErr, m.persistPRSignaturesLocked(ctx, d.pr.url))
		}
	}
	m.react.mu.Unlock()
	for _, d := range due {
		m.feedbackDelivered(ctx, rec, d.n.key, d.n.sig, d.n.fb)
	}
	if store, ok := m.store.(reviewNoticeStore); ok {
		for _, run := range notices {
			if _, err := store.MarkReviewRunNoticeSent(ctx, run.ID); err != nil {
				persistErr = errors.Join(persistErr, err)
			}
		}
	}
	m.forget(id, prs, sent, false)
	return persistErr
}

// retryRefused schedules another try of a terminal batch held back by an
// unsent draft in the composer or an agent still starting. An agent state
// change (the submit hook) usually flushes it sooner.
func (m *Manager) retryRefused(id domain.SessionID, starting bool, err error) {
	if starting || errors.Is(err, ports.ErrComposerBusy) {
		m.batch.mu.Lock()
		window := m.batch.window
		m.batch.mu.Unlock()
		if window > 0 {
			m.scheduleFlush(id, draftRetryDelay)
		}
	}
}

// readyReviewNotices returns id's "review done" notices that can go now, in
// request order, stopping at the first that must still wait (as
// DeliverReviewDoneNotices does). Caller holds reviewNoticeMu.
func (m *Manager) readyReviewNotices(ctx context.Context, id domain.SessionID) ([]domain.ReviewRun, []string, error) {
	store, ok := m.store.(reviewNoticeStore)
	if !ok {
		return nil, nil, nil
	}
	runs, err := store.ListPendingReviewRunNotices(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	var ready []domain.ReviewRun
	var texts []string
	for _, run := range runs {
		if !m.reviewNoticeRetryDue(run) {
			break
		}
		msg, ok, err := m.reviewDoneMessage(ctx, run)
		if err != nil || !ok {
			return ready, texts, err
		}
		ready, texts = append(ready, run), append(texts, msg)
	}
	return ready, texts, nil
}

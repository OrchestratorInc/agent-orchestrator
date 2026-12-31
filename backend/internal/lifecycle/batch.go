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

type chatCISteerer interface {
	CanSteerCI(ctx context.Context, id domain.SessionID) bool
	SteerQueuedCI(ctx context.Context, id domain.SessionID, before func([]string) bool) (bool, error)
}

// batchState is the PR feedback each session still owes its agent.
type batchState struct {
	mu       sync.Mutex
	sessions map[domain.SessionID]*sessionBatch
	// window is how long a session's flush waits after a PR check, so PRs
	// checked in the same pass go together. Zero flushes inline (tests).
	window        time.Duration
	ciSteerWindow time.Duration
	chat          chatQueue
	backgroundCI  func(context.Context) bool
	refreshPR     func(prURL string)
}

type sessionBatch struct {
	prs   []prBatch // in the order their PRs first had items
	timer *time.Timer
	due   time.Time // when timer fires; zero once it has
	// parked is set while Chat items wait in the queue for a release: the
	// user's draft or a question held it, or the release failed. conflict
	// keeps a parked merge conflict's right to go to a waiting agent.
	parked, conflict, ciCoalesce bool
	ciCandidates                 []steeredCICandidate
}

type prBatch struct {
	url, ident string
	nudges     []pendingNudge
	ciOnly     bool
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

// SetBackgroundCIEnabled wires the Background CI setting read before steering.
func (m *Manager) SetBackgroundCIEnabled(enabled func(context.Context) bool) {
	m.batch.mu.Lock()
	defer m.batch.mu.Unlock()
	m.batch.backgroundCI = enabled
}

func (m *Manager) backgroundCIEnabled(ctx context.Context) bool {
	m.batch.mu.Lock()
	enabled := m.batch.backgroundCI
	m.batch.mu.Unlock()
	return enabled != nil && enabled(ctx)
}

// usesBackgroundCI reports whether a message carries a PR watch or Background CI is on; other messages keep the plain
// delivery rules.
func (m *Manager) usesBackgroundCI(ctx context.Context, clientMessageID string) bool {
	return strings.HasSuffix(clientMessageID, ".watch") || m.backgroundCIEnabled(ctx)
}

func (m *Manager) dueCIOnly(ctx context.Context, url string, nudges []pendingNudge) bool {
	hasCI := false
	for _, n := range nudges {
		if failureWatch(n) {
			continue
		}
		due, _, err := m.nudgeDue(ctx, url, n.key, n.sig, n.maxAttempts)
		if err != nil {
			return false
		}
		if due {
			if !strings.HasPrefix(n.key, "ci:") || len(n.ciChecks) == 0 {
				return false
			}
			hasCI = true
		}
	}
	return hasCI
}

// SetCISteerWindow sets how long busy Chat sessions coalesce CI failures before steering.
func (m *Manager) SetCISteerWindow(d time.Duration) {
	m.batch.mu.Lock()
	defer m.batch.mu.Unlock()
	m.batch.ciSteerWindow = d
}

func (m *Manager) batchChat() chatQueue {
	m.batch.mu.Lock()
	defer m.batch.mu.Unlock()
	return m.batch.chat
}

// queueFeedback replaces prURL's items in id's batch with nudges (none removes
// the PR) and schedules the session's flush. Inline, the flush's error is the
// caller's.
func (m *Manager) queueFeedback(ctx context.Context, id domain.SessionID, prURL, ident string, nudges []pendingNudge) error {
	m.batch.mu.Lock()
	window := m.batch.window
	ciWindow := m.batch.ciSteerWindow
	m.batch.mu.Unlock()

	activeChat := false
	steerer, supportsSteer := m.batchChat().(chatCISteerer)
	if window > 0 && ciWindow > window && supportsSteer && m.dueCIOnly(ctx, prURL, nudges) && m.backgroundCIEnabled(ctx) {
		if rec, ok, err := m.store.GetSession(ctx, id); err == nil && ok &&
			rec.Activity.State == domain.ActivityActive &&
			domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat && steerer.CanSteerCI(ctx, id) {
			activeChat = true
		}
	}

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
		sb.prs[i].nudges, sb.prs[i].ident, sb.prs[i].ciOnly = nudges, ident, activeChat
	case len(nudges) > 0:
		sb.prs = append(sb.prs, prBatch{url: prURL, ident: ident, nudges: nudges, ciOnly: activeChat})
	}
	window = m.batch.window
	ciWindow = m.batch.ciSteerWindow
	if window <= 0 {
		sb.ciCoalesce = false
		m.batch.mu.Unlock()
		return m.flushFeedback(ctx, id)
	}
	delay := window
	coalesce := ciWindow > window && activeChat && !sb.parked && !slices.ContainsFunc(sb.prs, func(p prBatch) bool { return !p.ciOnly })
	if coalesce {
		delay = ciWindow
	}
	sb.ciCoalesce = coalesce
	m.scheduleFlushLocked(id, sb, delay)
	m.batch.mu.Unlock()
	return nil
}

// scheduleFlush flushes id after delay, unless a flush is already due sooner:
// a stream of PR checks or activity signals cannot keep postponing it.
func (m *Manager) scheduleFlush(id domain.SessionID, delay time.Duration) {
	m.batch.mu.Lock()
	defer m.batch.mu.Unlock()
	sb := m.batch.sessions[id]
	if sb == nil {
		return
	}
	m.scheduleFlushLocked(id, sb, delay)
}

func (m *Manager) scheduleFlushLocked(id domain.SessionID, sb *sessionBatch, delay time.Duration) {
	at := time.Now().Add(delay)
	if !sb.due.IsZero() && !at.Before(sb.due) {
		return
	}
	if sb.timer != nil {
		sb.timer.Stop()
	}
	sb.due = at
	sb.timer = time.AfterFunc(delay, func() {
		m.batch.mu.Lock()
		if current := m.batch.sessions[id]; current != nil && current.due.Equal(at) {
			current.due = time.Time{}
		}
		m.batch.mu.Unlock()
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
	coalescing := sb != nil && sb.ciCoalesce && !sb.parked
	window := m.batch.window
	m.batch.mu.Unlock()
	if !waiting {
		return
	}
	if coalescing {
		if rec, ok, err := m.store.GetSession(context.Background(), id); err == nil && ok &&
			rec.Activity.State == domain.ActivityActive {
			return
		}
		m.batch.mu.Lock()
		if cur := m.batch.sessions[id]; cur != nil {
			cur.ciCoalesce = false
		}
		m.batch.mu.Unlock()
	}
	m.scheduleFlush(id, window)
}

// flushFeedback sends what id's batch still owes. Items that went out leave the
// batch; the rest wait for the next flush.
func (m *Manager) flushFeedback(ctx context.Context, id domain.SessionID) error {
	// One flush per session at a time, from snapshot to release, so an older
	// flush cannot overwrite what a newer one parked.
	defer m.react.lockKey("flush:" + string(id))()
	m.batch.mu.Lock()
	sb := m.batch.sessions[id]
	var prs []prBatch
	parked, parkedConflict := false, false
	if sb != nil {
		for _, pr := range sb.prs {
			pr.nudges = slices.Clone(pr.nudges)
			prs = append(prs, pr)
		}
		parked, parkedConflict = sb.parked, sb.conflict
	}
	chat := m.batch.chat
	if m.guard == nil {
		// No messenger is wired: there is no agent to tell, as sendOnce has it.
		delete(m.batch.sessions, id)
		m.batch.mu.Unlock()
		return nil
	}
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
	toChat := domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat && chat != nil
	if !toChat {
		if err := m.dropClosedPRFeedback(ctx, id, prs); err != nil {
			return err
		}
	}
	m.prepareSubscriptions(ctx, rec, prs, parked, parkedConflict)
	if toChat {
		return m.flushChat(ctx, rec, prs, parked || len(prs) > 0, parkedConflict, chat)
	}
	return m.flushTerminal(ctx, rec, prs)
}

// dropClosedPRFeedback removes merged and closed PRs' items, except PR watches, from prs and id's batch.
func (m *Manager) dropClosedPRFeedback(ctx context.Context, id domain.SessionID, prs []prBatch) error {
	dropped := map[string]string{}
	for i, pr := range prs {
		stored, found, err := m.store.GetPR(ctx, pr.url)
		if err != nil {
			return errors.Errorf("load %s before sending its feedback: %w", pr.url, err)
		}
		if !found || (!stored.Merged && !stored.Closed) {
			continue
		}
		prs[i].nudges = slices.DeleteFunc(pr.nudges, func(n pendingNudge) bool {
			if strings.HasPrefix(n.key, "sub:") {
				return false
			}
			dropped[n.key] = n.sig
			return true
		})
	}
	if len(dropped) > 0 {
		m.forget(id, prs, dropped, false, false)
	}
	return nil
}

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

// forget drops the items that went out (sent maps each key to the signature
// sent) from id's batch: a newer signature a later check queued stays. parked
// and conflict record a Chat batch still waiting for its release.
func (m *Manager) forget(id domain.SessionID, prs []prBatch, sent map[string]string, parked, conflict bool) {
	m.batch.mu.Lock()
	defer m.batch.mu.Unlock()
	sb := m.batch.sessions[id]
	if sb == nil {
		if !parked {
			return
		}
		sb = &sessionBatch{}
		m.batch.sessions[id] = sb
	}
	sb.parked, sb.conflict, sb.ciCoalesce = parked, parked && conflict, false
	for _, flushed := range prs {
		i := slices.IndexFunc(sb.prs, func(p prBatch) bool { return p.url == flushed.url })
		if i < 0 {
			continue
		}
		sb.prs[i].nudges = slices.DeleteFunc(sb.prs[i].nudges, func(n pendingNudge) bool {
			sig, ok := sent[n.key]
			return ok && sig == n.sig
		})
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
	sent := map[string]string{}
	defer m.releaseUnsentSubscriptions(ctx, id, prs, sent)
	due := map[string]bool{}
	for _, pr := range prs {
		for _, n := range pr.nudges {
			ok, _, err := m.nudgeDue(ctx, pr.url, n.key, n.sig, n.maxAttempts)
			if err != nil {
				return err
			}
			due[n.key] = ok
		}
	}
	others := func(key string) bool {
		for k, ok := range due {
			if ok && k != key {
				return true
			}
		}
		return false
	}
	refused := false
	var ciTracked []steeredCICandidate
	m.batch.mu.Lock()
	if sb := m.batch.sessions[id]; sb != nil {
		ciTracked = sb.ciCandidates
		sb.ciCandidates = nil
	}
	m.batch.mu.Unlock()
	for _, pr := range conflictPRsFirst(prs, due) {
		for _, n := range conflictsFirst(pr.nudges) {
			msg := n.msg
			if n.urgent && due[n.key] && others(n.key) {
				msg = conflictFirst + "\n\n" + n.msg
			}
			sendCtx := parkedCtx
			if n.clientID != "" {
				sendCtx = ports.WithClientMessageID(parkedCtx, n.clientID)
			}
			var ciClientID string
			if due[n.key] && strings.HasPrefix(n.key, "ci:") {
				ciClientID = n.clientID
				if ciClientID == "" {
					ciClientID = sendOnceNudgeClientID(n.key, n.sig)
				}
				sendCtx = ports.WithClientMessageID(parkedCtx, ciClientID)
			}
			outcome, err := m.sendOnce(sendCtx, id, pr.url, n.key, n.sig, msg, n.maxAttempts, false, n.fb)
			if err != nil {
				m.forget(id, prs, sent, true, conflict)
				m.retryLater(id)
				return err
			}
			if outcome == sendOnceAccounted {
				sent[n.key] = n.sig
				recordCombinedWatches(n, sent)
				// Only a conflict that went out now may reach a waiting agent.
				conflict = conflict || (n.urgent && due[n.key])
				if ciClientID != "" {
					ciTracked = append(ciTracked, steeredCICandidate{
						clientID: ciClientID,
						prURL:    pr.url,
						key:      n.key,
						sig:      n.sig,
						msg:      msg,
						checks:   n.ciChecks,
					})
				}
			} else {
				refused = true
			}
		}
	}
	if err := m.DeliverReviewDoneNotices(parkedCtx, id); err != nil {
		slog.Default().WarnContext(ctx, "lifecycle: deliver review done notices", "session", id, "err", err)
	}
	// A conflict goes even while the user types or the agent waits on them.
	hold := !conflict && (chat.HasComposerDraft(id) || rec.Activity.State.NeedsInput())
	if hold && len(ciTracked) > 0 {
		m.batch.mu.Lock()
		if sb := m.batch.sessions[id]; sb != nil {
			sb.ciCandidates = ciTracked
		}
		m.batch.mu.Unlock()
	}
	m.forget(id, prs, sent, hold, conflict)
	if refused && !rec.Activity.State.NeedsInput() {
		m.retryLater(id)
	}
	if !release || hold {
		return nil
	}
	if !conflict && rec.Activity.State == domain.ActivityActive && len(ciTracked) > 0 && m.backgroundCIEnabled(ctx) {
		if steerer, ok := chat.(chatCISteerer); ok {
			steered, steerErr := steerer.SteerQueuedCI(ctx, id, func(claimed []string) bool {
				if !m.backgroundCIEnabled(ctx) {
					return false
				}
				ciTracked = slices.DeleteFunc(ciTracked, func(c steeredCICandidate) bool {
					return !slices.Contains(claimed, c.clientID)
				})
				if len(ciTracked) != len(claimed) || len(claimed) == 0 {
					return false
				}
				if slices.ContainsFunc(ciTracked, func(c steeredCICandidate) bool { return !m.ciStillSteerable(ctx, id, c) }) {
					return false
				}
				m.recordPreSteerCISnapshots(ctx, rec, ciTracked)
				m.setCoveredSteersUnverified(ctx, ciTracked, true)
				return m.backgroundCIEnabled(ctx)
			})
			if steered {
				if steerErr != nil {
					slog.Default().WarnContext(ctx, "lifecycle: steered CI feedback outcome uncertain; relying on post-turn verification", "session", id, "err", steerErr)
					m.rearmUncoveredCISteers(ctx, id, ciTracked)
				} else {
					m.setCoveredSteersUnverified(ctx, ciTracked, false)
				}
				return nil
			}
			if steerErr != nil {
				slog.Default().WarnContext(ctx, "lifecycle: steer queued CI feedback failed; falling back to queue", "session", id, "err", steerErr)
			}
		}
	}
	m.dropPreSteerCISnapshots(ciTracked)
	m.setCoveredSteersUnverified(ctx, ciTracked, false)
	if err := chat.ReleaseQueued(ctx, id); err != nil {
		m.forget(id, nil, nil, true, conflict) // keep the release owed for the next flush
		m.retryLater(id)
		return err
	}
	return nil
}

// conflictPRsFirst orders prs so a PR with a merge conflict due goes first.
func conflictPRsFirst(prs []prBatch, due map[string]bool) []prBatch {
	ordered := slices.Clone(prs)
	slices.SortStableFunc(ordered, func(a, b prBatch) int {
		has := func(p prBatch) bool {
			return slices.ContainsFunc(p.nudges, func(n pendingNudge) bool { return n.urgent && due[n.key] })
		}
		switch {
		case has(a) == has(b):
			return 0
		case has(a):
			return -1
		}
		return 1
	})
	return ordered
}

// fitText moves text over attachmentstore.AgentTextLimit to a file in rec's
// worktree and returns the pointer the agent reads instead; without a worktree,
// or when the write fails, text stays inline.
//
// A non-empty prefix (the conflict instruction) opens the result and counts
// against the limit.
func (m *Manager) fitText(ctx context.Context, rec domain.SessionRecord, prefix, text string, items []string) string {
	if prefix != "" {
		prefix += "\n\n"
	}
	limit := attachmentstore.AgentTextLimit - len(prefix)
	if len(text) <= limit || m.dataDir == "" || rec.Metadata.WorkspacePath == "" {
		return prefix + text
	}
	fitted, err := attachmentstore.New(m.dataDir).FitAgentText(ctx, rec.ID, rec.Metadata.WorkspacePath, text, items, limit)
	if err != nil {
		slog.Default().WarnContext(ctx, "lifecycle: PR feedback stays inline; overflow file write failed", "session", rec.ID, "err", err)
		return prefix + text
	}
	return prefix + fitted
}

// flushTerminal sends everything due as one paste. One item goes exactly as
// before batching; nothing due leaves only the "review done" notices, sent as
// before.
func (m *Manager) flushTerminal(ctx context.Context, rec domain.SessionRecord, prs []prBatch) error {
	id := rec.ID
	type item struct {
		pr prBatch
		n  pendingNudge
	}
	var due []item
	sent := map[string]string{}
	defer m.releaseUnsentSubscriptions(ctx, id, prs, sent)
	dueKeys := map[string]bool{}
	for _, pr := range prs {
		for _, n := range pr.nudges {
			if isReviewFeedback(n.key) && !rec.AutoInjectReview {
				// sendOnce marks it seen without sending, as review feedback
				// is not relayed while the session's auto-inject is off.
				if _, err := m.sendOnce(ctx, id, pr.url, n.key, n.sig, n.msg, n.maxAttempts, false, n.fb); err != nil {
					return err
				}
				sent[n.key] = n.sig
				continue
			}
			ok, _, err := m.nudgeDue(ctx, pr.url, n.key, n.sig, n.maxAttempts)
			if err != nil {
				return err
			}
			dueKeys[n.key] = ok
		}
	}
	for _, pr := range conflictPRsFirst(prs, dueKeys) {
		for _, n := range conflictsFirst(pr.nudges) {
			if _, skipped := sent[n.key]; skipped {
				continue
			}
			if dueKeys[n.key] {
				due = append(due, item{pr, n})
			} else {
				sent[n.key] = n.sig // already delivered or out of attempts
			}
		}
	}
	// A notice chosen for the paste stays this flush's until it is marked, so
	// the notice sweep cannot paste it too.
	m.reviewNoticeMu.Lock()
	noticesLocked := true
	unlockNotices := func() {
		if noticesLocked {
			noticesLocked = false
			m.reviewNoticeMu.Unlock()
		}
	}
	defer unlockNotices()
	notices, noticeTexts, err := m.readyReviewNotices(ctx, id)
	if err != nil {
		return err
	}
	switch {
	case len(due) == 0:
		unlockNotices()
		m.forget(id, prs, sent, false, false)
		if err := m.DeliverReviewDoneNotices(ctx, id); err != nil {
			slog.Default().WarnContext(ctx, "lifecycle: deliver review done notices", "session", id, "err", err)
		}
		return nil
	case len(due) == 1 && len(notices) == 0:
		unlockNotices()
		d := due[0]
		msg := m.fitText(ctx, rec, "", d.n.msg, []string{d.n.msg})
		outcome, err := m.sendOnce(ctx, id, d.pr.url, d.n.key, d.n.sig, msg, d.n.maxAttempts, d.n.urgent, d.n.fb)
		if err == nil && outcome == sendOnceAccounted {
			sent[d.n.key] = d.n.sig
			recordCombinedWatches(d.n, sent)
			m.ackSubscription(ctx, id, d.n.clientID)
		}
		m.forget(id, prs, sent, false, false)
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
	// Only a conflict in this paste makes it urgent: one delivered earlier and
	// still showing on the PR is not news to the agent.
	conflict := slices.ContainsFunc(due, func(d item) bool { return d.n.urgent })
	prefix := ""
	if conflict {
		prefix = conflictFirst
	}
	text := m.fitText(ctx, rec, prefix, header+"\n\n"+strings.TrimLeft(body.String(), "\n"), texts)

	nudge := m.guard.Nudge
	if conflict {
		nudge = func(ctx context.Context, id domain.SessionID, msg string) (sessionguard.Outcome, error) {
			return m.guard.NudgeUrgent(ctx, id, msg, m.urgentNudgeWaitingInputSafe)
		}
	}
	outcome, err := nudge(ctx, id, text)
	if errors.Is(err, ports.ErrDeliveryUnconfirmed) {
		// The paste reached the pane; only its acceptance went unconfirmed, as
		// DeliverReviewDoneNotices treats it. Pasting again would repeat it.
		slog.Default().WarnContext(ctx, "lifecycle: PR feedback delivery unconfirmed", "session", id, "err", err)
		err = nil
	}
	if err != nil || outcome != sessionguard.Sent {
		for _, d := range due {
			m.feedbackNotSent(d.n.key, d.n.sig, "", outcome, d.n.fb)
		}
		if store, ok := m.store.(reviewNoticeStore); ok && err != nil {
			for _, run := range notices {
				if _, recErr := store.RecordReviewRunNoticeFailure(ctx, run.ID, err.Error(), m.clock()); recErr != nil {
					err = errors.Join(err, recErr)
				}
			}
		}
		m.forget(id, prs, sent, false, false)
		m.retryRefused(id, outcome == sessionguard.SuppressedStartupPending, err)
		return err
	}
	heads := map[string]string{}
	for _, d := range due {
		if _, read := heads[d.pr.url]; !read {
			heads[d.pr.url] = m.prHead(ctx, d.pr.url)
		}
	}
	m.react.mu.Lock()
	var persistErr error
	var prURLs []string
	for _, d := range due {
		m.react.seen[d.n.key] = d.n.sig
		m.react.attempts[d.n.key]++
		m.recordSentLocked(d.n.key, heads[d.pr.url])
		m.react.recordToldLocked(d.n.key, id)
		sent[d.n.key] = d.n.sig
		if d.pr.url != "" && !slices.Contains(prURLs, d.pr.url) {
			prURLs = append(prURLs, d.pr.url)
		}
	}
	// After every item is marked, so each PR's record holds all of them.
	for _, url := range prURLs {
		persistErr = errors.Join(persistErr, m.persistPRSignaturesLocked(ctx, url))
	}
	m.react.mu.Unlock()
	for _, d := range due {
		recordCombinedWatches(d.n, sent)
		m.ackSubscription(ctx, id, d.n.clientID)
		m.feedbackDelivered(ctx, rec, d.n.key, d.n.sig, d.n.fb)
	}
	if store, ok := m.store.(reviewNoticeStore); ok {
		for _, run := range notices {
			if _, err := store.MarkReviewRunNoticeSent(ctx, run.ID); err != nil {
				persistErr = errors.Join(persistErr, err)
			}
		}
	}
	m.forget(id, prs, sent, false, false)
	return persistErr
}

// retryLater flushes id again after draftRetryDelay: a Chat item was refused
// or its release failed, and no signal may come to retry it.
func (m *Manager) retryLater(id domain.SessionID) {
	m.batch.mu.Lock()
	window := m.batch.window
	m.batch.mu.Unlock()
	if window > 0 {
		m.scheduleFlush(id, draftRetryDelay)
	}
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
		if cleared, err := m.clearDisabledReviewNotice(ctx, store, run); err != nil {
			return ready, texts, err
		} else if cleared {
			continue
		}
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

// isReviewFeedback reports whether a nudge key is review feedback, which goes
// to the agent only while its session auto-injects review feedback.
func isReviewFeedback(key string) bool {
	return strings.HasPrefix(key, "comment:") || strings.HasPrefix(key, "review:")
}

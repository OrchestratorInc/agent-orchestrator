// Package subagent reports each subagent's result to the session that started it.
package subagent

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/pkg/secretrequest"
)

const (
	settleDelay = 2 * time.Second
	recheck     = 5 * time.Second
	// backgroundWait bounds how long background work such as a dev server holds a result back.
	backgroundWait = 10 * time.Minute
)

// Store is what the watcher reads.
type Store interface {
	GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	ListAllSessions(context.Context) ([]domain.SessionRecord, error)
	SubagentOutcomes(context.Context, domain.SessionID) ([]domain.SubagentOutcome, error)
	PendingInteractions(context.Context, domain.SessionID) ([]domain.PendingInteraction, error)
	AwaitsSubagents(context.Context, domain.SessionID) (bool, error)
	AbandonSubagentReports(context.Context, domain.SessionID) error
	AbandonReportsFrom(context.Context, domain.SessionID, domain.ReportState) error
	GetReport(context.Context, string) (domain.ReportRecord, bool, error)
}

// Chat reads and stops a subagent's turn.
type Chat interface {
	ChatSettled(context.Context, domain.SessionID) (bool, error)
	Interrupt(context.Context, domain.SessionID) error
}

// Sessions ends subagents.
type Sessions interface {
	EndSubagents(context.Context, domain.SessionID) error
	EndSubagent(context.Context, domain.SessionID) error
}

// Reports files a subagent's report.
type Reports interface {
	FileForSubagent(context.Context, domain.SessionRecord, report.SubagentReport) error
}

// Watcher follows subagents and files a report when one settles, asks or fails.
type Watcher struct {
	store    Store
	chat     Chat
	sessions Sessions
	reports  Reports
	hidden   func(context.Context, domain.SessionRecord) (bool, error)
	log      *slog.Logger
	now      func() time.Time

	mu sync.Mutex
	// due holds when to look at a session next.
	due map[domain.SessionID]time.Time
	// other holds sessions known not to be subagents, or to be tab chats, which report to nobody.
	other map[domain.SessionID]bool
	// stopped holds subagents stopped along with their parent, which want no report of it.
	stopped map[domain.SessionID]bool
	wake    chan struct{}
}

// Deps configures a Watcher.
type Deps struct {
	Store    Store
	Chat     Chat
	Sessions Sessions
	Reports  Reports
	// Hidden reports a subagent the user does not see, such as one working for an
	// Orchestrator V2 orchestrator. Its approvals go to its parent. Nil hides none.
	Hidden func(context.Context, domain.SessionRecord) (bool, error)
	Logger *slog.Logger
	Now    func() time.Time
}

// New builds an idle Watcher.
func New(d Deps) *Watcher {
	if d.Logger == nil {
		d.Logger = slog.Default()
	}
	if d.Now == nil {
		d.Now = time.Now
	}
	return &Watcher{
		store: d.Store, chat: d.Chat, sessions: d.Sessions, reports: d.Reports, hidden: d.Hidden, log: d.Logger, now: d.Now,
		due: map[domain.SessionID]time.Time{}, other: map[domain.SessionID]bool{},
		stopped: map[domain.SessionID]bool{}, wake: make(chan struct{}, 1),
	}
}

// Observe takes one change event. It does not block.
func (w *Watcher) Observe(e cdc.Event) {
	if e.Type != cdc.EventSessionUpdated && e.Type != cdc.EventSessionCreated {
		return
	}
	var payload struct {
		IsTerminated bool `json:"isTerminated"`
	}
	if err := json.Unmarshal(e.Payload, &payload); err != nil {
		return
	}
	id := domain.SessionID(e.SessionID)
	w.mu.Lock()
	skip := id == "" || (w.other[id] && !payload.IsTerminated)
	w.mu.Unlock()
	if !skip {
		w.look(id, 0)
	}
}

func (w *Watcher) look(id domain.SessionID, after time.Duration) {
	at := w.now().Add(after)
	w.mu.Lock()
	if due, ok := w.due[id]; !ok || at.Before(due) {
		w.due[id] = at
	}
	w.mu.Unlock()
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

// Start follows subagents until ctx ends.
func (w *Watcher) Start(ctx context.Context) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		w.resume(ctx)
		for {
			timer := time.NewTimer(w.RunDue(ctx))
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-w.wake:
				timer.Stop()
			case <-timer.C:
			}
		}
	}()
	return done
}

func (w *Watcher) resume(ctx context.Context) {
	sessions, err := w.store.ListAllSessions(ctx)
	if err != nil {
		w.log.Warn("subagents: list sessions", "error", err)
		return
	}
	for _, session := range sessions {
		if session.Kind == domain.KindSubagent && !session.IsTerminated {
			w.look(session.ID, recheck)
		}
	}
}

// RunDue looks at every session that is due and returns the wait until the next one.
func (w *Watcher) RunDue(ctx context.Context) time.Duration {
	for {
		w.mu.Lock()
		now, next := w.now(), time.Hour
		var id domain.SessionID
		for candidate, at := range w.due {
			if wait := at.Sub(now); wait <= 0 {
				id = candidate
				break
			} else if wait < next {
				next = wait
			}
		}
		delete(w.due, id)
		w.mu.Unlock()
		if id == "" || ctx.Err() != nil {
			return next
		}
		again, err := w.check(ctx, id)
		if err != nil && ctx.Err() == nil {
			w.log.Warn("subagents: check session", "session", id, "error", err)
			again = recheck
		}
		if again > 0 {
			w.look(id, again)
		}
	}
}

func (w *Watcher) check(ctx context.Context, id domain.SessionID) (time.Duration, error) {
	rec, found, err := w.store.GetSession(ctx, id)
	if err != nil || !found {
		return 0, err
	}
	if rec.IsTerminated {
		w.lookAtParent(rec)
		return 0, errors.Join(w.store.AbandonSubagentReports(ctx, id), w.sessions.EndSubagents(ctx, id))
	}
	if rec.Kind != domain.KindSubagent || rec.IsTabChat() {
		w.mu.Lock()
		w.other[id] = true
		w.mu.Unlock()
		return 0, nil
	}
	w.lookAtParent(rec)
	return w.checkSubagent(ctx, rec)
}

// lookAtParent has a parent that is a subagent itself checked again: it may have waited for this one.
func (w *Watcher) lookAtParent(rec domain.SessionRecord) {
	w.mu.Lock()
	skip := rec.Kind != domain.KindSubagent || w.other[rec.ParentSessionID]
	w.mu.Unlock()
	if !skip {
		w.look(rec.ParentSessionID, time.Second)
	}
}

func (w *Watcher) checkSubagent(ctx context.Context, rec domain.SessionRecord) (time.Duration, error) {
	switch {
	case rec.ProvisionState == domain.SessionProvisionFailed:
		asked, err := w.askedByParent(ctx, rec)
		if err != nil {
			return 0, err
		}
		return 0, w.file(ctx, rec, "start:"+string(rec.ID), domain.ReportStuck, "It could not start: "+rec.ProvisionError, w.takeStopped(rec.ID) || !asked)
	case rec.ProvisionState.IsProvisioning():
		return 0, nil
	case rec.Activity.State == domain.ActivityActive:
		return 0, w.store.AbandonReportsFrom(ctx, rec.ID, domain.ReportNeedsInput)
	case rec.Activity.State == domain.ActivityWaitingInput || rec.Activity.State == domain.ActivityBlocked:
		return 0, w.fileQuestions(ctx, rec)
	}
	if err := w.store.AbandonReportsFrom(ctx, rec.ID, domain.ReportNeedsInput); err != nil {
		return 0, err
	}
	if idle := w.now().Sub(rec.Activity.LastActivityAt); idle < settleDelay {
		return settleDelay - idle, nil
	}
	outcomes, settled, err := w.outcomes(ctx, rec)
	if err != nil || len(outcomes) == 0 {
		return 0, err
	}
	if !settled {
		return recheck, nil
	}
	stopped := w.takeStopped(rec.ID)
	if err := w.report(ctx, rec, outcomes, stopped); err != nil {
		if stopped {
			w.markStopped(rec.ID)
		}
		return 0, err
	}
	return 0, nil
}

// outcomes returns a subagent's turns, and whether it has finished with them.
func (w *Watcher) outcomes(ctx context.Context, rec domain.SessionRecord) ([]domain.SubagentOutcome, bool, error) {
	outcomes, err := w.store.SubagentOutcomes(ctx, rec.ID)
	if err != nil || len(outcomes) == 0 {
		return nil, false, err
	}
	newest := outcomes[len(outcomes)-1]
	if !newest.State.Terminal() {
		return outcomes, false, nil
	}
	if newest.State == domain.TurnStateInterrupted {
		return outcomes, true, nil
	}
	if waits, err := w.store.AwaitsSubagents(ctx, rec.ID); err != nil || waits {
		return outcomes, false, err
	}
	settled, err := w.chat.ChatSettled(ctx, rec.ID)
	return outcomes, settled || w.now().Sub(rec.Activity.LastActivityAt) >= backgroundWait, err
}

// report files a report of each turn that has none yet.
func (w *Watcher) report(ctx context.Context, rec domain.SessionRecord, outcomes []domain.SubagentOutcome, silent bool) error {
	// Its parent wants only what its own agent asked for. Once that task is done,
	// what a person asks it is between the two of them.
	answered := outcomes[0].FromUser
	for i, outcome := range outcomes {
		aside := outcome.FromUser && answered
		if !aside {
			answered = outcome.State == domain.TurnStateCompleted
		}
		newer := len(outcomes) - 1 - i
		if newer > 0 && outcome.State != domain.TurnStateCompleted {
			continue
		}
		state, note := result(rec, outcome)
		if err := w.file(ctx, rec, outcome.TurnID, state, clip(note, rec.ID, newer), aside || silent); err != nil {
			return err
		}
	}
	return nil
}

// Result is what a subagent has to show for its newest turn.
type Result struct {
	// State is working, needs_input, done, stopped or failed.
	State string
	// Text is its final message, why it failed, or what it asks.
	Text string
	// Delivered says the session that started it has the result already.
	Delivered bool
}

// ErrNotSubagent reports a session that is not a subagent.
var ErrNotSubagent = errors.New("not a subagent")

// Result reads a subagent's result. Read by caller, the session that started
// it, the result counts as delivered.
func (w *Watcher) Result(ctx context.Context, id, caller domain.SessionID) (Result, error) {
	rec, found, err := w.store.GetSession(ctx, id)
	if err != nil {
		return Result{}, err
	}
	if !found || rec.Kind != domain.KindSubagent || rec.IsTabChat() {
		return Result{}, ErrNotSubagent
	}
	finished := func(state, text, reportID string, file func() error) (Result, error) {
		filed, found, err := w.store.GetReport(ctx, "subagent:"+reportID)
		if err == nil && caller != "" && caller == rec.ParentSessionID {
			err = errors.Join(file(), w.store.AbandonReportsFrom(ctx, id, domain.ReportDone), w.store.AbandonReportsFrom(ctx, id, domain.ReportStuck))
		}
		return Result{State: state, Text: text, Delivered: found && filed.DeliveryState != domain.ReportPending}, err
	}
	switch {
	case rec.ProvisionState == domain.SessionProvisionFailed:
		text, start := "It could not start: "+rec.ProvisionError, "start:"+string(id)
		return finished("failed", text, start, func() error { return w.file(ctx, rec, start, domain.ReportStuck, text, true) })
	case rec.IsTerminated:
	case rec.ProvisionState.IsProvisioning() || rec.Activity.State == domain.ActivityActive:
		return Result{State: "working"}, nil
	case rec.Activity.State.NeedsInput():
		pending, err := w.store.PendingInteractions(ctx, id)
		if err != nil || len(pending) == 0 {
			return Result{State: "needs_input"}, err
		}
		return Result{State: "needs_input", Text: pending[0].Summary}, nil
	}
	outcomes, settled, err := w.outcomes(ctx, rec)
	if err != nil {
		return Result{}, err
	}
	if len(outcomes) == 0 || !settled {
		if rec.IsTerminated {
			return Result{State: "stopped", Text: "It was ended before it finished."}, nil
		}
		return Result{State: "working"}, nil
	}
	newest := outcomes[len(outcomes)-1]
	state := map[domain.TurnState]string{domain.TurnStateInterrupted: "stopped", domain.TurnStateFailed: "failed"}[newest.State]
	if state == "" {
		state = "done"
	}
	_, text := result(rec, newest)
	return finished(state, text, newest.TurnID, func() error { return w.report(ctx, rec, outcomes, true) })
}

// askedByParent says whether its parent's agent started it, rather than a person or a script.
func (w *Watcher) askedByParent(ctx context.Context, rec domain.SessionRecord) (bool, error) {
	outcomes, err := w.store.SubagentOutcomes(ctx, rec.ID)
	return len(outcomes) == 0 || !outcomes[0].FromUser, err
}

// fileQuestions tells the parent what a subagent asks. A chat already shows the
// user an approval or a secret card, so only a terminal, or the parent of a
// subagent the user does not see, hears of one.
func (w *Watcher) fileQuestions(ctx context.Context, rec domain.SessionRecord) error {
	pending, err := w.store.PendingInteractions(ctx, rec.ID)
	if err != nil {
		return err
	}
	if asked, err := w.askedByParent(ctx, rec); err != nil || !asked {
		return err
	}
	parent, _, err := w.store.GetSession(ctx, rec.ParentSessionID)
	if err != nil {
		return err
	}
	chat := domain.NormalizeSessionMode(parent.Mode) == domain.SessionModeChat
	hidden := false
	if w.hidden != nil && chat {
		if hidden, err = w.hidden(ctx, rec); err != nil {
			return err
		}
	}
	for _, item := range pending {
		secret := secretrequest.IsCard(item.Detail)
		if chat && !hidden && (item.Kind == domain.ActivityKindApproval || secret) {
			continue
		}
		note := "It asks: " + item.Summary + "\nRead the question with pending_list and sessionId " + string(rec.ID) +
			". Answer it with pending_respond when the answer follows from the task or from what the user said; otherwise ask the user."
		if item.Kind == domain.ActivityKindApproval {
			note = "It waits for an approval: " + item.Summary + "\nThe user does not see it. Read it with pending_list and sessionId " + string(rec.ID) +
				". Approve it with pending_respond only when the task or the user's words clearly cover it and this session has full access; otherwise ask the user, or report it to your own parent."
		}
		if secret {
			note = "It asks for a secret: " + item.Summary + "\nThe user does not see the card. Decline it with pending_respond and sessionId " + string(rec.ID) +
				", call request_secret yourself, then send it the file's path with session_send. Never ask for the value in chat."
		}
		if !chat {
			note = "It asks: " + item.Summary + "\nRead the question with `ao session answer " + string(rec.ID) +
				"`. Answer it when the answer follows from the task or from what the user said; otherwise ask the user."
			if item.Kind == domain.ActivityKindApproval {
				note = "It waits for an approval: " + item.Summary + "\nTell the user to switch this session to Chat and answer it in the Subagents tab."
			}
			if secret {
				note = "It asks for a secret: " + item.Summary + "\nTell the user to switch this session to Chat and fill in the card in the Subagents tab. Never ask for the value here."
			}
		}
		if err := w.file(ctx, rec, "ask:"+item.ID, domain.ReportNeedsInput, note, w.takeStopped(rec.ID)); err != nil {
			return err
		}
	}
	return nil
}

func (w *Watcher) file(ctx context.Context, rec domain.SessionRecord, id string, state domain.ReportState, note string, silent bool) error {
	return w.reports.FileForSubagent(ctx, rec, report.SubagentReport{
		ID: "subagent:" + id, State: state, Note: clip(note, rec.ID, 0), Silent: silent,
	})
}

func (w *Watcher) markStopped(id domain.SessionID) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.stopped[id] = true
}

func (w *Watcher) takeStopped(id domain.SessionID) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	stopped := w.stopped[id]
	delete(w.stopped, id)
	return stopped
}

func result(rec domain.SessionRecord, outcome domain.SubagentOutcome) (domain.ReportState, string) {
	state, note := outcomeNote(rec.ID, outcome)
	if !rec.BorrowsWorkspace() {
		note = "Worktree: `" + rec.Metadata.WorkspacePath + "`, started on branch `" + rec.Metadata.Branch + "`.\n\n" + note
	}
	return state, note
}

func outcomeNote(id domain.SessionID, outcome domain.SubagentOutcome) (domain.ReportState, string) {
	switch outcome.State {
	case domain.TurnStateInterrupted:
		return domain.ReportStuck, "It was stopped before it finished."
	case domain.TurnStateFailed:
		return domain.ReportStuck, strings.TrimSpace("It ended without a result. " + outcome.ErrorMessage)
	}
	if outcome.FinalMessage == "" {
		return domain.ReportDone, "It finished without a message. Read its work with session_read and sessionId " + string(id) + "."
	}
	return domain.ReportDone, outcome.FinalMessage
}

// clip shortens a result, saying how to read it all: newer turns came after its own.
func clip(note string, id domain.SessionID, newer int) string {
	if note = strings.TrimSpace(note); utf8.RuneCountInString(note) <= domain.MaxReportNoteCharacters {
		return note
	}
	rest := fmt.Sprintf("\n\n[Cut. Read it all with session_read, sessionId %s, offset %d and limit 1.]", id, newer)
	return strings.TrimSpace(string([]rune(note)[:domain.MaxReportNoteCharacters-utf8.RuneCountInString(rest)])) + rest
}

// StopTree stops the turns of every subagent below id, deepest first. A
// session stopped this way is not woken by them afterwards. It reports whether
// any was running.
func (w *Watcher) StopTree(ctx context.Context, id domain.SessionID) (bool, error) {
	sessions, err := w.store.ListAllSessions(ctx)
	if err != nil {
		return false, err
	}
	children := map[domain.SessionID][]domain.SessionRecord{}
	for _, session := range sessions {
		if session.Kind == domain.KindSubagent && !session.IsTerminated && !session.IsTabChat() {
			children[session.ParentSessionID] = append(children[session.ParentSessionID], session)
		}
	}
	return w.stopBelow(ctx, id, children)
}

func (w *Watcher) stopBelow(ctx context.Context, id domain.SessionID, children map[domain.SessionID][]domain.SessionRecord) (bool, error) {
	var errs []error
	running := false
	for _, child := range children[id] {
		below, err := w.stopBelow(ctx, child.ID, children)
		errs = append(errs, err)
		w.markStopped(child.ID)
		if child.ProvisionState.IsProvisioning() {
			err = w.sessions.EndSubagent(ctx, child.ID)
		} else {
			err = w.chat.Interrupt(ctx, child.ID)
		}
		if err != nil {
			w.takeStopped(child.ID)
			if !errors.Is(err, chatsvc.ErrNoActiveTurn) && !errors.Is(err, chatsvc.ErrNoController) {
				errs = append(errs, errors.Errorf("stop subagent %s: %w", child.ID, err))
			}
		}
		running = running || below || err == nil
	}
	return running, errors.Join(append(errs, w.store.AbandonSubagentReports(ctx, id))...)
}

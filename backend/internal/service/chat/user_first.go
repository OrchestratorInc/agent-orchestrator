package chat

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

const (
	redelivered = "\n\n" + orchestratorv2.RedeliveredNote
	resumed     = "\n\n" + orchestratorv2.ResumeNote
)

const undeliveredReason = "The agent may not have received this message. If it does not answer, send it again."

// errStopNotWanted reports a turn left running because the user's message no longer waits, or a question opened.
var errStopNotWanted = errors.New("the running turn no longer keeps the user's message waiting")

// userHoldLimit is long enough for most commands to end, and short enough that the user is not left waiting.
const userHoldLimit = 10 * time.Second

// maxHoldGrowth ends the growth at nine times the first hold, 90 seconds.
const maxHoldGrowth = 2

// userFirstCheck reads the session once, since its kind never changes and the check runs whenever a turn settles.
func (s *Service) userFirstCheck(ctx context.Context, cfg StartConfig) func(context.Context) bool {
	if s.v2Orchestrator == nil {
		return nil
	}
	record := domain.SessionRecord{ID: cfg.SessionID, ProjectID: cfg.ProjectID, Kind: cfg.Kind}
	if s.sessions != nil {
		if stored, found, err := s.sessions.GetSession(ctx, cfg.SessionID); err == nil && found {
			record = stored
		}
	}
	if record.Kind != domain.KindOrchestrator {
		return nil
	}
	return func(ctx context.Context) bool { return s.v2Orchestrator(ctx, record) }
}

// steersIntoRunningTurn reports a send that would join a running turn, which waiting reports must not ride along with.
func (s *Service) steersIntoRunningTurn(ctx context.Context, id domain.SessionID) bool {
	controller, err := s.Controller(id)
	return err == nil && controller.busy() && controller.putsUserFirst(ctx)
}

func (c *Controller) putsUserFirst(ctx context.Context) bool {
	return c.userFirst != nil && c.userFirst(ctx)
}

func (c *Controller) goesFirst(ctx context.Context, msg ports.ChatUserMessage) bool {
	return domain.UserSentMessage(normalizeOrigin(msg.Origin), msg.SenderSessionID, msg.AuthoredByUser) && c.putsUserFirst(ctx)
}

func isReaction(msg ports.ChatUserMessage) bool {
	return slices.ContainsFunc(msg.Content, func(block ports.ChatContent) bool {
		return block.Excerpt != nil && strings.HasPrefix(block.Excerpt.Reference.ID, orchestratorv2.ReactionIDPrefix)
	})
}

func (c *Controller) withReactionNote(ctx context.Context, msg ports.ChatUserMessage) ports.ChatUserMessage {
	if isReaction(msg) && c.goesFirst(ctx, msg) {
		msg.Text = reportsvc.AppendNoteToUserMessage(msg.Text, orchestratorv2.ReactionNote)
	}
	return msg
}

// movesWork reports an agent that can keep a running tool call going in the background while it answers.
func (c *Controller) movesWork() bool {
	return c.Capabilities().Has(ports.ChatCapabilityMoveToBackground)
}

// movedWorkNote is empty for a slash command, whose arguments it would change.
func movedWorkNote(text string) string {
	if strings.HasPrefix(strings.TrimSpace(text), "/") {
		return ""
	}
	return orchestratorv2.MovedWorkNote
}

// workingOnItsOwn reports an agent busy with work it started itself, outside any turn.
func (c *Controller) workingOnItsOwn() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.providerCycle
}

// stopLosesWork reports work in the agent's background, which stopping a turn would end for good. A failed read counts
// as work, since it cannot rule any out.
func (c *Controller) stopLosesWork(ctx context.Context) bool {
	inspector, ok := c.conv.(ports.ChatBackgroundTaskInspector)
	if !ok || !c.movesWork() {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	tasks, err := inspector.BackgroundTasks(ctx)
	if err != nil && !errors.Is(err, ports.ErrBackgroundTasksPartial) && !errors.Is(err, ports.ErrBackgroundTasksUnsupported) {
		return true
	}
	return slices.ContainsFunc(tasks, func(task ports.ChatBackgroundTask) bool {
		return task.State == "running" || task.State == "paused"
	})
}

// holdLimit triples each time the same work was stopped, so work that messages keep stopping still gets to end.
func (c *Controller) holdLimit(ctx context.Context, turnID string) time.Duration {
	stops, err := c.store.TurnStops(ctx, c.conversation.ID, turnID)
	if err != nil {
		c.log.Warn("chat: read how often the turn was stopped", "session", c.sessionID, "turn", turnID, "error", err)
	}
	limit := c.userHold
	for range min(stops, maxHoldGrowth) {
		limit *= 3
	}
	return limit
}

func typedByUser(q domain.QueuedTurn) bool {
	return domain.UserSentMessage(q.Origin, q.SenderSessionID, q.AuthoredByUser)
}

// resumesUser reports the user's earlier request, sent again after a newer message stopped it.
func resumesUser(q domain.QueuedTurn) bool {
	return !typedByUser(q) && strings.HasSuffix(q.Text, resumed)
}

// sendUserFirstLocked records the message before steering it, so a refused steer leaves it queued rather than lost.
func (c *Controller) sendUserFirstLocked(ctx context.Context, msg ports.ChatUserMessage) (domain.ConversationTurn, PromoteQueuedTurnResult, error) {
	since := time.Now()
	turn, err := c.sendLocked(ctx, msg, true, nil, nil, nil)
	if err != nil || turn.State != domain.TurnStateQueued || msg.Parked {
		return turn, PromoteQueuedTurnResult{}, err
	}
	current, err := c.store.TurnByID(ctx, turn.ID)
	if err != nil {
		c.log.Warn("chat: the user's message stays queued", "session", c.sessionID, "turn", turn.ID, "error", err)
		return turn, PromoteQueuedTurnResult{}, nil //nolint:nilerr // the message is already saved
	}
	if current.State != domain.TurnStateQueued {
		return current, PromoteQueuedTurnResult{}, nil
	}
	c.mu.Lock()
	running := c.pendingTurnID
	c.mu.Unlock()
	if running == "" {
		return turn, PromoteQueuedTurnResult{}, nil
	}
	lead, background := c.backgroundTurn(ctx, running)
	if msg.QueuedProviderSwitch == "" && c.nextTypedTurn(ctx) == turn.ID {
		note := ""
		if background && !isReaction(msg) {
			note = orchestratorv2.UserSteerNote
		}
		promoted, err := c.promoteQueuedTurnLocked(ctx, turn.ID, note)
		switch {
		case err == nil:
			turn.State, turn.ProviderTurnID = domain.TurnStateRunning, promoted.ProviderTurnID
			c.closeAskQuestions(context.WithoutCancel(ctx), msg)
			c.watchUserMessage(lead, turn.ID, since, false)
			return turn, promoted, nil
		case errors.Is(err, ErrPromotionUncertain):
			turn.State, turn.ErrorMessage = domain.TurnStateFailed, undeliveredReason
			return turn, PromoteQueuedTurnResult{}, nil
		case errors.Is(err, ErrNoActiveTurn):
			return turn, PromoteQueuedTurnResult{}, nil
		}
		c.log.Info("chat: the running turn cannot take the user's message", "session", c.sessionID, "turn", turn.ID, "error", err)
	}
	hold, err := c.store.SteerHold(ctx, c.conversation.ID, lead.TurnID)
	switch {
	case background && err == nil && !hold.Asking && c.holdLimit(ctx, lead.TurnID) == c.userHold && c.preemptLocked(context.WithoutCancel(ctx), lead, turn.ID, true):
	case background || msg.QueuedProviderSwitch == "":
		c.watchUserMessage(lead, turn.ID, since, background)
	}
	return turn, PromoteQueuedTurnResult{}, nil
}

// backgroundTurn reports a running turn the user neither started nor steered.
func (c *Controller) backgroundTurn(ctx context.Context, providerTurnID string) (domain.TurnStart, bool) {
	lead, found, err := c.store.TurnStart(ctx, c.conversation.ID, providerTurnID)
	if err != nil || !found || lead.UserSent() {
		return lead, false
	}
	steered, err := c.store.UserSteeredTurn(ctx, lead.TurnID)
	return lead, err == nil && !steered
}

func (c *Controller) nextTypedTurn(ctx context.Context) string {
	queue, err := c.store.ListQueuedBatch(ctx, c.conversation.ID, 0)
	if err != nil {
		return ""
	}
	if i := slices.IndexFunc(queue, typedByUser); i >= 0 {
		return queue[i].TurnID
	}
	return ""
}

func (c *Controller) userWaits(ctx context.Context) bool {
	if !c.putsUserFirst(ctx) {
		return false
	}
	c.settleRedeliveries(ctx)
	queue, err := c.store.ListQueuedBatch(ctx, c.conversation.ID, 0)
	return err == nil && slices.ContainsFunc(queue, func(q domain.QueuedTurn) bool { return typedByUser(q) || resumesUser(q) })
}

// preemptLocked queues the running turn's input again before stopping it, so a crash in between loses nothing.
// The user sees what comes of input that was theirs, or that they joined. It reports false when it stops nothing, and
// takes over the watch for the message otherwise.
func (c *Controller) preemptLocked(ctx context.Context, lead domain.TurnStart, messageTurnID string, anyStep bool) bool {
	fail := func(err error) bool {
		c.log.Error("chat: turn not stopped for the user's message", "session", c.sessionID, "turn", lead.TurnID, "error", err)
		return false
	}
	if c.stopLosesWork(ctx) {
		return false
	}
	if _, stopping, err := c.store.RetryTurnIDForSource(ctx, c.conversation.ID, lead.TurnID); err != nil || stopping {
		if err != nil {
			fail(err)
		}
		return false
	}
	users, err := c.usersTurn(ctx, lead)
	if err != nil {
		return fail(err)
	}
	if err := c.store.HoldUntakenSteers(ctx, c.conversation.ID, lead.TurnID, c.now()); err != nil {
		return fail(err)
	}
	wanted := func() bool {
		hold, waiting := c.keepsUserWaiting(ctx, lead.TurnID, messageTurnID)
		return waiting && !hold.Asking
	}
	if !wanted() {
		c.undoStopLocked(ctx, lead)
		return false
	}
	prompt, err := c.store.RunningTurnPrompt(ctx, c.conversation.ID, lead.TurnID)
	if err != nil {
		c.undoStopLocked(ctx, lead)
		return fail(err)
	}
	turnID := c.newID()
	text := strings.TrimSuffix(strings.TrimSuffix(cmp.Or(prompt.ProviderInputText, prompt.Text), redelivered), resumed)
	again := domain.ConversationMessage{
		ID:                  c.newID(),
		Text:                text + redelivered,
		Origin:              lead.Origin,
		SenderSessionID:     lead.SenderSessionID,
		ClientMessageID:     retryClientMessagePrefix + turnID,
		DeliveryContentJSON: prompt.DeliveryContentJSON,
		Continuation:        prompt.Continuation,
	}
	if users {
		again.Text, again.Origin, again.SenderSessionID, again.Continuation = text+resumed, domain.MessageOriginAutomation, "", true
	}
	if _, err := c.store.AppendRetryUserMessage(ctx, c.conversation.ID, c.sessionID, c.generation, again, turnID, lead.TurnID, c.now()); err != nil {
		c.undoStopLocked(ctx, lead)
		return fail(err)
	}
	c.bgWG.Go(func() {
		err := c.interruptTurn(c.bgCtx, lead.TurnID, true, func() bool { return wanted() && !c.stopLosesWork(c.bgCtx) })
		if err == nil || c.bgCtx.Err() != nil {
			return
		}
		if !errors.Is(err, ErrNoActiveTurn) && !errors.Is(err, ErrTurnAlreadyStopped) && !errors.Is(err, errStopNotWanted) {
			c.log.Warn("chat: stop turn for the user's message", "session", c.sessionID, "turn", lead.TurnID, "error", err)
		}
		c.sendMu.Lock()
		undone := c.undoStopLocked(c.bgCtx, lead)
		c.sendMu.Unlock()
		if undone {
			c.watchUserMessage(lead, messageTurnID, time.Now(), anyStep)
		}
	})
	return true
}

// undoStopLocked lets a turn that is still running go on as if it had never been asked to stop.
func (c *Controller) undoStopLocked(ctx context.Context, lead domain.TurnStart) bool {
	undone, err := c.store.UndoTurnStop(ctx, c.conversation.ID, lead.TurnID, c.now())
	if err != nil {
		c.log.Error("chat: undo the stop for the user's message", "session", c.sessionID, "turn", lead.TurnID, "error", err)
		return false
	}
	if undone {
		c.mu.Lock()
		c.daemonStoppedTurn = ""
		c.mu.Unlock()
	}
	return undone
}

// usersTurn reports a turn the user started, or one that took a message of theirs.
func (c *Controller) usersTurn(ctx context.Context, lead domain.TurnStart) (bool, error) {
	if lead.UserSent() {
		return true, nil
	}
	hold, err := c.store.SteerHold(ctx, c.conversation.ID, lead.TurnID)
	if err != nil || hold.Joined {
		return hold.Joined, err
	}
	turn, err := c.store.TurnByID(ctx, lead.TurnID)
	if err != nil || turn.RetryOfTurnID == "" {
		return false, err
	}
	return c.store.UserSteeredTurn(ctx, turn.RetryOfTurnID)
}

// watchUserMessage stops the running turn once one of its tool calls has kept the user's message from the agent past
// the limit (see holdLimit), counted from since. anyStep stops it at the limit whatever it is doing. An open approval or question restarts the wait.
func (c *Controller) watchUserMessage(lead domain.TurnStart, messageTurnID string, since time.Time, anyStep bool) {
	limit, tick := c.holdLimit(c.bgCtx, lead.TurnID), c.userHold/20
	c.bgWG.Go(func() {
		ctx := c.bgCtx
		ticker := time.NewTicker(max(tick, time.Millisecond))
		defer ticker.Stop()
		var seen []string
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
			hold, waiting := c.keepsUserWaiting(ctx, lead.TurnID, messageTurnID)
			if !waiting {
				return
			}
			if hold.Asking {
				since, seen = time.Now(), nil
				continue
			}
			before := seen
			seen = hold.Tools
			if time.Since(since) < limit || (!anyStep && !shareTool(before, seen)) {
				continue
			}
			c.sendMu.Lock()
			hold, waiting = c.keepsUserWaiting(ctx, lead.TurnID, messageTurnID)
			stop := waiting && !hold.Asking && (anyStep || shareTool(seen, hold.Tools))
			if stop {
				c.log.Info("chat: stopping work that holds the user's message", "session", c.sessionID, "turn", lead.TurnID)
				stop = c.preemptLocked(ctx, lead, messageTurnID, anyStep)
				since = time.Now()
			}
			c.sendMu.Unlock()
			if stop || !waiting {
				return
			}
		}
	})
}

func shareTool(a, b []string) bool {
	return slices.ContainsFunc(a, func(id string) bool { return slices.Contains(b, id) })
}

// keepsUserWaiting reports whether the user's message still waits for the running turn, in the queue or unread in it.
func (c *Controller) keepsUserWaiting(ctx context.Context, turnID, messageTurnID string) (domain.SteerHold, bool) {
	running, err := c.store.TurnByID(ctx, turnID)
	if err != nil || running.State != domain.TurnStateRunning {
		return domain.SteerHold{}, false
	}
	hold, err := c.store.SteerHold(ctx, c.conversation.ID, turnID)
	if err != nil {
		c.log.Warn("chat: read what holds the user's message", "session", c.sessionID, "turn", turnID, "error", err)
		return hold, false
	}
	if slices.Contains(hold.Untaken, messageTurnID) {
		return hold, true
	}
	message, err := c.store.TurnByID(ctx, messageTurnID)
	return hold, err == nil && message.State == domain.TurnStateQueued
}

// settleRedeliveries cancels a queued redelivery whose turn completed before it could be stopped, and queues the
// user's messages a stopped turn never took.
func (c *Controller) settleRedeliveries(ctx context.Context) {
	queue, err := c.store.ListQueuedBatch(ctx, c.conversation.ID, 0)
	if err != nil {
		return
	}
	for _, q := range queue {
		if typedByUser(q) || (!resumesUser(q) && !strings.HasSuffix(q.Text, redelivered)) {
			continue
		}
		turn, err := c.store.TurnByID(ctx, q.TurnID)
		if err != nil || turn.RetryOfTurnID == "" {
			continue
		}
		source, err := c.store.TurnByID(ctx, turn.RetryOfTurnID)
		if err != nil || !source.State.Terminal() {
			continue
		}
		if source.State != domain.TurnStateCompleted {
			if err := c.store.ReturnHeldSteers(ctx, c.conversation.ID, source.ID, c.now()); err != nil {
				c.log.Error("chat: queue the user's message again", "session", c.sessionID, "turn", source.ID, "error", err)
			}
			continue
		}
		if err := c.store.CancelQueuedTurnByID(ctx, c.conversation.ID, q.TurnID, c.now()); err != nil {
			c.log.Warn("chat: drop redelivery of a completed turn", "session", c.sessionID, "turn", q.TurnID, "error", err)
		}
	}
}

// orderUserFirst puts the user's messages first, then their earlier requests that those stopped, then background input.
func (c *Controller) orderUserFirst(ctx context.Context) {
	c.settleRedeliveries(ctx)
	queue, err := c.store.ListQueuedBatch(ctx, c.conversation.ID, 0)
	if err != nil {
		return
	}
	before := queuedBatchIDs(queue)
	rank := func(q domain.QueuedTurn) int {
		switch {
		case typedByUser(q):
			return 0
		case resumesUser(q):
			return 1
		}
		return 2
	}
	slices.SortStableFunc(queue, func(a, b domain.QueuedTurn) int { return rank(a) - rank(b) })
	if after := queuedBatchIDs(queue); !slices.Equal(before, after) {
		if err := c.store.ReorderQueuedTurns(ctx, c.conversation.ID, after); err != nil {
			c.log.Warn("chat: put the user's messages first", "session", c.sessionID, "error", err)
		}
	}
}

// userRun is how many leading messages a turn takes: the user's own go without what waits behind them, and an earlier
// request of theirs goes alone, since the user sees that turn's reply.
func userRun(queue []domain.QueuedTurn) int {
	if len(queue) > 0 && resumesUser(queue[0]) {
		return 1
	}
	if i := slices.IndexFunc(queue, func(q domain.QueuedTurn) bool { return !typedByUser(q) }); i > 0 {
		return i
	}
	return len(queue)
}

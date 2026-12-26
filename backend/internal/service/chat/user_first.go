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
	return typedByUser(domain.QueuedTurn{
		Origin: normalizeOrigin(msg.Origin), SenderSessionID: msg.SenderSessionID, AuthoredByUser: msg.AuthoredByUser,
		SenderDisplayName: msg.SenderDisplayName, ClientMessageID: msg.ClientMessageID,
	}) && c.putsUserFirst(ctx)
}

// typedByUser leaves out what `ao send` relayed for the user: a script or another computer's agent, which only a
// sender name tells apart. A mention from another chat and an automation's opening prompt carry a name too.
func typedByUser(q domain.QueuedTurn) bool {
	relayed := q.SenderDisplayName != "" && q.SenderSessionID == "" &&
		!strings.HasPrefix(q.ClientMessageID, domain.BotMentionClientIDPrefix) &&
		!strings.HasPrefix(q.ClientMessageID, domain.AutomationRunIDPrefix)
	return !relayed && domain.UserSentMessage(q.Origin, q.SenderSessionID, q.AuthoredByUser)
}

// steerRelayedLocked records a relayed steer before steering it, so a refused one waits. It never stops the running turn.
func (c *Controller) steerRelayedLocked(ctx context.Context, msg ports.ChatUserMessage) (SteerOrSendResult, error) {
	turn, err := c.sendLocked(ctx, msg, true, nil, nil, nil)
	if err != nil || turn.State != domain.TurnStateQueued {
		return SteerOrSendResult{Turn: turn}, err
	}
	if current, err := c.store.TurnByID(ctx, turn.ID); err != nil {
		c.log.Warn("chat: a relayed steer stays queued", "session", c.sessionID, "turn", turn.ID, "error", err)
		return SteerOrSendResult{Turn: turn}, nil
	} else if current.State != domain.TurnStateQueued || !c.busy() || c.userWaits(ctx) {
		return SteerOrSendResult{Turn: current}, nil
	}
	promoted, err := c.promoteQueuedTurnLocked(ctx, turn.ID, "")
	switch {
	case err == nil:
		turn.State, turn.ProviderTurnID = domain.TurnStateRunning, promoted.ProviderTurnID
		return SteerOrSendResult{
			Steered: true, Turn: turn,
			Steer: SteerResult{ProviderTurnID: promoted.ProviderTurnID, ActivityID: promoted.ActivityID},
		}, nil
	case errors.Is(err, ErrPromotionUncertain):
		turn.State, turn.ErrorMessage = domain.TurnStateFailed, undeliveredReason
	default:
		c.log.Info("chat: a relayed steer waits in the queue", "session", c.sessionID, "turn", turn.ID, "error", err)
	}
	return SteerOrSendResult{Turn: turn}, nil
}

// resumesUser reports the user's earlier request, sent again after a newer message or a switch stopped it.
func resumesUser(q domain.QueuedTurn) bool {
	return !typedByUser(q) && (strings.HasSuffix(q.Text, resumed) || strings.HasPrefix(q.ClientMessageID, switchContinueClientPrefix))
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
	if c.switchContinuePaused() {
		c.watchUserMessage(lead, turn.ID, since, background)
		return turn, PromoteQueuedTurnResult{}, nil
	}
	if msg.QueuedProviderSwitch == "" && c.nextTypedTurn(ctx) == turn.ID {
		note := ""
		if background {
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
	case background && err == nil && !hold.Asking && c.preemptLocked(context.WithoutCancel(ctx), lead, turn.ID, true):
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
		err := c.interruptTurn(c.bgCtx, lead.TurnID, true, wanted)
		if err == nil || c.bgCtx.Err() != nil {
			return
		}
		if !errors.Is(err, ErrNoActiveTurn) && !errors.Is(err, ErrTurnAlreadyStopped) && !errors.Is(err, errStopNotWanted) {
			c.log.Warn("chat: stop turn for the user's message", "session", c.sessionID, "turn", lead.TurnID, "error", err)
		}
		c.sendMu.Lock()
		for c.switchContinuePaused() && c.bgCtx.Err() == nil {
			c.sendMu.Unlock()
			time.Sleep(10 * time.Millisecond)
			c.sendMu.Lock()
		}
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
// the limit, counted from since. anyStep stops it at the limit whatever it is doing. An open approval or question restarts the wait.
func (c *Controller) watchUserMessage(lead domain.TurnStart, messageTurnID string, since time.Time, anyStep bool) {
	limit := c.userHold
	c.bgWG.Go(func() {
		ctx := c.bgCtx
		ticker := time.NewTicker(max(limit/20, time.Millisecond))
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
			stop := waiting && !hold.Asking && !c.switchContinuePaused() && (anyStep || shareTool(seen, hold.Tools))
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

// returnUnreadMessages queues again the user's messages that were held for a stop of this turn.
func (c *Controller) returnUnreadMessages(ctx context.Context, providerTurnID string) {
	if !c.putsUserFirst(ctx) {
		return
	}
	turn, err := c.store.TurnByProviderID(ctx, c.conversation.ID, providerTurnID)
	if err == nil {
		err = c.store.ReturnHeldSteers(ctx, c.conversation.ID, turn.ID, c.now())
	}
	if err != nil {
		c.log.Error("chat: queue the user's message again", "session", c.sessionID, "turn", providerTurnID, "error", err)
	}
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

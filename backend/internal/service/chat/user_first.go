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

const redelivered = "\n\n" + orchestratorv2.RedeliveredNote

const undeliveredReason = "The agent may not have received this message. If it does not answer, send it again."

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
	return domain.UserSentMessage(normalizeOrigin(msg.Origin), msg.SenderSessionID, msg.AuthoredByUser) && c.putsUserFirst(ctx)
}

func typedByUser(q domain.QueuedTurn) bool {
	return domain.UserSentMessage(q.Origin, q.SenderSessionID, q.AuthoredByUser)
}

// sendUserFirstLocked records the message before steering it, so a refused steer leaves it queued rather than lost.
func (c *Controller) sendUserFirstLocked(ctx context.Context, msg ports.ChatUserMessage) (domain.ConversationTurn, PromoteQueuedTurnResult, error) {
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
		if background {
			note = orchestratorv2.UserSteerNote
		}
		promoted, err := c.promoteQueuedTurnLocked(ctx, turn.ID, note)
		switch {
		case err == nil:
			turn.State, turn.ProviderTurnID = domain.TurnStateRunning, promoted.ProviderTurnID
			if background {
				limit := c.userHold
				c.bgWG.Go(func() { c.releaseHeldUser(c.bgCtx, lead, limit) })
			}
			return turn, promoted, nil
		case errors.Is(err, ErrPromotionUncertain):
			turn.State = domain.TurnStateFailed
			return turn, PromoteQueuedTurnResult{}, nil
		case errors.Is(err, ErrNoActiveTurn):
			return turn, PromoteQueuedTurnResult{}, nil
		}
		c.log.Info("chat: the running turn cannot take the user's message", "session", c.sessionID, "turn", turn.ID, "error", err)
	}
	if background {
		c.preemptLocked(context.WithoutCancel(ctx), lead)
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
	return c.nextTypedTurn(ctx) != ""
}

// preemptLocked queues the background turn's input again before stopping it, so a crash in between loses nothing.
func (c *Controller) preemptLocked(ctx context.Context, lead domain.TurnStart) {
	prompt, err := c.store.RunningTurnPrompt(ctx, c.conversation.ID, lead.TurnID)
	if err != nil {
		c.log.Error("chat: background turn not stopped for the user's message", "session", c.sessionID, "turn", lead.TurnID, "error", err)
		return
	}
	turnID := c.newID()
	if _, err := c.store.AppendRetryUserMessage(ctx, c.conversation.ID, c.sessionID, c.generation, domain.ConversationMessage{
		ID:                  c.newID(),
		Text:                strings.TrimSuffix(cmp.Or(prompt.ProviderInputText, prompt.Text), redelivered) + redelivered,
		Origin:              lead.Origin,
		SenderSessionID:     lead.SenderSessionID,
		ClientMessageID:     retryClientMessagePrefix + turnID,
		DeliveryContentJSON: prompt.DeliveryContentJSON,
		Continuation:        prompt.Continuation,
	}, turnID, lead.TurnID, c.now()); err != nil {
		c.log.Error("chat: background turn not stopped for the user's message", "session", c.sessionID, "turn", lead.TurnID, "error", err)
		return
	}
	c.bgWG.Go(func() {
		err := c.interruptTurn(c.bgCtx, lead.TurnID, true)
		if err != nil && !errors.Is(err, ErrNoActiveTurn) && !errors.Is(err, ErrTurnAlreadyStopped) {
			c.log.Warn("chat: stop background turn for the user's message", "session", c.sessionID, "turn", lead.TurnID, "error", err)
		}
	})
}

// releaseHeldUser stops a background turn when the tool call it is on keeps the user's message from the agent
// past limit. It gives up once that call ends, since the agent takes the message then.
func (c *Controller) releaseHeldUser(ctx context.Context, lead domain.TurnStart, limit time.Duration) {
	started := time.Now()
	ticker := time.NewTicker(max(limit/20, time.Millisecond))
	defer ticker.Stop()
	var blocking []string
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		tools, held := c.heldBy(ctx, lead.TurnID, blocking)
		if !held {
			return
		}
		blocking = tools
		if len(blocking) > 0 && time.Since(started) >= limit {
			c.sendMu.Lock()
			if _, held := c.heldBy(ctx, lead.TurnID, blocking); held {
				c.log.Info("chat: stopping background work that holds the user's message", "session", c.sessionID, "turn", lead.TurnID)
				c.preemptLocked(ctx, lead)
			}
			c.sendMu.Unlock()
			return
		}
	}
}

// heldBy reports whether the turn still has not taken the user's message, given the tools seen blocking it.
func (c *Controller) heldBy(ctx context.Context, turnID string, blocking []string) ([]string, bool) {
	turn, err := c.store.TurnByID(ctx, turnID)
	if err != nil || turn.State != domain.TurnStateRunning {
		return nil, false
	}
	waiting, tools, err := c.store.SteerHold(ctx, c.conversation.ID, turnID)
	if err != nil {
		c.log.Warn("chat: read what holds the user's message", "session", c.sessionID, "turn", turnID, "error", err)
	}
	if err != nil || !waiting {
		return nil, false
	}
	same := slices.ContainsFunc(tools, func(id string) bool { return slices.Contains(blocking, id) })
	return tools, len(blocking) == 0 || same
}

// settleRedeliveries cancels a queued redelivery whose turn completed before it could be stopped, and queues the
// user's messages a stopped turn never took.
func (c *Controller) settleRedeliveries(ctx context.Context) {
	queue, err := c.store.ListQueuedBatch(ctx, c.conversation.ID, 0)
	if err != nil {
		return
	}
	for _, q := range queue {
		if typedByUser(q) || !strings.HasSuffix(q.Text, orchestratorv2.RedeliveredNote) {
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
			if _, err := c.store.ReturnUntakenSteers(ctx, c.conversation.ID, source.ID, c.now()); err != nil {
				c.log.Error("chat: queue the user's message again", "session", c.sessionID, "turn", source.ID, "error", err)
			}
			continue
		}
		if err := c.store.CancelQueuedTurnByID(ctx, c.conversation.ID, q.TurnID, c.now()); err != nil {
			c.log.Warn("chat: drop redelivery of a completed turn", "session", c.sessionID, "turn", q.TurnID, "error", err)
		}
	}
}

func (c *Controller) orderUserFirst(ctx context.Context) {
	c.settleRedeliveries(ctx)
	queue, err := c.store.ListQueuedBatch(ctx, c.conversation.ID, 0)
	if err != nil {
		return
	}
	before := queuedBatchIDs(queue)
	domain.TypedFirst(queue)
	if after := queuedBatchIDs(queue); !slices.Equal(before, after) {
		if err := c.store.ReorderQueuedTurns(ctx, c.conversation.ID, after); err != nil {
			c.log.Warn("chat: put the user's messages first", "session", c.sessionID, "error", err)
		}
	}
}

// userRun is how many leading messages a turn takes: the user's own go without the reports behind them.
func userRun(queue []domain.QueuedTurn) int {
	if i := slices.IndexFunc(queue, func(q domain.QueuedTurn) bool { return !typedByUser(q) }); i > 0 {
		return i
	}
	return len(queue)
}

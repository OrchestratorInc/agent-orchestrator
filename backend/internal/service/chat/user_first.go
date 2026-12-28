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
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatflow"
)

const (
	redelivered = chatflow.Redelivered
	resumed     = chatflow.Resumed
)

const undeliveredReason = chatflow.UndeliveredReason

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
	return domain.UserSentMessage(normalizeOrigin(msg.Origin), msg.SenderSessionID, msg.AuthoredByUser) && c.putsUserFirst(ctx)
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

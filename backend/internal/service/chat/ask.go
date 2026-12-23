package chat

import (
	"cmp"
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
)

// askWait stays under the tool server's two-minute daemon call.
const askWait = 100 * time.Second

const (
	askRequestPrefix = "ao-ask-"
	askAnswerPrefix  = "ask-answer:"
)

type askQuestion struct {
	questions []askuser.Question
	answered  chan askuser.Response
	waiting   bool
}

// AskQuestions shows an agent's ask_user questions in the session's chat and
// waits for the answers.
func (s *Service) AskQuestions(ctx context.Context, id domain.SessionID, questions []askuser.Question) (askuser.Response, error) {
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return askuser.Response{}, err
	}
	controller, err := s.Controller(id)
	if err != nil {
		return askuser.Response{}, err
	}
	return controller.AskQuestions(ctx, questions, askWait)
}

// AskQuestions draws the questions as a pending question in the chat, the
// same card an agent's own question uses, and waits up to wait for the user.
// A question still open after that stays in the chat, and its answer reaches
// the agent as the user's next message.
func (c *Controller) AskQuestions(ctx context.Context, questions []askuser.Question, wait time.Duration) (askuser.Response, error) {
	questions, err := askuser.Validate(questions)
	if err != nil {
		return askuser.Response{}, err
	}
	requestID := askRequestPrefix + c.newID()
	message, schema := askuser.Form(questions)
	question := &askQuestion{questions: questions, answered: make(chan askuser.Response, 1), waiting: true}
	c.mu.Lock()
	if c.state == ports.ChatControllerStopped {
		c.mu.Unlock()
		return askuser.Response{}, errors.New("the chat is not running")
	}
	if c.askQuestions == nil {
		c.askQuestions = map[string]*askQuestion{}
	}
	c.askQuestions[requestID] = question
	c.mu.Unlock()

	event := ports.ChatEvent{
		Kind: ports.ChatEventInputRequested, ProviderEventID: requestID, RequestID: requestID, ProviderItemID: requestID,
		ActivityKind: domain.ActivityKindUserInput, ActivityStatus: domain.ActivityStatusPending,
		Input: &ports.ChatInputRequest{Mode: ports.ChatInputModeForm, Message: message, Schema: schema},
	}
	projected, _, err := c.projectEvent(ctx, event)
	if err != nil || !projected {
		c.mu.Lock()
		delete(c.askQuestions, requestID)
		c.mu.Unlock()
		return askuser.Response{}, errors.Errorf("show question: %w", cmp.Or(err, errors.New("the chat did not take it")))
	}
	c.afterProject(ctx, event, false)

	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case response := <-question.answered:
		return response, nil
	case <-timer.C:
	case <-ctx.Done():
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	select {
	case response := <-question.answered:
		return response, nil
	default:
	}
	question.waiting = false
	return askuser.Response{Status: askuser.StatusPending, RequestID: requestID}, nil
}

// resolveAskQuestion answers an ask_user question. A call still waiting gets
// the answer as its result; otherwise an accepted answer is sent as the user's
// next message.
func (c *Controller) resolveAskQuestion(ctx context.Context, requestID string, response ports.ChatInputResponse) (bool, error) {
	c.mu.Lock()
	question := c.askQuestions[requestID]
	delete(c.askQuestions, requestID)
	c.mu.Unlock()
	if question == nil {
		return false, nil
	}
	result := askuser.Response{Status: askuser.StatusSkipped, RequestID: requestID}
	if response.Action == ports.ChatInputActionAccept {
		result = askuser.Response{Status: askuser.StatusAnswered, RequestID: requestID, Answers: askuser.Answers(question.questions, response.Content)}
	}
	detail, _ := json.Marshal(map[string]any{"action": response.Action, "content": response.Content})
	if err := c.store.ResolveApproval(ctx, c.conversation.ID, requestID, string(detail), c.now()); err != nil {
		c.mu.Lock()
		c.askQuestions[requestID] = question
		c.mu.Unlock()
		return true, errors.Errorf("record input %s: %w", requestID, err)
	}
	c.mu.Lock()
	waiting := question.waiting
	if waiting {
		question.answered <- result
	}
	c.mu.Unlock()
	switch {
	case waiting:
		c.reportInteractionResolved(ctx, "chat.input.resolved", c.now())
	case result.Status == askuser.StatusAnswered:
		_, err := c.Send(ctx, ports.ChatUserMessage{
			Text: askuser.MessageText(result.Answers), Origin: domain.MessageOriginHuman, ClientMessageID: askAnswerPrefix + requestID,
		})
		return true, err
	case !c.busy():
		if pending, err := c.store.HasPendingConversationInteractions(ctx, c.conversation.ID); err == nil && !pending {
			c.reportActivity(ctx, domain.ActivityIdle, "chat.input.resolved", c.now())
		}
	}
	return true, nil
}

// cancelUnwaitedAskQuestions closes the ask_user questions no call waits on
// any more when the user sends a message of their own instead of answering.
func (c *Controller) cancelUnwaitedAskQuestions(ctx context.Context, msg ports.ChatUserMessage) {
	if msg.Origin != domain.MessageOriginHuman || strings.HasPrefix(msg.ClientMessageID, askAnswerPrefix) {
		return
	}
	c.mu.Lock()
	var closed []string
	for requestID, question := range c.askQuestions {
		if !question.waiting {
			closed = append(closed, requestID)
			delete(c.askQuestions, requestID)
		}
	}
	c.mu.Unlock()
	detail, _ := json.Marshal(map[string]any{"action": ports.ChatInputActionCancel})
	for _, requestID := range closed {
		if err := c.store.ResolveApproval(ctx, c.conversation.ID, requestID, string(detail), c.now()); err != nil {
			c.log.Debug("close unanswered question failed", "session", c.sessionID, "request", requestID, "error", err)
		}
	}
}

func (c *Controller) hasOpenAskQuestions() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.askQuestions) > 0
}

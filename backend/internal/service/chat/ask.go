package chat

import (
	"cmp"
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
	"github.com/aoagents/agent-orchestrator/backend/pkg/secretrequest"
)

const askRequestPrefix = "ao-ask-"

type askQuestion struct {
	questions []askuser.Question
	secret    *secretCard
	review    *reviewOffer
	answered  chan askuser.Response
	waiting   bool
	announced bool
	// settle acts on the user's answer before the question closes; an error keeps it open. Nil for the
	// agent's own questions.
	settle func(ctx context.Context, answers []askuser.Answer) error
}

func (question *askQuestion) input() *ports.ChatInputRequest {
	if question.secret != nil {
		message, schema := secretrequest.Form(question.secret.request)
		return &ports.ChatInputRequest{Mode: ports.ChatInputModeForm, Message: message, Schema: schema}
	}
	return reviewInput(question.questions, question.review)
}

// AskQuestions shows an agent's ask_user questions in the session's chat and
// waits for the answers.
func (s *Service) AskQuestions(ctx context.Context, id domain.SessionID, questions []askuser.Question) (askuser.Response, error) {
	record, err := s.requireChatSession(ctx, id)
	if err != nil {
		return askuser.Response{}, err
	}
	var review *reviewOffer
	if len(questions) == 1 && questions[0].ReviewPR != "" {
		if review, err = s.offerReview(ctx, record, questions[0]); err != nil {
			return askuser.Response{}, err
		}
		if review == nil {
			return askuser.Response{Status: askuser.StatusNotAsked}, nil
		}
	}
	controller, err := s.Controller(id)
	if err != nil {
		return askuser.Response{}, err
	}
	return controller.askWithReview(ctx, questions, review, askuser.Wait(string(record.Harness)))
}

// AskQuestions draws the questions as a pending question in the chat, the
// same card an agent's own question uses, and waits up to wait for the user.
// A question still open after that stays in the chat, and its answer reaches
// the agent as the user's next message.
func (c *Controller) AskQuestions(ctx context.Context, questions []askuser.Question, wait time.Duration) (askuser.Response, error) {
	return c.askWithReview(ctx, questions, nil, wait)
}

func (c *Controller) askWithReview(ctx context.Context, questions []askuser.Question, review *reviewOffer, wait time.Duration) (askuser.Response, error) {
	questions, err := askuser.Validate(questions)
	if err != nil {
		return askuser.Response{}, err
	}
	question := &askQuestion{questions: questions, review: review, answered: make(chan askuser.Response, 1), waiting: true}
	requestID, joined, err := c.showOrJoinQuestion(ctx, question)
	if err != nil {
		return askuser.Response{}, err
	}
	if joined {
		return askuser.Response{Status: askuser.StatusPending, RequestID: requestID}, nil
	}
	return c.awaitAnswer(ctx, requestID, question, wait), nil
}

func (c *Controller) awaitAnswer(ctx context.Context, requestID string, question *askQuestion, wait time.Duration) askuser.Response {
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case response := <-question.answered:
		return response
	case <-timer.C:
	case <-ctx.Done():
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	select {
	case response := <-question.answered:
		return response
	default:
	}
	question.waiting = false
	return askuser.Response{Status: askuser.StatusPending, RequestID: requestID}
}

// showOrJoinQuestion draws question in the chat, or adds its review offer to the review question already open there.
func (c *Controller) showOrJoinQuestion(ctx context.Context, question *askQuestion) (requestID string, joined bool, err error) {
	if question.review != nil {
		c.reviewAskMu.Lock()
		defer c.reviewAskMu.Unlock()
		open, err := c.joinReviewQuestion(ctx, question.questions[0], question.review)
		if err != nil || open != "" {
			return open, open != "", err
		}
	}
	requestID, err = c.showQuestion(ctx, askRequestPrefix, question)
	return requestID, false, err
}

// AskReport asks the user, in a worker's chat, what its blocked report says. The answer is the worker's next message.
func (s *Service) AskReport(ctx context.Context, id domain.SessionID, reportID, text string) error {
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return err
	}
	controller, err := s.Controller(id)
	if err != nil {
		return err
	}
	return controller.showAskQuestion(ctx, domain.ReportQuestionPrefix+reportID, &askQuestion{questions: []askuser.Question{{Question: text}}, announced: true})
}

func (c *Controller) showAskQuestion(ctx context.Context, requestID string, question *askQuestion) error {
	c.mu.Lock()
	if c.state == ports.ChatControllerStopped {
		c.mu.Unlock()
		return errors.New("the chat is not running")
	}
	if c.askQuestions == nil {
		c.askQuestions = map[string]*askQuestion{}
	}
	c.askQuestions[requestID] = question
	providerTurnID := c.pendingTurnID
	c.mu.Unlock()

	event := ports.ChatEvent{
		Kind: ports.ChatEventInputRequested, ProviderTurnID: providerTurnID, ProviderEventID: requestID, RequestID: requestID, ProviderItemID: requestID,
		ActivityKind: domain.ActivityKindUserInput, ActivityStatus: domain.ActivityStatusPending,
		Input: question.input(),
	}
	projected, _, err := c.projectEvent(ctx, event)
	if err != nil || !projected {
		c.mu.Lock()
		delete(c.askQuestions, requestID)
		c.mu.Unlock()
		return errors.Errorf("show question: %w", cmp.Or(err, errors.New("the chat did not take it")))
	}
	c.afterProject(ctx, event, false)
	return nil
}

// restoreAskQuestions takes over the ask_user questions left open by an earlier
// daemon. The calls that asked them are gone, so an answer goes out as the
// user's next message.
func (c *Controller) restoreAskQuestions(activities []domain.ConversationActivity, files SecretFiles) {
	for _, activity := range activities {
		if activity.Status != domain.ActivityStatusPending || !strings.HasPrefix(activity.RequestID, askRequestPrefix) {
			continue
		}
		var detail struct {
			Schema json.RawMessage `json:"schema"`
		}
		if json.Unmarshal(activity.Detail, &detail) != nil {
			continue
		}
		if c.askQuestions == nil {
			c.askQuestions = map[string]*askQuestion{}
		}
		var schema struct {
			Meta map[string]json.RawMessage `json:"_meta"`
		}
		var review *reviewOffer
		if json.Unmarshal(detail.Schema, &schema) == nil && schema.Meta[domain.ReviewQuestionMetaKey] != nil {
			_ = json.Unmarshal(schema.Meta[domain.ReviewQuestionMetaKey], &review)
		}
		question := &askQuestion{questions: askuser.FormQuestions(detail.Schema), review: review}
		if request, ok := secretrequest.FormRequest(detail.Schema); ok {
			question = &askQuestion{secret: &secretCard{request: request, files: files}}
		}
		c.askQuestions[activity.RequestID] = question
	}
}

// showQuestion draws question as a pending question in the chat and returns its request id.
func (c *Controller) showQuestion(ctx context.Context, idPrefix string, question *askQuestion) (string, error) {
	questions, err := askuser.Validate(question.questions)
	if err != nil {
		return "", err
	}
	question.questions = questions
	requestID := idPrefix + c.newID()
	return requestID, c.showAskQuestion(ctx, requestID, question)
}

// resolveAskQuestion answers an ask_user question. A call still waiting gets
// the answer as its result; otherwise an accepted answer is returned as a
// ChatInputAnswerMessage for the caller to send as the user's next message.
func (c *Controller) resolveAskQuestion(ctx context.Context, requestID string, response ports.ChatInputResponse) (bool, error) {
	c.reviewAskMu.Lock()
	c.mu.Lock()
	question := c.askQuestions[requestID]
	if question != nil && question.secret != nil {
		c.mu.Unlock()
		c.reviewAskMu.Unlock()
		return true, c.resolveSecretCard(ctx, requestID, question, response)
	}
	fromAgent := question != nil && question.review != nil && (caller.From(ctx) != "" || access.CallerFrom(ctx).Kind == access.CallerToken)
	changed := question != nil && response.Action == ports.ChatInputActionAccept && question.review.hasUnseenPR(response.Content)
	if !changed && !fromAgent {
		delete(c.askQuestions, requestID)
	}
	c.mu.Unlock()
	c.reviewAskMu.Unlock()
	if question == nil {
		return false, nil
	}
	if fromAgent {
		return true, ErrReviewQuestionUserOnly
	}
	if changed {
		return true, ErrReviewQuestionChanged
	}
	result := askuser.Response{Status: askuser.StatusSkipped, RequestID: requestID}
	if response.Action == ports.ChatInputActionAccept {
		answers := askuser.Answers(question.questions, response.Content)
		if anyAnswerGiven(answers) {
			result = askuser.Response{Status: askuser.StatusAnswered, RequestID: requestID, Answers: answers}
		}
	}
	if question.settle != nil && result.Status == askuser.StatusAnswered {
		if err := question.settle(ctx, result.Answers); err != nil {
			c.reopenQuestion(requestID, question)
			return true, err
		}
	}
	detail, _ := json.Marshal(map[string]any{"action": response.Action, "content": response.Content})
	message := ""
	if result.Status == askuser.StatusAnswered {
		message = askuser.MessageText(result.Answers)
	}
	return true, c.answerQuestion(ctx, requestID, question, string(detail), result, message)
}

func (c *Controller) answerQuestion(ctx context.Context, requestID string, question *askQuestion, detail string, result askuser.Response, message string) error {
	if err := c.store.ResolveApproval(ctx, c.conversation.ID, requestID, detail, c.now()); err != nil {
		c.reopenQuestion(requestID, question)
		return errors.Errorf("record input %s: %w", requestID, err)
	}
	c.mu.Lock()
	waiting := question.waiting
	if waiting {
		question.answered <- result
	}
	c.mu.Unlock()
	asMessage := !waiting && message != ""
	if !asMessage || c.busy() {
		c.reportInteractionResolved(ctx, "chat.input.resolved", c.now())
	}
	if asMessage {
		return &ports.ChatInputAnswerMessage{Text: message}
	}
	return nil
}

func (c *Controller) reopenQuestion(requestID string, question *askQuestion) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.askQuestions[requestID] = question
}

func anyAnswerGiven(answers []askuser.Answer) bool {
	for _, answer := range answers {
		if len(answer.Answers) > 0 {
			return true
		}
	}
	return false
}

// closeAskQuestions closes the open ask_user questions when the user sends a
// message of their own instead of answering. A call still waiting is told the
// user skipped. Any message settles a question about a blocked report.
func (c *Controller) closeAskQuestions(ctx context.Context, msg ports.ChatUserMessage) {
	if strings.HasPrefix(msg.ClientMessageID, ports.ChatInputAnswerPrefix) {
		return
	}
	fromUser := domain.UserSentMessage(normalizeOrigin(msg.Origin), msg.SenderSessionID, msg.AuthoredByUser)
	c.mu.Lock()
	closed := make([]string, 0, len(c.askQuestions))
	for requestID, question := range c.askQuestions {
		if !fromUser && !strings.HasPrefix(requestID, domain.ReportQuestionPrefix) {
			continue
		}
		closed = append(closed, requestID)
		delete(c.askQuestions, requestID)
		if question.waiting {
			question.answered <- askuser.Response{Status: askuser.StatusSkipped, RequestID: requestID}
		}
	}
	c.mu.Unlock()
	detail, _ := json.Marshal(map[string]any{"action": ports.ChatInputActionCancel})
	for _, requestID := range closed {
		if err := c.store.ResolveApproval(ctx, c.conversation.ID, requestID, string(detail), c.now()); err != nil {
			c.log.Debug("close unanswered question failed", "session", c.sessionID, "request", requestID, "error", err)
		}
	}
	// Outside a running turn, the message's own turn reports the activity.
	if len(closed) > 0 && c.busy() {
		c.reportInteractionResolved(ctx, "chat.input.resolved", c.now())
	}
}

// AsksBetweenTurns reports a chat whose turn ended with a question the user has not answered.
func (s *Service) AsksBetweenTurns(id domain.SessionID) bool {
	c, err := s.Controller(id)
	if err != nil || c.busy() {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.askQuestions) > 0
}

// settleAskQuestionsAtTurnEnd stops routing answers to the ended turn's calls
// and reports whether a question is still open that the user was not told of.
func (c *Controller) settleAskQuestionsAtTurnEnd() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	unannounced := false
	for _, question := range c.askQuestions {
		question.waiting = false
		if !question.announced {
			question.announced = true
			unannounced = true
		}
	}
	return unannounced
}

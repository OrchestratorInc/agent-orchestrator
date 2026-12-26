package codexappserver

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/codexappserver/codexproto"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var _ ports.ChatInputResponder = (*conversation)(nil)

type parkedInput struct {
	params   codexproto.ToolRequestUserInputParams
	custom   map[string]string
	result   chan inputResult
	written  chan error
	resolved bool
}

type inputResult struct {
	reply userInputReply
	err   error
}

// inputReply carries a structured answer back to the connection, which reports
// the outcome of writing it to the app-server.
type inputReply struct {
	reply   userInputReply
	written chan error
}

func (r inputReply) payload() any { return r.reply }

func (r inputReply) replyWritten(err error) { r.written <- err }

type userInputAnswer struct {
	Answers []string `json:"answers"`
}

type userInputReply struct {
	Answers map[string]userInputAnswer `json:"answers"`
}

func parseUserInput(raw json.RawMessage) (*parkedInput, ports.ChatInputRequest, error) {
	var params codexproto.ToolRequestUserInputParams
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if err := decoder.Decode(&params); err != nil {
		return nil, ports.ChatInputRequest{}, errors.New("unsupported or malformed request_user_input payload")
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return nil, ports.ChatInputRequest{}, errors.New("malformed request_user_input payload")
	}
	if params.ThreadID == "" || params.TurnID == "" || params.ItemID == "" || len(params.Questions) == 0 {
		return nil, ports.ChatInputRequest{}, errors.New("request_user_input requires thread, turn, item and questions")
	}
	ids := make(map[string]bool, len(params.Questions))
	for _, question := range params.Questions {
		if question.IsSecret != nil && *question.IsSecret {
			return nil, ports.ChatInputRequest{}, errors.New("secret request_user_input is unsupported: answers cannot be safely stored in chat history")
		}
		if strings.TrimSpace(question.ID) == "" || strings.TrimSpace(question.Question) == "" || ids[question.ID] {
			return nil, ports.ChatInputRequest{}, errors.New("request_user_input requires unique nonempty question ids and question text")
		}
		ids[question.ID] = true
	}
	parked := &parkedInput{params: params, custom: make(map[string]string), result: make(chan inputResult, 1), written: make(chan error, 1)}
	properties := make(map[string]any)
	required := make([]string, 0, len(params.Questions))
	for index, question := range params.Questions {
		title := question.Header
		if strings.TrimSpace(title) == "" {
			title = question.Question
		}
		property := map[string]any{"type": "string", "title": title, "description": question.Question}
		if len(question.Options) > 0 {
			options := make([]any, 0, len(question.Options))
			labels := make(map[string]bool, len(question.Options))
			for _, option := range question.Options {
				if strings.TrimSpace(option.Label) == "" || labels[option.Label] {
					return nil, ports.ChatInputRequest{}, errors.New("request_user_input requires unique nonempty option labels")
				}
				labels[option.Label] = true
				options = append(options, map[string]any{"const": option.Label, "title": option.Label, "description": option.Description})
			}
			property["oneOf"] = options
		}
		properties[question.ID] = property
		if len(question.Options) > 0 && question.IsOther != nil && *question.IsOther {
			customID := fmt.Sprintf("codex_other_%d", index)
			for ids[customID] {
				customID += "_"
			}
			ids[customID] = true
			parked.custom[question.ID] = customID
			properties[customID] = map[string]any{
				"type": "string", "title": title + " — other answer or additional details",
				"description": question.Question,
			}
		} else {
			required = append(required, question.ID)
		}
	}
	return parked, ports.ChatInputRequest{
		Mode: ports.ChatInputModeForm, Message: params.Questions[0].Question,
		Schema: map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false},
	}, nil
}

func (c *conversation) requestUserInput(ctx context.Context, req serverRequest) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if c.disableNetwork {
		return nil, errors.New("background task does not permit approval or input requests")
	}
	requestID := rawID(req.ID)
	if requestID == "" {
		return nil, errors.New("server request carried no id")
	}
	parked, input, err := parseUserInput(req.Params)
	if err != nil {
		c.log.Warn("refusing invalid request_user_input payload", "request_id", requestID, "error", err)
		return nil, err
	}
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil, errConversationClosed
	}
	if c.pendingInputs[requestID] != nil || c.pending[requestID] != nil {
		c.mu.Unlock()
		return nil, errors.New("server request id is already pending")
	}
	if c.pendingInputs == nil {
		c.pendingInputs = make(map[string]*parkedInput)
	}
	c.pendingInputs[requestID] = parked
	c.mu.Unlock()
	c.emit(ports.ChatEvent{
		Kind: ports.ChatEventInputRequested, RequestID: requestID, ProviderItemID: requestID,
		ProviderTurnID: parked.params.TurnID, ActivityKind: domain.ActivityKindUserInput,
		ActivityStatus: domain.ActivityStatusPending, Summary: input.Message, Input: &input,
	})
	var deadline <-chan time.Time
	if wait, ok := inputDeadline(parked.params); ok {
		timer := time.NewTimer(wait)
		defer timer.Stop()
		deadline = timer.C
	}
	select {
	case result := <-parked.result:
		if result.err != nil {
			return nil, result.err
		}
		return inputReply{reply: result.reply, written: parked.written}, nil
	case <-deadline:
		err = errors.New("input request timed out without an answer")
	case <-ctx.Done():
		err = ctx.Err()
	}
	c.mu.Lock()
	if c.pendingInputs[requestID] != parked || parked.resolved {
		c.mu.Unlock()
		result := <-parked.result
		if result.err != nil {
			return nil, result.err
		}
		return inputReply{reply: result.reply, written: parked.written}, nil
	}
	delete(c.pendingInputs, requestID)
	c.mu.Unlock()
	c.emit(ports.ChatEvent{Kind: ports.ChatEventInputResolved, RequestID: requestID, Detail: []byte(`{"action":"cancel"}`)})
	parked.written <- err
	return nil, err
}

// inputDeadline is how long a question may stay open. Unlike an approval, it
// has no deadline of AO's own: it waits for an answer, Codex withdrawing it
// (Stop does this), or the conversation ending, as in Codex's own client. An
// expired form reaches the agent as an empty one, which reads as the user having
// answered nothing. Only a deadline Codex asks for is kept.
func inputDeadline(params codexproto.ToolRequestUserInputParams) (time.Duration, bool) {
	ms := params.AutoResolutionMs
	if ms == nil || *ms > uint64(math.MaxInt64/int64(time.Millisecond)) {
		return 0, false
	}
	return time.Duration(*ms) * time.Millisecond, true
}

// ResolveInput validates and answers one pending Codex question form.
func (c *conversation) ResolveInput(ctx context.Context, requestID string, response ports.ChatInputResponse) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	requestID = c.nativeID(requestID)
	if asked, err := c.resolveAsyncQuestion(requestID, response); asked {
		return err
	}
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return errConversationClosed
	}
	parked := c.pendingInputs[requestID]
	if parked == nil || parked.resolved {
		c.mu.Unlock()
		return ports.ErrChatRequestNotPending
	}
	reply, err := parked.reply(response)
	if err != nil {
		c.mu.Unlock()
		return errors.Errorf("%w: %w", ports.ErrChatDecisionNotOffered, err)
	}
	detail, err := json.Marshal(map[string]any{"action": response.Action, "content": response.Content})
	if err != nil {
		c.mu.Unlock()
		return errors.Errorf("encode input response: %w", err)
	}
	parked.resolved = true
	c.mu.Unlock()
	c.emit(ports.ChatEvent{
		Kind: ports.ChatEventInputResolved, RequestID: requestID, ProviderItemID: requestID,
		ProviderTurnID: parked.params.TurnID, ActivityKind: domain.ActivityKindUserInput,
		ActivityStatus: domain.ActivityStatusResolved, Detail: detail,
	})
	parked.result <- inputResult{reply: reply}
	select {
	case err := <-parked.written:
		return inputDeliveryError(err)
	case <-ctx.Done():
		// The write is independent of this wait and may still succeed; only a
		// result that is already available decides the outcome.
		select {
		case err := <-parked.written:
			return inputDeliveryError(err)
		default:
		}
		return errors.Errorf("%w: %w", ports.ErrChatReplyUnconfirmed, ctx.Err())
	}
}

func inputDeliveryError(err error) error {
	if err == nil {
		return nil
	}
	return errors.Errorf("%w: %w: %w", ports.ErrChatReplyUndelivered, ErrConnClosed, err)
}

func (p *parkedInput) reply(response ports.ChatInputResponse) (userInputReply, error) {
	reply := userInputReply{Answers: make(map[string]userInputAnswer)}
	switch response.Action {
	case ports.ChatInputActionCancel, ports.ChatInputActionDecline:
		if len(response.Content) != 0 {
			return reply, errors.New("cancelled or declined input must not contain answers")
		}
		return reply, nil
	case ports.ChatInputActionAccept:
	default:
		return reply, errors.New("unsupported input action")
	}
	known := make(map[string]bool)
	for _, question := range p.params.Questions {
		known[question.ID] = true
		answer := userInputAnswer{Answers: []string{}}
		if value, present := response.Content[question.ID]; present {
			text, ok := value.(string)
			if !ok {
				return reply, errors.New("answers must be strings")
			}
			if strings.TrimSpace(text) != "" {
				if len(question.Options) > 0 {
					offered := false
					for _, option := range question.Options {
						offered = offered || text == option.Label
					}
					if !offered {
						return reply, errors.New("answer is not an offered option")
					}
				} else {
					text = "user_note: " + text
				}
				answer.Answers = append(answer.Answers, text)
			}
		}
		if customID := p.custom[question.ID]; customID != "" {
			known[customID] = true
			if value, present := response.Content[customID]; present {
				text, ok := value.(string)
				if !ok {
					return reply, errors.New("other answers must be strings")
				}
				if strings.TrimSpace(text) != "" {
					answer.Answers = append(answer.Answers, "user_note: "+text)
				}
			}
		}
		if len(answer.Answers) == 0 {
			return reply, errors.New("each question requires an answer")
		}
		reply.Answers[question.ID] = answer
	}
	for name := range response.Content {
		if !known[name] {
			return reply, errors.New("answer contains an unknown question")
		}
	}
	return reply, nil
}

type asyncQuestion struct {
	parked         *parkedInput
	sending        bool
	attempt        int
	steerTurn      string
	steerDetail    []byte
	steerMessageID string
	steerAccepted  bool
	steerEchoed    bool
}

// parkAsyncQuestion turns a question Codex asked without waiting (an agent
// message carrying questions) into the same form a request_user_input asks. The
// question belongs to the session and can outlive its turn.
func (c *conversation) parkAsyncQuestion(n notification, threadID string) (ports.ChatEvent, bool) {
	if n.Method != codexproto.MethodItemCompleted || (threadID != "" && threadID != c.threadID) {
		return ports.ChatEvent{}, false
	}
	var p struct {
		ThreadID string `json:"threadId"`
		TurnID   string `json:"turnId"`
		Item     struct {
			Type      string `json:"type"`
			ID        string `json:"id"`
			Questions []struct {
				Title   string   `json:"title"`
				Options []string `json:"options"`
			} `json:"questions"`
		} `json:"item"`
	}
	if err := json.Unmarshal(n.Params, &p); err != nil || p.Item.Type != string(itemAgentMessage) || p.Item.ID == "" || len(p.Item.Questions) == 0 {
		return ports.ChatEvent{}, false
	}
	params := codexproto.ToolRequestUserInputParams{ThreadID: cmp.Or(p.ThreadID, c.threadID), TurnID: cmp.Or(p.TurnID, p.Item.ID), ItemID: p.Item.ID}
	parked := &parkedInput{params: params, custom: make(map[string]string)}
	properties := make(map[string]any)
	required := make([]string, 0, len(p.Item.Questions))
	for index, question := range p.Item.Questions {
		title := strings.TrimSpace(question.Title)
		if title == "" {
			return ports.ChatEvent{}, false
		}
		id := fmt.Sprintf("question_%d", index)
		asked := codexproto.ToolRequestUserInputQuestion{ID: id, Question: title}
		property := map[string]any{"type": "string", "title": title, "description": title}
		if len(question.Options) > 0 {
			options := make([]any, 0, len(question.Options))
			for _, option := range question.Options {
				asked.Options = append(asked.Options, codexproto.ToolRequestUserInputOption{Label: option})
				options = append(options, map[string]any{"const": option, "title": option})
			}
			property["oneOf"] = options
			custom := id + "_custom"
			parked.custom[id] = custom
			properties[custom] = map[string]any{
				"type": "string", "title": "Other",
				"_meta": map[string]any{"_askUserQuestionCustomAnswer": map[string]any{"questionId": id, "isCustomAnswer": true}},
			}
		} else {
			property["title"] = "Answer"
		}
		required = append(required, id)
		properties[id] = property
		parked.params.Questions = append(parked.params.Questions, asked)
	}
	input := ports.ChatInputRequest{
		Mode: ports.ChatInputModeForm, Message: parked.params.Questions[0].Question,
		Schema: map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false},
	}
	c.mu.Lock()
	if c.asyncQuestions == nil {
		c.asyncQuestions = make(map[string]*asyncQuestion)
	}
	c.asyncQuestions[p.Item.ID] = &asyncQuestion{parked: parked}
	c.mu.Unlock()
	return ports.ChatEvent{
		Kind: ports.ChatEventInputRequested, RequestID: p.Item.ID, ProviderItemID: p.Item.ID,
		ActivityKind: domain.ActivityKindUserInput, ActivityStatus: domain.ActivityStatusPending,
		Summary: input.Message, Input: &input,
	}, true
}

// resolveAsyncQuestion sends an accepted answer through the user message queue.
func (c *conversation) resolveAsyncQuestion(requestID string, response ports.ChatInputResponse) (bool, error) {
	c.mu.Lock()
	question := c.asyncQuestions[requestID]
	if question == nil {
		c.mu.Unlock()
		return false, nil
	}
	if question.sending {
		c.mu.Unlock()
		return true, ports.ErrChatRequestNotPending
	}
	reply, err := question.parked.reply(response)
	if err != nil {
		c.mu.Unlock()
		return true, errors.Errorf("%w: %w", ports.ErrChatDecisionNotOffered, err)
	}
	detail, _ := json.Marshal(map[string]any{"action": response.Action, "content": response.Content})
	if question.steerTurn != "" && !bytes.Equal(question.steerDetail, detail) {
		c.mu.Unlock()
		return true, errors.Errorf("%w: the previous answer's delivery is unconfirmed", ports.ErrChatDecisionNotOffered)
	}
	if response.AllowSteer && question.steerTurn == "" && c.activeTurn != "" && c.activeTurn == question.parked.params.TurnID {
		question.steerTurn = c.scopedID(c.activeTurn)
		question.steerDetail = detail
		question.steerMessageID = "question-steer:" + uuid.NewString()
	}
	steerTurn, attempt, steerID := question.steerTurn, question.attempt, question.steerMessageID
	if response.Action != ports.ChatInputActionAccept && steerTurn == "" {
		delete(c.asyncQuestions, requestID)
		c.mu.Unlock()
		detail, _ := json.Marshal(map[string]any{"action": response.Action})
		c.emitAsyncResolution(requestID, detail)
		return true, nil
	}
	question.sending = true
	c.mu.Unlock()
	text := "I skipped the question."
	if response.Action == ports.ChatInputActionAccept {
		text = asyncAnswerText(question.parked.params.Questions, reply)
	}
	return true, &ports.ChatInputAnswerMessage{
		Text: text, Attempt: attempt, SteerTurnID: steerTurn, SteerMessageID: steerID,
		FinishSend: func(err error) {
			c.mu.Lock()
			if c.asyncQuestions[requestID] != question {
				c.mu.Unlock()
				return
			}
			if err != nil {
				question.sending = false
				var rejection *rpcError
				var unwritten *unwrittenFrameError
				if errors.Is(err, ports.ErrChatReplyUndelivered) || errors.As(err, &rejection) || errors.As(err, &unwritten) {
					question.attempt++
					question.steerTurn, question.steerDetail, question.steerMessageID = "", nil, ""
					question.steerEchoed = false
				}
				c.mu.Unlock()
				return
			}
			if steerID != "" {
				question.steerAccepted = true
				if !question.steerEchoed {
					c.mu.Unlock()
					return
				}
			}
			delete(c.asyncQuestions, requestID)
			c.mu.Unlock()
			c.emitAsyncResolution(requestID, detail)
		},
	}
}

func (c *conversation) acknowledgeSteeredQuestion(n notification, threadID string) {
	if n.Method != codexproto.MethodItemCompleted || threadID != c.threadID {
		return
	}
	var event struct {
		TurnID string `json:"turnId"`
		Item   struct {
			Type     string `json:"type"`
			ClientID string `json:"clientId"`
		} `json:"item"`
	}
	if json.Unmarshal(n.Params, &event) != nil || event.Item.Type != string(itemUserMessage) ||
		!strings.HasPrefix(event.Item.ClientID, "question-steer:") {
		return
	}
	c.mu.Lock()
	for id, question := range c.asyncQuestions {
		if question.steerMessageID != event.Item.ClientID || question.steerTurn != c.scopedID(event.TurnID) {
			continue
		}
		question.steerEchoed = true
		if !question.steerAccepted {
			break
		}
		delete(c.asyncQuestions, id)
		detail := question.steerDetail
		c.mu.Unlock()
		c.emitAsyncResolution(id, detail)
		return
	}
	c.mu.Unlock()
}

func asyncAnswerText(questions []codexproto.ToolRequestUserInputQuestion, reply userInputReply) string {
	lines := make([]string, 0, len(questions))
	for _, question := range questions {
		answers := reply.Answers[question.ID].Answers
		for index, answer := range answers {
			answers[index] = strings.TrimPrefix(answer, "user_note: ")
		}
		answer := strings.Join(answers, "; ")
		if len(questions) == 1 {
			return answer
		}
		lines = append(lines, question.Question+" "+answer)
	}
	return strings.Join(lines, "\n")
}

// closeAsyncQuestions cancels unanswered questions when a human starts a turn.
func (c *conversation) closeAsyncQuestions() {
	c.mu.Lock()
	var unanswered []string
	for id, question := range c.asyncQuestions {
		if !question.sending {
			unanswered = append(unanswered, id)
			delete(c.asyncQuestions, id)
		}
	}
	c.mu.Unlock()
	for _, id := range unanswered {
		c.emitAsyncResolution(id, []byte(`{"action":"cancel"}`))
	}
}

func (c *conversation) emitAsyncResolution(id string, detail []byte) {
	c.emit(ports.ChatEvent{
		Kind: ports.ChatEventInputResolved, RequestID: id, ProviderItemID: id,
		ActivityKind: domain.ActivityKindUserInput, ActivityStatus: domain.ActivityStatusResolved, Detail: detail,
	})
}

package codexappserver

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/codexreader"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/codexappserver/codexproto"
)

var _ ports.ChatInputResponder = (*conversation)(nil)

type parkedInput struct {
	codexreader.Form
	result   chan inputResult
	written  chan error
	resolved bool
}

func newParkedInput(form codexreader.Form) *parkedInput {
	return &parkedInput{Form: form, result: make(chan inputResult, 1), written: make(chan error, 1)}
}

type inputResult struct {
	reply codexreader.FormReply
	err   error
}

// inputReply carries a structured answer back to the connection, which reports
// the outcome of writing it to the app-server.
type inputReply struct {
	reply   codexreader.FormReply
	written chan error
}

func (r inputReply) payload() any { return r.reply }

func (r inputReply) replyWritten(err error) { r.written <- err }

func (c *conversation) requestUserInput(ctx context.Context, req serverRequest) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if c.disableNetwork && (c.host == nil || c.host.Ask == nil) {
		return nil, errors.New("background task does not permit approval or input requests")
	}
	requestID := codexreader.RawID(req.ID)
	if requestID == "" {
		return nil, errors.New("server request carried no id")
	}
	parse := codexreader.ParseForm
	if c.host != nil && c.host.Ask != nil {
		parse = codexreader.ParseAnyForm
	}
	form, err := parse(req.Params)
	if err != nil {
		c.log.Warn("refusing invalid request_user_input payload", "request_id", requestID, "error", err)
		return nil, err
	}
	if c.host != nil && c.host.Ask != nil {
		native := form
		if len(req.NativeParams) > 0 {
			native, err = parse(req.NativeParams)
			if err != nil {
				return nil, err
			}
		}
		if len(req.NativeParams) > 0 {
			properties, _ := form.Input.Schema["properties"].(map[string]any)
			for i, question := range form.Params.Questions {
				labels := make(map[string]bool, len(question.Options))
				repeated := false
				for _, option := range question.Options {
					repeated = repeated || labels[option.Label]
					labels[option.Label] = true
				}
				if !repeated {
					continue
				}
				property, _ := properties[question.ID].(map[string]any)
				choices, _ := property["oneOf"].([]any)
				for j := range question.Options {
					id := fmt.Sprintf("ao-choice:%d", j)
					form.Params.Questions[i].Options[j].Label = id
					choice, _ := choices[j].(map[string]any)
					choice["const"] = id
				}
			}
		}
		if wait, ok := inputDeadline(native.Params); ok {
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, wait)
			defer cancel()
		}
		response, err := c.host.Ask(ctx, form.Input)
		if err != nil {
			return nil, err
		}
		reply, _ := form.Reply(response)
		if len(req.NativeParams) > 0 {
			answers := make(map[string]codexreader.FormAnswer, len(reply.Answers))
			for i, question := range form.Params.Questions {
				if i >= len(native.Params.Questions) {
					break
				}
				answer, present := reply.Answers[question.ID]
				if !present {
					continue
				}
				original := native.Params.Questions[i]
				selected, _ := response.Content[question.ID].(string)
				for k, option := range question.Options {
					if selected == option.Label && k < len(original.Options) && len(answer.Answers) > 0 {
						answer.Answers[0] = original.Options[k].Label
						break
					}
				}
				answers[original.ID] = answer
			}
			reply.Answers = answers
		}
		return reply, nil
	}
	parked := newParkedInput(form)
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
	questionText := ""
	if c.host != nil {
		questionText = form.Text()
	}
	c.emit(ports.ChatEvent{
		Kind: ports.ChatEventInputRequested, RequestID: requestID, ProviderItemID: requestID,
		ProviderTurnID: parked.Params.TurnID, ActivityKind: domain.ActivityKindUserInput,
		ActivityStatus: domain.ActivityStatusPending, Summary: form.Input.Message, Text: questionText, Input: &form.Input,
	})
	var deadline <-chan time.Time
	if wait, ok := inputDeadline(parked.Params); ok {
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
	reply, err := parked.Reply(response)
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
		ProviderTurnID: parked.Params.TurnID, ActivityKind: domain.ActivityKindUserInput,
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
	if threadID != "" && threadID != c.threadID {
		return ports.ChatEvent{}, false
	}
	form, ok := codexreader.ParseAsyncForm(n)
	if !ok {
		return ports.ChatEvent{}, false
	}

	id := form.Params.ItemID
	c.mu.Lock()
	if c.asyncQuestions == nil {
		c.asyncQuestions = make(map[string]*asyncQuestion)
	}
	c.asyncQuestions[id] = &asyncQuestion{parked: newParkedInput(form)}
	c.mu.Unlock()
	questionText := ""
	if c.host != nil {
		questionText = form.Text()
	}
	return ports.ChatEvent{
		Kind: ports.ChatEventInputRequested, RequestID: id, ProviderItemID: id,
		ActivityKind: domain.ActivityKindUserInput, ActivityStatus: domain.ActivityStatusPending,
		Summary: form.Input.Message, Text: questionText, Input: &form.Input,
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
	reply, err := question.parked.Reply(response)
	if err != nil {
		c.mu.Unlock()
		return true, errors.Errorf("%w: %w", ports.ErrChatDecisionNotOffered, err)
	}
	detail, _ := json.Marshal(map[string]any{"action": response.Action, "content": response.Content})
	if question.steerTurn != "" && !bytes.Equal(question.steerDetail, detail) {
		c.mu.Unlock()
		return true, errors.Errorf("%w: the previous answer's delivery is unconfirmed", ports.ErrChatDecisionNotOffered)
	}
	if response.AllowSteer && question.steerTurn == "" && c.activeTurn != "" && c.activeTurn == question.parked.Params.TurnID {
		question.steerTurn = c.scopedID(c.activeTurn)
		question.steerDetail = detail
		question.steerMessageID = ports.ChatInputAnswerPrefix + "question-steer:" + uuid.NewString()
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
		text = question.parked.AnswerText(reply)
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
				} else if steerID != "" && question.steerEchoed {
					delete(c.asyncQuestions, requestID)
					c.mu.Unlock()
					c.emitAsyncResolution(requestID, detail)
					return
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
	if json.Unmarshal(n.Params, &event) != nil || event.Item.Type != string(codexproto.ThreadItemTypeUserMessage) ||
		!strings.HasPrefix(event.Item.ClientID, ports.ChatInputAnswerPrefix+"question-steer:") {
		return
	}
	c.mu.Lock()
	for id, question := range c.asyncQuestions {
		if question.steerMessageID != event.Item.ClientID || question.steerTurn != c.scopedID(event.TurnID) {
			continue
		}
		question.steerEchoed = true
		if question.sending && !question.steerAccepted {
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

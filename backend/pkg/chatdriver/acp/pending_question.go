package acp

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

const (
	defaultPendingQuestionDelay = 2 * time.Second
	skippedQuestionPrompt       = "The user skipped your ask_question prompt. Continue without an answer or ask in plain text if needed."
)

type pendingQuestion struct {
	Question      string
	Options       []string
	IsMultiSelect bool
}

type pendingQuestionState struct {
	toolCallID string
	turnID     string
	timer      *time.Timer
	cancel     context.CancelFunc
}

type questionContinuation struct {
	turnID string
	prompt string
}

func (c *conversation) beginNativeElicitation() {
	c.mu.Lock()
	c.elicitationActive = true
	pending := c.cancelPendingQuestionLocked()
	c.mu.Unlock()
	stopPendingQuestion(pending)
}

func (c *conversation) endNativeElicitation() {
	c.mu.Lock()
	c.elicitationActive = false
	c.mu.Unlock()
}

func (c *conversation) cancelPendingQuestionLocked() *pendingQuestionState {
	pending := c.pendingQuestion
	c.pendingQuestion = nil
	c.questionContinuation = nil
	return pending
}

func stopPendingQuestion(pending *pendingQuestionState) {
	if pending == nil {
		return
	}
	if pending.timer != nil {
		pending.timer.Stop()
	}
	if pending.cancel != nil {
		pending.cancel()
	}
}

func (c *conversation) observePendingQuestion(turnID string, tool *toolState) {
	if !c.pendingQuestionFallback || tool == nil || turnID == "" {
		return
	}
	if tool.status != acpsdk.ToolCallStatusPending {
		c.mu.Lock()
		var toStop *pendingQuestionState
		if c.pendingQuestion != nil && c.pendingQuestion.toolCallID == tool.id {
			toStop = c.pendingQuestion
			c.pendingQuestion = nil
		}
		c.mu.Unlock()
		stopPendingQuestion(toStop)
		return
	}
	if len(extractPendingQuestions(tool)) == 0 {
		return
	}

	c.mu.Lock()
	if c.closed || c.detaching || c.activeTurn != turnID || c.elicitationActive ||
		(c.interrupt != nil && c.interrupt.turnID == turnID) {
		c.mu.Unlock()
		return
	}
	if c.pendingQuestion != nil && c.pendingQuestion.toolCallID == tool.id {
		c.mu.Unlock()
		return
	}
	previous := c.pendingQuestion
	delay := c.pendingQuestionDelay
	if delay <= 0 {
		delay = defaultPendingQuestionDelay
	}
	ctx, cancel := context.WithCancel(context.Background())
	state := &pendingQuestionState{
		toolCallID: tool.id,
		turnID:     turnID,
		cancel:     cancel,
	}
	state.timer = time.AfterFunc(delay, func() {
		c.runPendingQuestionFallback(ctx, turnID, tool.id)
	})
	c.pendingQuestion = state
	c.mu.Unlock()
	stopPendingQuestion(previous)
}

func (c *conversation) runPendingQuestionFallback(
	ctx context.Context,
	turnID string,
	toolCallID string,
) {
	c.mu.Lock()
	active := !c.closed && !c.detaching && c.activeTurn == turnID && !c.elicitationActive &&
		c.pendingQuestion != nil && c.pendingQuestion.toolCallID == toolCallID &&
		(c.interrupt == nil || c.interrupt.turnID != turnID)
	var questions []pendingQuestion
	if active {
		if tool := c.tools[toolCallID]; tool != nil && tool.status == acpsdk.ToolCallStatusPending {
			questions = extractPendingQuestions(tool)
		}
	}
	c.mu.Unlock()
	if !active || len(questions) == 0 {
		return
	}

	inputReq := pendingQuestionsToChatInputRequest(questions)
	response, err := c.requestInputWithMode(ctx, "", inputReq, true)

	c.mu.Lock()
	if c.closed || c.detaching || c.elicitationActive || c.activeTurn != turnID ||
		(c.interrupt != nil && c.interrupt.turnID == turnID) || ctx.Err() != nil {
		if c.pendingQuestion != nil && c.pendingQuestion.toolCallID == toolCallID {
			c.pendingQuestion = nil
		}
		c.mu.Unlock()
		return
	}
	continuation := ""
	switch {
	case err == nil && response.Action == ports.ChatInputActionAccept:
		continuation = formatPendingQuestionAnswers(questions, response.Content)
	case err == nil && response.Action == ports.ChatInputActionDecline:
		continuation = skippedQuestionPrompt
	}
	if continuation != "" {
		c.questionContinuation = &questionContinuation{turnID: turnID, prompt: continuation}
	}
	sessionID := c.sessionID
	c.mu.Unlock()

	cancelCtx, cancelTimeout := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelTimeout()
	cancelErr := c.conn.Cancel(cancelCtx, acpsdk.CancelNotification{SessionId: acpsdk.SessionId(sessionID)})

	c.mu.Lock()
	if c.pendingQuestion != nil && c.pendingQuestion.toolCallID == toolCallID {
		c.pendingQuestion = nil
	}
	c.mu.Unlock()
	if cancelErr != nil {
		c.log.Warn("ACP pending question fallback failed to cancel hung prompt", "turn", turnID, "err", cancelErr)
		c.emit(ports.ChatEvent{
			Kind:           ports.ChatEventError,
			ProviderTurnID: turnID,
			Err:            errors.Errorf("cancel pending ask_question: %w", cancelErr),
		})
	}
}

func (c *conversation) runQuestionContinuation(
	ctx context.Context,
	turnID string,
	sessionID string,
	eventID string,
	promptText string,
) {
	if ctx == nil {
		ctx = context.Background()
	}

	c.mu.Lock()
	interrupted := c.closed || c.detaching || c.elicitationActive || c.activeTurn != turnID ||
		(c.interrupt != nil && c.interrupt.turnID == turnID)
	replacesPending := c.proc != nil && c.proc.acpState != nil && c.proc.acpState.ReplacesPendingResult
	c.mu.Unlock()
	if interrupted {
		resp := acpsdk.PromptResponse{StopReason: acpsdk.StopReasonCancelled}
		if eventID != "" {
			resp.Meta = map[string]any{persistenthost.ACPEventIDMetaKey: eventID}
		}
		c.finishTurnPrompt(turnID, 0, resp, nil)
		return
	}

	messageID := uuid.NewString()
	req := acpsdk.PromptRequest{
		SessionId: acpsdk.SessionId(sessionID),
		MessageId: &messageID,
		Prompt:    []acpsdk.ContentBlock{acpsdk.TextBlock(promptText)},
	}
	if eventID != "" && c.proc != nil && c.proc.terminate != nil {
		if replacesPending {
			req.Meta = map[string]any{persistenthost.ACPReplacePendingResultMetaKey: eventID}
		} else {
			ackCtx, ackCancel := context.WithTimeout(context.Background(), 5*time.Second)
			err := c.conn.NotifyExtension(ackCtx, persistenthost.ACPPromptAckMethod, map[string]string{
				"eventId": eventID,
			})
			ackCancel()
			if err != nil {
				c.finishTurnPrompt(turnID, 0, acpsdk.PromptResponse{}, errors.Errorf("acknowledge cancelled question prompt: %w", err))
				return
			}
		}
	}
	if c.promptErrorTracker != nil {
		c.promptErrorTracker.PromptStarted()
	}
	resp, err := c.conn.Prompt(ctx, req)
	if c.promptReturned != nil {
		c.promptReturned(0)
	}
	c.finishTurnPrompt(turnID, 0, resp, err)
}

func extractPendingQuestions(tool *toolState) []pendingQuestion {
	if tool == nil || !strings.Contains(strings.ToLower(tool.title), "ask_question") {
		return nil
	}
	raw, ok := tool.rawInput.(map[string]any)
	if !ok {
		return nil
	}
	items, ok := toMapSlice(raw["questions"])
	if !ok {
		return nil
	}
	questions := make([]pendingQuestion, 0, len(items))
	for _, item := range items {
		qText, _ := item["question"].(string)
		qText = strings.TrimSpace(qText)
		if qText == "" {
			continue
		}
		multi, _ := item["is_multi_select"].(bool)
		if !multi {
			multi, _ = item["multiSelect"].(bool)
		}
		options := extractPendingQuestionOptions(item["options"])
		if len(options) == 0 {
			continue
		}
		questions = append(questions, pendingQuestion{
			Question:      qText,
			Options:       options,
			IsMultiSelect: multi,
		})
	}
	return questions
}

func extractPendingQuestionOptions(raw any) []string {
	switch values := raw.(type) {
	case []string:
		out := make([]string, 0, len(values))
		for _, v := range values {
			if s := strings.TrimSpace(v); s != "" {
				out = append(out, s)
			}
		}
		return out
	case []any:
		out := make([]string, 0, len(values))
		for _, v := range values {
			switch opt := v.(type) {
			case string:
				if s := strings.TrimSpace(opt); s != "" {
					out = append(out, s)
				}
			case map[string]any:
				label, _ := opt["label"].(string)
				if label == "" {
					label, _ = opt["text"].(string)
				}
				if s := strings.TrimSpace(label); s != "" {
					out = append(out, s)
				}
			}
		}
		return out
	default:
		return nil
	}
}

func pendingQuestionsToChatInputRequest(questions []pendingQuestion) ports.ChatInputRequest {
	properties := make(map[string]any, len(questions)*2)
	for i, q := range questions {
		n := i + 1
		choices := make([]any, 0, len(q.Options))
		for j, opt := range q.Options {
			choices = append(choices, map[string]any{
				"const": strconv.Itoa(j + 1),
				"title": opt,
			})
		}
		prop := map[string]any{"title": q.Question}
		if q.IsMultiSelect {
			prop["type"] = "array"
			prop["items"] = map[string]any{"anyOf": choices}
		} else {
			prop["type"] = "string"
			prop["oneOf"] = choices
		}
		properties[fmt.Sprintf("q%d", n)] = prop
		properties[fmt.Sprintf("q%d_other", n)] = map[string]any{
			"type":        "string",
			"title":       "Other",
			"description": "Optional free-form answer to: " + q.Question,
		}
	}
	message := "The agent has a question."
	if len(questions) > 1 {
		message = fmt.Sprintf("The agent has %d questions.", len(questions))
	}
	return ports.ChatInputRequest{
		Mode:    ports.ChatInputModeForm,
		Message: message,
		Schema:  map[string]any{"type": "object", "properties": properties},
	}
}

func formatPendingQuestionAnswers(questions []pendingQuestion, content map[string]any) string {
	var lines []string
	for i, q := range questions {
		n := i + 1
		var answers []string
		if raw, ok := content[fmt.Sprintf("q%d", n)]; ok {
			switch v := raw.(type) {
			case string:
				if label := resolveOptionLabel(q.Options, v); label != "" {
					answers = append(answers, label)
				}
			case []any:
				for _, item := range v {
					if s, ok := item.(string); ok {
						if label := resolveOptionLabel(q.Options, s); label != "" {
							answers = append(answers, label)
						}
					}
				}
			case []string:
				for _, s := range v {
					if label := resolveOptionLabel(q.Options, s); label != "" {
						answers = append(answers, label)
					}
				}
			}
		}
		if other, _ := content[fmt.Sprintf("q%d_other", n)].(string); strings.TrimSpace(other) != "" {
			if q.IsMultiSelect {
				answers = append(answers, strings.TrimSpace(other))
			} else {
				answers = []string{strings.TrimSpace(other)}
			}
		}
		if len(answers) > 0 {
			lines = append(lines, fmt.Sprintf("- %s: %s", q.Question, strings.Join(answers, ", ")))
		}
	}
	if len(lines) == 0 {
		return skippedQuestionPrompt
	}
	return "The user answered your ask_question prompt:\n" + strings.Join(lines, "\n") + "\n\nContinue from where you left off."
}

func resolveOptionLabel(options []string, value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return ""
	}
	if idx, err := strconv.Atoi(value); err == nil && idx >= 1 && idx <= len(options) {
		return options[idx-1]
	}
	return value
}

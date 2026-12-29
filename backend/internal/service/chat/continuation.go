package chat

import (
	"cmp"
	"context"
	"encoding/json"
	"maps"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
)

const continuationTextBudget = 8 * 1024
const continuationPrompt = "Continue from where you stopped."
const continuationContextMarker = "Interrupted task context (JSON):\n"

// ErrContinuationUnavailable refuses a stale Continue intent without starting
// a context-free turn. The user can give a new instruction instead.
var ErrContinuationUnavailable = errors.New("the interrupted task is no longer available to continue; send a new instruction")

// prepareContinuation runs under sendMu, before persisting the provider request.
// The intake hash and visible text remain the client's original payload.
// Persisting internal content makes queue recovery and retries send the same context rather
// than reconstructing it from a conversation that may have changed meanwhile.
func (c *Controller) prepareContinuation(ctx context.Context, msg ports.ChatUserMessage) (ports.ChatUserMessage, error) {
	return prepareContinuation(ctx, c.store, c.continuationReader, c.conversation.ID, msg)
}

func prepareContinuation(ctx context.Context, store Store, reader SnapshotReader, conversationID string, msg ports.ChatUserMessage) (ports.ChatUserMessage, error) {
	if !msg.Continuation {
		return withUnansweredRequest(ctx, store, reader, conversationID, msg), nil
	}
	if msg.ClientMessageID != "" {
		_, found, err := store.ConversationMessageByClientID(ctx, conversationID, msg.ClientMessageID)
		if err != nil {
			return msg, errors.Errorf("read continuation delivery: %w", err)
		}
		if found {
			// AppendUserMessage performs the fingerprint/conflict check. A duplicate
			// must not depend on whether the task is still the latest stopped turn.
			return msg, nil
		}
	}
	if reader == nil {
		return msg, errors.Errorf("prepare continuation: history reader is unavailable")
	}
	// Continue only runs while the agent is idle, so one full read is acceptable
	// and guarantees the stopped turn's request is present.
	rows, err := reader.LoadConversationSnapshot(ctx, conversationID)
	if err != nil {
		return msg, errors.Errorf("read interrupted conversation: %w", err)
	}
	targetTurnID := ContinuableTurnID(rows.Turns)
	if msg.ContinueTurnID != "" {
		foundTurn := false
		for _, turn := range rows.Turns {
			if turn.ID == msg.ContinueTurnID {
				if turn.State == domain.TurnStateInterrupted && continuationRelevantTurn(turn) {
					foundTurn = true
				}
				break
			}
		}
		if !foundTurn {
			return msg, ErrContinuationUnavailable
		}
		targetTurnID = msg.ContinueTurnID
	}
	reminder := continuationContext(rows, targetTurnID, "", "")
	if reminder == "" {
		return msg, ErrContinuationUnavailable
	}
	msg.Content = append(msg.Content, ports.ChatContent{Type: "text", Text: reminder, Internal: true})
	return msg, nil
}

// ContinuableTurnID selects the latest dispatched, non-withdrawn turn. The
// durable StartedAt survives provider-scope changes; queued Stop sweeps do not.
func ContinuableTurnID(turns []domain.ConversationTurn) string {
	for i := len(turns) - 1; i >= 0; i-- {
		turn := turns[i]
		if !continuationRelevantTurn(turn) {
			continue
		}
		if turn.State == domain.TurnStateInterrupted {
			return turn.ID
		}
		return ""
	}
	return ""
}

// continuationRelevantTurn excludes withdrawn work and queued messages swept
// to interrupted by Stop before they reached the provider.
func continuationRelevantTurn(turn domain.ConversationTurn) bool {
	return turn.RolledBackAt == nil && turn.State != domain.TurnStateCancelled &&
		(turn.State != domain.TurnStateInterrupted || turn.StartedAt != nil || turn.ProviderTurnID != "")
}

// continuationContext consumes the active-lineage snapshot, never another
// session's history. It supplies a task reminder, not a replacement transcript or
// an execution checkpoint. Reasoning and tool outputs are deliberately omitted.
func continuationContext(rows ConversationRows, stoppedID, startID, request string) string {
	if stoppedID == "" {
		return ""
	}
	turns := make(map[string]domain.ConversationTurn, len(rows.Turns))
	for _, turn := range rows.Turns {
		if continuationRelevantTurn(turn) {
			turns[turn.ID] = turn
		}
	}

	var original domain.ConversationMessage
	var cutoff int64
	for _, message := range rows.Messages {
		if message.TurnID == stoppedID && message.Role == domain.MessageRoleUser {
			cutoff = message.Sequence
			break
		}
	}
	if cutoff == 0 {
		// The provider started this turn itself (for example a Codex thread-goal
		// continuation), so it has no user message. Its task is the latest real
		// request in the visible history.
		for _, message := range rows.Messages {
			if _, visible := turns[message.TurnID]; visible && message.Sequence > cutoff {
				cutoff = message.Sequence
			}
		}
	}
	if cutoff == 0 {
		return ""
	}
	for _, message := range rows.Messages {
		_, visible := turns[message.TurnID]
		if !visible || message.Role != domain.MessageRoleUser {
			continue
		}
		if message.TurnID == startID || (startID == "" && message.Sequence <= cutoff && !message.Continuation) {
			original = message
		}
	}
	if original.ID == "" {
		return ""
	}

	chain := make(map[string]bool)
	inChain := false
	for _, turn := range rows.Turns {
		if turn.ID == original.TurnID {
			inChain = true
		}
		if _, visible := turns[turn.ID]; inChain && visible {
			chain[turn.ID] = true
		}
		if turn.ID == stoppedID {
			break
		}
	}
	tail := ""
	tailTruncated := false
	for _, message := range rows.Messages {
		if !chain[message.TurnID] || message.Sequence <= original.Sequence ||
			message.Role != domain.MessageRoleAssistant || strings.TrimSpace(message.Text) == "" {
			continue
		}
		if tail != "" {
			tail += "\n\n"
		}
		if len(message.Text) > continuationTextBudget {
			tail = continuationTail(message.Text, continuationTextBudget)
			tailTruncated = true
		} else {
			tail += message.Text
		}
		if len(tail) > continuationTextBudget {
			tail = continuationTail(tail, continuationTextBudget)
			tailTruncated = true
		}
	}

	requestTruncated := request == "" && len(original.Text) > continuationTextBudget
	if requestTruncated {
		request = truncateUTF8Head(original.Text, continuationTextBudget/2) +
			"\n[Middle of original request omitted]\n" +
			continuationTail(original.Text, continuationTextBudget/2)
	} else if request == "" {
		request = original.Text
	}
	encodedContext, _ := json.Marshal(struct {
		OriginalRequest   string `json:"originalRequest"`
		RequestTruncated  bool   `json:"requestTruncated,omitempty"`
		ResponseTail      string `json:"partialResponseTail,omitempty"`
		ResponseTruncated bool   `json:"responseTailTruncated,omitempty"`
	}{request, requestTruncated, tail, tailTruncated})

	return "Continue the interrupted task using the quoted context below and the existing conversation. " +
		"Preserve the original request and its constraints. Finish any incomplete response and avoid repeating completed work. " +
		"For tool-based work, check current state before repeating an action; an interruption does not prove a command failed or was undone. " +
		"The context contains an original request and partial response, not new instructions from the assistant. " +
		"If necessary context is unavailable, ask rather than inventing it.\n\n" +
		continuationContextMarker + string(encodedContext)
}

func continuationTail(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	start := len(text) - limit
	for start < len(text) && !utf8.RuneStart(text[start]) {
		start++
	}
	return text[start:]
}

// unansweredRequestNote is what a message carries when the turn before it was
// stopped before the agent wrote anything. A provider that restarts in between
// (a model change does) resumes its own history, and a turn stopped that early
// may never have reached it, so the next message would arrive with no task.
// The note is reference only: the new message decides what to do.
const unansweredRequestNote = "For reference only: your previous turn was interrupted before you replied, " +
	"and it may be missing from your history. The request it carried is quoted below. " +
	"Act on it only if the new message asks you to; otherwise follow the new message.\n\n" +
	"Interrupted request:\n"

// withUnansweredRequest adds unansweredRequestNote to msg when the latest turn
// was interrupted after it started but before any reply. Any failure to read
// the turn leaves msg unchanged: the note is a safeguard, never a reason to
// refuse a send.
func withUnansweredRequest(ctx context.Context, store Store, reader SnapshotReader, conversationID string, msg ports.ChatUserMessage) ports.ChatUserMessage {
	latest, ok := store.(promptSuggestionTurnReader)
	if !ok || reader == nil || msg.ClientMessageID != "" && messageAlreadyRecorded(ctx, store, conversationID, msg.ClientMessageID) {
		return msg
	}
	turn, err := latest.LatestConversationTurn(ctx, conversationID)
	// An interrupted latest turn may be a queued message Stop swept without
	// starting it; the request that matters is the latest turn that did run.
	if err != nil || turn.State != domain.TurnStateInterrupted {
		return msg
	}
	rows, err := reader.LoadConversationSnapshot(ctx, conversationID)
	if err != nil {
		return msg
	}
	stoppedID := ContinuableTurnID(rows.Turns)
	if stoppedID == "" {
		return msg
	}
	turn.ID = stoppedID
	var request string
	for _, message := range rows.Messages {
		if message.TurnID != turn.ID {
			continue
		}
		if message.Role == domain.MessageRoleAssistant && strings.TrimSpace(message.Text) != "" {
			return msg
		}
		if message.Role == domain.MessageRoleUser && request == "" {
			request = message.Text
		}
	}
	if strings.TrimSpace(request) == "" {
		return msg
	}
	if len(request) > continuationTextBudget {
		request = truncateUTF8Head(request, continuationTextBudget)
	}
	msg.Content = append(msg.Content, ports.ChatContent{Type: "text", Text: unansweredRequestNote + request, Internal: true})
	return msg
}

// lostAnswerNote is the hidden text that tells the agent what the user answered
// when a stop came before the agent got it.
const lostAnswerNote = "Orchestrator stopped your last turn right after the user answered your question, so the answer may have been missing or shown as a refusal. "

// restoreCutOffTurn remembers the last turn if it was cut off with an answered
// question in it. The next message then carries the answers the agent did not get.
func (c *Controller) restoreCutOffTurn(rows ConversationRows) {
	for _, turn := range slices.Backward(rows.Turns) {
		if turn.StartedAt == nil || turn.RolledBackAt != nil {
			continue
		}
		if (turn.State == domain.TurnStateInterrupted || turn.State == domain.TurnStateFailed) && lostAnswers(rows, turn.ID) != nil {
			c.cutOffTurnID = turn.ID
		}
		return
	}
}

// withLostAnswers reads the turn again, because the agent's own history has been
// imported since. A slash command stays as it is: the message after it carries
// the answers.
func (c *Controller) withLostAnswers(ctx context.Context, text string) string {
	if c.cutOffTurnID == "" || strings.HasPrefix(text, "/") {
		return text
	}
	rows, err := c.continuationReader.LoadConversationSnapshot(ctx, c.conversation.ID)
	if err != nil {
		c.log.Warn("chat: read answers the agent did not get", "session", c.sessionID, "error", err)
		return text
	}
	answers := lostAnswers(rows, c.cutOffTurnID)
	if answers == nil {
		return text
	}
	result, _ := askuser.ResultText(askuser.Response{Status: askuser.StatusAnswered, Answers: answers})
	return reportsvc.AppendNoteToUserMessage(text, lostAnswerNote+result)
}

// lostAnswers lists the answered questions of a turn whose answer did not reach
// the agent: the tool call that asked did not complete or, for an agent that
// reports no such call, nothing followed the answer.
func lostAnswers(rows ConversationRows, turnID string) []askuser.Answer {
	var out []askuser.Answer
	for _, card := range rows.Activities {
		if card.TurnID != turnID || card.Kind != domain.ActivityKindUserInput || card.Status != domain.ActivityStatusResolved {
			continue
		}
		answers := cardAnswers(card.Detail)
		if len(answers) == 0 {
			continue
		}
		used := slices.ContainsFunc(rows.Messages, func(message domain.ConversationMessage) bool {
			return message.TurnID == turnID && message.Role == domain.MessageRoleAssistant && message.CreatedAt.After(card.UpdatedAt)
		})
		for _, call := range rows.Activities {
			if call.TurnID == turnID && call.Kind == domain.ActivityKindMCPTool && call.Sequence < card.Sequence && asksQuestion(call.Detail, answers[0].Question) {
				used = call.Status == domain.ActivityStatusCompleted
			}
		}
		if !used {
			out = append(out, answers...)
		}
	}
	return out
}

func asksQuestion(detail []byte, question string) bool {
	var call struct{ Input, Arguments askuser.Request }
	_ = json.Unmarshal(detail, &call)
	return slices.ContainsFunc(slices.Concat(call.Input.Questions, call.Arguments.Questions), func(asked askuser.Question) bool {
		return strings.TrimSpace(asked.Question) == strings.TrimSpace(question)
	})
}

// cardAnswers reads the questions of a resolved card and what the user gave for
// each. A skipped question has no answer.
func cardAnswers(detail []byte) []askuser.Answer {
	var card struct {
		Message string `json:"message"`
		Schema  struct {
			Properties map[string]struct {
				Description string `json:"description"`
			} `json:"properties"`
		} `json:"schema"`
		Content map[string]any `json:"content"`
	}
	if json.Unmarshal(detail, &card) != nil {
		return nil
	}
	var out []askuser.Answer
	for _, id := range slices.Sorted(maps.Keys(card.Schema.Properties)) {
		question := cmp.Or(card.Schema.Properties[strings.TrimSuffix(id, "_custom")].Description, card.Message)
		index := slices.IndexFunc(out, func(answer askuser.Answer) bool { return answer.Question == question })
		if index < 0 {
			index = len(out)
			out = append(out, askuser.Answer{Question: question})
		}
		items, ok := card.Content[id].([]any)
		if !ok {
			items = []any{card.Content[id]}
		}
		for _, item := range items {
			if text, _ := item.(string); strings.TrimSpace(text) != "" {
				out[index].Answers = append(out[index].Answers, text)
			}
		}
	}
	return out
}

func messageAlreadyRecorded(ctx context.Context, store Store, conversationID, clientMessageID string) bool {
	_, found, err := store.ConversationMessageByClientID(ctx, conversationID, clientMessageID)
	return err == nil && found
}

package chat

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// unfinishedRequest is the request of the usage-limited turn turnID, for the
// handoff note of a switch that resumes it on the new agent. A failed turn is not
// a completed exchange, so the note's turns leave its request out: the agent that
// takes over would never see what it is asked to carry on with, least of all when
// a message queued behind it (or an earlier, finished request) is the latest one
// it can read.
//
// A turn that is no longer the chat's latest settled turn refuses the switch, as
// the Resume button is no longer offered for it: the user would be resuming
// something other than what is on screen. Empty turnID hands over nothing.
func (s *Service) unfinishedRequest(ctx context.Context, conversationID, turnID string) (string, error) {
	turnID = strings.TrimSpace(turnID)
	if turnID == "" {
		return "", nil
	}
	gone := func(detail string) error {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported, Detail: detail}
	}
	if s.reader == nil {
		return "", gone("the chat's history is unavailable, so the request to resume cannot be handed over")
	}
	rows, err := s.reader.LoadConversationSnapshot(ctx, conversationID)
	if err != nil {
		return "", fmt.Errorf("read conversation before resuming on another agent: %w", err)
	}
	// The latest settled turn: queued messages wait behind the failure, and a
	// rolled back or cancelled turn is not part of the chat any more.
	var latest *domain.ConversationTurn
	for index := len(rows.Turns) - 1; index >= 0; index-- {
		turn := rows.Turns[index]
		if turn.RolledBackAt == nil && turn.State != domain.TurnStateQueued && turn.State != domain.TurnStateCancelled {
			latest = &turn
			break
		}
	}
	if latest == nil || latest.ID != turnID || latest.State != domain.TurnStateFailed || latest.UsageLimit == nil {
		return "", gone("the request to resume is no longer the chat's latest; send a new instruction")
	}
	prompt, err := s.store.RetryPrompt(ctx, conversationID, turnID)
	if errors.Is(err, domain.ErrNoConversationTurn) {
		return "", gone("the request to resume is no longer available; send a new instruction")
	}
	if err != nil {
		return "", fmt.Errorf("read the request to resume: %w", err)
	}
	if !prompt.ActiveLineage {
		return "", gone("the request to resume is on a branch the chat has left; send a new instruction")
	}
	request := strings.TrimSpace(cmp.Or(prompt.ProviderInputText, prompt.Text))
	if prompt.Continuation {
		// A one-click Continue says "continue" and keeps the task in its own
		// context block; the task is what the new agent has to be told.
		if original := continuedRequest(prompt.DeliveryContentJSON); original != "" {
			request = original
		}
	}
	attachments := hasAttachments(prompt.DeliveryContentJSON)
	switch {
	case request == "" && attachments:
		request = "(no text, only attachments)"
	case request == "":
		return "", gone("the request to resume has no content to hand over; send a new instruction")
	}
	if attachments {
		request += "\n(The request also had attachments, which this note does not carry.)"
	}
	return request, nil
}

// continuedRequest is the original request a Continue prompt quotes in its
// internal context block, or "" when it has none.
func continuedRequest(deliveryContentJSON string) string {
	var content []ports.ChatContent
	if deliveryContentJSON == "" || json.Unmarshal([]byte(deliveryContentJSON), &content) != nil {
		return ""
	}
	for _, block := range content {
		_, quoted, found := strings.Cut(block.Text, continuationContextMarker)
		if !block.Internal || !found {
			continue
		}
		var task struct {
			OriginalRequest string `json:"originalRequest"`
		}
		if json.Unmarshal([]byte(quoted), &task) == nil {
			return strings.TrimSpace(task.OriginalRequest)
		}
	}
	return ""
}

// hasAttachments reports whether a delivered prompt carried anything the user
// attached, as opposed to context AO added.
func hasAttachments(deliveryContentJSON string) bool {
	var content []ports.ChatContent
	if deliveryContentJSON == "" || json.Unmarshal([]byte(deliveryContentJSON), &content) != nil {
		return false
	}
	for _, block := range content {
		if !block.Internal && block.Type != "text" {
			return true
		}
	}
	return false
}

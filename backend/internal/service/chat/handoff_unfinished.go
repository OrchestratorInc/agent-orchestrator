package chat

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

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
		return "", errors.Errorf("read conversation before resuming on another agent: %w", err)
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
		return "", errors.Errorf("read the request to resume: %w", err)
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

// resumeHandoff is what became of a refused turn that a switch took to another agent.
type resumeHandoff struct {
	marker providerSwitchActivityDetail
	// sent is set once the resumed request is recorded, as turn.
	sent bool
	turn domain.ConversationTurn
}

// resumeHandoff finds the newest switch that resumed turnID, whichever path
// made it, and the message it sent. A zero result means no switch has.
func (s *Service) resumeHandoff(ctx context.Context, id domain.SessionID, turnID string) (resumeHandoff, error) {
	if s.reader == nil {
		return resumeHandoff{}, nil
	}
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return resumeHandoff{}, err
	}
	rows, err := s.reader.LoadConversationSnapshot(ctx, conversation.ID)
	if err != nil {
		return resumeHandoff{}, errors.Errorf("read the switches of a refused request: %w", err)
	}
	for _, activity := range slices.Backward(rows.Activities) {
		var marker providerSwitchActivityDetail
		if json.Unmarshal(activity.Detail, &marker) != nil || marker.Event != "provider_switch" || marker.ResumeTurnID != turnID {
			continue
		}
		handoff := resumeHandoff{marker: marker}
		if marker.ResumeMessageID == "" {
			return handoff, nil
		}
		message, found, err := s.store.ConversationMessageByClientID(ctx, conversation.ID, marker.ResumeMessageID)
		if err != nil || !found {
			return handoff, err
		}
		if handoff.turn, err = s.store.TurnByID(ctx, message.TurnID); err != nil {
			return handoff, err
		}
		handoff.sent = true
		return handoff, nil
	}
	return resumeHandoff{}, nil
}

// errSwitchCapabilityProbe marks a resume refused only because the target's
// capabilities could not be read, which a later attempt may get past.
var errSwitchCapabilityProbe = errors.New("agent capability check failed")

// resumeSwitchMessage reconstructs the actual request independently of the
// bounded handoff note. Use the saved delivery blocks and the target's probed
// capabilities before switching, so unsupported attachments cannot be lost.
// A delivered client message is reconstructed the same way for idempotent
// retries, without needing the original provider branch to still be active.
func (s *Service) resumeSwitchMessage(ctx context.Context, id domain.SessionID, request domain.ProviderSwitchRequest, msg ports.ChatUserMessage, delivered bool) (ports.ChatUserMessage, error) {
	refuse := func(detail string, cause error) (ports.ChatUserMessage, error) {
		return msg, &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported, Detail: detail, Cause: cause}
	}
	if msg.Continuation {
		return refuse("resuming a usage-limited request requires a plain message", nil)
	}
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return msg, err
	}
	prompt, err := s.store.RetryPrompt(ctx, conversation.ID, request.ResumeTurnID)
	if errors.Is(err, domain.ErrNoConversationTurn) {
		return refuse("the request to resume is no longer available; send a new instruction", err)
	}
	if err != nil {
		return msg, errors.Errorf("read the saved request to resume: %w", err)
	}
	// Reconstruct even on a duplicate to preserve the original client payload
	// hash. No capability probe is necessary for a message already accepted.
	caps := ports.ChatCapabilities{
		ports.ChatCapabilityImages:          true,
		ports.ChatCapabilityEmbeddedContext: true,
		ports.ChatCapabilityResourceLinks:   true,
	}
	if !delivered {
		record, err := s.requireChatSession(ctx, id)
		if err != nil {
			return msg, err
		}
		if record.Harness == request.TargetHarness {
			// A retry may find the target already active after an unanswered
			// switch-and-send. Only the matching Resume handoff authorizes it.
			marker, found := s.latestSwitchMarker(ctx, conversation.ID)
			if !found || marker.BranchID != conversation.ActiveBranchID || marker.ResumeTurnID != request.ResumeTurnID {
				return refuse("the request to resume no longer belongs to this switch; send a new instruction", nil)
			}
		}
		driver, err := s.drivers.Driver(request.TargetHarness)
		if err != nil {
			return refuse("the selected agent cannot accept the saved request", err)
		}
		caps, err = s.driverCapabilities(ctx, request.TargetHarness, driver)
		if err != nil {
			return refuse("cannot check whether the selected agent accepts the saved request", errors.Join(errSwitchCapabilityProbe, err))
		}
		// A queued switch can move the chat again before Resume runs. Carry
		// the selected destination with the message. Switching back is a
		// separate operation from the initial handoff and needs its own ID.
		queued, err := s.store.ListQueuedBatch(ctx, conversation.ID, 0)
		if err != nil && !errors.Is(err, domain.ErrNoQueuedTurn) {
			return msg, err
		}
		if slices.ContainsFunc(queued, func(turn domain.QueuedTurn) bool { return turn.ProviderSwitchJSON != "" }) {
			request.IdempotencyKey = s.newID()
			msg.QueuedProviderSwitch, err = encodeQueuedProviderSwitch(request)
			if err != nil {
				return msg, err
			}
		}
	}
	content, err := retryPromptContent(prompt.DeliveryContentJSON, caps)
	if err != nil {
		return refuse(fmt.Sprintf("cannot resume the saved request on %s: %v", request.TargetHarness, err), err)
	}
	text := cmp.Or(prompt.ProviderInputText, prompt.Text)
	if prompt.Continuation {
		if original := continuedRequest(prompt.DeliveryContentJSON); original != "" {
			text = original
		}
	}
	if strings.TrimSpace(text) == "" && len(content) == 0 {
		return refuse("the request to resume has no content; send a new instruction", nil)
	}
	if strings.TrimSpace(text) != "" {
		msg.Text += "\n\nFull unfinished request:\n" + text
	}
	msg.Content = append(content, msg.Content...)
	if err := validateFileReferenceContent(msg, string(id)); err != nil {
		return refuse(fmt.Sprintf("cannot resume the saved attachments: %v", err), err)
	}
	return msg, nil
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

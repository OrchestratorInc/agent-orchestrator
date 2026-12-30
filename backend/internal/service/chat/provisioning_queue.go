package chat

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ErrNotProvisioning refuses intake when no controller is starting.
var ErrNotProvisioning = domain.ErrSessionNotProvisioning

// QueueUserMessage records a turn for a session whose controller does not exist
// yet. It is the opening prompt's delivery path for an asynchronous spawn, and
// the fallback for anything the user types before the agent finishes starting.
func (s *Service) QueueUserMessage(
	ctx context.Context,
	id domain.SessionID,
	msg ports.ChatUserMessage,
) (domain.ConversationTurn, error) {
	record, err := s.requireChatSession(ctx, id)
	if err != nil {
		return domain.ConversationTurn{}, err
	}
	return s.queueWithoutController(ctx, record, s.resolveSteerSender(ctx, msg), false, true)
}

func (s *Service) queueWithoutController(
	ctx context.Context,
	record domain.SessionRecord,
	msg ports.ChatUserMessage,
	behindAccountMove bool,
	asyncDrain bool,
) (domain.ConversationTurn, error) {
	if msg.ClientPayloadHash == "" {
		var err error
		msg.ClientPayloadHash, err = clientPayloadHash(msg)
		if err != nil {
			return domain.ConversationTurn{}, err
		}
	}
	if !behindAccountMove && !record.ProvisionState.IsProvisioning() && record.HibernatedAt == nil {
		return domain.ConversationTurn{}, ErrNotProvisioning
	}
	var releaseAppend func()
	if record.HibernatedAt != nil {
		for {
			s.wakeMu.Lock()
			held := s.sendHolds[record.ID]
			if held == nil {
				s.hibernatedAppends[record.ID]++
				s.wakeMu.Unlock()
				sessionID := record.ID
				releaseAppend = func() {
					s.wakeMu.Lock()
					if s.hibernatedAppends[sessionID] <= 1 {
						delete(s.hibernatedAppends, sessionID)
					} else {
						s.hibernatedAppends[sessionID]--
					}
					s.wakeMu.Unlock()
				}
				break
			}
			s.wakeMu.Unlock()
			select {
			case <-held:
			case <-ctx.Done():
				return domain.ConversationTurn{}, ctx.Err()
			}
			fresh, readErr := s.requireChatSession(ctx, record.ID)
			if readErr != nil || fresh.IsTerminated {
				return domain.ConversationTurn{}, ErrNoController
			}
			if fresh.HibernatedAt == nil {
				return domain.ConversationTurn{}, ErrNotProvisioning
			}
			record = fresh
		}
	}
	finishAppend := func() {
		if releaseAppend != nil {
			releaseAppend()
			releaseAppend = nil
		}
	}
	defer finishAppend()
	conversation, err := s.ensureConversation(ctx, record)
	if err != nil {
		return domain.ConversationTurn{}, err
	}

	msg, err = prepareContinuation(ctx, s.store, s.reader, conversation.ID, msg)
	if err != nil {
		return domain.ConversationTurn{}, err
	}

	now := s.now()
	turnID := s.newID()
	deliveryContent := ""
	if len(msg.Content) > 0 {
		encoded, marshalErr := json.Marshal(msg.Content)
		if marshalErr != nil {
			return domain.ConversationTurn{}, errors.Errorf("encode chat delivery content: %w", marshalErr)
		}
		deliveryContent = string(encoded)
	}
	if len(msg.Excerpts) > 0 {
		// The transcript is verified when the controller drains this turn; bound
		// the stored references now so the queue cannot hold oversized payloads.
		if err := validateExcerptReferences(msg.Excerpts, conversation.ID); err != nil {
			return domain.ConversationTurn{}, err
		}
		queuedContent := append([]ports.ChatContent(nil), msg.Content...)
		for _, excerpt := range msg.Excerpts {
			// SelectedText keeps the timeline chip and a later retry meaningful;
			// the paired turn is only resolved at drain time.
			queuedContent = append(queuedContent, ports.ChatContent{Type: "excerpt", Excerpt: &ports.ChatExcerptContext{
				Reference: excerpt, SelectedText: strings.TrimSpace(excerpt.Text),
			}})
		}
		encoded, marshalErr := json.Marshal(queuedContent)
		if marshalErr != nil {
			return domain.ConversationTurn{}, errors.Errorf("encode queued excerpts: %w", marshalErr)
		}
		deliveryContent = string(encoded)
	}
	// The generation is empty on purpose: no controller has claimed this turn.
	// Drain selects by conversation, so the controller that starts next owns it.
	message := domain.ConversationMessage{
		ID:                  s.newID(),
		Text:                msg.Text,
		Origin:              normalizeOrigin(msg.Origin),
		ClientMessageID:     msg.ClientMessageID,
		ClientPayloadHash:   msg.ClientPayloadHash,
		DeliveryContentJSON: deliveryContent,
		SenderSessionID:     msg.SenderSessionID,
		SenderProjectID:     msg.SenderProjectID,
		SenderDisplayName:   msg.SenderDisplayName,
		SenderHost:          msg.SenderHost,
		AuthoredByUser:      msg.AuthoredByUser,
		SpawnOpeningPrompt:  msg.SpawnOpeningPrompt,
		Continuation:        msg.Continuation,
		InteractionAt:       msg.InteractionAt,
		ExpectedOwnerID:     msg.ExpectedOwnerID,
	}
	created, err := s.store.AppendUserMessage(ctx, conversation.ID, record.ID, "", message, turnID, now)
	if errors.Is(err, domain.ErrConversationRebound) {
		// An orchestrator's first controller moved its queue to the project
		// conversation after ensureConversation returned the provisioning row
		// (#6523). Queue there, after the prompts it moved.
		conversation, err = s.ensureConversation(ctx, record)
		if err == nil {
			err = validateExcerptReferences(msg.Excerpts, conversation.ID)
		}
		if err == nil {
			created, err = s.store.AppendUserMessage(ctx, conversation.ID, record.ID, "", message, turnID, now)
		}
	}
	if err != nil {
		return domain.ConversationTurn{}, errors.Errorf("queue message for %s: %w", record.ID, err)
	}
	finishAppend()
	if !created {
		// Same client message id as an earlier delivery: already queued.
		return domain.ConversationTurn{}, nil
	}
	turn := domain.ConversationTurn{
		ID:                 turnID,
		ConversationID:     conversation.ID,
		HandledBySessionID: record.ID,
		State:              domain.TurnStateQueued,
		RequestedAt:        now,
	}
	// The controller may have appeared after Send read the provisioning row, or
	// after a prior drain found the queue empty. Kicking the same serialized drain
	// here closes both races; NextQueuedTurn still owns ordering. A parked
	// message waits for the user's next message or a release instead.
	if controller, controllerErr := s.Controller(record.ID); controllerErr == nil && controller.State() != ports.ChatControllerStopped && !msg.Parked {
		if asyncDrain {
			controller.triggerDrain()
		} else {
			_ = controller.drainOne(ctx)
		}
	}
	return turn, nil
}

// ensureConversation opens the session's conversation before its controller
// exists. CreateConversation returns the existing row for a session that
// already has one, so this stays correct when Start opens the same
// conversation later. An orchestrator queues in a session-scoped row too, even
// though its controller uses the project conversation: binding that narrative
// here would let a retiring orchestrator's controller drain these prompts and
// would file them before the context boundary Start records. Its first controller
// moves them instead (CreateProjectConversationAdoptingQueue).
func (s *Service) ensureConversation(
	ctx context.Context,
	record domain.SessionRecord,
) (domain.ConversationRecord, error) {
	conversation, err := s.store.ConversationForSession(ctx, record.ID)
	if err == nil {
		return conversation, nil
	}
	if !errors.Is(err, domain.ErrNoConversation) {
		return domain.ConversationRecord{}, errors.Errorf("read conversation for %s: %w", record.ID, err)
	}
	conversation, err = s.store.CreateConversation(
		ctx, s.newID(), domain.ConversationScopeSession, record.ProjectID, record.ID, s.now())
	if err != nil {
		return domain.ConversationRecord{}, errors.Errorf("open conversation for %s: %w", record.ID, err)
	}
	return conversation, nil
}

// DrainQueued dispatches messages saved before the controller started. The
// first goes alone, so a new session's opening prompt reaches the agent as
// written; the rest follow at that turn's end.
func (s *Service) DrainQueued(ctx context.Context, id domain.SessionID) error {
	controller, err := s.Controller(id)
	if err != nil {
		return err
	}
	return controller.drainOne(ctx)
}

// ReleaseQueued starts a turn with the messages parked in id's queue: at once
// when the agent is idle, after the wake when it is asleep, and at the running
// turn's end when it is busy.
func (s *Service) ReleaseQueued(ctx context.Context, id domain.SessionID) error {
	record, err := s.requireChatSession(ctx, id)
	if err != nil {
		return err
	}
	if record.HibernatedAt != nil {
		s.startBackgroundWake(id)
		return nil
	}
	return s.drainAll(ctx, id)
}

// drainAll sends everything waiting in the queue as one turn.
func (s *Service) drainAll(ctx context.Context, id domain.SessionID) error {
	controller, err := s.Controller(id)
	if err != nil {
		return err
	}
	return controller.drain(ctx)
}

// ReleaseAfterLogin reconnects a chat after a restart before draining its queue.
func (s *Service) ReleaseAfterLogin(ctx context.Context, id domain.SessionID) error {
	record, err := s.requireChatSession(ctx, id)
	if err != nil || record.IsTerminated {
		return err
	}
	if record.HibernatedAt == nil && !s.HasLiveChatController(id) && s.resumeAgent != nil {
		// Start must preserve these queued turns just as it does on a wake.
		s.wakeMu.Lock()
		s.waking[id]++
		s.wakeMu.Unlock()
		defer func() {
			s.wakeMu.Lock()
			s.waking[id]--
			if s.waking[id] == 0 {
				delete(s.waking, id)
			}
			s.wakeMu.Unlock()
		}()
		err = s.resumeAgent(ctx, id)
	}
	if err == nil {
		err = s.ReleaseQueued(ctx, id)
	}
	if err != nil && ctx.Err() == nil && !errors.Is(err, context.Canceled) && !ports.NeedsAgentLogin(err) {
		// The login wait is over. As on a failed wake, show the error on
		// any messages still queued so the user can retry them.
		s.failQueuedTurns(ctx, id, "Could not continue the chat after sign-in: "+err.Error())
	}
	return err
}

package chatflow

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// IntakeReceiptStore reads durable message intake by client identity.
type IntakeReceiptStore interface {
	ConversationMessageByClientID(context.Context, string, string) (StoredMessage, bool, error)
}

// ReceiptStore reads recorded intake and its turn.
type ReceiptStore interface {
	IntakeReceiptStore
	TurnByID(context.Context, string) (Turn, error)
}

// FileReferenceQuotedPath marks the prompt format in the existing content text
// field, not in the public reference DTO.
// Empty text identifies receipts dispatched by older daemons.
const FileReferenceQuotedPath = "ao_file_reference_quoted_path_v1"

// ClientPayloadHash retains the desktop chat contract.
//
// clientPayloadHash binds a client message ID to the request as received,
// before AO may append worker reports or edit a queued message.
func ClientPayloadHash(msg ports.ChatUserMessage) (string, error) {
	if msg.ClientMessageID == "" {
		return "", nil
	}
	content := clientPayloadContent(msg.Content)
	if len(content) == 0 {
		content = nil
	}
	payload, err := json.Marshal(struct {
		Excerpts        []ports.ChatExcerptReference `json:",omitempty"`
		Mentioned       []domain.ProjectID           `json:",omitempty"`
		Text            string
		Content         []ports.ChatContent
		Origin          domain.MessageOrigin
		SenderSessionID string `json:",omitempty"`
		AuthoredByUser  bool
		Continuation    bool `json:",omitempty"`
		Settings        ports.ChatTurnSettings
	}{msg.Excerpts, msg.MentionedProjectIDs, msg.Text, content, NormalizeOrigin(msg.Origin), msg.SenderSessionID, msg.AuthoredByUser, msg.Continuation, msg.Settings})
	if err != nil {
		return "", errors.Errorf("encode client message payload: %w", err)
	}
	return fmt.Sprintf("%x", sha256.Sum256(payload)), nil
}

// Prompt formatting is server-owned, so changing it must not change the identity
// of the client request. Copy only when normalizing, preserving durable content.
func clientPayloadContent(content []ports.ChatContent) []ports.ChatContent {
	for i, block := range content {
		if block.Type == "file_reference" && block.Text == FileReferenceQuotedPath {
			content = append([]ports.ChatContent(nil), content...)
			for j := i; j < len(content); j++ {
				if content[j].Type == "file_reference" && content[j].Text == FileReferenceQuotedPath {
					content[j].Text = ""
				}
			}
			break
		}
	}
	return content
}

// LegacyMessageMatches compares intake recorded before payload hashes existed.
func LegacyMessageMatches(existing domain.ConversationMessage, msg ports.ChatUserMessage) bool {
	if existing.Text != msg.Text || existing.Origin != NormalizeOrigin(msg.Origin) || existing.Continuation != msg.Continuation {
		return false
	}
	if len(msg.Content) == 0 {
		return existing.DeliveryContentJSON == ""
	}
	content, err := json.Marshal(clientPayloadContent(msg.Content))
	if err != nil {
		return false
	}
	if existing.DeliveryContentJSON == string(content) {
		return true
	}
	if !strings.Contains(existing.DeliveryContentJSON, `"text":"`+FileReferenceQuotedPath+`"`) {
		return false
	}
	var stored []ports.ChatContent
	if json.Unmarshal([]byte(existing.DeliveryContentJSON), &stored) != nil {
		return false
	}
	canonical, err := json.Marshal(clientPayloadContent(stored))
	return err == nil && bytes.Equal(canonical, content)
}

// SentMessageReceipt retains the desktop chat contract.
//
// sentMessageReceipt validates a retry without starting or contacting its provider.
func SentMessageReceipt(ctx context.Context, st ReceiptStore, conversationID string, msg ports.ChatUserMessage, recoverOnly bool) (domain.ConversationTurn, bool, error) {
	if existing, found, err := st.ConversationMessageByClientID(
		ctx, conversationID, msg.ClientMessageID,
	); err != nil {
		return domain.ConversationTurn{}, false, errors.Errorf("recover sent message: %w", err)
	} else if found {
		if !recoverOnly {
			hash, err := ClientPayloadHash(msg)
			if err != nil {
				return domain.ConversationTurn{}, false, err
			}
			if existing.ClientPayloadHash != "" {
				if existing.ClientPayloadHash != hash {
					return domain.ConversationTurn{}, false, domain.ErrClientMessageConflict
				}
			} else if !LegacyMessageMatches(existing, msg) {
				return domain.ConversationTurn{}, false, domain.ErrClientMessageConflict
			}
		}
		turn, err := st.TurnByID(ctx, existing.TurnID)
		if err != nil {
			return domain.ConversationTurn{}, false, errors.Errorf("recover sent turn: %w", err)
		}
		return turn, true, nil
	}

	return domain.ConversationTurn{}, false, nil
}

// NormalizeOrigin supplies the default origin for a chat message.
func NormalizeOrigin(origin domain.MessageOrigin) domain.MessageOrigin {
	switch origin {
	case domain.MessageOriginHuman, domain.MessageOriginAutomation,
		domain.MessageOriginDaemon, domain.MessageOriginProvider:
		return origin
	default:
		return domain.MessageOriginHuman
	}
}

// MessageAlreadyRecorded reports durable intake for a client identity.
func MessageAlreadyRecorded(ctx context.Context, store IntakeReceiptStore, conversationID, clientMessageID string) bool {
	_, found, err := store.ConversationMessageByClientID(ctx, conversationID, clientMessageID)
	return err == nil && found
}

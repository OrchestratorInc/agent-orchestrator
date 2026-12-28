package chatflow

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ErrQueuedTurnTextRequired refuses an empty rewrite of a queued prompt.
var ErrQueuedTurnTextRequired = errors.New("queued message text is required")

// ErrQueuedContentInvalid refuses invalid retained indices or oversized content.
var ErrQueuedContentInvalid = errors.New("queued message attachments are invalid")

// ErrQueuedEditConflict refuses an edit based on an outdated message revision.
var ErrQueuedEditConflict = errors.New("queued message changed during editing")

// ErrInvalidQueuedTurnOrder refuses a queue reorder that does not match the
// current undispatched queue exactly.
var ErrInvalidQueuedTurnOrder = errors.New("invalid queued turn order")

// QueuedMessageEdit retains server-owned content by public summary index and
// appends newly uploaded blocks. Nil RetainedContent preserves existing content.
type QueuedMessageEdit struct {
	ClientMessageID  string
	Text             string
	Content          []ports.ChatContent
	RetainedContent  *[]int
	ExpectedRevision *int64
}

// QueueStore persists queued content and edit revisions atomically.
type QueueStore interface {
	QueuedTurnMessage(context.Context, string, string) (StoredMessage, error)
	UpdateQueuedTurnMessage(context.Context, string, string, string, string, int64, time.Time, EditDelivery) error
}

// QueuedEditReceipts reads durable identities for transports that accept edit handles.
type QueuedEditReceipts interface {
	QueuedEditDelivery(context.Context, string, string) (string, bool, error)
}

// ErrQueuedEditReceiptsUnsupported refuses an edit handle without durable receipt storage.
var ErrQueuedEditReceiptsUnsupported = errors.New("queued edit receipts are unavailable")

// Queue applies queued-message commands within the caller’s serialization boundary.
type Queue struct {
	Cancel         func(context.Context, string, string, time.Time) error
	Reorder        func(context.Context, string, []string) error
	Store          QueueStore
	ConversationID string
	Handoff        func() bool
	Now            func() time.Time
}

func (q Queue) handoffActive() bool { return q.Handoff != nil && q.Handoff() }
func (q Queue) now() time.Time {
	if q.Now != nil {
		return q.Now()
	}
	return time.Now()
}

// CancelQueuedTurn drops one queue row that has not yet dispatched.
func (q Queue) CancelQueuedTurn(ctx context.Context, turnID string) error {
	if q.handoffActive() {
		return ErrControllerHandoff
	}
	return q.Cancel(ctx, q.ConversationID, turnID, q.now())
}

// EditQueuedTurn rewrites the durable human prompt for a queued turn.
func (q Queue) EditQueuedTurn(ctx context.Context, turnID string, edit QueuedMessageEdit) error {
	delivery, err := QueuedEditDelivery(turnID, edit)
	if err != nil {
		return err
	}
	if delivery.ClientMessageID != "" {
		receipts, ok := q.Store.(QueuedEditReceipts)
		if !ok {
			return ErrQueuedEditReceiptsUnsupported
		}
		hash, found, err := receipts.QueuedEditDelivery(ctx, q.ConversationID, delivery.ClientMessageID)
		if err != nil {
			return err
		}
		if found {
			if hash != delivery.RequestHash {
				return domain.ErrQueuedEditDeliveryConflict
			}
			return nil
		}
	}
	if q.handoffActive() {
		return ErrControllerHandoff
	}
	message, err := q.Store.QueuedTurnMessage(ctx, q.ConversationID, turnID)
	if err != nil {
		return err
	}
	if edit.ExpectedRevision != nil && *edit.ExpectedRevision != message.Revision {
		return ErrQueuedEditConflict
	}
	var content []ports.ChatContent
	if message.DeliveryContentJSON != "" {
		if err := json.Unmarshal([]byte(message.DeliveryContentJSON), &content); err != nil {
			return ErrQueuedContentInvalid
		}
	}
	if edit.RetainedContent != nil {
		if edit.ExpectedRevision == nil {
			return ErrQueuedContentInvalid
		}
		// Match conversationContentSummary: text and internal replay context are
		// not exposed as user attachments and must survive attachment removal.
		retained := *edit.RetainedContent
		selected := make([]ports.ChatContent, 0, len(content))
		index, next := 0, 0
		for _, block := range content {
			if block.Type == "text" || ports.IsInternalReplayContent(block) {
				selected = append(selected, block)
				continue
			}
			if next < len(retained) && retained[next] == index {
				selected = append(selected, block)
				next++
			}
			index++
		}
		if next != len(retained) {
			return ErrQueuedContentInvalid
		}
		content = selected
	}
	content = append(content, edit.Content...)
	// Match the native chat upload limits across repeated edits as well as a single request.
	images, imageBytes := 0, 0
	for _, block := range content {
		if block.Type != "image" {
			continue
		}
		images++
		data, err := base64.StdEncoding.DecodeString(strings.TrimSpace(block.Data))
		if err != nil || len(data) > 10<<20 {
			return ErrQueuedContentInvalid
		}
		imageBytes += len(data)
	}
	if images > 8 || imageBytes > 25*1024*1024 {
		return ErrQueuedContentInvalid
	}
	if strings.TrimSpace(edit.Text) == "" && len(content) == 0 {
		return ErrQueuedTurnTextRequired
	}
	encoded := ""
	if len(content) > 0 {
		data, err := json.Marshal(content)
		if err != nil {
			return err
		}
		encoded = string(data)
	}
	return q.Store.UpdateQueuedTurnMessage(ctx, q.ConversationID, turnID,
		edit.Text, encoded, message.Revision, q.now(), delivery)
}

// ReorderQueuedTurns permutes undispatched queue rows without changing their text.
func (q Queue) ReorderQueuedTurns(ctx context.Context, turnIDs []string) error {
	if q.handoffActive() {
		return ErrControllerHandoff
	}
	if err := q.Reorder(ctx, q.ConversationID, turnIDs); err != nil {
		if errors.Is(err, domain.ErrInvalidQueuedTurnOrder) {
			return ErrInvalidQueuedTurnOrder
		}
		return err
	}
	return nil
}

// QueuedEditDelivery retains the desktop chat contract.
func QueuedEditDelivery(turnID string, edit QueuedMessageEdit) (domain.ConversationQueuedEditDelivery, error) {
	if edit.ClientMessageID == "" {
		return domain.ConversationQueuedEditDelivery{}, nil
	}
	data, err := json.Marshal(struct {
		TurnID string
		Edit   QueuedMessageEdit
	}{turnID, edit})
	if err != nil {
		return domain.ConversationQueuedEditDelivery{}, err
	}
	return domain.ConversationQueuedEditDelivery{ClientMessageID: edit.ClientMessageID, RequestHash: fmt.Sprintf("%x", sha256.Sum256(data))}, nil
}

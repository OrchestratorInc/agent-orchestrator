package chat

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

var _ reportsvc.CardRecorder = (*Service)(nil)

// RecordReportedCard shows the question a worker put on its turn-end report as
// answer buttons in the thread. A weak card is rejected once per turn with a
// *domain.WeakCardError saying how to fix it; the same turn's next card is shown
// as sent. Any other error (no chat controller, no turn in flight) only means
// the card is not shown, and the caller still stores the report.
func (s *Service) RecordReportedCard(ctx context.Context, id domain.SessionID, card domain.ReportCard) error {
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return err
	}
	controller, err := s.Controller(id)
	if err != nil {
		return err
	}
	return controller.recordCard(ctx, card)
}

func (c *Controller) recordCard(ctx context.Context, card domain.ReportCard) error {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	providerTurnID, ok := c.awaitAcknowledgedTurn(ctx)
	if !ok {
		return ErrNoActiveTurn
	}
	if reason := card.Weakness(); reason != "" {
		c.mu.Lock()
		first := c.weakCardTurn != providerTurnID
		c.weakCardTurn = providerTurnID
		c.mu.Unlock()
		if first {
			return &domain.WeakCardError{Reason: reason}
		}
	}
	card = card.Sanitized()
	if card.Question == "" && len(card.Links) == 0 {
		return errors.New("nothing to show")
	}
	sum := sha256.Sum256([]byte(card.Question))
	key := hex.EncodeToString(sum[:6])
	payload := map[string]any{"question": card.Question}
	if len(card.Options) > 0 {
		payload["options"] = card.Options
	}
	if card.Recommended != "" {
		payload["recommended"] = card.Recommended
	}
	if card.Reason != "" {
		payload["reason"] = card.Reason
	}
	if len(card.Links) > 0 {
		payload["links"] = card.Links
	}
	detail, err := json.Marshal(map[string]any{"event": "report.card", "reportCard": payload})
	if err != nil {
		return fmt.Errorf("encode report card detail: %w", err)
	}
	summary := card.Question
	if summary == "" {
		summary = card.Links[0]
	}
	if err := c.store.UpsertActivity(ctx, c.conversation.ID, providerTurnID, domain.ConversationActivity{
		ID:             c.newID(),
		Kind:           domain.ActivityKindSystem,
		Status:         domain.ActivityStatusCompleted,
		Summary:        summary,
		Detail:         detail,
		ProviderItemID: "report-card:" + providerTurnID + ":" + key,
	}, c.now()); err != nil {
		return fmt.Errorf("record report card on turn %s: %w", providerTurnID, err)
	}
	return nil
}

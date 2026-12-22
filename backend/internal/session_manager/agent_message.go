package sessionmanager

import (
	"context"
	"encoding/json"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

func (m *Manager) agentMessage(ctx context.Context, source, target domain.SessionID, body string) (string, error) {
	sender, ok, err := m.store.GetSession(ctx, source)
	if err != nil || !ok || sender.IsTerminated || sender.ID != source {
		return "", errors.New("inactive message sender")
	}
	recipient, ok, err := m.store.GetSession(ctx, target)
	if err != nil || !ok || recipient.IsTerminated || recipient.ID != target {
		return "", errors.New("inactive message recipient")
	}
	if sender.ProjectID != recipient.ProjectID || sender.BotID != recipient.BotID {
		return "", errors.New("message target outside the session project")
	}
	if sender.ParentSessionID != target && recipient.ParentSessionID != source &&
		(sender.ProjectID == "" && sender.BotID == "" || (sender.Kind != domain.KindOrchestrator && recipient.Kind != domain.KindOrchestrator && sender.Kind != domain.KindBot && recipient.Kind != domain.KindBot)) {
		return "", errors.New("unrelated session target")
	}
	if recipient.Mode == domain.SessionModeTUI && (sender.Kind != domain.KindOrchestrator || recipient.Kind != domain.KindWorker ||
		recipient.ParentSessionID != source || recipient.Harness != domain.HarnessClaudeCode || !recipient.Metadata.IsDirectCheckout() ||
		!m.checkProjectTrust(ctx, recipient.ProjectID, recipient.Metadata.WorkspacePath, false)) {
		return "", errors.New("terminal delegation requires a trusted Claude Code worker in the project folder")
	}
	payload, err := json.Marshal(map[string]string{
		"event": "proposal", "source": "agent", "senderSessionID": string(source), "sessionID": string(target),
		"taskID": string(target), "projectID": string(recipient.ProjectID), "worktree": recipient.Metadata.WorkspacePath, "text": body,
	})
	return string(payload), err
}

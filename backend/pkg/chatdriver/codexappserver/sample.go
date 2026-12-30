package codexappserver

import (
	"context"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

var _ ports.ChatPromptSampler = (*conversation)(nil)

// SamplePrompt answers prompt on the thread as it stood after providerTurnID,
// at low effort, without adding a turn. Codex 0.164 and later only, on a
// persistent thread.
func (c *conversation) SamplePrompt(ctx context.Context, providerTurnID, prompt string) (string, error) {
	var resp struct {
		Text string `json:"text"`
	}
	err := c.conn.request(ctx, "thread/sample", map[string]any{
		"threadId":       c.threadID,
		"expectedTurnId": c.nativeID(providerTurnID),
		"prompt":         prompt,
		"effort":         "low",
	}, &resp)
	return resp.Text, err
}

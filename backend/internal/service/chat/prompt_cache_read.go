package chat

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// PromptCacheReadFunc reads the provider's prompt-cache position and idle
// compaction rule for a native conversation.
type PromptCacheReadFunc func(ctx context.Context, providerConversationID string) (ports.PromptCache, error)

// promptCacheReadFunc binds a driver's prompt-cache reader to a session's
// workspace and env, or returns nil when the driver has none.
func promptCacheReadFunc(driver ports.ChatDriver, workspace string, env map[string]string) PromptCacheReadFunc {
	reader, ok := driver.(ports.PromptCacheReader)
	if !ok {
		return nil
	}
	return func(ctx context.Context, providerConversationID string) (ports.PromptCache, error) {
		return reader.ReadPromptCache(ctx, ports.PromptCacheRequest{
			ProviderConversationID: providerConversationID, WorkspacePath: workspace, Env: env,
		})
	}
}

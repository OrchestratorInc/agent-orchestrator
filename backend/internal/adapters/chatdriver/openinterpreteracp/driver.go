// Package openinterpreteracp binds the user's own Open Interpreter (Rust) installation to AO's reusable ACP Chat transport.
package openinterpreteracp

import (
	"context"
	"log/slog"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// New launches `interpreter acp`.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:          domain.HarnessOpenInterpreter,
		Configure:        configure,
		SessionOptions:   acpdriver.ModelOption,
		SessionPreamble:  acpdriver.StandingPreamble,
		PermissionPolicy: acpdriver.StandardPermissionPolicy(ports.PermissionModeAuto, ports.PermissionModeBypassPermissions),
		RewriteUpdates:   dropRepeatedReply,
	}, log)
}

func configure(context.Context, acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	return []string{"acp", "-c", "check_for_update_on_startup=false"}, nil, nil
}

// dropRepeatedReply drops the final agent_message_chunk Open Interpreter 0.0.56 sends after streaming a reply,
// which repeats the whole reply with no message id to tell it apart.
func dropRepeatedReply() acpdriver.UpdateRewriter {
	var streamed strings.Builder
	return func(update acpsdk.SessionUpdate) []acpsdk.SessionUpdate {
		chunk := update.AgentMessageChunk
		if chunk == nil || chunk.Content.Text == nil {
			if update.UserMessageChunk != nil || update.AgentThoughtChunk != nil || update.ToolCall != nil || update.ToolCallUpdate != nil {
				streamed.Reset()
			}
			return []acpsdk.SessionUpdate{update}
		}
		text := chunk.Content.Text.Text
		if streamed.Len() > 0 && text == streamed.String() {
			streamed.Reset()
			return nil
		}
		streamed.WriteString(text)
		return []acpsdk.SessionUpdate{update}
	}
}

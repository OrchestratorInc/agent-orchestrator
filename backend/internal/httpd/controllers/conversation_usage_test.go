package controllers

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

func TestSnapshotUsageIsMeasuredAgainstTheCompactionWindow(t *testing.T) {
	for _, tc := range []struct {
		name    string
		harness domain.AgentHarness
		picked  string
		window  int64
		want    int64
	}{
		{"picked below the model's window", domain.HarnessClaudeCode, "200k", 1_000_000, 200_000},
		{"auto", domain.HarnessClaudeCode, "", 1_000_000, 1_000_000},
		{"picked above the model's window", domain.HarnessClaudeCode, "1m", 200_000, 200_000},
		{"window not reported", domain.HarnessClaudeCode, "200k", 0, 0},
		{"left over from before a switch to another agent", domain.HarnessCodex, "200k", 400_000, 400_000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			usage := domain.ConversationUsage{ContextUsed: 163_300, ContextWindow: tc.window}
			got := conversationSnapshotResponse(chatsvc.Snapshot{
				Harness:      tc.harness,
				Conversation: domain.ConversationRecord{Settings: domain.ConversationSettings{AutoCompactWindow: tc.picked}},
				Usage:        &usage,
			}).Usage
			if got.ContextWindow != tc.want || got.ContextUsed != 163_300 {
				t.Errorf("usage = %d / %d, want 163300 / %d", got.ContextUsed, got.ContextWindow, tc.want)
			}
			if usage.ContextWindow != tc.window {
				t.Errorf("the stored window changed to %d", usage.ContextWindow)
			}
		})
	}
}

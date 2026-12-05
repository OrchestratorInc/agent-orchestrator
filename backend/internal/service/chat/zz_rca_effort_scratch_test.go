package chat_test

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestRCAScratchSwitchToCodexKeepsEffort(t *testing.T) {
	h, _, driver := newEditHarness(t, false)
	ctx := context.Background()
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, Effort: "max", IdempotencyKey: "a"}); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, Effort: "xhigh", IdempotencyKey: "b"}); err != nil {
		t.Fatal(err)
	}
	t.Logf("codex start effort=%q", lastStart(driver).Effort)
	conv, _ := h.st.ConversationForSession(ctx, testSession)
	t.Logf("stored settings=%+v", conv.Settings)
	rec, _, _ := h.st.GetSession(ctx, testSession)
	t.Logf("session md effort=%q harness=%s", rec.Metadata.Effort, rec.Harness)
}

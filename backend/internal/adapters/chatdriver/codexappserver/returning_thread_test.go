package codexappserver

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A thread that comes back in a new scope finds what an earlier scope recorded, without asking Codex for ancestors.
func TestAThreadBackInANewScopeInheritsItsOwnHistory(t *testing.T) {
	before, back := &conversation{providerScopeID: "before"}, &conversation{providerScopeID: "back", threadID: "thread"}
	got, err := back.InheritedHistory(context.Background(),
		domain.ConversationBranch{ProviderConversationID: "thread", ProviderScopeID: "before", ProviderIDsScoped: true},
		[]ports.ChatEvent{{ProviderTurnID: back.scopedID("turn"), ProviderItemID: back.scopedID("reply")}})
	if err != nil || len(got) != 1 || got[0].ProviderTurnID != before.scopedID("turn") || got[0].ProviderItemID != before.scopedID("reply") {
		t.Fatalf("history = %+v err=%v, want it in the earlier scope", got, err)
	}
	if got, err := back.InheritedHistory(context.Background(), domain.ConversationBranch{ProviderConversationID: "other"}, nil); got != nil || err != nil {
		t.Fatalf("another thread's history counts as inherited: %+v err=%v", got, err)
	}
}

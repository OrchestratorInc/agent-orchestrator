package codexappserver

import (
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/codexappserver/codexproto"
)

// A refusal is dated by the provider's completedAt, so a turn/completed a
// detached host replays later keeps its original time; a notification without
// that time is not recorded.
func TestTurnCompletedAtUsesTheProvidersTime(t *testing.T) {
	failed := notification{Method: codexproto.MethodTurnCompleted, Params: []byte(
		`{"threadId":"t","turn":{"id":"u","status":"failed","completedAt":1795500000,"error":{"message":"The 'gpt-5.2-codex' model is not supported when using Codex with a ChatGPT account."}}}`)}
	at, ok := turnCompletedAt(failed)
	if !ok || at.Unix() != 1795500000 {
		t.Fatalf("turnCompletedAt = %v, %v; want the provider's completedAt", at, ok)
	}
	// Codex reports whole seconds: a listing observed within that second must
	// not count as newer than the refusal.
	if listed := time.Unix(1795500000, 999_000_000); !at.After(listed) {
		t.Fatalf("refusal time %v is not after a listing within its second (%v)", at, listed)
	}
	if again, _ := turnCompletedAt(failed); !again.Equal(at) {
		t.Fatalf("a replayed notification is dated %v, want the same %v", again, at)
	}
	for name, n := range map[string]notification{
		"no completedAt": {Method: codexproto.MethodTurnCompleted, Params: []byte(`{"turn":{"status":"failed","error":{"message":"x"}}}`)},
		"no error":       {Method: codexproto.MethodTurnCompleted, Params: []byte(`{"turn":{"status":"completed","completedAt":1795500000}}`)},
		"other method":   {Method: "error", Params: []byte(`{"error":{"message":"x"}}`)},
	} {
		if _, ok := turnCompletedAt(n); ok {
			t.Errorf("%s: turnCompletedAt reported a refusal time", name)
		}
	}
}

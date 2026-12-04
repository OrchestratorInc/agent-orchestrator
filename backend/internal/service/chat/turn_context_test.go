package chat_test

import (
	"context"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type fakeTurnContext struct {
	text     string
	prepared int
	accepted int
}

func (f *fakeTurnContext) PrepareTurnContext(context.Context, domain.SessionID) (string, func(context.Context) error, error) {
	f.prepared++
	return f.text, func(context.Context) error {
		f.accepted++
		return nil
	}, nil
}

// Pending context rides on the user's next message, hidden in its own
// envelope; it is settled only when that message is recorded, and messages
// the user did not send never carry it.
func TestUserMessageCarriesPendingTurnContext(t *testing.T) {
	st, id := openProvisioningStore(t, domain.SessionProvisionProvisioning)
	ctx := context.Background()
	svc := provisioningService(t, st)
	pending := &fakeTurnContext{text: "Your settings changed since your last turn."}
	svc.SetTurnContext(pending)

	automation := ports.ChatUserMessage{Text: "worker report", Origin: domain.MessageOriginAutomation, ClientMessageID: "auto-1"}
	if _, err := svc.Send(ctx, id, automation); err != nil {
		t.Fatalf("automation send: %v", err)
	}
	if pending.prepared != 0 {
		t.Fatal("a message the user did not send carried the pending context")
	}

	message := ports.ChatUserMessage{Text: "fix the login crash", Origin: domain.MessageOriginHuman, ClientMessageID: "client-1"}
	if _, err := svc.Send(ctx, id, message); err != nil {
		t.Fatalf("send: %v", err)
	}
	snapshot, err := svc.Snapshot(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	var carried string
	for _, m := range snapshot.Messages {
		if strings.HasPrefix(m.Text, "fix the login crash") {
			carried = m.Text
		}
	}
	want := "fix the login crash\n\n<ao-bot-context>\nYour settings changed since your last turn.\n</ao-bot-context>"
	if carried != want {
		t.Fatalf("recorded message = %q, want %q", carried, want)
	}
	if pending.accepted != 1 {
		t.Fatalf("accepted = %d, want 1 after the message was recorded", pending.accepted)
	}

	// A retry of the same message records nothing new and settles nothing.
	if _, err := svc.Send(ctx, id, message); err != nil {
		t.Fatalf("retry: %v", err)
	}
	if pending.accepted != 1 {
		t.Fatalf("a retried message settled the context again: accepted = %d", pending.accepted)
	}
}

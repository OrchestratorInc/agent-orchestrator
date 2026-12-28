package daemon

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestChatLauncherForwardsSessionRelay(t *testing.T) {
	// Exercise the production wrapper through the required launcher interface,
	// rather than a fake that accidentally supplies extra methods.
	store := sqlitetest.MustOpen(t)
	created, err := store.CreateSession(context.Background(), domain.SessionRecord{
		Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
	})
	if err != nil {
		t.Fatal(err)
	}
	var launcher sessionmanager.ChatLauncher = chatLauncher{svc: chatsvc.New(chatsvc.Options{Sessions: store})}
	for _, tc := range []struct {
		name, clientID string
		options        ports.MessageDeliveryOptions
	}{
		{name: "session-origin send", options: ports.MessageDeliveryOptions{SenderSessionID: "orchestrator-1"}},
		{name: "user-authored outbox replay", clientID: "queued-message-1", options: ports.MessageDeliveryOptions{AuthoredByUser: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			id, err := launcher.RelaySessionChatTurn(context.Background(), created.ID, "direction", tc.clientID, tc.options)
			// No controller was started: reaching this service error proves forwarding
			// across the real wrapper instead of failing with session relay unavailable.
			if id != "" || !errors.Is(err, chatsvc.ErrNoController) {
				t.Fatalf("relay = (%q, %v), want chat service's missing-controller error", id, err)
			}
		})
	}
}

func TestChatLauncherQueuedBriefNamesItsSenderAndStaysTheUsersTask(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	store := sqlitetest.MustOpenAt(t, dir)
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: dir, RegisteredAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	session := func(kind domain.SessionKind, state domain.SessionProvisionState) domain.SessionRecord {
		created, err := store.CreateSession(ctx, domain.SessionRecord{
			ProjectID: "proj", Kind: kind, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat, ProvisionState: state,
		})
		if err != nil {
			t.Fatal(err)
		}
		return created
	}
	orchestrator := session(domain.KindOrchestrator, domain.SessionProvisionReady)
	worker := session(domain.KindWorker, domain.SessionProvisionProvisioning)
	next := 0
	var launcher sessionmanager.ChatLauncher = chatLauncher{svc: chatsvc.New(chatsvc.Options{
		Store: store, Sessions: store,
		NewID: func() string { next++; return fmt.Sprintf("id-%d", next) },
	})}

	if _, err := launcher.QueueChatPrompt(ctx, worker.ID, "Fix the flaky login test", ports.PromptSender{SessionID: orchestrator.ID, UserTask: true}); err != nil {
		t.Fatalf("queue brief: %v", err)
	}
	conversation, err := store.ConversationForSession(ctx, worker.ID)
	if err != nil {
		t.Fatal(err)
	}
	queued, err := store.NextQueuedTurn(ctx, conversation.ID)
	if err != nil {
		t.Fatal(err)
	}
	if queued.SenderSessionID != string(orchestrator.ID) || queued.SenderProjectID != "proj" {
		t.Fatalf("brief sender = %q in %q, want %q in proj", queued.SenderSessionID, queued.SenderProjectID, orchestrator.ID)
	}
	if !domain.UserSentMessage(queued.Origin, queued.SenderSessionID, queued.AuthoredByUser) {
		t.Fatal("an orchestrator's brief must still be delivered and queued as the user's task")
	}
}

func TestChatLauncherForwardsDrainFence(t *testing.T) {
	store := sqlitetest.MustOpen(t)
	created, err := store.CreateSession(context.Background(), domain.SessionRecord{
		Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
	})
	if err != nil {
		t.Fatal(err)
	}
	var launcher any = chatLauncher{svc: chatsvc.New(chatsvc.Options{Sessions: store})}
	pending, ok := launcher.(interface{ ChatDrainPending(domain.SessionID) bool })
	if !ok {
		t.Fatal("chatLauncher does not forward ChatDrainPending")
	}
	if pending.ChatDrainPending(created.ID) {
		t.Fatal("expected false with no controller")
	}
	fence, ok := launcher.(interface {
		WithChatDrainFence(domain.SessionID, func() (bool, error)) (bool, error)
	})
	if !ok {
		t.Fatal("chatLauncher does not forward WithChatDrainFence")
	}
	ran := false
	got, err := fence.WithChatDrainFence(created.ID, func() (bool, error) {
		ran = true
		return true, nil
	})
	if err != nil || !got || !ran {
		t.Fatalf("WithChatDrainFence = (%v, %v) ran=%v, want (true, nil) ran=true", got, err, ran)
	}
}

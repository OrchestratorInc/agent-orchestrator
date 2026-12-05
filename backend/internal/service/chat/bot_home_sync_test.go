package chat_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type fakeBotHomeSync struct {
	calls []domain.SessionID
	err   error
}

func (f *fakeBotHomeSync) SyncBotHome(_ context.Context, id domain.SessionID) error {
	f.calls = append(f.calls, id)
	return f.err
}

func openBotHomeStore(t *testing.T, state domain.SessionProvisionState) (*sqlite.Store, domain.SessionID) {
	t.Helper()
	st := sqlitetest.MustOpenAt(t, t.TempDir())
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	if err := st.InsertBot(ctx, domain.Bot{
		ID: "bot-1", OwnerID: domain.LocalBotOwnerID, Name: "Ops", Color: "blue", CreatedAt: now, UpdatedAt: now,
	}, nil); err != nil {
		t.Fatalf("seed bot: %v", err)
	}
	rec, err := st.CreateSession(ctx, domain.SessionRecord{
		Kind: domain.KindBot, BotID: "bot-1",
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		ProvisionState: state, CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatalf("seed bot home session: %v", err)
	}
	return st, rec.ID
}

// A message the user writes to a running bot home session refreshes its repo
// copies first. A refresh that fails refuses the message with a clear code,
// so the composer can offer a retry; messages the user did not write never
// trigger it.
func TestUserMessageToBotHomeRefreshesRepoCopiesFirst(t *testing.T) {
	st, id := openBotHomeStore(t, domain.SessionProvisionReady)
	ctx := context.Background()
	svc := provisioningService(t, st)
	sync := &fakeBotHomeSync{err: errors.New("api: local changes in the way")}
	svc.SetBotHomeSync(sync)

	_, err := svc.Send(ctx, id, ports.ChatUserMessage{Text: "plan the release", Origin: domain.MessageOriginHuman, ClientMessageID: "client-1"})
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Code != "BOT_HOME_SYNC_FAILED" || apiErr.Kind != apierr.KindConflict {
		t.Fatalf("send error = %v, want BOT_HOME_SYNC_FAILED conflict", err)
	}
	if len(sync.calls) != 1 || sync.calls[0] != id {
		t.Fatalf("sync calls = %v, want one for %s", sync.calls, id)
	}

	// Another session's message does not refresh the copies. Its delivery
	// needs a running agent this test does not start, so only the refresh is
	// checked.
	_, _ = svc.Send(ctx, id, ports.ChatUserMessage{Text: "a note", Origin: domain.MessageOriginAutomation, ClientMessageID: "auto-1"})
	if len(sync.calls) != 1 {
		t.Fatalf("a message the user did not write refreshed the copies: %v", sync.calls)
	}
}

// A retry of a message already recorded is acknowledged before any refresh,
// so a repo that became unavailable meanwhile cannot report a delivered
// message as not sent. A retry with a different payload still conflicts.
func TestRetryOfRecordedBotHomeMessageSkipsRefresh(t *testing.T) {
	st, id := openBotHomeStore(t, domain.SessionProvisionProvisioning)
	ctx := context.Background()
	svc := provisioningService(t, st)
	sync := &fakeBotHomeSync{err: errors.New("api: repo unavailable")}
	svc.SetBotHomeSync(sync)

	message := ports.ChatUserMessage{Text: "plan the release", Origin: domain.MessageOriginHuman, ClientMessageID: "client-1"}
	if _, err := svc.Send(ctx, id, message); err != nil {
		t.Fatalf("first send: %v", err)
	}
	if _, err := st.SetSessionProvisionState(ctx, id, domain.SessionProvisionReady, "", time.Now().UTC()); err != nil {
		t.Fatal(err)
	}

	if _, err := svc.Send(ctx, id, message); err != nil {
		t.Fatalf("retry of a recorded message: %v", err)
	}
	if len(sync.calls) != 0 {
		t.Fatalf("a retry of a recorded message refreshed the copies: %v", sync.calls)
	}
	changed := message
	changed.Text = "plan something else"
	if _, err := svc.Send(ctx, id, changed); !errors.Is(err, domain.ErrClientMessageConflict) {
		t.Fatalf("retry with another payload err = %v, want ErrClientMessageConflict", err)
	}
	if len(sync.calls) != 0 {
		t.Fatalf("a conflicting retry refreshed the copies: %v", sync.calls)
	}
}

// A home session still starting places its own copies, so a message queued
// meanwhile is not held up by a refresh.
func TestMessageToStartingBotHomeSkipsRefresh(t *testing.T) {
	st, id := openBotHomeStore(t, domain.SessionProvisionProvisioning)
	svc := provisioningService(t, st)
	sync := &fakeBotHomeSync{err: errors.New("must not be called")}
	svc.SetBotHomeSync(sync)

	if _, err := svc.Send(context.Background(), id, ports.ChatUserMessage{Text: "plan the release", Origin: domain.MessageOriginHuman, ClientMessageID: "client-1"}); err != nil {
		t.Fatalf("send to a starting home session: %v", err)
	}
	if len(sync.calls) != 0 {
		t.Fatalf("sync calls = %v, want none while the home session starts", sync.calls)
	}
}

// Project sessions never refresh bot copies.
func TestProjectSessionMessageSkipsBotRefresh(t *testing.T) {
	st, id := openProvisioningStore(t, domain.SessionProvisionReady)
	svc := provisioningService(t, st)
	sync := &fakeBotHomeSync{err: errors.New("must not be called")}
	svc.SetBotHomeSync(sync)

	_, _ = svc.Send(context.Background(), id, ports.ChatUserMessage{Text: "fix it", Origin: domain.MessageOriginHuman, ClientMessageID: "client-1"})
	if len(sync.calls) != 0 {
		t.Fatalf("a project session refreshed bot copies: %v", sync.calls)
	}
}

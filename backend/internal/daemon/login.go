package daemon

import (
	"context"
	"log/slog"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentaccounts"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

type confirmedLogin struct {
	id string
	at time.Time
}

func recoverAfterLogin(ctx context.Context, store *sqlite.Store, accounts *agentaccounts.Service, chats *chat.Service, manager sessionLifecycle, changes <-chan confirmedLogin, log *slog.Logger) {
	defer sentryobs.RecoverBackground()
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	var login confirmedLogin
	for ctx.Err() == nil {
		if err := resumeWaiting(ctx, store, accounts, chats, manager, login, log); err != nil && ctx.Err() == nil {
			log.Warn("check work awaiting sign-in", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case login = <-changes:
		case <-ticker.C:
			login = confirmedLogin{}
		}
	}
}

func resumeWaiting(ctx context.Context, store *sqlite.Store, accounts *agentaccounts.Service, chats *chat.Service, manager sessionLifecycle, login confirmedLogin, log *slog.Logger) error {
	checked := map[string]time.Time{}
	check := func(id string) time.Time {
		if login.id != "" {
			if login.id != id {
				return time.Time{}
			}
			return login.at
		}
		if at, ok := checked[id]; ok {
			return at
		}
		at, ok := accounts.CheckWaitingLogin(ctx, id)
		if !ok {
			at = time.Time{}
		}
		checked[id] = at
		return at
	}
	runs, err := store.WaitingAutomationAccounts(ctx)
	if err != nil {
		return err
	}
	for _, account := range runs {
		if at := check(account); !at.IsZero() {
			if err := store.ConfirmAutomationLogin(ctx, account, at); err != nil {
				return err
			}
		}
	}
	waiting, err := store.ConversationsAwaitingLogin(ctx)
	if err != nil {
		return err
	}
	for _, conversation := range waiting {
		id := conversation.SessionID
		rec, found, err := store.GetSession(ctx, id)
		if err != nil || !found || rec.IsTerminated || rec.ProvisionState.IsProvisioning() {
			continue
		}
		account, err := accounts.SessionAccountID(ctx, id, conversation.Harness)
		if err != nil || account == "" {
			continue
		}
		at := check(account)
		if at.IsZero() {
			continue
		}
		_, queueErr := store.NextQueuedTurn(ctx, conversation.ConversationID)
		if queueErr != nil && !errors.Is(queueErr, domain.ErrNoQueuedTurn) {
			return queueErr
		}
		cleared, err := store.ConfirmConversationLogin(ctx, conversation.ConversationID, at, time.Now().UTC())
		if err != nil {
			return err
		}
		if !cleared || queueErr != nil {
			continue
		}
		if err := chats.ReleaseAfterLogin(ctx, id); err != nil {
			log.Warn("release chat after sign-in", "session", id, "error", err)
			if !ports.NeedsAgentLogin(err) {
				continue
			}
			if writeErr := store.RequireSessionLogin(ctx, id, domain.NeedsSignIn, time.Now().UTC()); writeErr != nil {
				return writeErr
			}
		}
	}
	resume, ok := manager.(interface {
		ResumeAgentWithMode(context.Context, domain.SessionID) (sessionmanager.RestoreResult, error)
	})
	if !ok {
		return nil
	}
	sessions, err := store.SessionsAwaitingLogin(ctx)
	if err != nil {
		return err
	}
	for _, id := range sessions {
		rec, found, err := store.GetSession(ctx, id)
		if err != nil || !found || !rec.WaitingForLogin() {
			continue
		}
		account, err := accounts.SessionAccountID(ctx, id, rec.Harness)
		if err != nil || account == "" || !check(account).After(rec.UpdatedAt) {
			continue
		}
		if _, err := resume.ResumeAgentWithMode(ctx, id); err != nil {
			log.Warn("start session after sign-in", "session", id, "error", err)
		}
	}
	return nil
}

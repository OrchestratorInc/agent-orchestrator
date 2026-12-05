package daemon

import (
	"context"
	"log/slog"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	botsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/bot"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// botSessionService is the part of the session service bots use.
type botSessionService interface {
	Spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error)
	Send(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment) error
	Kill(ctx context.Context, id domain.SessionID) (bool, error)
	Restore(ctx context.Context, id domain.SessionID) (sessionsvc.RestoreOutcome, error)
}

// botSessions adapts the session service to the bot service, which needs
// only to know whether a restore worked.
type botSessions struct{ svc botSessionService }

func (b botSessions) Spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error) {
	return b.svc.Spawn(ctx, cfg)
}

func (b botSessions) Send(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment) error {
	return b.svc.Send(ctx, id, message, attachment)
}

func (b botSessions) Kill(ctx context.Context, id domain.SessionID) (bool, error) {
	return b.svc.Kill(ctx, id)
}

func (b botSessions) Restore(ctx context.Context, id domain.SessionID) error {
	_, err := b.svc.Restore(ctx, id)
	return err
}

// botContextMarks is the session manager's record of settings changes a
// bot's home session has not heard yet. The bot service finds it on Folders
// at run time, so wireBots checks for it: without it a change would never
// reach the bot.
type botContextMarks interface {
	MarkBotContextPending(bot domain.BotID) error
	PendingBotContext(bot domain.BotID) (string, error)
	ClearBotContextPending(bot domain.BotID, token string) error
}

// The session manager carries both bot folders and context marks, and the
// bot service gives the chat service a bot's pending context on the user's
// next message.
var (
	_ botsvc.Folders      = (*sessionmanager.Manager)(nil)
	_ botContextMarks     = (*sessionmanager.Manager)(nil)
	_ chatsvc.TurnContext = (*botsvc.Service)(nil)
)

// botDeletesDir holds one file per bot being deleted, under the data dir.
const botDeletesDir = "bot-deletes"

// wireBotDeletes wraps the bot service for the API so a bot delete returns at
// once and ends the bot's sessions in the background. Deletes a previous run
// left unfinished keep their bots hidden and start again on Resume, which the
// daemon calls after its startup reconcile.
func wireBotDeletes(ctx context.Context, bots *botsvc.Service, dataDir string, log *slog.Logger) (*botsvc.Deletes, error) {
	deletes, err := botsvc.NewDeletes(ctx, bots, filepath.Join(dataDir, botDeletesDir), log)
	if err != nil {
		return nil, errors.Errorf("wire bot deletes: %w", err)
	}
	return deletes, nil
}

// wireBots builds the bot service.
func wireBots(store *sqlite.Store, sessions botSessionService, folders any, log *slog.Logger) (*botsvc.Service, error) {
	botFolders, ok := folders.(botsvc.Folders)
	if !ok {
		return nil, errors.New("wire bots: session manager lacks bot folder support")
	}
	if _, ok := folders.(botContextMarks); !ok {
		return nil, errors.New("wire bots: session manager lacks bot context marks")
	}
	bots := botsvc.New(botsvc.Deps{
		Store:    store,
		Sessions: botSessions{svc: sessions},
		Repos:    botsvc.GitRepos{},
		Folders:  botFolders,
		Logger:   log,
	})
	return bots, nil
}

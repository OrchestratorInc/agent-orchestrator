package daemon

import (
	"context"
	"errors"
	"log/slog"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	botsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/bot"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/botreport"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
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

// botReportSender delivers a bot's reports to its home session through the
// session service, so they queue behind a running turn like any message.
type botReportSender struct{ svc botSessionService }

func (b botReportSender) Send(ctx context.Context, id domain.SessionID, message string) error {
	return b.svc.Send(ctx, id, message, nil)
}

// wireBots builds the bot service and the bot report service. The report
// delivery loop runs until ctx ends; done closes when it has stopped.
func wireBots(ctx context.Context, store *sqlite.Store, sessions botSessionService, folders any, log *slog.Logger) (*botsvc.Service, *botreport.Service, <-chan struct{}, error) {
	botFolders, ok := folders.(botsvc.Folders)
	if !ok {
		return nil, nil, nil, errors.New("wire bots: session manager lacks bot folder support")
	}
	bots := botsvc.New(botsvc.Deps{
		Store:    store,
		Sessions: botSessions{svc: sessions},
		Repos:    botsvc.GitRepos{},
		Folders:  botFolders,
		Logger:   log,
	})
	reports := botreport.New(botreport.Deps{Store: store, Sender: botReportSender{svc: sessions}, Logger: log})
	done := make(chan struct{})
	go func() {
		defer close(done)
		reports.Run(ctx)
	}()
	return bots, reports, done, nil
}

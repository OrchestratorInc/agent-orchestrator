package daemon

import (
	"context"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
)

// The PR observer, claim-pr, auto-review and the review engine reach a bot
// worker's repos and reviewers through optional store methods. The daemon's
// store must have them, or bot workers would silently get no PR tracking or
// bot reviewer.
var _ interface {
	GetBot(ctx context.Context, id domain.BotID) (domain.Bot, bool, error)
	ListBotRepos(ctx context.Context, botID domain.BotID) ([]domain.BotRepo, error)
	ListSessionBotRepoIDs(ctx context.Context, sessionID domain.SessionID) ([]domain.BotRepoID, error)
} = (*sqlite.Store)(nil)

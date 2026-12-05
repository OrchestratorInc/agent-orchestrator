package session

import (
	"context"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// botRepoReader is the optional bot read boundary. A store without bot
// persistence has no bot workers.
type botRepoReader interface {
	ListBotRepos(ctx context.Context, botID domain.BotID) ([]domain.BotRepo, error)
	ListSessionBotRepoIDs(ctx context.Context, sessionID domain.SessionID) ([]domain.BotRepoID, error)
}

// isBotWorker reports a worker a bot started. It has no project: its PRs
// belong to the bot repos it works in.
func isBotWorker(rec domain.SessionRecord) bool {
	return rec.ProjectID == "" && rec.BotID != "" && rec.Kind != domain.KindBot
}

// botWorkerOrigins are the origin URLs of the bot repos a worker was started
// on, in the order chosen. A scratch worker has none.
func (s *Service) botWorkerOrigins(ctx context.Context, rec domain.SessionRecord) ([]string, error) {
	bots, ok := s.store.(botRepoReader)
	if !ok {
		return nil, nil
	}
	used, err := bots.ListSessionBotRepoIDs(ctx, rec.ID)
	if err != nil {
		return nil, errors.Errorf("repos of session %s: %w", rec.ID, err)
	}
	if len(used) == 0 {
		return nil, nil
	}
	all, err := bots.ListBotRepos(ctx, rec.BotID)
	if err != nil {
		return nil, errors.Errorf("repos of bot %s: %w", rec.BotID, err)
	}
	byID := make(map[domain.BotRepoID]domain.BotRepo, len(all))
	for _, repo := range all {
		byID[repo.ID] = repo
	}
	var origins []string
	for _, id := range used {
		if repo, ok := byID[id]; ok && strings.TrimSpace(repo.OriginURL) != "" {
			origins = append(origins, repo.OriginURL)
		}
	}
	return origins, nil
}

// requireBotPRRepository accepts a PR on one of the worker's bot repos,
// including one GitHub resolves to the same repository after a rename.
func (s *Service) requireBotPRRepository(ctx context.Context, origins []string, prURL string) error {
	for _, origin := range origins {
		if requireSameRepo(prURL, origin) == nil || s.sameRenamedGitHubRepo(ctx, prURL, origin) {
			return nil
		}
	}
	return ErrProjectMismatch
}

package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// InsertBot persists a new bot together with its initial repos in one
// transaction. A live bot with the same owner and name reports
// domain.ErrBotNameExists; duplicate repo names or paths report
// domain.ErrBotRepoNameExists or domain.ErrBotRepoPathExists.
func (s *Store) InsertBot(ctx context.Context, bot domain.Bot, repos []domain.BotRepo) error {
	if bot.HomeSessionID != "" {
		// No session can belong to a bot that does not exist yet.
		return fmt.Errorf("insert bot %s with home session %s: %w", bot.ID, bot.HomeSessionID, domain.ErrBotSessionNotOwned)
	}
	settings, err := marshalBotSettings(bot.Settings)
	if err != nil {
		return err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	q := s.txQueries(tx)
	runtime := bot.Runtime
	if runtime == "" {
		runtime = domain.BotRuntimeLocal
	}
	ownerID := bot.OwnerID
	if ownerID == "" {
		ownerID = domain.LocalBotOwnerID
	}
	if err := q.InsertBot(ctx, gen.InsertBotParams{
		ID:        bot.ID,
		OwnerID:   ownerID,
		Name:      bot.Name,
		Color:     bot.Color,
		Objective: bot.Objective,
		Settings:  settings,
		Runtime:   runtime,
		CreatedAt: bot.CreatedAt,
		UpdatedAt: bot.UpdatedAt,
	}); err != nil {
		if isSQLiteUnique(err) {
			return domain.ErrBotNameExists
		}
		return fmt.Errorf("insert bot %s: %w", bot.ID, err)
	}
	for _, repo := range repos {
		repo.BotID = bot.ID
		if err := insertBotRepo(ctx, q, repo); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// GetBot looks up one bot, reporting whether it existed.
func (s *Store) GetBot(ctx context.Context, id domain.BotID) (domain.Bot, bool, error) {
	row, err := s.qr.GetBot(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.Bot{}, false, nil
	}
	if err != nil {
		return domain.Bot{}, false, fmt.Errorf("select bot %s: %w", id, err)
	}
	bot, err := botFromGen(row)
	if err != nil {
		return domain.Bot{}, false, err
	}
	return bot, true, nil
}

// ListBots returns one owner's bots, oldest first.
func (s *Store) ListBots(ctx context.Context, ownerID string) ([]domain.Bot, error) {
	rows, err := s.qr.ListBotsByOwner(ctx, ownerID)
	if err != nil {
		return nil, fmt.Errorf("list bots for %s: %w", ownerID, err)
	}
	out := make([]domain.Bot, 0, len(rows))
	for _, row := range rows {
		bot, err := botFromGen(row)
		if err != nil {
			return nil, err
		}
		out = append(out, bot)
	}
	return out, nil
}

// UpdateBot replaces a bot's definition: name, color, objective and settings.
// It reports whether the bot existed, and domain.ErrBotNameExists when a
// rename collides with another live bot of the same owner.
func (s *Store) UpdateBot(ctx context.Context, bot domain.Bot) (bool, error) {
	settings, err := marshalBotSettings(bot.Settings)
	if err != nil {
		return false, err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	affected, err := s.qw.UpdateBotDefinition(ctx, gen.UpdateBotDefinitionParams{
		Name:      bot.Name,
		Color:     bot.Color,
		Objective: bot.Objective,
		Settings:  settings,
		UpdatedAt: bot.UpdatedAt,
		ID:        bot.ID,
	})
	if err != nil {
		if isSQLiteUnique(err) {
			return false, domain.ErrBotNameExists
		}
		return false, fmt.Errorf("update bot %s: %w", bot.ID, err)
	}
	return affected > 0, nil
}

// SetBotHomeSession records the bot's long-lived home session. The session
// must be one this bot started.
func (s *Store) SetBotHomeSession(ctx context.Context, id domain.BotID, sessionID domain.SessionID, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if sessionID != "" {
		owner, err := s.qw.GetSessionBot(ctx, sessionID)
		if errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("set bot %s home session %s: %w", id, sessionID, ports.ErrSessionNotFound)
		}
		if err != nil {
			return fmt.Errorf("set bot %s home session %s: %w", id, sessionID, err)
		}
		if owner == nil || *owner != id {
			if _, err := s.qw.GetBot(ctx, id); errors.Is(err, sql.ErrNoRows) {
				return domain.ErrBotNotFound
			}
			return fmt.Errorf("set bot %s home session %s: %w", id, sessionID, domain.ErrBotSessionNotOwned)
		}
	}
	affected, err := s.qw.SetBotHomeSession(ctx, gen.SetBotHomeSessionParams{
		HomeSessionID: optionalID(sessionID),
		UpdatedAt:     now,
		ID:            id,
	})
	if err != nil {
		if isSQLiteForeignKey(err) {
			return fmt.Errorf("set bot %s home session %s: %w", id, sessionID, ports.ErrSessionNotFound)
		}
		return fmt.Errorf("set bot %s home session: %w", id, err)
	}
	if affected == 0 {
		return domain.ErrBotNotFound
	}
	return nil
}

// DeleteBot deletes a bot and its repos. Its sessions stay as history with
// their bot link cleared. Stopping those
// sessions is the caller's job. It reports false for an unknown bot.
func (s *Store) DeleteBot(ctx context.Context, id domain.BotID) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	affected, err := s.qw.DeleteBot(ctx, id)
	if err != nil {
		return false, fmt.Errorf("delete bot %s: %w", id, err)
	}
	return affected > 0, nil
}

// ListBotRepos returns one bot's repos in the order they were added.
func (s *Store) ListBotRepos(ctx context.Context, botID domain.BotID) ([]domain.BotRepo, error) {
	rows, err := s.qr.ListBotRepos(ctx, botID)
	if err != nil {
		return nil, fmt.Errorf("list repos for bot %s: %w", botID, err)
	}
	return botReposFromGen(rows)
}

// GetBotRepoByName resolves the repo `ao spawn --repo <name>` names. Only a
// repo the bot owns is found, which is the spawn allow-list.
func (s *Store) GetBotRepoByName(ctx context.Context, botID domain.BotID, name string) (domain.BotRepo, bool, error) {
	row, err := s.qr.GetBotRepoByName(ctx, gen.GetBotRepoByNameParams{BotID: botID, Name: name})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.BotRepo{}, false, nil
	}
	if err != nil {
		return domain.BotRepo{}, false, fmt.Errorf("select repo %s of bot %s: %w", name, botID, err)
	}
	repo, err := botRepoFromGen(row)
	if err != nil {
		return domain.BotRepo{}, false, err
	}
	return repo, true, nil
}

// ReplaceBotRepos makes repos the bot's whole repo list. A repo whose name
// the bot already has keeps its id, so sessions already working in it stay
// linked; missing repos are removed (their sessions keep running with the
// link cleared); new names are inserted with the ids the caller assigned.
// It returns the stored list in added order.
func (s *Store) ReplaceBotRepos(ctx context.Context, botID domain.BotID, repos []domain.BotRepo) ([]domain.BotRepo, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()
	q := s.txQueries(tx)
	if _, err := q.GetBot(ctx, botID); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, domain.ErrBotNotFound
		}
		return nil, fmt.Errorf("select bot %s: %w", botID, err)
	}
	existingRows, err := q.ListBotRepos(ctx, botID)
	if err != nil {
		return nil, fmt.Errorf("list repos for bot %s: %w", botID, err)
	}
	existing := make(map[string]gen.BotRepo, len(existingRows))
	for _, row := range existingRows {
		existing[row.Name] = row
	}
	wanted := make(map[string]bool, len(repos))
	for _, repo := range repos {
		if wanted[repo.Name] {
			return nil, domain.ErrBotRepoNameExists
		}
		wanted[repo.Name] = true
	}
	// Removals first, so a kept or new repo may take a removed repo's path.
	for _, row := range existingRows {
		if wanted[row.Name] {
			continue
		}
		if _, err := q.DeleteBotRepo(ctx, gen.DeleteBotRepoParams{ID: row.ID, BotID: botID}); err != nil {
			return nil, fmt.Errorf("delete repo %s of bot %s: %w", row.Name, botID, err)
		}
	}
	// Kept repos whose path changes move to a placeholder first, so two of
	// them can swap paths without tripping UNIQUE (bot_id, path) midway.
	for _, repo := range repos {
		row, ok := existing[repo.Name]
		if !ok || row.Path == repo.Path {
			continue
		}
		if _, err := q.UpdateBotRepo(ctx, gen.UpdateBotRepoParams{
			Name:          row.Name,
			Path:          "replacing:" + string(row.ID), // never a real path, which is absolute
			OriginURL:     row.OriginURL,
			DefaultBranch: row.DefaultBranch,
			Setup:         row.Setup,
			ID:            row.ID,
			BotID:         botID,
		}); err != nil {
			return nil, fmt.Errorf("stage repo %s of bot %s: %w", row.Name, botID, err)
		}
	}
	for _, repo := range repos {
		repo.BotID = botID
		if row, ok := existing[repo.Name]; ok {
			setup, err := marshalBotRepoSetup(repo.Setup)
			if err != nil {
				return nil, err
			}
			if _, err := q.UpdateBotRepo(ctx, gen.UpdateBotRepoParams{
				Name:          repo.Name,
				Path:          repo.Path,
				OriginURL:     repo.OriginURL,
				DefaultBranch: repo.DefaultBranch,
				Setup:         setup,
				ID:            row.ID,
				BotID:         botID,
			}); err != nil {
				return nil, botRepoWriteError(err, repo)
			}
			continue
		}
		if err := insertBotRepo(ctx, q, repo); err != nil {
			return nil, err
		}
	}
	rows, err := q.ListBotRepos(ctx, botID)
	if err != nil {
		return nil, fmt.Errorf("list repos for bot %s: %w", botID, err)
	}
	out, err := botReposFromGen(rows)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return out, nil
}

// ListSessionsByBot returns every session one bot started, including its
// home session, oldest first.
func (s *Store) ListSessionsByBot(ctx context.Context, botID domain.BotID) ([]domain.SessionRecord, error) {
	rows, err := s.qr.ListSessionsByBot(ctx, &botID)
	if err != nil {
		return nil, fmt.Errorf("list sessions for bot %s: %w", botID, err)
	}
	out := make([]domain.SessionRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, rowToRecord(gen.GetSessionRow(row)))
	}
	return out, nil
}

func insertBotRepo(ctx context.Context, q *gen.Queries, repo domain.BotRepo) error {
	setup, err := marshalBotRepoSetup(repo.Setup)
	if err != nil {
		return err
	}
	if err := q.InsertBotRepo(ctx, gen.InsertBotRepoParams{
		ID:            repo.ID,
		BotID:         repo.BotID,
		Name:          repo.Name,
		Path:          repo.Path,
		OriginURL:     repo.OriginURL,
		DefaultBranch: repo.DefaultBranch,
		Setup:         setup,
		AddedAt:       repo.AddedAt,
	}); err != nil {
		return botRepoWriteError(err, repo)
	}
	return nil
}

// botRepoWriteError names which per-bot uniqueness a repo write broke.
func botRepoWriteError(err error, repo domain.BotRepo) error {
	if isSQLiteUnique(err) {
		if strings.Contains(err.Error(), "bot_repos.path") {
			return domain.ErrBotRepoPathExists
		}
		return domain.ErrBotRepoNameExists
	}
	if isSQLiteForeignKey(err) {
		return domain.ErrBotNotFound
	}
	return fmt.Errorf("write repo %s of bot %s: %w", repo.Name, repo.BotID, err)
}

func marshalBotSettings(settings domain.BotSettings) (string, error) {
	data, err := json.Marshal(settings.Normalize())
	if err != nil {
		return "", fmt.Errorf("encode bot settings: %w", err)
	}
	return string(data), nil
}

func marshalBotRepoSetup(setup domain.BotRepoSetup) (string, error) {
	data, err := json.Marshal(setup)
	if err != nil {
		return "", fmt.Errorf("encode bot repo setup: %w", err)
	}
	return string(data), nil
}

func botFromGen(row gen.Bot) (domain.Bot, error) {
	var settings domain.BotSettings
	if err := json.Unmarshal([]byte(row.Settings), &settings); err != nil {
		return domain.Bot{}, fmt.Errorf("decode settings of bot %s: %w", row.ID, err)
	}
	bot := domain.Bot{
		ID:            row.ID,
		OwnerID:       row.OwnerID,
		Name:          row.Name,
		Color:         row.Color,
		Objective:     row.Objective,
		Settings:      settings,
		Runtime:       row.Runtime,
		HomeSessionID: idValue(row.HomeSessionID),
		CreatedAt:     row.CreatedAt,
		UpdatedAt:     row.UpdatedAt,
	}
	return bot, nil
}

func botReposFromGen(rows []gen.BotRepo) ([]domain.BotRepo, error) {
	out := make([]domain.BotRepo, 0, len(rows))
	for _, row := range rows {
		repo, err := botRepoFromGen(row)
		if err != nil {
			return nil, err
		}
		out = append(out, repo)
	}
	return out, nil
}

func botRepoFromGen(row gen.BotRepo) (domain.BotRepo, error) {
	var setup domain.BotRepoSetup
	if err := json.Unmarshal([]byte(row.Setup), &setup); err != nil {
		return domain.BotRepo{}, fmt.Errorf("decode setup of bot repo %s: %w", row.ID, err)
	}
	return domain.BotRepo{
		ID:            row.ID,
		BotID:         row.BotID,
		Name:          row.Name,
		Path:          row.Path,
		OriginURL:     row.OriginURL,
		DefaultBranch: row.DefaultBranch,
		Setup:         setup,
		AddedAt:       row.AddedAt,
	}, nil
}

// optionalID maps an empty id to SQL NULL for a nullable id column.
func optionalID[T ~string](id T) *T {
	if id == "" {
		return nil
	}
	return &id
}

// idValue maps a nullable id column back to the empty id.
func idValue[T ~string](id *T) T {
	if id == nil {
		return ""
	}
	return *id
}

// SetSessionBotRepos records the bot repos a worker was started on, in the
// order they were chosen, in one transaction. Each repo must belong to the
// session's bot (domain.ErrBotRepoNotOwned otherwise).
func (s *Store) SetSessionBotRepos(ctx context.Context, sessionID domain.SessionID, repos []domain.BotRepoID) error {
	if len(repos) == 0 {
		return nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	q := s.txQueries(tx)
	botID, err := q.GetSessionBot(ctx, sessionID)
	if err != nil {
		return fmt.Errorf("read bot of session %s: %w", sessionID, err)
	}
	for position, repo := range repos {
		owner, err := q.GetBotRepoOwner(ctx, repo)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && (botID == nil || owner != *botID)) {
			return fmt.Errorf("record repo %s of session %s: %w", repo, sessionID, domain.ErrBotRepoNotOwned)
		}
		if err != nil {
			return fmt.Errorf("read owner of repo %s: %w", repo, err)
		}
		if err := q.InsertSessionBotRepo(ctx, gen.InsertSessionBotRepoParams{SessionID: sessionID, BotRepoID: repo, Position: int64(position)}); err != nil {
			return fmt.Errorf("record repo %s of session %s: %w", repo, sessionID, err)
		}
	}
	return tx.Commit()
}

// ListSessionBotRepoIDs returns the bot repos a worker was started on that
// the bot still has, in the order they were chosen. A worker spawned before they were recorded has none.
func (s *Store) ListSessionBotRepoIDs(ctx context.Context, sessionID domain.SessionID) ([]domain.BotRepoID, error) {
	ids, err := s.qr.ListSessionBotRepoIDs(ctx, sessionID)
	if err != nil {
		return nil, fmt.Errorf("list repos of session %s: %w", sessionID, err)
	}
	return ids, nil
}

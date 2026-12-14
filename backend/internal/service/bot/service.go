// Package bot owns local Orchestrator bots: creating a bot with its repos and
// home session, invoking it, changing its definition, and deleting it. A bot
// is one more client of the daemon: spawning and messaging go through the
// session service like any other session, folders through the session
// manager's bot path, and storage only through the store.
package bot

import (
	"context"
	"fmt"
	"log/slog"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/reposetup"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Store is the bot persistence boundary.
type Store interface {
	InsertBot(ctx context.Context, bot domain.Bot, repos []domain.BotRepo) error
	GetBot(ctx context.Context, id domain.BotID) (domain.Bot, bool, error)
	ListBots(ctx context.Context, ownerID string) ([]domain.Bot, error)
	UpdateBot(ctx context.Context, bot domain.Bot) (bool, error)
	SetBotHomeSession(ctx context.Context, id domain.BotID, sessionID domain.SessionID, now time.Time) error
	DeleteBot(ctx context.Context, id domain.BotID) (bool, error)
	ListSessionsByBot(ctx context.Context, botID domain.BotID) ([]domain.SessionRecord, error)
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	ListBotRepos(ctx context.Context, botID domain.BotID) ([]domain.BotRepo, error)
	ReplaceBotRepos(ctx context.Context, botID domain.BotID, repos []domain.BotRepo) ([]domain.BotRepo, error)
}

// Sessions is the session service: the bot's home session is started and
// messaged exactly like any other session.
type Sessions interface {
	Spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error)
	Send(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment) error
	Kill(ctx context.Context, id domain.SessionID) (bool, error)
	// Restore brings a stopped session back in its folder.
	Restore(ctx context.Context, id domain.SessionID) error
}

// Folders is the session manager's bot path: the folders under <data>/bots
// that hold a bot's sessions and their worktrees.
type Folders interface {
	// SyncBotHome gives a running home session a read-only copy of each of
	// the bot's repos at its default branch, and drops copies of removed ones.
	SyncBotHome(ctx context.Context, home domain.SessionID) error
	// WriteBotHomeFiles rewrites the home session's REPOS.md and
	// OBJECTIVE.md from the bot as it is now, leaving its repo copies alone.
	WriteBotHomeFiles(ctx context.Context, home domain.SessionID) error
	// RemoveBotFolders removes a bot's folder, keeping any session folder
	// with uncommitted changes.
	RemoveBotFolders(ctx context.Context, id domain.BotID) error
}

// RepoInspector reads a local repo's facts when it is added to a bot.
type RepoInspector interface {
	InspectRepo(ctx context.Context, path string) (RepoFacts, error)
}

// RepoFacts are what adding a repo records: where it is on this machine, and
// the origin and default branch that identify it across machines.
type RepoFacts struct {
	Path          string
	OriginURL     string
	DefaultBranch string
}

// Deps wires a Service.
type Deps struct {
	Store    Store
	Sessions Sessions
	Repos    RepoInspector
	Folders  Folders
	Logger   *slog.Logger
	// GH runs the gh CLI in a folder when a GitHub remote is created. Nil
	// runs the real gh.
	GH func(ctx context.Context, dir string, args ...string) (string, error)
	// Clock and NewID default to the wall clock and random UUIDs.
	Clock func() time.Time
	NewID func() string
}

// Service owns bot reads and writes.
type Service struct {
	store    Store
	sessions Sessions
	repos    RepoInspector
	folders  Folders
	setup    *reposetup.Service
	logger   *slog.Logger
	clock    func() time.Time
	newID    func() string
	// edits serializes every read, check and write of a bot's definition, so
	// a save never replaces settings someone else saved after it read them:
	// an agent's write cannot restore a permission the user just took away.
	edits sync.Mutex
}

// New builds a Service.
func New(deps Deps) *Service {
	s := &Service{
		store:    deps.Store,
		sessions: deps.Sessions,
		repos:    deps.Repos,
		folders:  deps.Folders,
		logger:   deps.Logger,
		clock:    deps.Clock,
		newID:    deps.NewID,
	}
	if s.logger == nil {
		s.logger = slog.Default()
	}
	if s.clock == nil {
		s.clock = func() time.Time { return time.Now().UTC() }
	}
	if s.newID == nil {
		s.newID = uuid.NewString
	}
	if s.repos == nil {
		s.repos = GitRepos{}
	}
	s.setup = reposetup.New(reposetup.Deps{GH: deps.GH, OnRemoteSet: s.refreshOrigins})
	return s
}

// RepoInput adds one existing local repo to a bot. Name is its folder in
// each of the bot's sessions; empty derives it from the folder name.
type RepoInput struct {
	Name  string
	Path  string
	Setup domain.BotRepoSetup
}

// CreateInput is a new bot. Repos may be empty.
type CreateInput struct {
	Name     string
	Color    string
	Settings domain.BotSettings
	Repos    []RepoInput
}

// UpdateInput changes a bot's definition. Nil fields are left as they are.
type UpdateInput struct {
	Name     *string
	Color    *string
	Settings *domain.BotSettings
	// ByAgent marks a change an agent asked for (a session, or an agent
	// token) rather than the user. An agent may never change whether the bot
	// may edit its objective, and may change the objective only when the
	// user has allowed it.
	ByAgent bool
}

// ErrHomeSession wraps a failure to start a new bot's home session. The bot
// is deleted, so no half-made bot is left behind.
var ErrHomeSession = errors.New("could not start the bot's home session")

// IncompleteBotError reports a bot whose failed creation could not be undone:
// a session it got could not be ended, or its folder could not be removed.
// The bot is kept, never deleted under a running session, so Delete with
// BotID finishes the cleanup. It matches ErrHomeSession, Cause and Cleanup.
type IncompleteBotError struct {
	BotID   domain.BotID
	Cause   error
	Cleanup error
}

func (e *IncompleteBotError) Error() string {
	return fmt.Sprintf("%s: %v; bot %s was kept because undoing it failed (delete it to finish): %v",
		ErrHomeSession, e.Cause, e.BotID, e.Cleanup)
}

func (e *IncompleteBotError) Unwrap() []error { return []error{ErrHomeSession, e.Cause, e.Cleanup} }

// Create adds a bot with its repos and starts its home session in the bot's
// own folder, where the session manager writes its REPOS.md. Any failure
// after the bot row exists deletes it again.
func (s *Service) Create(ctx context.Context, in CreateInput) (domain.Bot, error) {
	now := s.clock()
	bot := domain.Bot{
		ID:        domain.BotID(s.newID()),
		OwnerID:   domain.LocalBotOwnerID,
		Name:      strings.TrimSpace(in.Name),
		Color:     botColorOrDefault(in.Color),
		Settings:  in.Settings.Normalize(),
		Runtime:   domain.BotRuntimeLocal,
		CreatedAt: now,
		UpdatedAt: now,
	}
	if err := s.authorize(ctx, bot); err != nil {
		return domain.Bot{}, err
	}
	if err := bot.Validate(); err != nil {
		return domain.Bot{}, err
	}
	repos, err := s.resolveRepos(ctx, bot.ID, nil, in.Repos, now)
	if err != nil {
		return domain.Bot{}, err
	}
	if err := s.store.InsertBot(ctx, bot, repos); err != nil {
		return domain.Bot{}, err
	}
	// Async: the bot answers once its home session exists; the session shows
	// as starting until its agent is up, and as failed, for Retry, if it can't.
	home, _, _, err := s.sessions.Spawn(ctx, ports.SpawnConfig{
		Kind:                domain.KindBot,
		BotID:               bot.ID,
		DisplayName:         bot.Name,
		DisplayNameExplicit: true,
		Async:               true,
	})
	if err != nil {
		return domain.Bot{}, s.abandon(ctx, bot.ID, err)
	}
	if err := s.store.SetBotHomeSession(ctx, bot.ID, home.ID, s.clock()); err != nil {
		return domain.Bot{}, s.abandon(ctx, bot.ID, err)
	}
	bot.HomeSessionID = home.ID
	return bot, nil
}

// abandon deletes a bot whose creation failed part way with cause, with any
// session it got and its folder, and returns the error Create reports. It
// runs detached from the request so a cancelled request still cleans up. If
// the cleanup fails the bot is kept (remove never deletes the row while a
// session is still running) and an IncompleteBotError names it.
func (s *Service) abandon(ctx context.Context, id domain.BotID, cause error) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	if err := s.remove(ctx, id); err != nil {
		s.logger.Warn("bot create: delete after failure", "bot", id, "error", err)
		return &IncompleteBotError{BotID: id, Cause: cause, Cleanup: err}
	}
	return errors.Errorf("%w: %w", ErrHomeSession, cause)
}

// Get returns one bot.
func (s *Service) Get(ctx context.Context, id domain.BotID) (domain.Bot, error) {
	bot, found, err := s.store.GetBot(ctx, id)
	if err != nil {
		return domain.Bot{}, err
	}
	if !found {
		return domain.Bot{}, domain.ErrBotNotFound
	}
	if err := s.authorize(ctx, bot); err != nil {
		return domain.Bot{}, err
	}
	return bot, nil
}

// List returns the caller's bots, oldest first.
func (s *Service) List(ctx context.Context) ([]domain.Bot, error) {
	return s.store.ListBots(ctx, s.owner(ctx))
}

// Repos returns one bot's repos.
func (s *Service) Repos(ctx context.Context, id domain.BotID) ([]domain.BotRepo, error) {
	if _, err := s.Get(ctx, id); err != nil {
		return nil, err
	}
	return s.store.ListBotRepos(ctx, id)
}

// Update changes a bot's definition. A running home session is not told and
// not restarted: settings apply from its next start. That includes its agent
// choices and AskBeforeSessions, which its prompt's Session Limit is built
// from, so a running home keeps the limit it started with until it restarts.
// Its repos and objective are different: they reach it live through REPOS.md
// and OBJECTIVE.md.
func (s *Service) Update(ctx context.Context, id domain.BotID, in UpdateInput) (domain.Bot, error) {
	s.edits.Lock()
	defer s.edits.Unlock()
	bot, err := s.Get(ctx, id)
	if err != nil {
		return domain.Bot{}, err
	}
	before := bot.Settings
	if in.Name != nil {
		bot.Name = strings.TrimSpace(*in.Name)
	}
	if in.Color != nil {
		bot.Color = strings.TrimSpace(*in.Color)
	}
	if in.Settings != nil {
		bot.Settings = in.Settings.Normalize()
	} else {
		bot.Settings = bot.Settings.WithoutRetired()
	}
	if in.ByAgent {
		if err := checkAgentObjectiveChange(before, bot.Settings); err != nil {
			return domain.Bot{}, err
		}
	}
	// Any settings save rewrites the home files, not only one that changes
	// what they show: a retry after a failed rewrite repairs them.
	return s.save(ctx, bot, in.Settings != nil || objectiveChanged(before, bot.Settings))
}

// SetObjective replaces the bot's objective; empty goes back to the default.
// Its home session learns of it through OBJECTIVE.md. An agent may set it
// only when the user has allowed the bot to change its objective.
func (s *Service) SetObjective(ctx context.Context, id domain.BotID, objective string, byAgent bool) (domain.Bot, error) {
	s.edits.Lock()
	defer s.edits.Unlock()
	bot, err := s.Get(ctx, id)
	if err != nil {
		return domain.Bot{}, err
	}
	before := bot.Settings
	bot.Settings = bot.Settings.WithoutRetired()
	bot.Settings.Objective = objective
	bot.Settings = bot.Settings.Normalize()
	if byAgent {
		if err := checkAgentObjectiveChange(before, bot.Settings); err != nil {
			return domain.Bot{}, err
		}
	}
	// Always rewritten, even when unchanged: a retry after a failed rewrite
	// repairs the home's files.
	return s.save(ctx, bot, true)
}

// save validates and stores bot. With rewriteHome, the home session's
// OBJECTIVE.md (and REPOS.md) is rewritten; the bot is already saved by then,
// and its home writes them again when it next starts, so a failure there is
// only logged, and saving the same settings again retries it.
func (s *Service) save(ctx context.Context, bot domain.Bot, rewriteHome bool) (domain.Bot, error) {
	if err := bot.Validate(); err != nil {
		return domain.Bot{}, err
	}
	bot.UpdatedAt = s.clock()
	found, err := s.store.UpdateBot(ctx, bot)
	if err != nil {
		return domain.Bot{}, err
	}
	if !found {
		return domain.Bot{}, domain.ErrBotNotFound
	}
	if rewriteHome {
		if err := s.writeHomeFiles(ctx, bot); err != nil {
			s.logger.Warn("bot home: sync objective", "bot", bot.ID, "session", bot.HomeSessionID, "error", err)
		}
	}
	return bot, nil
}

// checkAgentObjectiveChange refuses what an agent may not do to the
// objective: change whether the bot may edit it, or change it while the user
// has not allowed that.
func checkAgentObjectiveChange(before, after domain.BotSettings) error {
	if before.ObjectiveEditable != after.ObjectiveEditable {
		return errors.Errorf("%w: only the user can allow or forbid it", domain.ErrBotObjectiveLocked)
	}
	if before.Objective != after.Objective && !before.ObjectiveEditable {
		return domain.ErrBotObjectiveLocked
	}
	return nil
}

// objectiveChanged reports a change OBJECTIVE.md shows: the objective, or
// whether the bot may change it.
func objectiveChanged(before, after domain.BotSettings) bool {
	return before.Objective != after.Objective || before.ObjectiveEditable != after.ObjectiveEditable
}

// ReplaceRepos makes repos the bot's whole repo list. A repo the bot keeps
// (same name) keeps its id, so sessions working in it stay linked. The home
// session's REPOS.md is rewritten, which is how its agent learns of the
// change.
func (s *Service) ReplaceRepos(ctx context.Context, id domain.BotID, in []RepoInput) ([]domain.BotRepo, error) {
	bot, err := s.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	existing, err := s.store.ListBotRepos(ctx, id)
	if err != nil {
		return nil, err
	}
	repos, err := s.resolveRepos(ctx, id, existing, in, s.clock())
	if err != nil {
		return nil, err
	}
	stored, err := s.store.ReplaceBotRepos(ctx, id, repos)
	if err != nil {
		return nil, err
	}
	// The repos are already saved; a stopped home session gets its copies
	// when it next starts, and the next invocation syncs again, so a failure
	// here is only logged.
	if err := s.syncHome(ctx, bot); err != nil {
		s.logger.Warn("bot home: sync repo copies", "bot", bot.ID, "session", bot.HomeSessionID, "error", err)
	}
	return stored, nil
}

// Delete deletes a bot for good. A bot is never archived: deleting it kills
// every session it has, home session and workers alike, removes the bot's
// folder with every session's worktrees, then the bot with its repos. As when
// a session is archived, nothing is forced: a worker with uncommitted changes
// keeps its folder for `ao session cleanup`. The sessions stay in history, no
// longer linked to a bot, and their branches stay in the repos. If a session
// cannot be ended, or the folder cannot be read, the bot is kept so the delete
// can be retried.
func (s *Service) Delete(ctx context.Context, id domain.BotID) error {
	if _, err := s.Get(ctx, id); err != nil {
		return err
	}
	return s.remove(ctx, id)
}

// remove is Delete without the access check.
func (s *Service) remove(ctx context.Context, id domain.BotID) error {
	if err := s.killSessions(ctx, id); err != nil {
		return err
	}
	if s.folders != nil {
		if err := s.folders.RemoveBotFolders(ctx, id); err != nil {
			return errors.Errorf("remove folder of bot %s: %w", id, err)
		}
	}
	_, err := s.store.DeleteBot(ctx, id)
	return err
}

// writeHomeFiles rewrites the home session's REPOS.md and OBJECTIVE.md.
func (s *Service) writeHomeFiles(ctx context.Context, bot domain.Bot) error {
	if s.folders == nil || bot.HomeSessionID == "" {
		return nil
	}
	if err := s.folders.WriteBotHomeFiles(ctx, bot.HomeSessionID); err != nil {
		return errors.Errorf("write the home files of bot %s: %w", bot.ID, err)
	}
	return nil
}

// syncHome brings the home session's REPOS.md and, while it runs, its repo
// copies in line with the bot's repos.
func (s *Service) syncHome(ctx context.Context, bot domain.Bot) error {
	if s.folders == nil || bot.HomeSessionID == "" {
		return nil
	}
	if err := s.folders.SyncBotHome(ctx, bot.HomeSessionID); err != nil {
		return errors.Errorf("sync the repo copies of bot %s: %w", bot.ID, err)
	}
	return nil
}

// killSessions kills a bot's live sessions. The home session goes first so it
// cannot start new workers while the rest are being killed; the list is read
// again after it, to catch a worker it started meanwhile. Workers are killed
// at the same time, since each kill waits for its own teardown.
func (s *Service) killSessions(ctx context.Context, id domain.BotID) error {
	bot, _, err := s.store.GetBot(ctx, id)
	if err != nil {
		return err
	}
	for _, home := range []bool{true, false} {
		sessions, err := s.store.ListSessionsByBot(ctx, id)
		if err != nil {
			return err
		}
		var (
			wg   sync.WaitGroup
			mu   sync.Mutex
			errs []error
		)
		for _, rec := range sessions {
			if rec.IsTerminated || home != (rec.ID == bot.HomeSessionID) {
				continue
			}
			wg.Add(1)
			go func(sid domain.SessionID) {
				defer wg.Done()
				if _, err := s.sessions.Kill(ctx, sid); err != nil {
					mu.Lock()
					errs = append(errs, errors.Errorf("kill session %s of bot %s: %w", sid, id, err))
					mu.Unlock()
				}
			}(rec.ID)
		}
		wg.Wait()
		if err := errors.Join(errs...); err != nil {
			return err
		}
	}
	return nil
}

// authorize is the one access check every bot read and write goes through.
// Locally every bot is the local user's, so it only refuses another owner's.
func (s *Service) authorize(ctx context.Context, bot domain.Bot) error {
	if bot.OwnerID != s.owner(ctx) {
		return domain.ErrBotNotFound
	}
	return nil
}

// owner is who is asking. Until sharing exists it is always the local user.
func (s *Service) owner(context.Context) string { return domain.LocalBotOwnerID }

// resolveRepos inspects each new repo and assigns ids and names. existing
// lets a kept repo keep its id and added time.
func (s *Service) resolveRepos(ctx context.Context, botID domain.BotID, existing []domain.BotRepo, in []RepoInput, now time.Time) ([]domain.BotRepo, error) {
	byName := make(map[string]domain.BotRepo, len(existing))
	for _, repo := range existing {
		byName[repo.Name] = repo
	}
	held := make(map[string]bool, len(existing))
	for _, repo := range existing {
		held[filepath.Clean(repo.Path)] = true
	}
	taken := make(map[string]bool, len(in))
	out := make([]domain.BotRepo, 0, len(in))
	for _, input := range in {
		if err := s.checkReady(ctx, input.Path, held); err != nil {
			return nil, err
		}
		facts, err := s.repos.InspectRepo(ctx, input.Path)
		if err != nil {
			return nil, errors.Errorf("%w: %s: %w", domain.ErrInvalidBotRepo, input.Path, err)
		}
		name := strings.TrimSpace(input.Name)
		if name == "" {
			name = uniqueRepoName(repoNameFromPath(facts.Path), taken)
		}
		if taken[name] {
			return nil, errors.Errorf("%w: %q", domain.ErrBotRepoNameExists, name)
		}
		taken[name] = true
		repo := domain.BotRepo{
			ID:            domain.BotRepoID(s.newID()),
			BotID:         botID,
			Name:          name,
			Path:          facts.Path,
			OriginURL:     facts.OriginURL,
			DefaultBranch: facts.DefaultBranch,
			Setup:         input.Setup,
			AddedAt:       now,
		}
		if kept, ok := byName[name]; ok {
			repo.ID = kept.ID
			repo.AddedAt = kept.AddedAt
		}
		if err := repo.Validate(); err != nil {
			return nil, err
		}
		out = append(out, repo)
	}
	return out, nil
}

// repoReadiness is the add-time check: a folder joins a bot only once it is
// a Git repo with a commit and an origin. GitRepos has it; an inspector
// without it (a test fake) skips the check.
type repoReadiness interface {
	RepoGaps(ctx context.Context, path string) ([]RepoGapID, error)
}

// checkReady refuses a new folder that still has gaps. A repo the bot already
// holds is kept as it is, even if it was added before this check existed.
func (s *Service) checkReady(ctx context.Context, path string, held map[string]bool) error {
	readiness, ok := s.repos.(repoReadiness)
	if !ok || held[filepath.Clean(strings.TrimSpace(path))] {
		return nil
	}
	gaps, err := readiness.RepoGaps(ctx, path)
	if err != nil {
		return errors.Errorf("%w: %s: %w", domain.ErrInvalidBotRepo, path, err)
	}
	if len(gaps) > 0 {
		return &RepoNotReadyError{Path: filepath.Clean(strings.TrimSpace(path)), Gaps: gaps}
	}
	return nil
}

var repoNameUnsafe = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

// repoNameFromPath derives a spawn name from a repo's folder name.
func repoNameFromPath(path string) string {
	name := repoNameUnsafe.ReplaceAllString(filepath.Base(path), "-")
	name = strings.TrimLeft(name, "._-")
	if len(name) > domain.MaxBotRepoNameLength {
		name = name[:domain.MaxBotRepoNameLength]
	}
	if name == "" {
		name = "repo"
	}
	return name
}

func uniqueRepoName(base string, taken map[string]bool) string {
	if !taken[base] {
		return base
	}
	for n := 2; ; n++ {
		suffix := fmt.Sprintf("-%d", n)
		candidate := base
		if len(candidate)+len(suffix) > domain.MaxBotRepoNameLength {
			candidate = candidate[:domain.MaxBotRepoNameLength-len(suffix)]
		}
		candidate += suffix
		if !taken[candidate] {
			return candidate
		}
	}
}

// botColorOrDefault is the chosen color, or the default blue when none is.
func botColorOrDefault(color string) string {
	if color = strings.TrimSpace(color); color != "" {
		return color
	}
	return domain.DefaultBotColor
}

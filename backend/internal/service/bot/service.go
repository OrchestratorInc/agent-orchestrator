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
	"reflect"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/OrchestratorInc/agent-orchestrator/backend/internal/session_manager"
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
	git      folderGit
	logger   *slog.Logger
	clock    func() time.Time
	newID    func() string
}

// New builds a Service.
func New(deps Deps) *Service {
	s := &Service{
		store:    deps.Store,
		sessions: deps.Sessions,
		repos:    deps.Repos,
		folders:  deps.Folders,
		git:      folderGit{gh: deps.GH},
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
	if s.git.gh == nil {
		s.git.gh = ghOutput
	}
	return s
}

// RepoInput adds one existing local repo to a bot. Name is what
// `ao spawn --repo` uses; empty derives it from the folder name.
type RepoInput struct {
	Name  string
	Path  string
	Setup domain.BotRepoSetup
}

// CreateInput is a new bot. Repos may be empty.
type CreateInput struct {
	Name      string
	Color     string
	Objective string
	Settings  domain.BotSettings
	Repos     []RepoInput
}

// UpdateInput changes a bot's definition. Nil fields are left as they are.
type UpdateInput struct {
	Name      *string
	Color     *string
	Objective *string
	Settings  *domain.BotSettings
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
// own folder. Any failure after the bot row exists deletes it again.
func (s *Service) Create(ctx context.Context, in CreateInput) (domain.Bot, error) {
	now := s.clock()
	bot := domain.Bot{
		ID:        domain.BotID(s.newID()),
		OwnerID:   domain.LocalBotOwnerID,
		Name:      strings.TrimSpace(in.Name),
		Color:     botColorOrDefault(in.Color),
		Objective: strings.TrimSpace(in.Objective),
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

// Update changes a bot's definition. When its objective or settings change,
// the home session hears it with the user's next message; nothing is sent
// to it now and it is not restarted.
func (s *Service) Update(ctx context.Context, id domain.BotID, in UpdateInput) (domain.Bot, error) {
	bot, err := s.Get(ctx, id)
	if err != nil {
		return domain.Bot{}, err
	}
	before := bot
	if in.Name != nil {
		bot.Name = strings.TrimSpace(*in.Name)
	}
	if in.Color != nil {
		bot.Color = strings.TrimSpace(*in.Color)
	}
	if in.Objective != nil {
		bot.Objective = strings.TrimSpace(*in.Objective)
	}
	if in.Settings != nil {
		bot.Settings = in.Settings.Normalize()
	} else {
		bot.Settings = bot.Settings.WithoutRetired()
	}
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
	if contextChanged(before, bot) {
		s.markContext(bot)
	}
	return bot, nil
}

// ReplaceRepos makes repos the bot's whole repo list. A repo the bot keeps
// (same name) keeps its id, so sessions working in it stay linked.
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
	s.markContext(bot)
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

// syncHome brings a running home session's repo copies in line with the
// bot's repos.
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

// contextMarks is the session manager's record of a bot's settings changes
// its home session has not heard yet. Folders provides it when wired with the
// session manager.
type contextMarks interface {
	MarkBotContextPending(bot domain.BotID) error
	PendingBotContext(bot domain.BotID) (string, error)
	ClearBotContextPending(bot domain.BotID, token string) error
}

func (s *Service) marks() contextMarks {
	marks, _ := s.folders.(contextMarks)
	return marks
}

// markContext records that the bot's settings changed. The home session is
// never sent a message for it: the change rides on the user's next message
// (see PrepareTurnContext), and a home session that starts again reads it from
// its system prompt.
func (s *Service) markContext(bot domain.Bot) {
	marks := s.marks()
	if marks == nil || bot.HomeSessionID == "" {
		return
	}
	if err := marks.MarkBotContextPending(bot.ID); err != nil {
		s.logger.Warn("bot context: record pending update", "bot", bot.ID, "error", err)
	}
}

// PrepareTurnContext gives a bot's home session its pending settings change,
// to ride on the user's next message as hidden context. It is rendered from
// the bot as it is now, so several changes arrive as one. accept settles it
// once the message is recorded. Any other session has nothing to add.
func (s *Service) PrepareTurnContext(ctx context.Context, id domain.SessionID) (string, func(context.Context) error, error) {
	marks := s.marks()
	if marks == nil {
		return "", nil, nil
	}
	rec, found, err := s.store.GetSession(ctx, id)
	if err != nil || !found || rec.Kind != domain.KindBot || rec.BotID == "" {
		return "", nil, err
	}
	bot, found, err := s.store.GetBot(ctx, rec.BotID)
	if err != nil || !found || bot.HomeSessionID != id {
		return "", nil, err
	}
	token, err := marks.PendingBotContext(bot.ID)
	if err != nil || token == "" {
		return "", nil, err
	}
	repos, err := s.store.ListBotRepos(ctx, bot.ID)
	if err != nil {
		return "", nil, err
	}
	accept := func(context.Context) error { return marks.ClearBotContextPending(bot.ID, token) }
	return sessionmanager.BotContextUpdate(bot, repos), accept, nil
}

// contextChanged reports whether any of the bot's settings changed (rules,
// role, agents and anything settings gain later), so the home session hears
// it with the user's next message. Name and color are only the bot's look,
// and the objective is no longer in the prompt (the role is).
func contextChanged(before, after domain.Bot) bool {
	return !reflect.DeepEqual(before.Settings, after.Settings)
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

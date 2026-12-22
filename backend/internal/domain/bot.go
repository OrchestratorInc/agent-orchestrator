package domain

import (
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// BotID identifies a bot. Bot ids are UUIDs so bots can later sync between
// machines without clashes.
type BotID string

// BotRepoID identifies one repo a bot owns.
type BotRepoID string

// BotRuntime names where a bot executes. Only local bots exist today; the
// column is there so a cloud runtime can plug in without reshaping the bot.
type BotRuntime string

// Bot runtimes.
const (
	BotRuntimeLocal BotRuntime = "local"
)

// BotsDirName is the folder under the data dir that holds every bot's
// folder, with one folder per session inside it and one worktree per repo
// inside that: ~/.ao/data/bots/<bot>/<session>/<repo>.
const BotsDirName = "bots"

// LocalBotOwnerID is the owner of every bot on this machine until sharing
// exists. Every read and write still goes through one access check.
const LocalBotOwnerID = "local"

// BotSettingsVersion is the schema version written into BotSettings. New keys
// are added without a migration; a breaking reshape bumps the version.
const BotSettingsVersion = 1

// Bot field bounds, in bytes.
const (
	MaxBotNameLength  = 64
	MaxBotColorLength = 32
	// DefaultBotColor is the color a bot gets when none is chosen: the blue
	// of the bot icon.
	DefaultBotColor      = "blue"
	MaxBotRepoNameLength = 64
)

// Bot validation and lookup errors.
var (
	ErrBotNotFound        = errors.New("bot not found")
	ErrBotNameExists      = errors.New("bot name already exists")
	ErrInvalidBotName     = errors.New("invalid bot name")
	ErrInvalidBotColor    = errors.New("invalid bot color")
	ErrInvalidBotSettings = errors.New("invalid bot settings")
	ErrBotRepoNameExists  = errors.New("bot repo name already exists")
	ErrBotRepoPathExists  = errors.New("bot repo path already exists")
	ErrInvalidBotRepo     = errors.New("invalid bot repo")
	// ErrBotRepoNotOwned reports a session linked to a repo of another bot.
	ErrBotRepoNotOwned = errors.New("bot repo belongs to another bot")
	// ErrBotSessionNotOwned reports a home session another bot started.
	ErrBotSessionNotOwned = errors.New("session belongs to another bot")
	// ErrBotDeleting is a bot whose delete is still running: hidden from
	// lists, and either gone or shown again once the delete ends.
	ErrBotDeleting = errors.New("bot is being deleted")
)

// Bot is a standalone, durable identity with settings. It is unrelated to
// projects: it owns its repos directly (BotRepo) and its sessions have no
// project. Its definition (name, color, settings) is kept apart from
// its local bindings (HomeSessionID here, repo paths on BotRepo).
type Bot struct {
	ID       BotID
	OwnerID  string
	Name     string
	Color    string
	Settings BotSettings
	Runtime  BotRuntime
	// HomeSessionID is the bot's long-lived conversation. Empty until the
	// daemon has started it, or after that session was deleted.
	HomeSessionID SessionID
	CreatedAt     time.Time
	UpdatedAt     time.Time
}

// BotSettings are a bot's own preferences, stored as one versioned JSON
// object. They take priority over global defaults and repo facts at spawn.
type BotSettings struct {
	Version int `json:"version"`
	// Worker and Orchestrator pick the agent harness and config for the
	// sessions the bot starts and for its home session.
	Worker       RoleOverride `json:"worker,omitempty"`
	Orchestrator RoleOverride `json:"orchestrator,omitempty"`
	// Reviewers and AutoReview mirror the project settings of the same name.
	Reviewers  []ReviewerConfig `json:"reviewers,omitempty"`
	AutoReview bool             `json:"autoReview,omitempty"`
	// AutoInjectCI, AutoInjectReview, TerminateOnPRMerge and
	// WorkersRequestReview mirror the project settings of the same name and
	// are copied into each worker the bot starts. Nil keeps the default:
	// on for the two inject switches, the user's global default for merge.
	AutoInjectCI         *bool `json:"autoInjectCI,omitempty"`
	AutoInjectReview     *bool `json:"autoInjectReview,omitempty"`
	TerminateOnPRMerge   *bool `json:"terminateOnPrMerge,omitempty"`
	WorkersRequestReview bool  `json:"workersRequestReview,omitempty"`
	// AskBeforeSessions is how many sessions the bot may start before it asks
	// the user. Zero means the default.
	AskBeforeSessions int `json:"askBeforeSessions,omitempty"`
	// Role is how the bot works. Orchestrator is the only role, and the
	// default; only the bot's prompt reads it.
	Role BotRole `json:"role,omitempty" enum:"orchestrator"`
	// Objective is what the bot works toward across every conversation. It
	// reaches the home session through its prompt and OBJECTIVE.md, which
	// Orchestrator rewrites whenever it changes. Empty means
	// DefaultBotObjective.
	Objective string `json:"objective,omitempty" maxLength:"8000" description:"What the bot works toward, at most 8000 bytes of UTF-8 (not characters). Empty means the default objective."`
	// ObjectiveEditable lets the bot's own sessions change Objective. Only
	// the user can turn it on or off; off, the daemon refuses an objective
	// change a bot session asks for.
	ObjectiveEditable bool `json:"objectiveEditable,omitempty"`
}

// MaxBotObjectiveLength bounds a bot's objective, in bytes.
const MaxBotObjectiveLength = 8000

// DefaultBotObjective is the objective of a bot that has none of its own.
const DefaultBotObjective = "Help the user get their work done on your repos. Take each request through to a finished result (a merged PR, an answer or a deliverable), keep the work you started moving, and raise anything that blocks it."

// ErrBotObjectiveLocked reports a bot session asking to change its bot's
// objective, or whether it may, when the user has not allowed it.
var ErrBotObjectiveLocked = errors.New("the user has not allowed this bot to change its objective")

// EffectiveObjective is the objective the bot works toward: its own, or the
// default when it has none.
func (s BotSettings) EffectiveObjective() string {
	if objective := strings.TrimSpace(s.Objective); objective != "" {
		return objective
	}
	return DefaultBotObjective
}

// BotRole is how a bot works.
type BotRole string

// BotRoleOrchestrator plans a goal, splits it into sessions across repos and
// keeps them in step. It is every bot's role.
const BotRoleOrchestrator BotRole = "orchestrator"

// ReviewerConfig is the reviewer part of the bot's settings in the shape the
// review engine resolves reviewers from: the bot's reviewers and its worker
// agent. Nothing else of a project applies to a bot.
func (s BotSettings) ReviewerConfig() ProjectConfig {
	return ProjectConfig{Reviewers: s.Reviewers, Worker: s.Worker}
}

// Valid reports whether r is a role this daemon accepts: orchestrator, or
// empty for the default.
func (r BotRole) Valid() bool {
	return r == "" || r == BotRoleOrchestrator
}

// Validate checks bounds that do not depend on other state.
func (s BotSettings) Validate() error {
	if s.Version < 0 || s.Version > BotSettingsVersion {
		return errors.Errorf("%w: unsupported version %d", ErrInvalidBotSettings, s.Version)
	}
	if s.AskBeforeSessions < 0 {
		return errors.Errorf("%w: askBeforeSessions must not be negative", ErrInvalidBotSettings)
	}
	if !s.Role.Valid() {
		return errors.Errorf("%w: unknown role %q", ErrInvalidBotSettings, s.Role)
	}
	if len(s.Objective) > MaxBotObjectiveLength || !utf8.ValidString(s.Objective) {
		return errors.Errorf("%w: objective must be at most %d bytes of text", ErrInvalidBotSettings, MaxBotObjectiveLength)
	}
	return nil
}

// WithoutRetired replaces a role an earlier daemon stored that this one no
// longer accepts (specialist, quick, custom) with the orchestrator role.
// Settings a bot carries over through an edit that does not send settings
// pass through it, so renaming such a bot, or deleting it, never fails on
// settings the caller did not send.
func (s BotSettings) WithoutRetired() BotSettings {
	if !s.Role.Valid() {
		s.Role = BotRoleOrchestrator
	}
	return s
}

// Normalize stamps the current settings version, trims the role and the
// objective and fills in the default orchestrator role. An objective equal to
// the default is stored as empty, so the bot keeps following the default if
// it changes.
func (s BotSettings) Normalize() BotSettings {
	s.Version = BotSettingsVersion
	s.Objective = strings.TrimSpace(s.Objective)
	if s.Objective == DefaultBotObjective {
		s.Objective = ""
	}
	s.Role = BotRole(strings.TrimSpace(string(s.Role)))
	if s.Role == "" {
		s.Role = BotRoleOrchestrator
	}
	return s
}

// Validate checks the bot's own fields.
func (b Bot) Validate() error {
	if err := ValidateBotName(b.Name); err != nil {
		return err
	}
	if err := ValidateBotColor(b.Color); err != nil {
		return err
	}
	return b.Settings.Validate()
}

// ValidateBotName checks a bot's display name.
func ValidateBotName(name string) error {
	if strings.TrimSpace(name) == "" || name != strings.TrimSpace(name) {
		return errors.Errorf("%w: must be non-empty without surrounding spaces", ErrInvalidBotName)
	}
	if len(name) > MaxBotNameLength || !utf8.ValidString(name) {
		return errors.Errorf("%w: at most %d bytes of text", ErrInvalidBotName, MaxBotNameLength)
	}
	return nil
}

// ValidateBotColor checks a bot's color token. Colors are palette names the
// frontend owns, so only their shape is checked here.
func ValidateBotColor(color string) error {
	if color == "" || len(color) > MaxBotColorLength || !botTokenPattern.MatchString(color) {
		return errors.Errorf("%w: %q", ErrInvalidBotColor, color)
	}
	return nil
}

// BotRepo is one repo a bot works on, owned by the bot. No project record
// exists for it. OriginURL identifies the repo across machines; Path is this
// machine's binding.
type BotRepo struct {
	ID            BotRepoID
	BotID         BotID
	Name          string
	Path          string
	OriginURL     string
	DefaultBranch string
	Setup         BotRepoSetup
	AddedAt       time.Time
}

// BotRepoSetup is the per-repo workspace setup applied when a bot session's
// worktree is created and removed. It mirrors the same ProjectConfig fields.
type BotRepoSetup struct {
	ScriptTrust string            `json:"scriptTrust,omitempty"`
	Env         map[string]string `json:"env,omitempty"`
	Symlinks    []string          `json:"symlinks,omitempty"`
	PostCreate  []string          `json:"postCreate,omitempty"`
	PreRemove   []string          `json:"preRemove,omitempty"`
}

// Validate checks the repo's own fields.
func (r BotRepo) Validate() error {
	if err := ValidateBotRepoName(r.Name); err != nil {
		return err
	}
	if strings.TrimSpace(r.Path) == "" {
		return errors.Errorf("%w: path is required", ErrInvalidBotRepo)
	}
	return nil
}

// BotReposFileName is the file Orchestrator writes in a bot's home session
// folder listing the bot's repos. No repo may take its name, since each repo
// is a folder of that name beside it.
const BotReposFileName = "REPOS.md"

// BotObjectiveFileName is the file Orchestrator writes in a bot's home session
// folder holding the bot's objective. No repo may take its name either.
const BotObjectiveFileName = "OBJECTIVE.md"

// IsReservedBotRepoName reports a name a repo may not take because a file
// Orchestrator writes in the home folder has it. Case is ignored, for
// case-insensitive disks.
func IsReservedBotRepoName(name string) bool {
	return strings.EqualFold(name, BotReposFileName) || strings.EqualFold(name, BotObjectiveFileName)
}

// ValidateBotRepoName checks a repo's name: the folder its worktree takes in
// a bot session's folder.
func ValidateBotRepoName(name string) error {
	if name == "" || len(name) > MaxBotRepoNameLength || !botTokenPattern.MatchString(name) {
		return errors.Errorf("%w: name %q must be 1-%d letters, digits, '.', '_' or '-'", ErrInvalidBotRepo, name, MaxBotRepoNameLength)
	}
	if IsReservedBotRepoName(name) {
		return errors.Errorf("%w: name %q is reserved", ErrInvalidBotRepo, name)
	}
	return nil
}

var botTokenPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)

package domain

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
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
	DefaultBotColor       = "blue"
	MaxBotObjectiveLength = 4 << 10
	MaxBotRulesLength     = 16 << 10
	// MaxBotRoleDetailLength bounds the text of a custom role.
	MaxBotRoleDetailLength = 4 << 10
	MaxBotRepoNameLength   = 64
)

// Bot validation and lookup errors.
var (
	ErrBotNotFound         = errors.New("bot not found")
	ErrBotNameExists       = errors.New("bot name already exists")
	ErrInvalidBotName      = errors.New("invalid bot name")
	ErrInvalidBotColor     = errors.New("invalid bot color")
	ErrInvalidBotObjective = errors.New("invalid bot objective")
	ErrInvalidBotSettings  = errors.New("invalid bot settings")
	ErrBotRepoNameExists   = errors.New("bot repo name already exists")
	ErrBotRepoPathExists   = errors.New("bot repo path already exists")
	ErrInvalidBotRepo      = errors.New("invalid bot repo")
	// ErrBotRepoNotOwned reports a session linked to a repo of another bot.
	ErrBotRepoNotOwned = errors.New("bot repo belongs to another bot")
	// ErrBotSessionNotOwned reports a home session another bot started.
	ErrBotSessionNotOwned = errors.New("session belongs to another bot")
)

// Bot is a standalone, durable identity with settings. It is unrelated to
// projects: it owns its repos directly (BotRepo) and its sessions have no
// project. Its definition (name, color, objective, settings) is kept apart from
// its local bindings (HomeSessionID here, repo paths on BotRepo).
type Bot struct {
	ID        BotID
	OwnerID   string
	Name      string
	Color     string
	Objective string
	Settings  BotSettings
	Runtime   BotRuntime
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
	// Rules are the bot's standing instructions. They replace
	// orchestratorRules for this bot.
	Rules string `json:"rules,omitempty"`
	// AskBeforeSessions is how many sessions the bot may start before it asks
	// the user. Zero means the default.
	AskBeforeSessions int `json:"askBeforeSessions,omitempty"`
	// Role is how the bot works; empty means unset, and the bot picks how to
	// work per message. Only the bot's prompt reads it.
	Role BotRole `json:"role,omitempty" enum:"orchestrator,quick,custom"`
	// RoleDetail is the text of a custom role; only a custom role has one.
	RoleDetail string `json:"roleDetail,omitempty"`
}

// BotRole is how a bot works. The zero value is unset.
type BotRole string

// Bot roles.
const (
	// BotRoleOrchestrator plans a goal, splits it into sessions across repos
	// and keeps them in step.
	BotRoleOrchestrator BotRole = "orchestrator"
	// BotRoleQuick takes small, short-running tasks, one worker each.
	BotRoleQuick BotRole = "quick"
	// BotRoleCustom follows the user's own description in RoleDetail.
	BotRoleCustom BotRole = "custom"
)

// Valid reports whether r is unset or a known role.
func (r BotRole) Valid() bool {
	switch r {
	case "", BotRoleOrchestrator, BotRoleQuick, BotRoleCustom:
		return true
	}
	return false
}

// Validate checks bounds that do not depend on other state.
func (s BotSettings) Validate() error {
	if s.Version < 0 || s.Version > BotSettingsVersion {
		return fmt.Errorf("%w: unsupported version %d", ErrInvalidBotSettings, s.Version)
	}
	if len(s.Rules) > MaxBotRulesLength {
		return fmt.Errorf("%w: rules exceed %d bytes", ErrInvalidBotSettings, MaxBotRulesLength)
	}
	if s.AskBeforeSessions < 0 {
		return fmt.Errorf("%w: askBeforeSessions must not be negative", ErrInvalidBotSettings)
	}
	if !s.Role.Valid() {
		return fmt.Errorf("%w: unknown role %q", ErrInvalidBotSettings, s.Role)
	}
	if len(s.RoleDetail) > MaxBotRoleDetailLength || !utf8.ValidString(s.RoleDetail) {
		return fmt.Errorf("%w: roleDetail must be at most %d bytes of text", ErrInvalidBotSettings, MaxBotRoleDetailLength)
	}
	if s.Role == BotRoleCustom && strings.TrimSpace(s.RoleDetail) == "" {
		return fmt.Errorf("%w: a custom role needs roleDetail", ErrInvalidBotSettings)
	}
	if s.Role != BotRoleCustom && s.RoleDetail != "" {
		return fmt.Errorf("%w: roleDetail is only for a custom role", ErrInvalidBotSettings)
	}
	return nil
}

// WithoutRetired drops what an earlier daemon stored that this one no longer
// accepts: a removed role (such as "specialist", which reads as unset) and a
// roleDetail on a role other than custom. Settings a bot carries over through
// an edit that does not send settings pass through it, so renaming such a
// bot, or deleting it, never fails on settings the caller did not send.
func (s BotSettings) WithoutRetired() BotSettings {
	if !s.Role.Valid() {
		s.Role = ""
	}
	if s.Role != BotRoleCustom {
		s.RoleDetail = ""
	}
	return s
}

// Normalize stamps the current settings version and trims the role.
func (s BotSettings) Normalize() BotSettings {
	s.Version = BotSettingsVersion
	s.Role = BotRole(strings.TrimSpace(string(s.Role)))
	s.RoleDetail = strings.TrimSpace(s.RoleDetail)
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
	if len(b.Objective) > MaxBotObjectiveLength || !utf8.ValidString(b.Objective) {
		return fmt.Errorf("%w: at most %d bytes of text", ErrInvalidBotObjective, MaxBotObjectiveLength)
	}
	return b.Settings.Validate()
}

// ValidateBotName checks a bot's display name.
func ValidateBotName(name string) error {
	if strings.TrimSpace(name) == "" || name != strings.TrimSpace(name) {
		return fmt.Errorf("%w: must be non-empty without surrounding spaces", ErrInvalidBotName)
	}
	if len(name) > MaxBotNameLength || !utf8.ValidString(name) {
		return fmt.Errorf("%w: at most %d bytes of text", ErrInvalidBotName, MaxBotNameLength)
	}
	return nil
}

// ValidateBotColor checks a bot's color token. Colors are palette names the
// frontend owns, so only their shape is checked here.
func ValidateBotColor(color string) error {
	if color == "" || len(color) > MaxBotColorLength || !botTokenPattern.MatchString(color) {
		return fmt.Errorf("%w: %q", ErrInvalidBotColor, color)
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
	Env        map[string]string `json:"env,omitempty"`
	Symlinks   []string          `json:"symlinks,omitempty"`
	PostCreate []string          `json:"postCreate,omitempty"`
	PreRemove  []string          `json:"preRemove,omitempty"`
}

// Validate checks the repo's own fields.
func (r BotRepo) Validate() error {
	if err := ValidateBotRepoName(r.Name); err != nil {
		return err
	}
	if strings.TrimSpace(r.Path) == "" {
		return fmt.Errorf("%w: path is required", ErrInvalidBotRepo)
	}
	return nil
}

// ValidateBotRepoName checks the name `ao spawn --repo <name>` uses.
func ValidateBotRepoName(name string) error {
	if name == "" || len(name) > MaxBotRepoNameLength || !botTokenPattern.MatchString(name) {
		return fmt.Errorf("%w: name %q must be 1-%d letters, digits, '.', '_' or '-'", ErrInvalidBotRepo, name, MaxBotRepoNameLength)
	}
	return nil
}

var botTokenPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)

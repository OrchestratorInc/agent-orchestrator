package domain

import (
	"path/filepath"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// MaxProjectBotNameLength bounds a bot's name.
const MaxProjectBotNameLength = 64

// MaxProjectBotObjectiveLength bounds a bot's objective.
const MaxProjectBotObjectiveLength = 4000

// DefaultProjectBotColor is the color a bot shows before the user picks one.
const DefaultProjectBotColor = "blue"

// ProjectBotDefaultColors are the colors bots show before the user picks one,
// handed out in this order so projects start apart. They are the app's
// palette names (frontend lib/bot-palette.ts), starting at the default.
var ProjectBotDefaultColors = []string{"blue", "green", "violet", "amber", "teal", "pink", "orange", "red"}

var projectBotColorPattern = regexp.MustCompile(`^[a-z][a-z0-9.-]{0,31}$`)

// ProjectBot is how Orchestrator V2 shows a project: a bot with its own name,
// color and objective. V1 ignores it. Only the bot endpoint writes it.
type ProjectBot struct {
	// Name is unique per host, ignoring case. Empty shows the project's name.
	Name string `json:"name,omitempty"`
	// Color is a palette token such as "blue".
	Color string `json:"color,omitempty"`
	// Objective is what the bot works toward; it goes into the orchestrator's
	// system prompt alongside the orchestrator rules.
	Objective string `json:"objective,omitempty"`
	// SetUp records that the user saved or skipped the "Name your bot" card.
	SetUp bool `json:"setUp,omitempty"`
}

// Validate checks the bot's own fields.
func (b ProjectBot) Validate() error {
	if name := strings.TrimSpace(b.Name); name != b.Name {
		return errors.Errorf("bot name must not start or end with spaces")
	}
	if utf8.RuneCountInString(b.Name) > MaxProjectBotNameLength {
		return errors.Errorf("bot name must be %d characters or fewer", MaxProjectBotNameLength)
	}
	for _, r := range b.Name {
		if unicode.IsControl(r) || r == '@' {
			return errors.Errorf("bot name must not contain control characters or '@'")
		}
	}
	if b.Color != "" && !projectBotColorPattern.MatchString(b.Color) {
		return errors.Errorf("bot color %q is not a palette name", b.Color)
	}
	if utf8.RuneCountInString(b.Objective) > MaxProjectBotObjectiveLength {
		return errors.Errorf("bot objective must be %d characters or fewer", MaxProjectBotObjectiveLength)
	}
	return nil
}

// ProjectObjectivePath is where Orchestrator keeps a project's OBJECTIVE.md.
// It lives under the data dir so it never dirties a repo checkout.
func ProjectObjectivePath(dataDir string, id ProjectID) string {
	return filepath.Join(dataDir, "project-files", string(id), ProjectObjectiveFileName)
}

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
	// V2Marked records that the orchestrator's conversation has its one
	// "V1 → V2" marker, or needed none (it had no V1 history).
	V2Marked bool `json:"v2Marked,omitempty"`
}

// OrchestratorV2Event is the system activity event that marks where a
// project's orchestrator conversation moved from Orchestrator V1 to V2.
const OrchestratorV2Event = "orchestrator.v2"

// OrchestratorV2ProviderItemID keys a conversation's one "V1 → V2" marker, so
// a repeated write finds the marker already there.
const OrchestratorV2ProviderItemID = "ao-orchestrator-v2"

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

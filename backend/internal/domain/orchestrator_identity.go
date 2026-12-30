package domain

import (
	"cmp"
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// Limits an orchestrator's identity shares with Cloud.
const (
	MaxOrchestratorNameLength      = 64
	MaxOrchestratorObjectiveBytes  = 16 << 10
	MaxOrchestratorObjectiveRules  = 8 << 10
	MaxOrchestratorColorLength     = 32
	orchestratorColorCharacterPart = `[a-z][a-z0-9-]*`
)

// OrchestratorDefaultColors are the colors orchestrators show before the user
// picks one, handed out in this order so they start apart. They are the app's
// palette names (frontend lib/bot-palette.ts), starting at the default.
var OrchestratorDefaultColors = []string{"blue", "green", "violet", "amber", "teal", "pink", "lime", "red"}

// ErrProjectConfigUnreadable refuses a config write over a stored config that
// cannot be parsed, so the stored one is left as it is.
var ErrProjectConfigUnreadable = errors.New("stored project config cannot be read")

// ErrProjectConfigChanged refuses a config write made against an older read of the config.
var ErrProjectConfigChanged = errors.New("project config changed since it was read")

// ErrNoObjectiveSuggestion refuses an objective suggested by an orchestrator that has none left to suggest.
var ErrNoObjectiveSuggestion = errors.New("this orchestrator has no objective to suggest: only one that became an orchestrator on the move to V2 suggests one, once, while it has none")

var orchestratorColorPattern = regexp.MustCompile(`^` + orchestratorColorCharacterPart + `(\.` + orchestratorColorCharacterPart + `)?$`)

// OrchestratorIdentity is who a project's orchestrator is in Orchestrator V2:
// its name, look and objective. V1 ignores it. Only the identity endpoint
// writes it.
type OrchestratorIdentity struct {
	// Name is unique per host, ignoring case. Empty shows the project's name.
	Name string `json:"name,omitempty"`
	// Color is a look token, "colour" or "colour.character".
	Color string `json:"color,omitempty"`
	// Objective is what the orchestrator works toward.
	Objective string `json:"objective,omitempty"`
	// ObjectiveTemplate is the ready objective it was made from, empty for one the user wrote.
	ObjectiveTemplate string `json:"objectiveTemplate,omitempty"`
	// ObjectiveRules is how the orchestrator works toward the objective: its template's rules, or ones it wrote itself.
	// They are separate from orchestratorRules, which are the user's and win over these.
	ObjectiveRules string `json:"objectiveRules,omitempty"`
	// PRWatch attaches the PR watch tool. Only an orchestrator whose objective needs it has it.
	PRWatch bool `json:"prWatch,omitempty"`
	// PRWatchLimit is how many different PRs this orchestrator may watch at once. Zero means DefaultPRWatchLimit; only
	// the user's ask raises it, up to MaxWatchedPRs.
	PRWatchLimit int `json:"prWatchLimit,omitempty"`
	// SetUp records that the user saved or skipped the first-open setup.
	SetUp bool `json:"setUp,omitempty"`
	// V2Marked records that the orchestrator's conversation has the "V1 → V2"
	// marker of its current stay in V2, or needed none (it had no history).
	// Going back to V1 clears it, so the next move to V2 is marked again.
	V2Marked bool `json:"v2Marked,omitempty"`
	// FirstFocus is where a project that became an orchestrator on the move to V2 stands with the one question it asks
	// when it has no objective: what to focus on today, then whether to keep that as its objective. Only the store writes it.
	FirstFocus FirstFocus `json:"firstFocus,omitempty"`
	// StoppedWork is the orchestrator whose unfinished request the one replacing it has not got yet. Only the store writes it.
	StoppedWork *StoppedOrchestratorWork `json:"stoppedWork,omitempty"`
}

// StoppedOrchestratorWork names an orchestrator stopped mid-request to be replaced. Its session keeps the request.
type StoppedOrchestratorWork struct {
	SessionID SessionID `json:"sessionId"`
	StoppedAt time.Time `json:"stoppedAt"`
}

// FirstFocus is a step of a converted orchestrator's first question. Empty means there is nothing (more) to ask.
type FirstFocus string

const (
	// FirstFocusAsk means it has not asked the user what to focus on yet.
	FirstFocusAsk FirstFocus = "ask"
	// FirstFocusAsked means it asked, and may suggest one objective from the answer.
	FirstFocusAsked FirstFocus = "asked"
)

// OrchestratorV2Event is the system activity event that marks where a
// project's orchestrator conversation moved from Orchestrator V1 to V2.
const OrchestratorV2Event = "orchestrator.v2"

// OrchestratorV1Event is the system activity event that marks where a
// project's orchestrator conversation went back from Orchestrator V2 to V1.
const OrchestratorV1Event = "orchestrator.v1"

// OrchestratorV2ProviderItemID prefixes the key of a conversation's "V1 → V2"
// markers; see OrchestratorMarkerProviderItemID.
const OrchestratorV2ProviderItemID = "ao-orchestrator-v2"

// OrchestratorV1ProviderItemID prefixes the key of a conversation's "V2 → V1"
// markers; see OrchestratorMarkerProviderItemID.
const OrchestratorV1ProviderItemID = "ao-orchestrator-v1"

// OrchestratorMarkerProviderItemID keys one switch marker by where in the
// conversation it was written, so each switch has its own marker and a
// repeated write of the same switch finds it already there.
func OrchestratorMarkerProviderItemID(prefix string, latestSequence int64) string {
	return prefix + "@" + strconv.FormatInt(latestSequence, 10)
}

// Validate checks the identity against the limits shared with Cloud.
func (i OrchestratorIdentity) Validate() error {
	if strings.TrimSpace(i.Name) != i.Name {
		return errors.Errorf("orchestrator name must not start or end with spaces")
	}
	if utf8.RuneCountInString(i.Name) > MaxOrchestratorNameLength {
		return errors.Errorf("orchestrator name must be %d characters or fewer", MaxOrchestratorNameLength)
	}
	for _, r := range i.Name {
		if unicode.IsControl(r) || r == '@' {
			return errors.Errorf("orchestrator name must not contain control characters or '@'")
		}
	}
	if i.Color != "" && (len(i.Color) > MaxOrchestratorColorLength || !orchestratorColorPattern.MatchString(i.Color)) {
		return errors.Errorf("orchestrator color %q must be \"colour\" or \"colour.character\", %d characters or fewer", i.Color, MaxOrchestratorColorLength)
	}
	if len(i.Objective) > MaxOrchestratorObjectiveBytes {
		return errors.Errorf("orchestrator objective must be %d KB or less", MaxOrchestratorObjectiveBytes>>10)
	}
	if i.PRWatchLimit < 0 || i.PRWatchLimit > MaxWatchedPRs {
		return errors.Errorf("PR watch limit must be between 1 and %d", MaxWatchedPRs)
	}
	if len(i.ObjectiveRules) > MaxOrchestratorObjectiveRules {
		return errors.Errorf("orchestrator objective rules must be %d KB or less", MaxOrchestratorObjectiveRules>>10)
	}
	return nil
}

// SetObjective changes the objective. Clear settings derived from the old objective.
func (i *OrchestratorIdentity) SetObjective(objective string) {
	if objective == i.Objective {
		return
	}
	i.Objective = objective
	i.ObjectiveTemplate, i.ObjectiveRules, i.PRWatch, i.PRWatchLimit = "", "", false, 0
}

// SetObjectiveTemplate makes the objective a ready one: its template's rules and PR watch replace the current ones.
// An unknown template, or one with no objective, leaves the identity as it is.
func (i *OrchestratorIdentity) SetObjectiveTemplate(template string) {
	rules, ok := OrchestratorObjectiveTemplateRules(template)
	if !ok || i.Objective == "" {
		return
	}
	i.ObjectiveTemplate, i.ObjectiveRules, i.PRWatch = template, rules, OrchestratorObjectiveTemplateNeedsPRWatch(template)
}

// PRWatchMax is how many different PRs the orchestrator may watch at once.
func (i OrchestratorIdentity) PRWatchMax() int {
	if i.PRWatchLimit <= 0 {
		return DefaultPRWatchLimit
	}
	return min(i.PRWatchLimit, MaxWatchedPRs)
}

// ProjectObjectivePath is where Orchestrator keeps a project's OBJECTIVE.md for a V1 orchestrator.
// It lives under the data dir so it never dirties a repo checkout.
func ProjectObjectivePath(dataDir string, id ProjectID) string {
	return filepath.Join(dataDir, "project-files", string(id), ProjectObjectiveFileName)
}

// NewOrchestratorDefaultColors picks a default color for each project with neither a chosen nor a saved one, in
// registration order: the palette color fewest projects use, earliest in the palette on a tie. A chosen color counts
// once however many chose it, so with nothing saved yet this is the order the colors were always shown in.
func NewOrchestratorDefaultColors(projects []ProjectRecord) map[string]string {
	ordered := slices.Clone(projects)
	slices.SortStableFunc(ordered, func(a, b ProjectRecord) int { return a.RegisteredAt.Compare(b.RegisteredAt) })
	uses := map[string]int{}
	chosen := map[string]bool{}
	for _, project := range ordered {
		if identity := project.Config.Identity; identity != nil && identity.Color != "" {
			base, _, _ := strings.Cut(identity.Color, ".")
			chosen[base] = true
		} else if project.DefaultColor != "" {
			uses[project.DefaultColor]++
		}
	}
	for base := range chosen {
		uses[base]++
	}
	out := map[string]string{}
	for _, project := range ordered {
		if identity := project.Config.Identity; (identity != nil && identity.Color != "") || project.DefaultColor != "" {
			continue
		}
		pick := OrchestratorDefaultColors[0]
		for _, color := range OrchestratorDefaultColors[1:] {
			if uses[color] < uses[pick] {
				pick = color
			}
		}
		out[project.ID] = pick
		uses[pick]++
	}
	return out
}

// OrchestratorNames is the name each project's orchestrator goes by, never the same for two, ignoring case.
func OrchestratorNames(projects []ProjectRecord) map[string]string {
	ordered := slices.Clone(projects)
	slices.SortStableFunc(ordered, func(a, b ProjectRecord) int { return a.RegisteredAt.Compare(b.RegisteredAt) })
	names := make(map[string]string, len(ordered))
	taken := map[string]bool{}
	chosen := func(project ProjectRecord) string {
		if project.Config.Identity == nil {
			return ""
		}
		return project.Config.Identity.Name
	}
	for _, project := range ordered {
		if name := chosen(project); name != "" && !taken[strings.ToLower(name)] {
			names[project.ID], taken[strings.ToLower(name)] = name, true
		}
	}
	for _, project := range ordered {
		if names[project.ID] != "" {
			continue
		}
		base := cmp.Or(chosen(project), project.DisplayName)
		if strings.TrimSpace(base) == "" {
			base = project.ID
		}
		name := base
		for i := 2; taken[strings.ToLower(name)]; i++ {
			name = fmt.Sprintf("%s-%d", base, i)
		}
		names[project.ID], taken[strings.ToLower(name)] = name, true
	}
	return names
}

// OpeningQuestion is where a note that has an orchestrator ask the user something stands.
type OpeningQuestion struct {
	// MessageID is the client message id it was sent under, or is to be sent under.
	MessageID string
	Sent      bool
	// Running means its turn has not asked yet.
	Running bool
	// Lost means an earlier note ended before the user saw a question.
	Lost bool
}

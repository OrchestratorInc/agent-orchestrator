package project

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// SetBotInput is the body shape for PATCH /api/v1/projects/{id}/bot. Each
// field left out keeps its stored value.
type SetBotInput struct {
	Name      *string `json:"name,omitempty"`
	Color     *string `json:"color,omitempty"`
	Objective *string `json:"objective,omitempty"`
	SetUp     *bool   `json:"setUp,omitempty"`
}

// BotIdentity is a project's bot as V2 shows it. Name is never empty: a bot
// without its own name shows the project's, with a suffix when another bot
// already has it.
type BotIdentity struct {
	Name      string `json:"name"`
	Color     string `json:"color"`
	Objective string `json:"objective,omitempty"`
	SetUp     bool   `json:"setUp"`
	// NameSet is true when the user chose the name; false when it is the
	// project's name.
	NameSet bool `json:"nameSet"`
	// ChatUnsupported is set when the project's orchestrator agent has no Chat
	// driver. Orchestrator V2 shows such a project as a project, not as an
	// orchestrator: its orchestrator view is a chat, and the agent cannot run in one.
	ChatUnsupported bool `json:"chatUnsupported,omitempty"`
}

// SetBot edits a project's bot. Names are unique on this host, ignoring case,
// because a bot is addressed by name.
func (m *Service) SetBot(ctx context.Context, id domain.ProjectID, in SetBotInput) (Project, error) {
	m.addMu.Lock()
	defer m.addMu.Unlock()
	row, err := m.activeProject(ctx, id)
	if err != nil {
		return Project{}, err
	}
	bot := domain.ProjectBot{}
	if row.Config.Bot != nil {
		bot = *row.Config.Bot
	}
	if in.Name != nil {
		bot.Name = strings.TrimSpace(*in.Name)
	}
	if in.Color != nil {
		bot.Color = strings.TrimSpace(*in.Color)
	}
	if in.Objective != nil {
		bot.Objective = strings.TrimSpace(*in.Objective)
	}
	if in.SetUp != nil {
		bot.SetUp = *in.SetUp
	}
	if err := bot.Validate(); err != nil {
		return Project{}, apierr.Invalid("INVALID_BOT", err.Error(), nil)
	}
	if bot.Name != "" {
		projects, err := m.store.ListProjects(ctx)
		if err != nil {
			return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load projects")
		}
		for _, other := range projects {
			if other.ID == row.ID {
				continue
			}
			if strings.EqualFold(explicitOrDefaultBotName(other), bot.Name) {
				return Project{}, apierr.Conflict("BOT_NAME_TAKEN", fmt.Sprintf("Another bot on this computer is already called %q", bot.Name), map[string]any{
					"projectId":    other.ID,
					"suggestedFix": "Pick a different name.",
				})
			}
		}
	}
	if _, err := m.store.SetProjectBot(ctx, row.ID, bot); err != nil {
		return Project{}, apierr.Internal("PROJECT_SETTINGS_UPDATE_FAILED", "Failed to update the bot")
	}
	row.Config.Bot = &bot
	if in.Objective != nil {
		m.refreshProjectFiles(ctx, row)
	}
	return m.projectWithRepos(ctx, row)
}

func explicitOrDefaultBotName(row domain.ProjectRecord) string {
	if row.Config.Bot != nil && row.Config.Bot.Name != "" {
		return row.Config.Bot.Name
	}
	return projectDisplayName(row)
}

// defaultBotColors gives each project without a chosen color its own, in
// registration order: first the palette colors no project chose, then the
// palette again from the start.
func defaultBotColors(ordered []domain.ProjectRecord) map[string]string {
	chosen := map[string]bool{}
	for _, row := range ordered {
		if bot := row.Config.Bot; bot != nil && bot.Color != "" {
			base, _, _ := strings.Cut(bot.Color, ".")
			chosen[base] = true
		}
	}
	var free []string
	for _, color := range domain.ProjectBotDefaultColors {
		if !chosen[color] {
			free = append(free, color)
		}
	}
	out := make(map[string]string, len(ordered))
	next := 0
	for _, row := range ordered {
		if bot := row.Config.Bot; bot != nil && bot.Color != "" {
			continue
		}
		if next < len(free) {
			out[row.ID] = free[next]
		} else {
			out[row.ID] = domain.ProjectBotDefaultColors[(next-len(free))%len(domain.ProjectBotDefaultColors)]
		}
		next++
	}
	return out
}

// botIdentities is the package's botIdentities, with each bot marked when its
// project's orchestrator agent cannot run in Chat.
func (m *Service) botIdentities(rows []domain.ProjectRecord) map[string]BotIdentity {
	out := botIdentities(rows)
	if m.supportsChat == nil {
		return out
	}
	for _, row := range rows {
		harness := row.Config.Orchestrator.Harness
		if identity, ok := out[row.ID]; ok && harness != "" && !m.supportsChat(harness) {
			identity.ChatUnsupported = true
			out[row.ID] = identity
		}
	}
	return out
}

// botIdentities resolves every project's bot. Chosen names are taken first;
// a project showing its own name gets a "-2", "-3" suffix when that name is
// already taken, in registration order.
func botIdentities(rows []domain.ProjectRecord) map[string]BotIdentity {
	ordered := append([]domain.ProjectRecord(nil), rows...)
	sort.SliceStable(ordered, func(i, j int) bool { return ordered[i].RegisteredAt.Before(ordered[j].RegisteredAt) })
	taken := map[string]bool{}
	out := make(map[string]BotIdentity, len(rows))
	for _, row := range ordered {
		if row.Config.Bot != nil && row.Config.Bot.Name != "" {
			taken[strings.ToLower(row.Config.Bot.Name)] = true
		}
	}
	defaults := defaultBotColors(ordered)
	for _, row := range ordered {
		identity := BotIdentity{Color: defaults[row.ID]}
		if bot := row.Config.Bot; bot != nil {
			identity.Objective, identity.SetUp = bot.Objective, bot.SetUp
			if bot.Color != "" {
				identity.Color = bot.Color
			}
			if bot.Name != "" {
				identity.Name, identity.NameSet = bot.Name, true
			}
		}
		if !identity.NameSet {
			base := projectDisplayName(row)
			name := base
			for i := 2; taken[strings.ToLower(name)]; i++ {
				name = fmt.Sprintf("%s-%d", base, i)
			}
			taken[strings.ToLower(name)] = true
			identity.Name = name
		}
		out[row.ID] = identity
	}
	return out
}

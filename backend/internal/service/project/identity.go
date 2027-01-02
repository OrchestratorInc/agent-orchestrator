package project

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"sort"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/clienttz"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// SetIdentityInput is the body shape for PATCH /api/v1/projects/{id}/identity.
// Each field left out keeps its stored value.
type SetIdentityInput struct {
	Name      *string `json:"name,omitempty"`
	Color     *string `json:"color,omitempty"`
	Objective *string `json:"objective,omitempty"`
	// ObjectiveTemplate, sent with an objective, names the ready objective it is: the orchestrator takes that template's
	// rules, PR watch and routines. An unknown template is ignored.
	ObjectiveTemplate *string `json:"objectiveTemplate,omitempty"`
	// ObjectiveRules replaces the rules the orchestrator follows for its objective. Changing the objective keeps them until
	// they are replaced; saving the same text again keeps them for the new objective.
	ObjectiveRules *string `json:"objectiveRules,omitempty"`
	// MorningBrief changes only the objective-managed daily brief.
	MorningBrief *bool `json:"morningBrief,omitempty"`
	PRWatch      *bool `json:"prWatch,omitempty"`
	// PRWatchLimit is accepted from older clients and ignored.
	PRWatchLimit *int  `json:"prWatchLimit,omitempty" deprecated:"true" description:"Deprecated and ignored. Any number of PRs can be watched."`
	SetUp        *bool `json:"setUp,omitempty"`
}

// IdentityView is a project's orchestrator as V2 shows it. Name is never
// empty: an orchestrator without its own name shows the project's, with a
// suffix when another orchestrator already has it.
type IdentityView struct {
	// OrchestratorID is the orchestrator's permanent id, empty until the
	// project is first used in V2.
	OrchestratorID string `json:"orchestratorId,omitempty"`
	Name           string `json:"name"`
	Color          string `json:"color"`
	Objective      string `json:"objective,omitempty"`
	// ObjectiveTemplate is the ready objective it was made from, empty for one the user wrote.
	ObjectiveTemplate string `json:"objectiveTemplate,omitempty"`
	ObjectiveRules    string `json:"objectiveRules,omitempty"`
	// ObjectiveRulesStale is true while the rules are still the ones of the objective before this one.
	ObjectiveRulesStale bool `json:"objectiveRulesStale,omitempty"`
	// PRWatch is true when the orchestrator has the PR watch tool.
	PRWatch bool `json:"prWatch,omitempty"`
	// PRWatchLimit is never set; older clients read it as no limit given.
	PRWatchLimit int  `json:"prWatchLimit,omitempty" deprecated:"true" description:"Deprecated and never set. Any number of PRs can be watched."`
	SetUp        bool `json:"setUp"`
	// NameSet is true when the user chose the name; false when it is the
	// project's name.
	NameSet bool `json:"nameSet"`
	// ChatUnsupported is set when the orchestrator's agent has no Chat
	// driver. Orchestrator V2 shows such a project as a project, not as an
	// orchestrator: its orchestrator view is a chat, and the agent cannot run in one.
	ChatUnsupported bool `json:"chatUnsupported,omitempty"`
}

// SetIdentity edits a project's orchestrator identity. Names are unique on this
// host, ignoring case, because an orchestrator is addressed by name. An edit
// is a use in V2, so it gives the orchestrator its permanent id.
func (m *Service) SetIdentity(ctx context.Context, id domain.ProjectID, in SetIdentityInput) (Project, error) {
	m.addMu.Lock()
	defer m.addMu.Unlock()
	row, err := m.activeProject(ctx, id)
	if err != nil {
		return Project{}, err
	}
	edit := domain.OrchestratorIdentityEdit{
		RoutineTimezone: clienttz.Read(ctx, m.dataDir),
		Name:            in.Name, Color: in.Color, Objective: in.Objective, ObjectiveTemplate: in.ObjectiveTemplate,
		ObjectiveRules: in.ObjectiveRules, PRWatch: in.PRWatch, MorningBrief: in.MorningBrief, SetUp: in.SetUp,
	}
	firstSetUp := in.SetUp != nil && *in.SetUp && (row.Config.Identity == nil || !row.Config.Identity.SetUp)
	wanted := row.Config
	wanted.EditIdentity(edit, m.clock())
	identity := *wanted.Identity
	if identity.Objective == "" {
		switch {
		case in.ObjectiveRules != nil && identity.ObjectiveRules != "":
			return Project{}, apierr.Invalid("OBJECTIVE_REQUIRED", "Objective rules need an objective first", nil)
		case in.PRWatch != nil && *in.PRWatch:
			return Project{}, apierr.Invalid("OBJECTIVE_REQUIRED", "PR watch needs an objective first", nil)
		case in.MorningBrief != nil && *in.MorningBrief:
			return Project{}, apierr.Invalid("OBJECTIVE_REQUIRED", "A morning brief needs an objective first", nil)
		}
	}
	if err := identity.Validate(); err != nil {
		return Project{}, apierr.Invalid("INVALID_ORCHESTRATOR_IDENTITY", err.Error(), nil)
	}
	if in.Name != nil && identity.Name != "" {
		projects, err := m.store.ListProjects(ctx)
		if err != nil {
			return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load projects")
		}
		if err := orchestratorNameTaken(projects, row.ID, identity.Name); err != nil {
			return Project{}, err
		}
	}
	if _, err := m.store.SetProjectIdentity(ctx, row.ID, edit); err != nil {
		return Project{}, configWriteError(err, "ORCHESTRATOR_IDENTITY_UPDATE_FAILED", "Failed to update the orchestrator")
	}
	m.ensureOrchestratorID(ctx, row.ID)
	if row, err = m.activeProject(ctx, id); err != nil {
		return Project{}, err
	}
	// The name, objective and its rules are in orchestrator.yaml and the prompt, so the orchestrator restarts with them once idle.
	if in.Name != nil || in.Objective != nil || in.ObjectiveRules != nil || in.PRWatch != nil || in.MorningBrief != nil {
		m.refreshProjectFiles(ctx, row)
	}
	if firstSetUp && m.greeter != nil {
		m.greeter.GreetSetUpOrchestrator(ctx, id)
	}
	m.tellObjective(row)
	return m.projectWithRepos(ctx, row)
}

// OnObjectiveChange calls fn after each change of objective an orchestrator still has to be told of.
func (m *Service) OnObjectiveChange(fn func()) {
	m.objectiveChanged.Store(&fn)
}

func (m *Service) tellObjective(row domain.ProjectRecord) {
	if fn := m.objectiveChanged.Load(); fn != nil && row.Config.Identity.PendingObjectiveReview() != nil {
		(*fn)()
	}
}

// ensureOrchestratorID gives the project its permanent orchestrator id on its
// first use in V2. A failure is retried on the next use.
func (m *Service) ensureOrchestratorID(ctx context.Context, id string) {
	if _, err := m.store.EnsureProjectOrchestratorID(ctx, id); err != nil {
		m.logger.Warn("project: set orchestrator id", "projectID", id, "error", err)
	}
}

// configWriteError reports a failed config write: a stored config that cannot
// be read refuses the write and says so; anything else is internal.
func configWriteError(err error, code, message string) error {
	if errors.Is(err, domain.ErrProjectConfigUnreadable) {
		return apierr.Conflict("PROJECT_CONFIG_UNREADABLE",
			"The saved settings can't be read, so nothing was saved. They were left as they are.", nil)
	}
	return apierr.Internal(code, message)
}

// orchestratorNameTaken refuses name when another active project's
// orchestrator (any but exclude) is already called that, ignoring case: an
// orchestrator is addressed by name. Callers hold addMu, so two creates or
// edits can't both pass.
func orchestratorNameTaken(projects []domain.ProjectRecord, exclude, name string) error {
	names := domain.OrchestratorNames(projects)
	for _, other := range projects {
		if other.ID == exclude {
			continue
		}
		if strings.EqualFold(names[other.ID], name) {
			return apierr.Conflict("ORCHESTRATOR_NAME_TAKEN", fmt.Sprintf("Another orchestrator on this computer is already called %q", name), map[string]any{
				"projectId":    other.ID,
				"suggestedFix": "Pick a different name.",
			})
		}
	}
	return nil
}

// Identity is one active project's orchestrator as List and Get report it.
func (m *Service) Identity(ctx context.Context, id domain.ProjectID) (IdentityView, bool, error) {
	projects, err := m.store.ListProjects(ctx)
	if err != nil {
		return IdentityView{}, false, errors.Errorf("list projects: %w", err)
	}
	view, ok := m.identities(projects)[string(id)]
	return view, ok, nil
}

// identities is the package's identities, with each one marked when its
// orchestrator's agent cannot run in Chat.
func (m *Service) identities(rows []domain.ProjectRecord) map[string]IdentityView {
	out := identities(rows)
	if m.supportsChat == nil {
		return out
	}
	for _, row := range rows {
		harness := row.Config.Orchestrator.Harness
		if view, ok := out[row.ID]; ok && harness != "" && !m.supportsChat(harness) {
			view.ChatUnsupported = true
			out[row.ID] = view
		}
	}
	return out
}

// identities resolves every project's orchestrator identity.
func identities(rows []domain.ProjectRecord) map[string]IdentityView {
	ordered := append([]domain.ProjectRecord(nil), rows...)
	sort.SliceStable(ordered, func(i, j int) bool { return ordered[i].RegisteredAt.Before(ordered[j].RegisteredAt) })
	names := domain.OrchestratorNames(rows)
	out := make(map[string]IdentityView, len(rows))
	unsaved := domain.NewOrchestratorDefaultColors(rows)
	for _, row := range ordered {
		view := IdentityView{OrchestratorID: row.OrchestratorID, Name: names[row.ID], Color: cmp.Or(row.DefaultColor, unsaved[row.ID])}
		if stored := row.Config.Identity; stored != nil {
			view.Objective, view.ObjectiveTemplate, view.ObjectiveRules, view.PRWatch, view.SetUp = stored.Objective, stored.ObjectiveTemplate, stored.ObjectiveRules, stored.PRWatch, stored.SetUp
			view.ObjectiveRulesStale = stored.ObjectiveRulesFor != ""
			if stored.Color != "" {
				view.Color = stored.Color
			}
			view.NameSet = stored.Name != ""
		}
		out[row.ID] = view
	}
	return out
}

// SetRoutinePaused pauses or resumes one of the project's routines. A resumed routine skips the runs it missed.
func (m *Service) SetRoutinePaused(ctx context.Context, id domain.ProjectID, routineID string, paused bool) (Project, error) {
	m.addMu.Lock()
	defer m.addMu.Unlock()
	row, err := m.activeProject(ctx, id)
	if err != nil {
		return Project{}, err
	}
	cfg := row.Config
	cfg.Routines = slices.Clone(cfg.Routines)
	i := slices.IndexFunc(cfg.Routines, func(r domain.OrchestratorRoutine) bool { return r.ID == routineID })
	if i < 0 {
		return Project{}, apierr.NotFound("ROUTINE_NOT_FOUND", "No routine with that id in this project")
	}
	if cfg.Routines[i].Paused == paused {
		return m.projectFromRow(ctx, row), nil
	}
	cfg.Routines[i].SetPaused(paused, m.clock())
	if _, err := m.store.ReplaceProjectConfigAt(ctx, row.ID, row.ConfigRevision, cfg); err != nil {
		if errors.Is(err, domain.ErrProjectConfigChanged) {
			return Project{}, apierr.Conflict("PROJECT_CONFIG_CHANGED", "The config changed while the routine was being updated; try again", nil)
		}
		return Project{}, configWriteError(err, "ROUTINE_UPDATE_FAILED", "Failed to update the routine")
	}
	fresh, ok, err := m.store.GetProject(ctx, row.ID)
	if err != nil || !ok {
		return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	m.refreshProjectFiles(ctx, fresh)
	return m.projectFromRow(ctx, fresh), nil
}

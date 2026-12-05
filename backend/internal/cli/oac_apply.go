package cli

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/cloudapi"
	"github.com/aoagents/agent-orchestrator/backend/internal/oac"
)

// applyPlan makes the plan's changes in order: projects, then automations
// (which need their project's id), then deletions, automations first. It
// stops at the first failure and returns what it applied.
func (c *commandContext) applyPlan(ctx context.Context, planned *oacPlanned) ([]appliedChange, error) {
	conn, plan, managedBy := planned.conn, planned.plan, planned.plan.ManagedBy
	if !planned.markers {
		managedBy = "" // AO Cloud refuses the field here
	}
	applied := []appliedChange{}
	projectIDs := map[string]string{}
	projects := map[string]*oac.Project{}
	for _, p := range planned.doc.file.Projects {
		projects[p.Key] = p
	}
	for _, ch := range plan.Changes {
		if ch.Type != "project" {
			continue
		}
		switch ch.Action {
		case oac.ActionNoop:
			projectIDs[ch.Key] = ch.ID
		case oac.ActionCreate:
			id, err := c.createProject(ctx, conn, ch.Project, managedBy)
			if err != nil {
				return applied, fmt.Errorf("create project %s: %w", ch.Key, oacCallError(err))
			}
			projectIDs[ch.Key] = id
			applied = append(applied, appliedChange{Action: ch.Action, Type: "project", Key: ch.Key, ID: id})
		case oac.ActionUpdate, oac.ActionAdopt:
			body := projectSettingsBody(ch, planned.state.details[ch.ID], managedBy)
			if _, err := conn.client.UpdateProjectSettings(ctx, conn.orgID, ch.ID, body); err != nil {
				return applied, fmt.Errorf("%s project %s: %w", ch.Action, ch.Key, oacCallError(err))
			}
			projectIDs[ch.Key] = ch.ID
			applied = append(applied, appliedChange{Action: ch.Action, Type: "project", Key: ch.Key, ID: ch.ID})
		}
	}
	for _, ch := range plan.Changes {
		if ch.Type != "automation" {
			continue
		}
		switch ch.Action {
		case oac.ActionCreate:
			projectID := projectIDs[ch.ProjectKey]
			if projectID == "" {
				return applied, fmt.Errorf("create automation %s: project %s has no cloud id", ch.Key, ch.ProjectKey)
			}
			body := automationCreateBody(ch.Automation, projects[ch.ProjectKey], projectID, managedBy)
			created, err := conn.client.CreateAutomationDetail(ctx, conn.orgID, body)
			if err != nil {
				return applied, fmt.Errorf("create automation %s: %w", ch.Key, oacCallError(err))
			}
			applied = append(applied, appliedChange{Action: ch.Action, Type: "automation", Key: ch.Key, ID: created.ID})
		case oac.ActionUpdate, oac.ActionAdopt:
			body := automationUpdateBody(ch, managedBy)
			if _, err := conn.client.UpdateAutomationDetail(ctx, conn.orgID, ch.ID, body); err != nil {
				return applied, fmt.Errorf("%s automation %s: %w", ch.Action, ch.Key, oacCallError(err))
			}
			applied = append(applied, appliedChange{Action: ch.Action, Type: "automation", Key: ch.Key, ID: ch.ID})
		}
	}
	for _, kind := range []string{"automation", "project"} {
		for _, ch := range plan.Changes {
			if ch.Type != kind || ch.Action != oac.ActionDelete {
				continue
			}
			var err error
			if kind == "automation" {
				err = conn.client.DeleteAutomationDetail(ctx, conn.orgID, ch.ID)
			} else {
				err = conn.client.DeleteProject(ctx, conn.orgID, ch.ID)
			}
			if err != nil {
				return applied, fmt.Errorf("delete %s %s: %w", kind, ch.Name, oacCallError(err))
			}
			applied = append(applied, appliedChange{Action: ch.Action, Type: kind, Key: ch.Name, ID: ch.ID})
		}
	}
	return applied, nil
}

// newProjectConfig is the config a new project starts with.
func newProjectConfig(p *oac.Project) map[string]any {
	config := map[string]any{}
	worker := map[string]any{}
	if p.Harness != "" {
		worker["agent"] = p.Harness
	}
	agentConfig := map[string]any{}
	if p.Model != "" {
		agentConfig["model"] = p.Model
	}
	if p.Effort != "" {
		agentConfig["effort"] = p.Effort
	}
	if len(agentConfig) > 0 {
		worker["agentConfig"] = agentConfig
	}
	if worker["agent"] != nil {
		config["worker"] = worker
	}
	if len(p.Setup) > 0 {
		config["postCreate"] = p.Setup
	}
	if len(p.Cleanup) > 0 {
		config["preRemove"] = p.Cleanup
	}
	return config
}

func (c *commandContext) createProject(ctx context.Context, conn *cloudConn, p *oac.Project, managedBy string) (string, error) {
	key := uuid.NewString()
	config := newProjectConfig(p)
	if p.Standalone {
		body := withMarker(map[string]any{"displayName": p.DisplayName()}, managedBy)
		if len(config) > 0 {
			body["config"] = config
		}
		created, err := conn.client.CreateStandaloneProject(ctx, conn.orgID, key, body)
		if err != nil {
			return "", err
		}
		return created.ID, c.followUpProject(ctx, conn, p, created)
	}
	repo, err := findGitHubRepository(ctx, conn, p.Repo)
	if err != nil {
		return "", err
	}
	body := withMarker(map[string]any{"githubRepositoryId": repo.GitHubRepositoryID, "displayName": p.DisplayName()}, managedBy)
	if len(config) > 0 {
		body["config"] = config
	}
	created, err := conn.client.CreateProjectFromGitHub(ctx, conn.orgID, key, body)
	if err != nil {
		return "", err
	}
	return created.ID, c.followUpProject(ctx, conn, p, created)
}

// followUpProject sets what a create cannot: a branch other than the
// repository's default, and a worker model without an agent.
func (c *commandContext) followUpProject(ctx context.Context, conn *cloudConn, p *oac.Project, created cloudapi.ProjectDetail) error {
	body := map[string]any{}
	if p.Branch != "" && !p.Standalone && p.Branch != created.DefaultBranch {
		body["defaultBranch"] = p.Branch
	}
	if p.Harness == "" && (p.Model != "" || p.Effort != "") {
		agentConfig := map[string]any{}
		if p.Model != "" {
			agentConfig["model"] = p.Model
		}
		if p.Effort != "" {
			agentConfig["effort"] = p.Effort
		}
		body["config"] = map[string]any{"worker": map[string]any{"agentConfig": agentConfig}}
	}
	if len(body) == 0 {
		return nil
	}
	_, err := conn.client.UpdateProjectSettings(ctx, conn.orgID, created.ID, body)
	return err
}

// findGitHubRepository finds the organization's GitHub repository by name.
func findGitHubRepository(ctx context.Context, conn *cloudConn, repo string) (cloudapi.GitHubRepository, error) {
	want := strings.TrimPrefix(repo, "github.com/")
	cursor := ""
	for {
		page, err := conn.client.ListGitHubRepositories(ctx, conn.orgID, cursor, oacPageSize)
		if err != nil {
			return cloudapi.GitHubRepository{}, err
		}
		for _, r := range page.Items {
			if strings.EqualFold(r.FullName, want) {
				return r, nil
			}
		}
		if !page.Page.HasMore || page.Page.NextCursor == "" {
			break
		}
		cursor = page.Page.NextCursor
	}
	return cloudapi.GitHubRepository{}, fmt.Errorf("AO Cloud's GitHub App cannot reach %s; connect it to the organization (ao cloud github connect) and run ao up again", repo)
}

// projectSettingsBody patches only the fields the plan changes, plus the
// marker: a member who may not set Setup commands can still apply a file
// whose Setup already matches.
func projectSettingsBody(ch oac.Change, current cloudapi.ProjectDetail, managedBy string) map[string]any {
	p := ch.Project
	body := withMarker(map[string]any{}, managedBy)
	config := map[string]any{}
	worker := map[string]any{}
	agentConfig := map[string]any{}
	if ac, ok := currentWorkerAgentConfig(current); ok {
		for k, v := range ac {
			agentConfig[k] = v
		}
	}
	agentConfigChanged := false
	for _, d := range ch.Diffs {
		switch d.Field {
		case "name":
			body["displayName"] = p.DisplayName()
		case "branch":
			body["defaultBranch"] = p.Branch
		case "harness":
			worker["agent"] = p.Harness
		case "model":
			agentConfig["model"] = p.Model
			agentConfigChanged = true
		case "effort":
			agentConfig["effort"] = p.Effort
			agentConfigChanged = true
		case "setup":
			config["postCreate"] = p.Setup
		case "cleanup":
			config["preRemove"] = p.Cleanup
		}
	}
	if agentConfigChanged {
		worker["agentConfig"] = agentConfig
	}
	if len(worker) > 0 {
		config["worker"] = worker
	}
	if len(config) > 0 {
		body["config"] = config
	}
	return body
}

func currentWorkerAgentConfig(d cloudapi.ProjectDetail) (map[string]any, bool) {
	worker, ok := d.Config["worker"].(map[string]any)
	if !ok {
		return nil, false
	}
	ac, ok := worker["agentConfig"].(map[string]any)
	return ac, ok
}

func automationCreateBody(a *oac.Automation, p *oac.Project, projectID, managedBy string) map[string]any {
	eff := a.Effective(p)
	body := map[string]any{
		"projectId":   projectID,
		"displayName": a.DisplayName(),
		"prompt":      a.Prompt,
		"harness":     eff.Harness,
		"timezone":    eff.Timezone,
	}
	withMarker(body, managedBy)
	field, value := oac.ScheduleBody(a.Schedule)
	body[field] = value
	if eff.Model != "" {
		body["model"] = eff.Model
	}
	if eff.Effort != "" {
		body["reasoningEffort"] = eff.Effort
	}
	if a.Enabled != nil {
		body["enabled"] = *a.Enabled
	}
	if a.MaxRuntimeMinutes > 0 {
		body["maxRuntimeMinutes"] = a.MaxRuntimeMinutes
	}
	return body
}

func automationUpdateBody(ch oac.Change, managedBy string) map[string]any {
	a := ch.Automation
	body := withMarker(map[string]any{}, managedBy)
	for _, d := range ch.Diffs {
		switch d.Field {
		case "prompt":
			body["prompt"] = a.Prompt
		case "schedule":
			field, value := oac.ScheduleBody(a.Schedule)
			body[field] = value
		case "timezone":
			body["timezone"] = d.To
		case "harness":
			body["harness"] = d.To
		case "model":
			body["model"] = d.To
		case "effort":
			body["reasoningEffort"] = d.To
		case "enabled":
			body["enabled"] = d.To == "true"
		case "max_runtime":
			body["maxRuntimeMinutes"] = a.MaxRuntimeMinutes
		}
	}
	return body
}

var errRunsDisabled = errors.New("runs are not on for this organization (AO Cloud answered RUNS_DISABLED)")

// withMarker adds the managedBy marker to a body when AO Cloud records it.
func withMarker(body map[string]any, managedBy string) map[string]any {
	if managedBy != "" {
		body["managedBy"] = managedBy
	}
	return body
}

// oacCallError explains AO Cloud's refusals to the orchestrator file
// commands. ORG_ADMIN_REQUIRED goes through cloudCallError (exit 3, saying
// who can make the change). REAUTH_REQUIRED is for a few sensitive changes
// (keys, limits, members), none of which the file makes, so here it can only
// mean the sign-in must be renewed: exit 3 with that step.
func oacCallError(err error) error {
	var apiErr *cloudapi.Error
	if errors.As(err, &apiErr) && apiErr.Status == http.StatusForbidden && apiErr.Code == reauthRequiredCode {
		return needsUser(fmt.Errorf("%w; AO Cloud wants you to confirm your sign-in for this change: run `ao cloud login`, then the command again", err))
	}
	return cloudCallError(err)
}

// adminRefusal is ao up's own refusal of changes only an owner or admin may
// make. It carries AO Cloud's ORG_ADMIN_REQUIRED code, so --json and
// telemetry name it as AO Cloud would, without claiming AO Cloud answered.
type adminRefusal struct {
	msg  string
	code *cloudapi.Error
}

func (e adminRefusal) Error() string { return e.msg }
func (e adminRefusal) Unwrap() error { return e.code }

func newAdminRefusal(msg string) error {
	return needsUser(adminRefusal{msg: msg, code: &cloudapi.Error{Status: http.StatusForbidden, Code: orgAdminRequiredCode, Message: msg}})
}

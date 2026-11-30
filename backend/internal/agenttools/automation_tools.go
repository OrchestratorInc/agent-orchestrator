package agenttools

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcprpc"
)

// Automations and cues replay the same /automations and /cues requests the
// desktop app and `ao automation` make.

func (t *toolset) patch(ctx context.Context, path string, body, out any) error {
	return t.deps.API.Do(ctx, http.MethodPatch, path, body, out)
}

func (t *toolset) del(ctx context.Context, path string) error {
	return t.deps.API.Do(ctx, http.MethodDelete, path, nil, nil)
}

func automationPath(id string) string { return "automations/" + url.PathEscape(id) }

// automationRunDTO mirrors AutomationRunSummaryResponse and the fields of
// AutomationRunResponse a model needs.
type automationRunDTO struct {
	ID           string     `json:"id"`
	Status       string     `json:"status"`
	ScheduledFor time.Time  `json:"scheduledFor"`
	SessionID    string     `json:"sessionId,omitempty"`
	ErrorMessage string     `json:"errorMessage,omitempty"`
	AttemptCount int64      `json:"attemptCount,omitempty"`
	StartedAt    *time.Time `json:"startedAt,omitempty"`
	FinishedAt   *time.Time `json:"finishedAt,omitempty"`
}

type automationDTO struct {
	ID          string            `json:"id"`
	ProjectID   string            `json:"projectId"`
	DisplayName string            `json:"displayName"`
	Prompt      string            `json:"prompt"`
	Kind        string            `json:"kind"`
	Harness     string            `json:"harness"`
	Model       string            `json:"model"`
	Effort      string            `json:"effort"`
	RRule       string            `json:"rrule"`
	Timezone    string            `json:"timezone"`
	Enabled     bool              `json:"enabled"`
	NextRunAt   time.Time         `json:"nextRunAt"`
	LastRunAt   *time.Time        `json:"lastRunAt"`
	LatestRun   *automationRunDTO `json:"latestRun"`
}

// automationView is what a tool returns for an automation.
type automationView struct {
	ID        string            `json:"id"`
	Project   string            `json:"project"`
	Name      string            `json:"name"`
	Prompt    string            `json:"prompt"`
	Kind      string            `json:"kind"`
	Agent     string            `json:"agent,omitempty"`
	Model     string            `json:"model,omitempty"`
	Effort    string            `json:"effort,omitempty"`
	Schedule  string            `json:"schedule"`
	Timezone  string            `json:"timezone"`
	Enabled   bool              `json:"enabled"`
	NextRunAt time.Time         `json:"nextRunAt"`
	LastRunAt *time.Time        `json:"lastRunAt,omitempty"`
	LatestRun *automationRunDTO `json:"latestRun,omitempty"`
	// LatestRunLink opens the latest run's session in the desktop app.
	LatestRunLink string `json:"latestRunLink,omitempty"`
}

func viewAutomation(a automationDTO) automationView {
	v := automationView{
		ID: a.ID, Project: a.ProjectID, Name: a.DisplayName, Prompt: clip(a.Prompt, maxTurnChars), Kind: a.Kind,
		Agent: a.Harness, Model: a.Model, Effort: a.Effort, Schedule: a.RRule, Timezone: a.Timezone,
		Enabled: a.Enabled, NextRunAt: a.NextRunAt, LastRunAt: a.LastRunAt, LatestRun: a.LatestRun,
	}
	if a.LatestRun != nil {
		v.LatestRunLink = sessionLink(a.ProjectID, a.LatestRun.SessionID)
	}
	return v
}

type automationEnvelopeDTO struct {
	Automation automationDTO `json:"automation"`
}

func (t *toolset) automationList(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Project string `json:"project"`
		Enabled *bool  `json:"enabled"`
		Limit   int    `json:"limit"`
		Cursor  string `json:"cursor"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if args.Limit <= 0 || args.Limit > 100 {
		args.Limit = 50
	}
	q := url.Values{"limit": {strconv.Itoa(args.Limit)}}
	if args.Project != "" {
		q.Set("projectId", args.Project)
	}
	if args.Enabled != nil {
		q.Set("enabled", strconv.FormatBool(*args.Enabled))
	}
	if args.Cursor != "" {
		q.Set("cursor", args.Cursor)
	}
	var list struct {
		Automations []automationDTO `json:"automations"`
		NextCursor  string          `json:"nextCursor"`
	}
	if err := t.get(ctx, "automations?"+q.Encode(), &list); err != nil {
		return failure(err)
	}
	views := make([]automationView, 0, len(list.Automations))
	for _, a := range list.Automations {
		views = append(views, viewAutomation(a))
	}
	out := map[string]any{"host": host, "automations": views}
	if list.NextCursor != "" {
		out["nextCursor"] = list.NextCursor
	}
	return result(out)
}

func automationArg(raw json.RawMessage) (string, error) {
	var args struct {
		Automation string `json:"automation"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return "", err
	}
	return args.Automation, required("automation", args.Automation)
}

func (t *toolset) automationGet(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	id, err := automationArg(raw)
	if err != nil {
		return failure(err)
	}
	var got automationEnvelopeDTO
	if err := t.get(ctx, automationPath(id), &got); err != nil {
		return failure(err)
	}
	return result(map[string]any{"host": host, "automation": viewAutomation(got.Automation)})
}

func (t *toolset) automationRuns(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Automation string `json:"automation"`
		Limit      int    `json:"limit"`
		Cursor     string `json:"cursor"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if err := required("automation", args.Automation); err != nil {
		return failure(err)
	}
	if args.Limit <= 0 || args.Limit > 100 {
		args.Limit = 20
	}
	q := url.Values{"limit": {strconv.Itoa(args.Limit)}}
	if args.Cursor != "" {
		q.Set("cursor", args.Cursor)
	}
	var runs struct {
		Runs       []automationRunDTO `json:"runs"`
		NextCursor string             `json:"nextCursor"`
	}
	if err := t.get(ctx, automationPath(args.Automation)+"/runs?"+q.Encode(), &runs); err != nil {
		return failure(err)
	}
	out := map[string]any{"host": host, "automation": args.Automation, "order": "newest first", "runs": runs.Runs}
	if runs.NextCursor != "" {
		out["nextCursor"] = runs.NextCursor
	}
	return result(out)
}

// createAutomationRequest mirrors controllers.CreateAutomationRequest.
type createAutomationRequest struct {
	ProjectID   string `json:"projectId"`
	DisplayName string `json:"displayName"`
	Prompt      string `json:"prompt"`
	Kind        string `json:"kind"`
	Harness     string `json:"harness,omitempty"`
	RRule       string `json:"rrule,omitempty"`
	Cron        string `json:"cron,omitempty"`
	Timezone    string `json:"timezone"`
	Enabled     *bool  `json:"enabled,omitempty"`
	Model       string `json:"model,omitempty"`
	Effort      string `json:"effort,omitempty"`
}

func (t *toolset) automationCreate(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Project  string `json:"project"`
		Name     string `json:"name"`
		Prompt   string `json:"prompt"`
		Cron     string `json:"cron"`
		RRule    string `json:"rrule"`
		Timezone string `json:"timezone"`
		Kind     string `json:"kind"`
		Agent    string `json:"agent"`
		Model    string `json:"model"`
		Effort   string `json:"effort"`
		Enabled  *bool  `json:"enabled"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	for _, field := range []struct{ name, value string }{
		{"project", args.Project}, {"name", args.Name}, {"prompt", args.Prompt}, {"timezone", args.Timezone},
	} {
		if err := required(field.name, field.value); err != nil {
			return failure(err)
		}
	}
	if (strings.TrimSpace(args.Cron) == "") == (strings.TrimSpace(args.RRule) == "") {
		return mcprpc.ErrorResult("give exactly one of cron or rrule")
	}
	kind := args.Kind
	if kind == "" {
		kind = string(domain.KindWorker)
	}
	req := createAutomationRequest{
		ProjectID: args.Project, DisplayName: strings.TrimSpace(args.Name), Prompt: args.Prompt, Kind: kind,
		Harness: strings.TrimSpace(args.Agent), RRule: strings.TrimSpace(args.RRule), Cron: strings.TrimSpace(args.Cron),
		Timezone: strings.TrimSpace(args.Timezone), Enabled: args.Enabled,
		Model: strings.TrimSpace(args.Model), Effort: strings.TrimSpace(args.Effort),
	}
	var created automationEnvelopeDTO
	if err := t.post(ctx, "automations", req, &created); err != nil {
		return failure(err)
	}
	return result(map[string]any{"host": host, "automation": viewAutomation(created.Automation)})
}

// updateAutomationRequest mirrors controllers.UpdateAutomationRequest: only
// the fields given change.
type updateAutomationRequest struct {
	DisplayName *string `json:"displayName,omitempty"`
	Prompt      *string `json:"prompt,omitempty"`
	Kind        *string `json:"kind,omitempty"`
	Harness     *string `json:"harness,omitempty"`
	RRule       *string `json:"rrule,omitempty"`
	Cron        *string `json:"cron,omitempty"`
	Timezone    *string `json:"timezone,omitempty"`
	Enabled     *bool   `json:"enabled,omitempty"`
	Model       *string `json:"model,omitempty"`
	Effort      *string `json:"effort,omitempty"`
}

func (t *toolset) automationUpdate(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Automation string  `json:"automation"`
		Name       *string `json:"name"`
		Prompt     *string `json:"prompt"`
		Cron       *string `json:"cron"`
		RRule      *string `json:"rrule"`
		Timezone   *string `json:"timezone"`
		Kind       *string `json:"kind"`
		Agent      *string `json:"agent"`
		Model      *string `json:"model"`
		Effort     *string `json:"effort"`
		Enabled    *bool   `json:"enabled"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if err := required("automation", args.Automation); err != nil {
		return failure(err)
	}
	if args.Cron != nil && args.RRule != nil {
		return mcprpc.ErrorResult("give cron or rrule, not both")
	}
	req := updateAutomationRequest{
		DisplayName: args.Name, Prompt: args.Prompt, Kind: args.Kind, Harness: args.Agent, RRule: args.RRule,
		Cron: args.Cron, Timezone: args.Timezone, Enabled: args.Enabled, Model: args.Model, Effort: args.Effort,
	}
	if req == (updateAutomationRequest{}) {
		return mcprpc.ErrorResult("nothing to change: give at least one field to update")
	}
	var updated automationEnvelopeDTO
	if err := t.patch(ctx, automationPath(args.Automation), req, &updated); err != nil {
		return failure(err)
	}
	return result(map[string]any{"host": host, "automation": viewAutomation(updated.Automation)})
}

func (t *toolset) automationDelete(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	id, err := automationArg(raw)
	if err != nil {
		return failure(err)
	}
	if err := t.del(ctx, automationPath(id)); err != nil {
		return failure(err)
	}
	return result(map[string]any{"host": host, "automation": id, "result": "deleted"})
}

type cueDTO struct {
	ID        string `json:"id"`
	ProjectID string `json:"projectId"`
	Name      string `json:"name"`
	Type      string `json:"type"`
	Command   string `json:"command,omitempty"`
	Prompt    string `json:"prompt,omitempty"`
}

func projectCuesPath(project string) string { return "projects/" + url.PathEscape(project) + "/cues" }

func (t *toolset) cueList(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Project string `json:"project"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if err := required("project", args.Project); err != nil {
		return failure(err)
	}
	var list struct {
		Cues []cueDTO `json:"cues"`
	}
	if err := t.get(ctx, projectCuesPath(args.Project), &list); err != nil {
		return failure(err)
	}
	if list.Cues == nil {
		list.Cues = []cueDTO{}
	}
	return result(map[string]any{"host": host, "project": args.Project, "cues": list.Cues})
}

func (t *toolset) cueCreate(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Project string `json:"project"`
		Name    string `json:"name"`
		Type    string `json:"type"`
		Prompt  string `json:"prompt"`
		Command string `json:"command"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if err := required("project", args.Project); err != nil {
		return failure(err)
	}
	if err := required("name", args.Name); err != nil {
		return failure(err)
	}
	switch args.Type {
	case "agent":
		if err := required("prompt", args.Prompt); err != nil {
			return failure(err)
		}
	case "command":
		if err := required("command", args.Command); err != nil {
			return failure(err)
		}
	default:
		return mcprpc.ErrorResult("type must be agent or command")
	}
	body := map[string]string{"name": strings.TrimSpace(args.Name), "type": args.Type}
	if args.Type == "agent" {
		body["prompt"] = args.Prompt
	} else {
		body["command"] = args.Command
	}
	var created struct {
		Cue cueDTO `json:"cue"`
	}
	if err := t.post(ctx, projectCuesPath(args.Project), body, &created); err != nil {
		return failure(err)
	}
	return result(map[string]any{"host": host, "cue": created.Cue})
}

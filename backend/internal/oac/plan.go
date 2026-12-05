package oac

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
)

// CloudProject is what the plan needs of an AO Cloud project.
type CloudProject struct {
	ID         string
	Name       string
	Repo       string // normalized github.com/owner/name; "" for standalone
	Standalone bool
	Branch     string
	Harness    string
	Model      string
	Effort     string
	Setup      []string
	Cleanup    []string
	// EnvNames are the variables set on the project; EnvKnown is false when
	// they could not be read.
	EnvNames  []string
	EnvKnown  bool
	ManagedBy string
}

// CloudAutomation is what the plan needs of an AO Cloud automation.
type CloudAutomation struct {
	ID                string
	ProjectID         string
	Name              string
	Prompt            string
	RRule             string
	Timezone          string
	Harness           string
	Model             string
	Effort            string
	Enabled           bool
	MaxRuntimeMinutes int
	ManagedBy         string
}

// State is the organization's projects and automations as AO Cloud has them.
type State struct {
	Projects    []CloudProject
	Automations []CloudAutomation
}

// Action is what `ao up` does to one resource.
type Action string

// The actions, in the order `ao up` applies them.
const (
	ActionCreate Action = "create"
	ActionUpdate Action = "update"
	ActionAdopt  Action = "adopt"
	ActionNoop   Action = "noop"
	ActionDelete Action = "delete"
	// ActionOrphan is a resource this file managed that it no longer names;
	// it stays unless `ao up --prune`.
	ActionOrphan Action = "orphan"
)

// Diff is one field `ao up` changes.
type Diff struct {
	Field string `json:"field"`
	From  string `json:"from"`
	To    string `json:"to"`
}

// Change is one resource in the plan.
type Change struct {
	Action Action `json:"action"`
	// Type is project or automation.
	Type string `json:"type"`
	// Key is the resource's name in the file; empty for orphans.
	Key string `json:"key,omitempty"`
	// ID is the cloud resource's id; empty for a create.
	ID string `json:"id,omitempty"`
	// Name is its display name.
	Name  string `json:"name"`
	Diffs []Diff `json:"diffs,omitempty"`
	// ProjectKey is an automation's project in the file.
	ProjectKey string `json:"projectKey,omitempty"`
	// NeedsAdmin marks a change the caller may not make: it sets something only
	// an organization owner or admin may (see AdminFields).
	NeedsAdmin bool `json:"needsAdmin,omitempty"`

	Project    *Project    `json:"-"`
	Automation *Automation `json:"-"`
}

// EnvNote lists variables a project's file entry names that the cloud
// project does not have yet.
type EnvNote struct {
	ProjectKey string   `json:"project"`
	Missing    []string `json:"missing"`
}

// Plan is what `ao up` would do.
type Plan struct {
	ManagedBy  string    `json:"managedBy"`
	Changes    []Change  `json:"changes"`
	MissingEnv []EnvNote `json:"missingEnv,omitempty"`
}

// Counts tallies the plan's changes by action.
func (p *Plan) Counts() map[Action]int {
	out := map[Action]int{}
	for _, c := range p.Changes {
		out[c.Action]++
	}
	return out
}

// HasChanges reports whether `ao up` would create, update or delete anything.
// Adoption only marks a resource as managed and is reported apart.
func (p *Plan) HasChanges() bool {
	counts := p.Counts()
	return counts[ActionCreate]+counts[ActionUpdate]+counts[ActionDelete] > 0
}

// ProjectID returns the cloud project a file project maps to, if any.
func (p *Plan) ProjectID(key string) string {
	for _, c := range p.Changes {
		if c.Type == "project" && c.Key == key {
			return c.ID
		}
	}
	return ""
}

// ConflictError means the plan cannot be made without the user's choice.
type ConflictError struct{ Problems []string }

func (e *ConflictError) Error() string { return strings.Join(e.Problems, "; ") }

// BuildPlan compares the file with the cloud. A resource matches when it
// carries this file's managedBy marker, else when a hand-made resource fits
// it (same repository, or same display name), which `ao up` then adopts.
// Fields the file does not set are left alone; resources the file does not
// name are never touched unless they carry this file's marker and prune is
// on.
func BuildPlan(f *File, managedBy string, state State, prune bool) (*Plan, error) {
	plan := &Plan{ManagedBy: managedBy}
	var conflicts []string
	used := map[string]bool{}
	projectIDs := map[string]string{} // file key -> cloud id
	// Projects pinned by id are out of reach of the entries that match by
	// repository and name.
	reserved := map[string]bool{}
	for _, p := range f.Projects {
		if p.ID != "" {
			reserved[p.ID] = true
		}
	}
	for _, p := range f.Projects {
		cloud, adopt, err := matchProject(p, managedBy, state.Projects, used, reserved)
		if err != nil {
			conflicts = append(conflicts, err.Error())
			continue
		}
		if cloud == nil {
			plan.Changes = append(plan.Changes, Change{Action: ActionCreate, Type: "project", Key: p.Key, Name: p.DisplayName(), Project: p, Diffs: projectDiffs(p, nil)})
			if len(p.Env) > 0 {
				plan.MissingEnv = append(plan.MissingEnv, EnvNote{ProjectKey: p.Key, Missing: slices.Clone(p.Env)})
			}
			continue
		}
		used[cloud.ID] = true
		projectIDs[p.Key] = cloud.ID
		diffs := projectDiffs(p, cloud)
		action := ActionNoop
		switch {
		case len(diffs) > 0:
			action = ActionUpdate
		case adopt:
			action = ActionAdopt
		}
		plan.Changes = append(plan.Changes, Change{Action: action, Type: "project", Key: p.Key, ID: cloud.ID, Name: cloud.Name, Diffs: diffs, Project: p})
		if missing := missingEnv(p.Env, cloud); len(missing) > 0 {
			plan.MissingEnv = append(plan.MissingEnv, EnvNote{ProjectKey: p.Key, Missing: missing})
		}
	}
	projectsByKey := map[string]*Project{}
	for _, p := range f.Projects {
		projectsByKey[p.Key] = p
	}
	usedAutomations := map[string]bool{}
	for _, a := range f.Automations {
		project := projectsByKey[a.Project]
		projectID := projectIDs[a.Project]
		cloud, adopt, err := matchAutomation(a, managedBy, projectID, state.Automations, usedAutomations)
		if err != nil {
			conflicts = append(conflicts, err.Error())
			continue
		}
		if cloud == nil {
			plan.Changes = append(plan.Changes, Change{Action: ActionCreate, Type: "automation", Key: a.Key, Name: a.DisplayName(), ProjectKey: a.Project, Automation: a, Diffs: automationDiffs(a, project, nil)})
			continue
		}
		usedAutomations[cloud.ID] = true
		diffs := automationDiffs(a, project, cloud)
		action := ActionNoop
		switch {
		case len(diffs) > 0:
			action = ActionUpdate
		case adopt:
			action = ActionAdopt
		}
		plan.Changes = append(plan.Changes, Change{Action: action, Type: "automation", Key: a.Key, ID: cloud.ID, Name: cloud.Name, Diffs: diffs, ProjectKey: a.Project, Automation: a})
	}
	if len(conflicts) > 0 {
		return nil, &ConflictError{Problems: conflicts}
	}
	orphan := ActionOrphan
	if prune {
		orphan = ActionDelete
	}
	// Automations first, so a pruned project never takes a kept automation
	// with it.
	for _, a := range state.Automations {
		if a.ManagedBy == managedBy && managedBy != "" && !usedAutomations[a.ID] {
			plan.Changes = append(plan.Changes, Change{Action: orphan, Type: "automation", ID: a.ID, Name: a.Name})
		}
	}
	for _, p := range state.Projects {
		if p.ManagedBy == managedBy && managedBy != "" && !used[p.ID] {
			plan.Changes = append(plan.Changes, Change{Action: orphan, Type: "project", ID: p.ID, Name: p.Name})
		}
	}
	return plan, nil
}

func matchProject(p *Project, managedBy string, projects []CloudProject, used, reserved map[string]bool) (*CloudProject, bool, error) {
	if p.ID != "" {
		return matchProjectID(p, managedBy, projects, used)
	}
	fits := func(c *CloudProject) bool {
		if p.Standalone {
			return c.Standalone && c.Name == p.DisplayName()
		}
		return !c.Standalone && c.Repo == p.Repo
	}
	var managed, free, foreign []*CloudProject
	for i := range projects {
		c := &projects[i]
		if used[c.ID] || reserved[c.ID] || !fits(c) {
			continue
		}
		switch {
		case managedBy != "" && c.ManagedBy == managedBy:
			managed = append(managed, c)
		case c.ManagedBy == "":
			free = append(free, c)
		default:
			foreign = append(foreign, c)
		}
	}
	what := p.Repo
	if p.Standalone {
		what = fmt.Sprintf("standalone %q", p.DisplayName())
	}
	switch {
	case len(managed) == 1:
		return managed[0], false, nil
	case len(managed) > 1:
		managed = byName(managed, p.DisplayName())
		if len(managed) == 1 {
			return managed[0], false, nil
		}
		return nil, false, fmt.Errorf("projects.%s: %d cloud projects for %s carry this file's marker; set id: to the one this file manages, or delete the extra ones", p.Key, len(managed), what)
	case len(free) == 1:
		return free[0], true, nil
	case len(free) > 1:
		named := byName(free, p.DisplayName())
		if len(named) == 1 {
			return named[0], true, nil
		}
		return nil, false, fmt.Errorf("projects.%s: %d cloud projects use %s with the name %q; set id: to the one this file manages (ao export writes it)", p.Key, len(free), what, p.DisplayName())
	case len(foreign) > 0:
		return nil, false, fmt.Errorf("projects.%s: the cloud project for %s is managed by another file (%s); edit that file, or clear its marker to move it here", p.Key, what, foreign[0].ManagedBy)
	}
	return nil, false, nil
}

func byName(projects []*CloudProject, name string) []*CloudProject {
	var out []*CloudProject
	for _, c := range projects {
		if c.Name == name {
			out = append(out, c)
		}
	}
	return out
}

func matchAutomation(a *Automation, managedBy, projectID string, automations []CloudAutomation, used map[string]bool) (*CloudAutomation, bool, error) {
	var managed, free *CloudAutomation
	for i := range automations {
		c := &automations[i]
		if used[c.ID] || c.Name != a.DisplayName() {
			continue
		}
		switch {
		case managedBy != "" && c.ManagedBy == managedBy:
			if managed == nil {
				managed = c
			}
		case c.ManagedBy == "" && projectID != "" && c.ProjectID == projectID:
			if free == nil {
				free = c
			}
		case c.ManagedBy != "" && c.ManagedBy != managedBy && projectID != "" && c.ProjectID == projectID:
			return nil, false, fmt.Errorf("automations.%s: the automation %q is managed by another file (%s)", a.Key, c.Name, c.ManagedBy)
		}
	}
	if managed != nil {
		return managed, false, nil
	}
	if free != nil {
		return free, true, nil
	}
	return nil, false, nil
}

func projectDiffs(p *Project, c *CloudProject) []Diff {
	var cur CloudProject
	if c != nil {
		cur = *c
	}
	var out []Diff
	add := func(field, from, to string) {
		if from != to {
			out = append(out, Diff{Field: field, From: from, To: to})
		}
	}
	if p.Fields.Has("name") || c == nil {
		add("name", cur.Name, p.DisplayName())
	}
	if c == nil {
		if p.Standalone {
			add("standalone", "", "true")
		} else {
			add("repo", "", p.Repo)
		}
	}
	if p.Fields.Has("branch") && !p.Standalone {
		add("branch", cur.Branch, p.Branch)
	}
	if p.Fields.Has("harness") {
		add("harness", cur.Harness, p.Harness)
	}
	if p.Fields.Has("model") {
		add("model", cur.Model, p.Model)
	}
	if p.Fields.Has("effort") {
		add("effort", cur.Effort, p.Effort)
	}
	if p.Fields.Has("setup") && (c != nil || len(p.Setup) > 0) {
		add("setup", listString(cur.Setup), listString(p.Setup))
	}
	if p.Fields.Has("cleanup") && (c != nil || len(p.Cleanup) > 0) {
		add("cleanup", listString(cur.Cleanup), listString(p.Cleanup))
	}
	return out
}

func listString(items []string) string {
	if len(items) == 0 {
		return "[]"
	}
	quoted := make([]string, len(items))
	for i, s := range items {
		quoted[i] = strconv.Quote(s)
	}
	return "[" + strings.Join(quoted, ", ") + "]"
}

func missingEnv(names []string, c *CloudProject) []string {
	if len(names) == 0 || !c.EnvKnown {
		return nil
	}
	have := map[string]bool{}
	for _, n := range c.EnvNames {
		have[strings.ToUpper(n)] = true
	}
	var out []string
	for _, n := range names {
		if !have[strings.ToUpper(n)] {
			out = append(out, n)
		}
	}
	return out
}

// AutomationSettings are an automation's effective settings: its own, with
// the project's harness, model and effort as defaults.
type AutomationSettings struct {
	Harness, Model, Effort, Timezone string
}

// inherit resolves a harness, model and effort against the project's
// defaults. The project's model and effort are its harness's, so they apply
// only when the resource runs that harness: a codex automation in a
// claude-code project never takes the project's Claude model.
func inherit(harness, model, effort string, p *Project) (string, string, string) {
	if p == nil {
		return harness, model, effort
	}
	if harness == "" || harness == p.Harness {
		return firstSet(harness, p.Harness), firstSet(model, p.Model), firstSet(effort, p.Effort)
	}
	return harness, model, effort
}

// RecipeSettings are a recipe's effective harness, model and effort.
type RecipeSettings struct {
	Harness, Model, Effort string
}

// Effective resolves a recipe's harness, model and effort against its project.
func (r *Recipe) Effective(p *Project) RecipeSettings {
	var s RecipeSettings
	s.Harness, s.Model, s.Effort = inherit(r.Harness, r.Model, r.Effort, p)
	return s
}

// Effective resolves an automation's settings against its project.
func (a *Automation) Effective(p *Project) AutomationSettings {
	s := AutomationSettings{Timezone: a.Timezone}
	s.Harness, s.Model, s.Effort = inherit(a.Harness, a.Model, a.Effort, p)
	if s.Timezone == "" {
		s.Timezone = DefaultTimezone
	}
	return s
}

func automationDiffs(a *Automation, p *Project, c *CloudAutomation) []Diff {
	var cur CloudAutomation
	if c != nil {
		cur = *c
	}
	eff := a.Effective(p)
	var out []Diff
	add := func(field, from, to string) {
		if from != to {
			out = append(out, Diff{Field: field, From: from, To: to})
		}
	}
	if c == nil {
		add("name", "", a.DisplayName())
		add("project", "", a.Project)
	}
	if c == nil || cur.Prompt != a.Prompt {
		from, to := summarize(cur.Prompt), summarize(a.Prompt)
		if from == to {
			to += " (edited)"
		}
		out = append(out, Diff{Field: "prompt", From: from, To: to})
	}
	if c == nil || !SameSchedule(a.Schedule, cur.RRule) {
		from := ""
		if c != nil {
			from = ScheduleForFile(cur.RRule)
		}
		add("schedule", from, a.Schedule)
	}
	add("timezone", cur.Timezone, eff.Timezone)
	if eff.Harness != "" {
		add("harness", cur.Harness, eff.Harness)
	}
	// A new automation takes its project's model and effort; after that only
	// the automation's own model and effort are kept in step, so an
	// automation left on the agent's default is not changed by a project
	// default it never had.
	if model := a.Model; model != "" || (c == nil && eff.Model != "") {
		add("model", cur.Model, firstSet(model, eff.Model))
	}
	if effort := a.Effort; effort != "" || (c == nil && eff.Effort != "") {
		add("effort", cur.Effort, firstSet(effort, eff.Effort))
	}
	if a.Enabled != nil {
		from := ""
		if c != nil {
			from = strconv.FormatBool(cur.Enabled)
		}
		add("enabled", from, strconv.FormatBool(*a.Enabled))
	}
	if a.MaxRuntimeMinutes > 0 {
		from := ""
		if c != nil {
			from = FormatDuration(cur.MaxRuntimeMinutes)
		}
		add("max_runtime", from, FormatDuration(a.MaxRuntimeMinutes))
	}
	return out
}

// summarize shortens a prompt for the plan: its first line, at most 60
// characters.
func summarize(text string) string {
	line, _, more := strings.Cut(strings.TrimSpace(text), "\n")
	runes := []rune(line)
	if len(runes) > 60 {
		return string(runes[:57]) + "..."
	}
	if more {
		return line + " ..."
	}
	return line
}

// adminOnlyProjectFields are project settings only an organization owner or
// admin may change in AO Cloud: Setup and Cleanup run commands in every
// session.
var adminOnlyProjectFields = []string{"setup", "cleanup"}

// AdminFields lists the fields of a change that only an organization owner
// or admin may set.
func (c Change) AdminFields() []string {
	if c.Type != "project" {
		return nil
	}
	var out []string
	for _, d := range c.Diffs {
		if slices.Contains(adminOnlyProjectFields, d.Field) {
			out = append(out, d.Field)
		}
	}
	return out
}

// matchProjectID matches a file project pinned by id: that cloud project or
// none. It must still be the kind of project the entry describes.
func matchProjectID(p *Project, managedBy string, projects []CloudProject, used map[string]bool) (*CloudProject, bool, error) {
	for i := range projects {
		c := &projects[i]
		if c.ID != p.ID {
			continue
		}
		switch {
		case used[c.ID]:
			return nil, false, fmt.Errorf("projects.%s: id %s is named by another entry too", p.Key, p.ID)
		case p.Standalone != c.Standalone || (!p.Standalone && c.Repo != p.Repo):
			return nil, false, fmt.Errorf("projects.%s: cloud project %s is not this entry's (it is %s)", p.Key, p.ID, describeCloudProject(c))
		case managedBy != "" && c.ManagedBy == managedBy:
			return c, false, nil
		case c.ManagedBy == "":
			return c, true, nil
		}
		return nil, false, fmt.Errorf("projects.%s: cloud project %s is managed by another file (%s); edit that file, or clear its marker to move it here", p.Key, p.ID, c.ManagedBy)
	}
	return nil, false, fmt.Errorf("projects.%s: no cloud project has id %s; remove id: to create one", p.Key, p.ID)
}

func describeCloudProject(c *CloudProject) string {
	if c.Standalone {
		return fmt.Sprintf("standalone %q", c.Name)
	}
	return c.Repo
}

package oac

import (
	"fmt"
	"path"
	"slices"
	"strings"
	"time"
)

// ReservedRecipeNames are `ao run` subcommands, so a recipe cannot use them.
var ReservedRecipeNames = []string{"ls", "status", "resume", "cancel", "help"}

// reservedEnvNames are refused by AO Cloud's project environment.
var reservedEnvNames = []string{"HOME", "PATH", "PWD", "SHELL", "USER", "TERM", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"}

// Model is one model a harness offers, with the efforts it takes.
type Model struct {
	ID      string
	Efforts []string
}

// CheckOptions carries what the CLI could read from AO Cloud. Zero values
// skip the checks that need them.
type CheckOptions struct {
	// Models lists the models each harness offers; a harness missing from
	// the map is not checked.
	Models map[string][]Model
	// MaxActiveSessions is the organization's limit, 0 when unknown or none.
	MaxActiveSessions int
}

// Check runs the semantic checks on a parsed file: references between
// resources, schedules, timezones, templates, globs and, when known, models
// and limits.
func Check(f *File, opts CheckOptions) Problems {
	c := &checker{f: f, opts: opts, projects: map[string]*Project{}}
	for _, p := range f.Projects {
		c.projects[p.Key] = p
		c.project(p)
	}
	for _, a := range f.Automations {
		c.automation(a)
	}
	for _, r := range f.Recipes {
		c.recipe(r)
	}
	return c.problems.sorted()
}

// Validate parses and checks the file.
func Validate(name string, data []byte, opts CheckOptions) (*File, Problems) {
	f, problems := Parse(name, data)
	if f == nil {
		return nil, problems
	}
	return f, append(problems, Check(f, opts)...).sorted()
}

type checker struct {
	f        *File
	opts     CheckOptions
	projects map[string]*Project
	problems Problems
}

func (c *checker) add(pos Pos, at, severity, format string, args ...any) {
	c.problems = append(c.problems, Problem{Pos: pos, Path: at, Severity: severity, Message: fmt.Sprintf(format, args...)})
}

func (c *checker) project(p *Project) {
	base := "projects." + p.Key
	if p.Standalone && p.Fields.Has("branch") {
		c.add(p.Fields.At("branch"), base+".branch", SeverityWarning, "a standalone project has no repository, so branch is ignored")
	}
	for i, name := range p.Env {
		upper := strings.ToUpper(name)
		if strings.HasPrefix(upper, "AO_") || slices.Contains(reservedEnvNames, upper) {
			c.add(p.Fields.At("env"), fmt.Sprintf("%s.env[%d]", base, i), SeverityError, "%s is reserved by AO Cloud (agent logins go in the agent's connection)", name)
		}
	}
	c.model(p.Fields, base, p.Harness, p.Model, p.Effort)
}

func (c *checker) ref(a fields, base, project string) *Project {
	if project == "" {
		return nil
	}
	p := c.projects[project]
	if p == nil {
		known := make([]string, 0, len(c.f.Projects))
		for _, p := range c.f.Projects {
			known = append(known, p.Key)
		}
		hint := "add it under projects"
		if len(known) > 0 {
			hint = "projects in this file: " + strings.Join(known, ", ")
		}
		c.add(a.At("project"), base+".project", SeverityError, "no project %q in this file (%s)", project, hint)
	}
	return p
}

func (c *checker) automation(a *Automation) {
	base := "automations." + a.Key
	p := c.ref(a.Fields, base, a.Project)
	if a.Kind == "orchestrator" {
		c.add(a.Fields.At("kind"), base+".kind", SeverityError, "AO Cloud automations run workers only; use kind: worker")
	}
	harness := a.Harness
	if harness == "" && p != nil {
		harness = p.Harness
	}
	switch {
	case harness == "" && p != nil:
		c.add(a.Pos, base+".harness", SeverityError, "needs a harness: set harness here or on project %s", p.Key)
	case harness != "" && !slices.Contains(AutomationHarnesses, harness):
		pos := a.Fields.At("harness")
		if !a.Fields.Has("harness") {
			pos = a.Pos
		}
		c.add(pos, base+".harness", SeverityError, "AO Cloud automations run %s, not %s", strings.Join(AutomationHarnesses, ", "), harness)
	}
	if a.Schedule != "" {
		if _, err := ParseSchedule(a.Schedule); err != nil {
			c.add(a.Fields.At("schedule"), base+".schedule", SeverityError, "%v", err)
		}
	}
	if a.Timezone != "" {
		if _, err := time.LoadLocation(a.Timezone); err != nil || a.Timezone == "Local" {
			c.add(a.Fields.At("timezone"), base+".timezone", SeverityError, "%q is not an IANA timezone such as Europe/Stockholm or UTC", a.Timezone)
		}
	}
	if a.Prompt != "" {
		if tokens := templateTokens(a.Prompt); len(tokens) > 0 {
			c.add(a.Fields.At("prompt"), base+".prompt", SeverityError, "an automation prompt takes no {{...}} placeholders (found %s)", strings.Join(tokens, ", "))
		}
	}
	model, effort := a.Model, a.Effort
	if p != nil {
		model, effort = firstSet(model, p.Model), firstSet(effort, p.Effort)
	}
	c.model(a.Fields, base, harness, model, effort)
}

func (c *checker) recipe(r *Recipe) {
	base := "recipes." + r.Key
	if slices.Contains(ReservedRecipeNames, r.Key) {
		c.add(r.Pos, base, SeverityError, "%q is an `ao run` subcommand; pick another recipe name", r.Key)
	}
	p := c.ref(r.Fields, base, r.Project)
	if r.Task != "" {
		if bad := unknownTemplateTokens(r.Task); len(bad) > 0 {
			c.add(r.Fields.At("task"), base+".task", SeverityError, "unknown placeholder %s; only {{item}} and {{item.name}} are replaced", strings.Join(bad, ", "))
		} else if strings.Count(r.Task, "{{") != strings.Count(r.Task, "}}") {
			c.add(r.Fields.At("task"), base+".task", SeverityError, "a {{ has no matching }}")
		} else if len(templateTokens(r.Task)) == 0 {
			c.add(r.Fields.At("task"), base+".task", SeverityWarning, "has no {{item}}, so every item gets the same task")
		}
	}
	if r.ItemsGlob != "" {
		if _, err := path.Match(r.ItemsGlob, ""); err != nil || strings.Contains(r.ItemsGlob, "**") || strings.HasPrefix(r.ItemsGlob, "/") || strings.Contains(r.ItemsGlob, "..") {
			c.add(r.Fields.At("for_each"), base+".for_each.glob", SeverityError, "%q is not a glob relative to the repository (use *, ? and [..]; ** and .. are not supported)", r.ItemsGlob)
		}
	}
	harness := r.Harness
	if harness == "" && p != nil {
		harness = p.Harness
	}
	if harness == "" && p != nil && (r.On == "cloud" || r.Overflow == "cloud") {
		c.add(r.Pos, base+".harness", SeverityError, "a cloud run needs a harness: set harness here or on project %s", p.Key)
	} else if harness != "" && (r.On == "cloud" || r.Overflow == "cloud") && !slices.Contains(AutomationHarnesses, harness) {
		pos := r.Fields.At("harness")
		if !r.Fields.Has("harness") {
			pos = r.Pos
		}
		c.add(pos, base+".harness", SeverityError, "a cloud run needs a harness with Chat (%s), not %s", strings.Join(AutomationHarnesses, ", "), harness)
	}
	if p != nil && p.Standalone && r.ItemsGlob != "" {
		c.add(r.Fields.At("for_each"), base+".for_each.glob", SeverityError, "project %s is standalone, so there is no repository to glob; list the items", p.Key)
	}
	if c.opts.MaxActiveSessions > 0 && r.MaxParallel > c.opts.MaxActiveSessions {
		pos := r.Fields.At("max_parallel")
		if !r.Fields.Has("max_parallel") {
			pos = r.Pos
		}
		c.add(pos, base+".max_parallel", SeverityWarning, "is %d but the organization allows %d active sessions, so items will wait for a free slot", r.MaxParallel, c.opts.MaxActiveSessions)
	}
	model, effort := r.Model, r.Effort
	if p != nil {
		model, effort = firstSet(model, p.Model), firstSet(effort, p.Effort)
	}
	c.model(r.Fields, base, harness, model, effort)
}

// model checks a model and effort against the harness's catalog when the CLI
// could read it.
func (c *checker) model(f fields, base, harness, model, effort string) {
	catalog, ok := c.opts.Models[harness]
	if !ok || model == "" {
		return
	}
	var found *Model
	for i := range catalog {
		if catalog[i].ID == model {
			found = &catalog[i]
			break
		}
	}
	pos := f.At("model")
	if !f.Has("model") {
		pos = Pos{}
	}
	if found == nil {
		ids := make([]string, 0, len(catalog))
		for _, m := range catalog {
			ids = append(ids, m.ID)
		}
		c.add(pos, base+".model", SeverityError, "%s does not offer model %q (it offers %s)", harness, model, strings.Join(ids, ", "))
		return
	}
	if effort != "" && len(found.Efforts) > 0 && !slices.Contains(found.Efforts, effort) {
		epos := f.At("effort")
		if !f.Has("effort") {
			epos = pos
		}
		c.add(epos, base+".effort", SeverityError, "model %s takes effort %s, not %s", model, strings.Join(found.Efforts, ", "), effort)
	}
}

func firstSet(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

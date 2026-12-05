// Package oac reads and checks an orchestrator file (orchestrator.yaml), the
// "orchestrator as code" description of AO Cloud projects, automations and
// recipes, and plans what `ao up` changes. It does no network or daemon I/O:
// the `ao init|validate|export|plan|up|run` commands in internal/cli read the
// cloud and the local checkout and hand the results in.
//
// The published JSON Schema (schemas/orchestrator.v1.schema.json at the repo
// root) describes the same shape for editors and agents; this package checks
// the shape itself so every problem carries a line and column, and a test
// keeps the two in agreement.
package oac

import (
	"bytes"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

// Version is the only file format version this package reads.
const Version = 1

// FileNames are the names `ao` looks for, in order, in each directory from
// the working directory up to the repository root.
var FileNames = []string{"orchestrator.yaml", "orchestrator.yml", "orchestrator.json"}

// SchemaURL is where the published JSON Schema is served.
const SchemaURL = "https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/schemas/orchestrator.v1.schema.json"

// Field limits shared with the schema and the AO Cloud contract.
const (
	MaxItems       = 500
	MaxParallel    = 100
	MaxCommands    = 20
	MaxCommandLen  = 4096
	MaxPromptLen   = 32768
	MaxEnvNames    = 100
	MaxItemKeyLen  = 200
	MaxDisplayName = 120
	// DefaultMaxParallel is max_parallel when a recipe sets none.
	DefaultMaxParallel = 4
	// DefaultTimezone is an automation's timezone when it sets none, so a
	// file means the same on every machine.
	DefaultTimezone = "UTC"
)

// Harnesses AO Cloud sessions can run (CloudAgentHarness).
var Harnesses = []string{"claude-code", "codex", "cursor", "opencode"}

// AutomationHarnesses are the harnesses a cloud automation or a cloud run can
// use: those with a Chat controller, whose opening turn is the done signal.
var AutomationHarnesses = []string{"claude-code", "codex", "cursor"}

// Efforts are the reasoning efforts a project or recipe may set.
var Efforts = []string{"low", "medium", "high", "xhigh", "max"}

// Pos is a 1-based line and column in the file.
type Pos struct {
	Line   int `json:"line"`
	Column int `json:"column"`
}

// File is a parsed orchestrator file. Resources keep the file's order.
type File struct {
	// Path names the file in messages.
	Path        string
	Version     int
	Org         string
	OrgPos      Pos
	Projects    []*Project
	Automations []*Automation
	Recipes     []*Recipe
}

// fields records which keys a resource sets and where.
type fields map[string]Pos

// Has reports whether the resource sets key.
func (f fields) Has(key string) bool { _, ok := f[key]; return ok }

// At is where key is set, or the zero Pos.
func (f fields) At(key string) Pos { return f[key] }

// Project is one entry of projects: a cloud project from a GitHub repository
// or a standalone one.
type Project struct {
	Key string
	// ID pins the entry to one cloud project, for when several share the
	// repository (or, standalone, the name) and the name; ao export writes it
	// only then.
	ID string
	// Name is the display name; empty means Key.
	Name       string
	Repo       string // normalized: github.com/<owner>/<name>
	Standalone bool
	Branch     string
	Harness    string
	Model      string
	Effort     string
	Setup      []string
	Cleanup    []string
	Env        []string
	Pos        Pos
	Fields     fields
}

// DisplayName is the name the cloud project has.
func (p *Project) DisplayName() string {
	if p.Name != "" {
		return p.Name
	}
	return p.Key
}

// Automation is one entry of automations: a prompt a project's worker runs on
// a schedule.
type Automation struct {
	Key      string
	Name     string
	Project  string
	Schedule string
	Timezone string
	Kind     string
	Prompt   string
	Harness  string
	Model    string
	Effort   string
	Enabled  *bool
	// MaxRuntimeMinutes is 0 when unset.
	MaxRuntimeMinutes int
	Pos               Pos
	Fields            fields
}

// DisplayName is the name the cloud automation has.
func (a *Automation) DisplayName() string {
	if a.Name != "" {
		return a.Name
	}
	return a.Key
}

// Recipe is one entry of recipes: a task run once per item.
type Recipe struct {
	Key         string
	Project     string
	Task        string
	ItemsList   []string
	ItemsGlob   string
	On          string // cloud or local
	Overflow    string // "" or cloud
	MaxParallel int
	// BudgetMinutes is 0 for no budget.
	BudgetMinutes int
	Kind          string
	Harness       string
	Model         string
	Effort        string
	Checks        []string
	OpenPR        bool
	Pos           Pos
	Fields        fields
}

// Severity of a problem.
const (
	SeverityError   = "error"
	SeverityWarning = "warning"
)

// Problem is one thing wrong with the file.
type Problem struct {
	Pos
	// Path is the dotted path of the value, such as projects.api.harness.
	Path     string `json:"path"`
	Severity string `json:"severity"`
	Message  string `json:"message"`
}

// Format renders the problem as file:line:column: severity: path: message.
func (p Problem) Format(file string) string {
	var b strings.Builder
	b.WriteString(file)
	if p.Line > 0 {
		fmt.Fprintf(&b, ":%d:%d", p.Line, p.Column)
	}
	fmt.Fprintf(&b, ": %s: ", p.Severity)
	if p.Path != "" {
		b.WriteString(p.Path)
		b.WriteString(": ")
	}
	b.WriteString(p.Message)
	return b.String()
}

// Problems is a list of problems in file order.
type Problems []Problem

// Errors counts the problems that make the file invalid.
func (ps Problems) Errors() int {
	n := 0
	for _, p := range ps {
		if p.Severity == SeverityError {
			n++
		}
	}
	return n
}

// Warnings counts the rest.
func (ps Problems) Warnings() int { return len(ps) - ps.Errors() }

func (ps Problems) sorted() Problems {
	sort.SliceStable(ps, func(i, j int) bool {
		if ps[i].Line != ps[j].Line {
			return ps[i].Line < ps[j].Line
		}
		return ps[i].Column < ps[j].Column
	})
	return ps
}

var (
	nameRE    = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)
	repoRE    = regexp.MustCompile(`^(https://)?github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)
	envNameRE = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
	uuidRE    = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
)

// Parse reads the file's bytes (YAML or JSON) and checks its shape. A nil
// File comes back only when the bytes are not a YAML document at all.
func Parse(path string, data []byte) (*File, Problems) {
	d := &decoder{}
	var doc yaml.Node
	dec := yaml.NewDecoder(bytes.NewReader(data))
	if err := dec.Decode(&doc); err != nil {
		return nil, Problems{yamlProblem(err)}
	}
	var extra yaml.Node
	if err := dec.Decode(&extra); err == nil {
		d.errorf(&extra, "", "the file holds more than one YAML document; keep one")
	}
	root := &doc
	if root.Kind == yaml.DocumentNode && len(root.Content) == 1 {
		root = root.Content[0]
	}
	f := &File{Path: path}
	d.file(root, f)
	return f, d.problems.sorted()
}

var yamlLineRE = regexp.MustCompile(`line (\d+)`)

func yamlProblem(err error) Problem {
	msg := strings.TrimPrefix(err.Error(), "yaml: ")
	// Every problem has a position; a YAML error that names no line is the
	// file's start.
	p := Problem{Pos: Pos{Line: 1, Column: 1}, Severity: SeverityError, Message: "not valid YAML: " + msg}
	if m := yamlLineRE.FindStringSubmatch(msg); m != nil {
		p.Line, _ = strconv.Atoi(m[1])
		p.Column = 1
	}
	if err.Error() == "EOF" {
		p.Message = "the file is empty; start from `ao init`"
	}
	return p
}

type decoder struct{ problems Problems }

func posOf(n *yaml.Node) Pos {
	if n == nil {
		return Pos{Line: 1, Column: 1}
	}
	return Pos{Line: n.Line, Column: n.Column}
}

func (d *decoder) add(n *yaml.Node, path, severity, format string, args ...any) {
	d.problems = append(d.problems, Problem{Pos: posOf(n), Path: path, Severity: severity, Message: fmt.Sprintf(format, args...)})
}

func (d *decoder) errorf(n *yaml.Node, path, format string, args ...any) {
	d.add(n, path, SeverityError, format, args...)
}

func resolve(n *yaml.Node) *yaml.Node {
	for n != nil && n.Kind == yaml.AliasNode {
		n = n.Alias
	}
	return n
}

type entry struct {
	key   string
	keyN  *yaml.Node
	value *yaml.Node
}

// mapping returns the entries of a mapping node in order, reporting a
// non-mapping and duplicate keys.
func (d *decoder) mapping(n *yaml.Node, path, what string) ([]entry, bool) {
	n = resolve(n)
	if n == nil || n.Kind != yaml.MappingNode {
		if n != nil && n.Kind == yaml.ScalarNode && n.Tag == "!!null" {
			return nil, true
		}
		d.errorf(n, path, "must be a mapping of %s", what)
		return nil, false
	}
	seen := map[string]bool{}
	out := make([]entry, 0, len(n.Content)/2)
	for i := 0; i+1 < len(n.Content); i += 2 {
		k, v := resolve(n.Content[i]), n.Content[i+1]
		if k.Kind != yaml.ScalarNode {
			d.errorf(k, path, "keys must be plain names")
			continue
		}
		if seen[k.Value] {
			d.errorf(k, join(path, k.Value), "is set twice")
			continue
		}
		seen[k.Value] = true
		out = append(out, entry{key: k.Value, keyN: k, value: v})
	}
	return out, true
}

func join(path, key string) string {
	if path == "" {
		return key
	}
	return path + "." + key
}

func (d *decoder) str(n *yaml.Node, path string, maxLen int) (string, bool) {
	n = resolve(n)
	if n == nil || n.Kind != yaml.ScalarNode || n.Tag != "!!str" {
		if n != nil && n.Kind == yaml.ScalarNode && n.Tag != "!!null" {
			d.errorf(n, path, "must be a string (put it in quotes)")
		} else {
			d.errorf(n, path, "must be a string")
		}
		return "", false
	}
	length := len([]rune(n.Value))
	if length == 0 {
		d.errorf(n, path, "must not be empty")
		return "", false
	}
	if maxLen > 0 && length > maxLen {
		d.errorf(n, path, "must be at most %d characters", maxLen)
		return "", false
	}
	return n.Value, true
}

func (d *decoder) enum(n *yaml.Node, path string, values []string) (string, bool) {
	s, ok := d.str(n, path, 0)
	if !ok {
		return "", false
	}
	for _, v := range values {
		if s == v {
			return s, true
		}
	}
	d.errorf(n, path, "must be one of %s, not %q", strings.Join(values, ", "), s)
	return "", false
}

func (d *decoder) boolean(n *yaml.Node, path string) (bool, bool) {
	n = resolve(n)
	if n == nil || n.Kind != yaml.ScalarNode || n.Tag != "!!bool" {
		d.errorf(n, path, "must be true or false")
		return false, false
	}
	v, err := strconv.ParseBool(n.Value)
	if err != nil {
		d.errorf(n, path, "must be true or false")
		return false, false
	}
	return v, true
}

func (d *decoder) integer(n *yaml.Node, path string, minV, maxV int) (int, bool) {
	n = resolve(n)
	if n == nil || n.Kind != yaml.ScalarNode || n.Tag != "!!int" {
		d.errorf(n, path, "must be a whole number")
		return 0, false
	}
	v, err := strconv.Atoi(n.Value)
	if err != nil {
		d.errorf(n, path, "must be a whole number")
		return 0, false
	}
	if v < minV || v > maxV {
		d.errorf(n, path, "must be from %d to %d", minV, maxV)
		return 0, false
	}
	return v, true
}

func (d *decoder) strings(n *yaml.Node, path string, maxItems, maxLen int, unique bool) []string {
	n = resolve(n)
	if n == nil || n.Kind != yaml.SequenceNode {
		d.errorf(n, path, "must be a list of strings")
		return nil
	}
	if maxItems > 0 && len(n.Content) > maxItems {
		d.errorf(n, path, "may hold at most %d entries", maxItems)
		return nil
	}
	out := make([]string, 0, len(n.Content))
	seen := map[string]bool{}
	for i, item := range n.Content {
		s, good := d.str(item, fmt.Sprintf("%s[%d]", path, i), maxLen)
		if !good {
			continue
		}
		if unique && seen[s] {
			d.errorf(item, fmt.Sprintf("%s[%d]", path, i), "%q is listed twice", s)
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

func (d *decoder) unknown(e entry, path string, known []string) {
	d.errorf(e.keyN, join(path, e.key), "is not a known key (known: %s)", strings.Join(known, ", "))
}

func (d *decoder) file(root *yaml.Node, f *File) {
	entries, ok := d.mapping(root, "", "keys (version, org, projects, automations, recipes)")
	if !ok {
		return
	}
	if root = resolve(root); root.Kind == yaml.ScalarNode {
		d.errorf(root, "", "the file is empty; start from `ao init`")
		return
	}
	known := []string{"version", "org", "projects", "automations", "recipes"}
	hasVersion := false
	for _, e := range entries {
		switch e.key {
		case "version":
			hasVersion = true
			if v, ok := d.integer(e.value, "version", Version, Version); ok {
				f.Version = v
			}
		case "org":
			f.Org, _ = d.str(e.value, "org", 200)
			f.OrgPos = posOf(e.value)
		case "projects":
			d.projects(e.value, f)
		case "automations":
			d.automations(e.value, f)
		case "recipes":
			d.recipes(e.value, f)
		case "$schema":
			// A JSON file may name its schema for editors.
			d.str(e.value, "$schema", 0)
		default:
			d.unknown(e, "", known)
		}
	}
	if !hasVersion {
		d.errorf(root, "version", "is required: add `version: 1` at the top")
	}
}

func (d *decoder) name(e entry, path string) {
	if !nameRE.MatchString(e.key) {
		d.errorf(e.keyN, path, "names use lowercase letters, digits, - and _, start with a letter or digit, and are at most 63 characters")
	}
}

func (d *decoder) projects(n *yaml.Node, f *File) {
	entries, ok := d.mapping(n, "projects", "project names to projects")
	if !ok {
		return
	}
	known := []string{"id", "name", "repo", "standalone", "branch", "harness", "model", "effort", "setup", "cleanup", "env"}
	for _, e := range entries {
		path := join("projects", e.key)
		d.name(e, path)
		p := &Project{Key: e.key, Pos: posOf(e.keyN), Fields: fields{}}
		f.Projects = append(f.Projects, p)
		props, ok := d.mapping(e.value, path, "project settings")
		if !ok {
			continue
		}
		for _, pe := range props {
			fp := join(path, pe.key)
			p.Fields[pe.key] = posOf(pe.value)
			switch pe.key {
			case "id":
				if s, ok := d.str(pe.value, fp, 36); ok {
					if !uuidRE.MatchString(s) {
						d.errorf(pe.value, fp, "must be a cloud project id (a UUID, as ao export writes it)")
					} else {
						p.ID = strings.ToLower(s)
					}
				}
			case "name":
				p.Name, _ = d.str(pe.value, fp, MaxDisplayName)
			case "repo":
				if s, ok := d.str(pe.value, fp, 300); ok {
					if !repoRE.MatchString(s) {
						d.errorf(pe.value, fp, "must be a GitHub repository such as github.com/acme/api")
					} else {
						p.Repo, _ = NormalizeRepo(s)
					}
				}
			case "standalone":
				p.Standalone, _ = d.boolean(pe.value, fp)
			case "branch":
				p.Branch, _ = d.str(pe.value, fp, 255)
			case "harness":
				p.Harness, _ = d.enum(pe.value, fp, Harnesses)
			case "model":
				p.Model, _ = d.str(pe.value, fp, 200)
			case "effort":
				p.Effort, _ = d.enum(pe.value, fp, Efforts)
			case "setup":
				p.Setup = d.strings(pe.value, fp, MaxCommands, MaxCommandLen, false)
				if p.Setup == nil {
					p.Setup = []string{}
				}
			case "cleanup":
				p.Cleanup = d.strings(pe.value, fp, MaxCommands, MaxCommandLen, false)
				if p.Cleanup == nil {
					p.Cleanup = []string{}
				}
			case "env":
				names := d.strings(pe.value, fp, MaxEnvNames, 256, true)
				for i, name := range names {
					if !envNameRE.MatchString(name) {
						d.errorf(resolve(pe.value).Content[i], fmt.Sprintf("%s[%d]", fp, i), "%q is not a variable name (letters, digits and _, not starting with a digit); list names only, never values", name)
						continue
					}
					p.Env = append(p.Env, name)
				}
			default:
				d.unknown(pe, path, known)
			}
		}
		switch {
		case p.Standalone && p.Fields.Has("repo"):
			d.errorf(resolve(e.value), path, "set repo or standalone: true, not both")
		case !p.Standalone && !p.Fields.Has("repo"):
			d.errorf(resolve(e.value), path, "needs repo (github.com/<owner>/<name>) or standalone: true")
		}
	}
}

func (d *decoder) automations(n *yaml.Node, f *File) {
	entries, ok := d.mapping(n, "automations", "automation names to automations")
	if !ok {
		return
	}
	known := []string{"name", "project", "schedule", "timezone", "kind", "prompt", "harness", "model", "effort", "enabled", "max_runtime"}
	for _, e := range entries {
		path := join("automations", e.key)
		d.name(e, path)
		a := &Automation{Key: e.key, Pos: posOf(e.keyN), Fields: fields{}}
		f.Automations = append(f.Automations, a)
		props, ok := d.mapping(e.value, path, "automation settings")
		if !ok {
			continue
		}
		for _, pe := range props {
			fp := join(path, pe.key)
			a.Fields[pe.key] = posOf(pe.value)
			switch pe.key {
			case "name":
				a.Name, _ = d.str(pe.value, fp, MaxDisplayName)
			case "project":
				a.Project, _ = d.str(pe.value, fp, 63)
			case "schedule":
				a.Schedule, _ = d.str(pe.value, fp, 500)
			case "timezone":
				a.Timezone, _ = d.str(pe.value, fp, 64)
			case "kind":
				a.Kind, _ = d.enum(pe.value, fp, []string{"worker", "orchestrator"})
			case "prompt":
				a.Prompt, _ = d.str(pe.value, fp, MaxPromptLen)
			case "harness":
				a.Harness, _ = d.enum(pe.value, fp, Harnesses)
			case "model":
				a.Model, _ = d.str(pe.value, fp, 200)
			case "effort":
				a.Effort, _ = d.enum(pe.value, fp, Efforts)
			case "enabled":
				if v, ok := d.boolean(pe.value, fp); ok {
					a.Enabled = &v
				}
			case "max_runtime":
				if s, ok := d.str(pe.value, fp, 16); ok {
					minutes, err := ParseDuration(s)
					switch {
					case err != nil:
						d.errorf(pe.value, fp, "%v", err)
					case minutes < 5 || minutes > 480:
						d.errorf(pe.value, fp, "must be from 5m to 8h")
					default:
						a.MaxRuntimeMinutes = minutes
					}
				}
			default:
				d.unknown(pe, path, known)
			}
		}
		for _, req := range []string{"project", "schedule", "prompt"} {
			if !a.Fields.Has(req) {
				d.errorf(resolve(e.value), join(path, req), "is required")
			}
		}
	}
}

func (d *decoder) recipes(n *yaml.Node, f *File) {
	entries, ok := d.mapping(n, "recipes", "recipe names to recipes")
	if !ok {
		return
	}
	known := []string{"project", "task", "for_each", "on", "overflow", "max_parallel", "budget", "kind", "harness", "model", "effort", "checks", "open_pr"}
	for _, e := range entries {
		path := join("recipes", e.key)
		d.name(e, path)
		r := &Recipe{Key: e.key, Pos: posOf(e.keyN), Fields: fields{}, On: "cloud", Kind: "worker", MaxParallel: DefaultMaxParallel, OpenPR: true}
		f.Recipes = append(f.Recipes, r)
		props, ok := d.mapping(e.value, path, "recipe settings")
		if !ok {
			continue
		}
		for _, pe := range props {
			fp := join(path, pe.key)
			r.Fields[pe.key] = posOf(pe.value)
			switch pe.key {
			case "project":
				r.Project, _ = d.str(pe.value, fp, 63)
			case "task":
				r.Task, _ = d.str(pe.value, fp, MaxPromptLen)
			case "for_each":
				d.forEach(pe.value, fp, r)
			case "on":
				if v, ok := d.enum(pe.value, fp, []string{"cloud", "local"}); ok {
					r.On = v
				}
			case "overflow":
				r.Overflow, _ = d.enum(pe.value, fp, []string{"cloud"})
			case "max_parallel":
				if v, ok := d.integer(pe.value, fp, 1, MaxParallel); ok {
					r.MaxParallel = v
				}
			case "budget":
				if s, ok := d.str(pe.value, fp, 16); ok {
					minutes, err := ParseDuration(s)
					if err != nil {
						d.errorf(pe.value, fp, "%v", err)
					} else {
						r.BudgetMinutes = minutes
					}
				}
			case "kind":
				if v, ok := d.enum(pe.value, fp, []string{"worker", "orchestrator"}); ok {
					r.Kind = v
				}
			case "harness":
				r.Harness, _ = d.enum(pe.value, fp, Harnesses)
			case "model":
				r.Model, _ = d.str(pe.value, fp, 200)
			case "effort":
				r.Effort, _ = d.enum(pe.value, fp, Efforts)
			case "checks":
				r.Checks = d.strings(pe.value, fp, MaxCommands, MaxCommandLen, false)
			case "open_pr":
				r.OpenPR, _ = d.boolean(pe.value, fp)
			default:
				d.unknown(pe, path, known)
			}
		}
		for _, req := range []string{"project", "task", "for_each"} {
			if !r.Fields.Has(req) {
				d.errorf(resolve(e.value), join(path, req), "is required")
			}
		}
		if r.Fields.Has("overflow") && r.On != "local" {
			d.errorf(nodeAt(e.value, "overflow"), join(path, "overflow"), "applies only with on: local")
		}
	}
}

func (d *decoder) forEach(n *yaml.Node, path string, r *Recipe) {
	n = resolve(n)
	switch {
	case n != nil && n.Kind == yaml.SequenceNode:
		if len(n.Content) == 0 {
			d.errorf(n, path, "must list at least one item")
			return
		}
		r.ItemsList = d.strings(n, path, MaxItems, MaxItemKeyLen, true)
	case n != nil && n.Kind == yaml.MappingNode:
		entries, _ := d.mapping(n, path, "glob")
		for _, e := range entries {
			if e.key != "glob" {
				d.unknown(e, path, []string{"glob"})
				continue
			}
			r.ItemsGlob, _ = d.str(e.value, join(path, "glob"), 500)
		}
		if r.ItemsGlob == "" && len(entries) == 0 {
			d.errorf(n, path, "needs glob, such as { glob: \"services/*\" }")
		}
	default:
		d.errorf(n, path, "must be a list of items or { glob: \"pattern\" }")
	}
}

// nodeAt finds the value node of key in a mapping, for positions.
func nodeAt(n *yaml.Node, key string) *yaml.Node {
	n = resolve(n)
	if n == nil || n.Kind != yaml.MappingNode {
		return n
	}
	for i := 0; i+1 < len(n.Content); i += 2 {
		if n.Content[i].Value == key {
			return n.Content[i+1]
		}
	}
	return n
}

package oac

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"gopkg.in/yaml.v3"
)

// ExportInput is what `ao export` read from AO Cloud.
type ExportInput struct {
	// Org is written when set (the organization id the file pins).
	Org         string
	Projects    []CloudProject
	Automations []CloudAutomation
	// Models are the harnesses' catalogs, when the CLI could read them: a
	// model the harness does not offer (or an effort the model does not
	// take) is left out with a comment, so the file always validates.
	Models map[string][]Model
}

var slugRE = regexp.MustCompile(`[^a-z0-9]+`)

// Slug turns a display name into a file key.
func Slug(name string) string {
	s := strings.Trim(slugRE.ReplaceAllString(strings.ToLower(name), "-"), "-")
	if len(s) > 50 {
		s = strings.Trim(s[:50], "-")
	}
	if s == "" {
		s = "project"
	}
	return s
}

func uniqueKey(base string, taken map[string]bool) string {
	key := base
	for i := 2; taken[key]; i++ {
		key = fmt.Sprintf("%s-%d", base, i)
	}
	taken[key] = true
	return key
}

// Export writes the cloud's projects and automations as an orchestrator file:
// projects with their branch, agent defaults, Setup and Cleanup commands and
// environment variable names (never values), and automations. It writes no
// recipes. The result passes Validate, and planning it against the same state
// changes nothing (every resource is adopted).
func Export(in ExportInput) ([]byte, error) {
	root := &yaml.Node{Kind: yaml.MappingNode}
	root.HeadComment = "yaml-language-server: $schema=" + SchemaURL + "\n" +
		"Exported from AO Cloud by `ao export`. Check it with `ao validate` and\n" +
		"preview changes with `ao plan`. Reference: docs/orchestrator-file.md"
	addScalar(root, "version", "1", "!!int")
	if in.Org != "" {
		addScalar(root, "org", in.Org, "!!str")
	}
	keys := map[string]string{} // cloud project id -> file key
	taken := map[string]bool{}
	// Projects the file cannot tell apart by repository (standalone: by name)
	// and name are pinned by id.
	group := func(p CloudProject) string {
		if p.Standalone {
			return "standalone\x00" + p.Name
		}
		return p.Repo + "\x00" + p.Name
	}
	groups := map[string]int{}
	for _, p := range in.Projects {
		if p.ManagedBy == "" {
			groups[group(p)]++
		}
	}
	skippedProjects, skippedAutomations := 0, 0
	if len(in.Projects) > 0 {
		projects := &yaml.Node{Kind: yaml.MappingNode}
		for _, p := range in.Projects {
			if p.ManagedBy != "" {
				// Another orchestrator file manages it; naming it here could
				// only conflict with that file.
				skippedProjects++
				continue
			}
			key := uniqueKey(Slug(p.Name), taken)
			keys[p.ID] = key
			n := &yaml.Node{Kind: yaml.MappingNode}
			if groups[group(p)] > 1 {
				addScalar(n, "id", p.ID, "!!str")
			}
			if p.Name != key {
				addScalar(n, "name", p.Name, "!!str")
			}
			if p.Standalone {
				addScalar(n, "standalone", "true", "!!bool")
			} else {
				addScalar(n, "repo", p.Repo, "!!str")
				if p.Branch != "" {
					addScalar(n, "branch", p.Branch, "!!str")
				}
			}
			if p.Harness != "" {
				addScalar(n, "harness", p.Harness, "!!str")
			}
			addModel(n, in.Models, p.Harness, p.Model, p.Effort)
			if len(p.Setup) > 0 {
				addList(n, "setup", p.Setup)
			}
			if len(p.Cleanup) > 0 {
				addList(n, "cleanup", p.Cleanup)
			}
			if len(p.EnvNames) > 0 {
				addList(n, "env", p.EnvNames)
				// On the value: a key's line comment is written after the whole
				// value, which lands it on the next line.
				n.Content[len(n.Content)-1].LineComment = "names only; set values with `ao cloud project env set`"
			}
			addNode(projects, key, n)
		}
		addNode(root, "projects", projects)
	}
	automations := &yaml.Node{Kind: yaml.MappingNode}
	automationKeys := map[string]bool{}
	for _, a := range in.Automations {
		if a.ManagedBy != "" {
			skippedAutomations++
			continue
		}
		projectKey, ok := keys[a.ProjectID]
		if !ok {
			continue // its project is gone, managed by another file, or not exported
		}
		key := uniqueKey(Slug(a.Name), automationKeys)
		n := &yaml.Node{Kind: yaml.MappingNode}
		if a.Name != key {
			addScalar(n, "name", a.Name, "!!str")
		}
		addScalar(n, "project", projectKey, "!!str")
		addScalar(n, "schedule", ScheduleForFile(a.RRule), "!!str")
		addScalar(n, "timezone", a.Timezone, "!!str")
		prompt := &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: a.Prompt}
		if strings.Contains(a.Prompt, "\n") {
			prompt.Style = yaml.LiteralStyle
		}
		addNode(n, "prompt", prompt)
		if a.Harness != "" {
			addScalar(n, "harness", a.Harness, "!!str")
		}
		addModel(n, in.Models, a.Harness, a.Model, a.Effort)
		if !a.Enabled {
			addScalar(n, "enabled", "false", "!!bool")
		}
		if a.MaxRuntimeMinutes > 0 && a.MaxRuntimeMinutes != 60 {
			addScalar(n, "max_runtime", FormatDuration(a.MaxRuntimeMinutes), "!!str")
		}
		addNode(automations, key, n)
	}
	if len(automations.Content) > 0 {
		addNode(root, "automations", automations)
	}
	if skippedProjects+skippedAutomations > 0 {
		root.HeadComment += fmt.Sprintf("\nLeft out: %d project(s) and %d automation(s) another orchestrator file manages\n(their managedBy marker names it); change them in that file.", skippedProjects, skippedAutomations)
	}
	doc := &yaml.Node{Kind: yaml.DocumentNode, Content: []*yaml.Node{root}}
	var b strings.Builder
	enc := yaml.NewEncoder(&b)
	enc.SetIndent(2)
	if err := enc.Encode(doc); err != nil {
		return nil, err
	}
	if err := enc.Close(); err != nil {
		return nil, err
	}
	return []byte(b.String()), nil
}

func addNode(m *yaml.Node, key string, value *yaml.Node) {
	m.Content = append(m.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key}, value)
}

func addScalar(m *yaml.Node, key, value, tag string) {
	addNode(m, key, &yaml.Node{Kind: yaml.ScalarNode, Tag: tag, Value: value})
}

func addList(m *yaml.Node, key string, values []string) {
	list := &yaml.Node{Kind: yaml.SequenceNode}
	for _, v := range values {
		list.Content = append(list.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: v})
	}
	if len(values) <= 3 {
		short := true
		for _, v := range values {
			if len(v) > 30 {
				short = false
			}
		}
		if short {
			list.Style = yaml.FlowStyle
		}
	}
	addNode(m, key, list)
}

// addModel writes a model and effort, leaving out what the harness's catalog
// (when known) does not offer, with a comment saying so.
func addModel(n *yaml.Node, models map[string][]Model, harness, model, effort string) {
	catalog, known := models[harness]
	if model != "" && known {
		var found *Model
		for i := range catalog {
			if catalog[i].ID == model {
				found = &catalog[i]
				break
			}
		}
		if found == nil {
			n.Content[len(n.Content)-1].LineComment = fmt.Sprintf("model %s left out: %s does not offer it", model, harness)
			return
		}
		if effort != "" && len(found.Efforts) > 0 && !slices.Contains(found.Efforts, effort) {
			addScalar(n, "model", model, "!!str")
			n.Content[len(n.Content)-1].LineComment = fmt.Sprintf("effort %s left out: %s does not take it", effort, model)
			return
		}
	}
	if model != "" {
		addScalar(n, "model", model, "!!str")
	}
	switch {
	case effort == "":
	case slices.Contains(Efforts, effort):
		addScalar(n, "effort", effort, "!!str")
	default:
		// AO Cloud knows efforts (none, minimal, ultra) the file does not.
		n.Content[len(n.Content)-1].LineComment = fmt.Sprintf("effort %s left out: the file takes %s", effort, strings.Join(Efforts, ", "))
	}
}

// ExportJSON writes an exported file as orchestrator.json: the same
// content, keys in the same order, with $schema for editors.
func ExportJSON(yamlData []byte) ([]byte, error) {
	var doc yaml.Node
	if err := yaml.Unmarshal(yamlData, &doc); err != nil {
		return nil, err
	}
	if len(doc.Content) != 1 {
		return nil, fmt.Errorf("not one YAML document")
	}
	var b bytes.Buffer
	b.WriteString("{\n  \"$schema\": ")
	writeJSONString(&b, SchemaURL)
	root := doc.Content[0]
	for i := 0; i+1 < len(root.Content); i += 2 {
		b.WriteString(",\n  ")
		writeJSONString(&b, root.Content[i].Value)
		b.WriteString(": ")
		if err := writeJSONNode(&b, root.Content[i+1], "  "); err != nil {
			return nil, err
		}
	}
	b.WriteString("\n}\n")
	return b.Bytes(), nil
}

func writeJSONString(b *bytes.Buffer, s string) {
	data, _ := json.Marshal(s)
	b.Write(data)
}

func writeJSONNode(b *bytes.Buffer, n *yaml.Node, indent string) error {
	inner := indent + "  "
	switch n.Kind {
	case yaml.MappingNode:
		if len(n.Content) == 0 {
			b.WriteString("{}")
			return nil
		}
		b.WriteString("{")
		for i := 0; i+1 < len(n.Content); i += 2 {
			if i > 0 {
				b.WriteString(",")
			}
			b.WriteString("\n" + inner)
			writeJSONString(b, n.Content[i].Value)
			b.WriteString(": ")
			if err := writeJSONNode(b, n.Content[i+1], inner); err != nil {
				return err
			}
		}
		b.WriteString("\n" + indent + "}")
	case yaml.SequenceNode:
		if len(n.Content) == 0 {
			b.WriteString("[]")
			return nil
		}
		b.WriteString("[")
		for i, item := range n.Content {
			if i > 0 {
				b.WriteString(",")
			}
			b.WriteString("\n" + inner)
			if err := writeJSONNode(b, item, inner); err != nil {
				return err
			}
		}
		b.WriteString("\n" + indent + "]")
	case yaml.ScalarNode:
		switch n.Tag {
		case "!!int", "!!bool":
			b.WriteString(n.Value)
		case "!!null":
			b.WriteString("null")
		default:
			writeJSONString(b, n.Value)
		}
	default:
		return fmt.Errorf("unexpected YAML node kind %d", n.Kind)
	}
	return nil
}

package oac

import (
	"fmt"
	"regexp"
	"strings"

	"gopkg.in/yaml.v3"
)

// ExportInput is what `ao export` read from AO Cloud.
type ExportInput struct {
	// Org is written when set (the organization id the file pins).
	Org         string
	Projects    []CloudProject
	Automations []CloudAutomation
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
	if len(in.Projects) > 0 {
		projects := &yaml.Node{Kind: yaml.MappingNode}
		for _, p := range in.Projects {
			key := uniqueKey(Slug(p.Name), taken)
			keys[p.ID] = key
			n := &yaml.Node{Kind: yaml.MappingNode}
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
			if p.Model != "" {
				addScalar(n, "model", p.Model, "!!str")
			}
			if p.Effort != "" {
				addScalar(n, "effort", p.Effort, "!!str")
			}
			if len(p.Setup) > 0 {
				addList(n, "setup", p.Setup)
			}
			if len(p.Cleanup) > 0 {
				addList(n, "cleanup", p.Cleanup)
			}
			if len(p.EnvNames) > 0 {
				addList(n, "env", p.EnvNames)
				n.Content[len(n.Content)-2].LineComment = "names only; set values with `ao cloud project env set`"
			}
			addNode(projects, key, n)
		}
		addNode(root, "projects", projects)
	}
	automations := &yaml.Node{Kind: yaml.MappingNode}
	automationKeys := map[string]bool{}
	for _, a := range in.Automations {
		projectKey, ok := keys[a.ProjectID]
		if !ok {
			continue // its project is gone or not exported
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
		if a.Model != "" {
			addScalar(n, "model", a.Model, "!!str")
		}
		if a.Effort != "" {
			addScalar(n, "effort", a.Effort, "!!str")
		}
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

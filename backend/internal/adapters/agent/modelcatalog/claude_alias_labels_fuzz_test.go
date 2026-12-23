package modelcatalog

import (
	"fmt"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// FuzzLabelClaudeAliasVersionsTellsContextVariantsApart checks that catalog entries
// a picker shows with the same name (label without "Claude ", or the ID when
// unlabeled) are one family and one context window.
// Regression for #7370: a configured "opus[1m]" read "Opus 5.5", like the plain model.
func FuzzLabelClaudeAliasVersionsTellsContextVariantsApart(f *testing.F) {
	f.Add([]byte{})
	f.Add([]byte{0, 1, 0, 0, 0})
	f.Add([]byte{1, 3, 1, 0, 2, 1, 1, 0})
	f.Fuzz(func(t *testing.T, spec []byte) {
		models, reference := claudeCatalogFromSpec(spec)
		labeled := LabelClaudeAliasVersions(models, reference)
		seen := map[string]ports.AgentModelInfo{}
		for _, item := range labeled {
			name := strings.TrimSpace(item.Label)
			if name == "" {
				name = item.ID
			}
			shown := strings.ToLower(strings.TrimPrefix(name, "Claude "))
			other, ok := seen[shown]
			seen[shown] = item
			if !ok {
				continue
			}
			if claudeFamilyOf(other.ID) != claudeFamilyOf(item.ID) || claudeContextWindow(other.ID) != claudeContextWindow(item.ID) {
				t.Fatalf("%q (%s) and %q (%s) both read %q\nmodels: %+v", other.ID, other.Label, item.ID, item.Label, shown, models)
			}
		}
	})
}

var fuzzClaudeVersions = [][2]int{{5, 5}, {5, 1}, {4, 7}}

// claudeCatalogFromSpec decodes fuzz bytes into a catalog assembled as
// discoverClaudeCatalog does it. Missing bytes read as zero.
func claudeCatalogFromSpec(spec []byte) (models, reference []ports.AgentModelInfo) {
	next := func() int {
		if len(spec) == 0 {
			return 0
		}
		b := spec[0]
		spec = spec[1:]
		return int(b)
	}
	families := 1 + next()%3
	start := next() % len(claudeAliasFamilies)
	var aliases []string
	for i := 0; i < families; i++ {
		family := claudeAliasFamilies[(start+i)%len(claudeAliasFamilies)]
		name := strings.ToUpper(family[:1]) + family[1:]
		mask := 1 + next()%7
		for v, version := range fuzzClaudeVersions {
			if mask&(1<<v) == 0 {
				continue
			}
			id := fmt.Sprintf("claude-%s-%d-%d", family, version[0], version[1])
			if next()%2 == 1 {
				id += "-20260901"
			}
			label := fmt.Sprintf("Claude %s %d.%d", name, version[0], version[1])
			if next()%3 == 2 {
				label = "" // the ID carries the version
			}
			reference = append(reference, ports.AgentModelInfo{ID: id, Label: label})
		}
		// Claude Code's own aliases, labeled as it names them.
		switch next() % 4 {
		case 1:
			reference = append(reference, ports.AgentModelInfo{ID: family, Label: name})
		case 2:
			reference = append(reference, ports.AgentModelInfo{ID: family + "[1m]", Label: name + " (1M context)"})
		case 3:
			reference = append(reference, ports.AgentModelInfo{ID: family, Label: name}, ports.AgentModelInfo{ID: family + "[1m]", Label: name + " (1M context)"})
		}
		aliases = append(aliases, family, family+"[1m]")
	}
	models = append([]ports.AgentModelInfo(nil), reference...)
	if pick := next() % (len(aliases) + 2); pick < len(aliases) {
		models = applyClaudeConfiguredDefault(models, aliases[pick])
	} else if pick == len(aliases) && len(reference) > 0 {
		models = applyClaudeConfiguredDefault(models, reference[0].ID)
	}
	return models, reference
}

func claudeFamilyOf(id string) string {
	id = strings.ToLower(id)
	for _, family := range claudeAliasFamilies {
		if strings.Contains(id, family) {
			return family
		}
	}
	return ""
}

func claudeContextWindow(id string) string {
	if _, window, ok := strings.Cut(strings.ToLower(id), "["); ok {
		return strings.TrimSuffix(window, "]")
	}
	return ""
}

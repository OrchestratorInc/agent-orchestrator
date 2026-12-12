package ports

import (
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/modelvariants"
)

// CollapseModelEffortVariants folds catalog entries that list one model per
// reasoning effort into one entry per model with Efforts, DefaultEffort and
// EffortVariants. Entries that report efforts, and catalogs whose entries are
// modes rather than models, are returned unchanged.
func CollapseModelEffortVariants(catalog AgentModelCatalog) AgentModelCatalog {
	if catalog.SelectionMode == ModelSelectionModeList || len(catalog.Models) == 0 {
		return catalog
	}
	input := make([]modelvariants.Model, len(catalog.Models))
	for i, model := range catalog.Models {
		input[i] = modelvariants.Model{ID: model.ID, Label: model.Label, Default: model.IsDefault, HasEfforts: len(model.Efforts) > 0}
	}
	families := modelvariants.Collapse(input)
	if !anyFolded(families) {
		return catalog
	}
	models := make([]AgentModelInfo, 0, len(families))
	renamed := map[string]string{}
	for _, family := range families {
		if !family.Folded {
			models = append(models, catalog.Models[family.Members[0]])
			continue
		}
		model := catalog.Models[family.Members[0]]
		if id, ok := family.VariantID(""); ok {
			for _, member := range family.Members {
				if catalog.Models[member].ID == id {
					model = catalog.Models[member]
				}
			}
		}
		model.ID, model.Label, model.IsDefault = family.ID, family.Label, family.Default
		model.Efforts, model.DefaultEffort = family.Efforts, family.DefaultEffort
		model.EffortVariants = family.Variants
		var lastUsed *time.Time
		for _, member := range family.Members {
			variant := catalog.Models[member]
			renamed[variant.ID] = family.ID
			model.SupportsFast = model.SupportsFast || variant.SupportsFast
			if variant.LastUsedAt != nil && (lastUsed == nil || variant.LastUsedAt.After(*lastUsed)) {
				lastUsed = variant.LastUsedAt
			}
		}
		model.LastUsedAt = lastUsed
		models = append(models, model)
	}
	catalog.Models = models
	if len(catalog.RunnableModels) > 0 {
		seen := map[string]bool{}
		runnable := make([]string, 0, len(catalog.RunnableModels))
		for _, id := range catalog.RunnableModels {
			if base, ok := renamed[id]; ok {
				id = base
			}
			if !seen[id] {
				seen[id] = true
				runnable = append(runnable, id)
			}
		}
		catalog.RunnableModels = runnable
	}
	return catalog
}

// CollapseChatModelEffortVariants is CollapseModelEffortVariants for a live
// conversation's model list.
func CollapseChatModelEffortVariants(models []ChatModel) []ChatModel {
	if len(models) == 0 {
		return models
	}
	input := make([]modelvariants.Model, len(models))
	for i, model := range models {
		input[i] = modelvariants.Model{ID: model.ID, Label: model.DisplayName, Default: model.Default, HasEfforts: len(model.Efforts) > 0}
	}
	families := modelvariants.Collapse(input)
	if !anyFolded(families) {
		return models
	}
	out := make([]ChatModel, 0, len(families))
	for _, family := range families {
		model := models[family.Members[0]]
		if family.Folded {
			model.ID, model.DisplayName, model.Default = family.ID, family.Label, family.Default
			model.Efforts, model.DefaultEffort = family.Efforts, family.DefaultEffort
		}
		out = append(out, model)
	}
	return out
}

// ModelEffortVariant is the catalog variant id that runs model at effort, and
// the effort that variant runs: the folded entry's own variant when the catalog
// folded model, otherwise model and effort unchanged. A model id with an effort
// in it ("gpt-5.5-xhigh", as a picker names a folded model's level, or the
// agent's own "gpt-5.5-extra-high") resolves to the variant the agent listed;
// an effort given apart wins over the one in the id when the model offers it.
// An empty effort is the model's default. ok is false when the catalog folded
// model but lists no variant at the effort.
func ModelEffortVariant(catalog AgentModelCatalog, model, effort string) (string, string, bool) {
	item, want := foldedModel(catalog, model), effort
	if item == nil {
		base, named, split := modelvariants.Split(model)
		if !split {
			return model, effort, true
		}
		if item = foldedModel(catalog, base); item == nil {
			return model, effort, true
		}
		if _, offered := item.EffortVariants[effort]; effort == "" || !offered {
			want = named
		}
	}
	if want == "" {
		if _, ok := item.EffortVariants[item.DefaultEffort]; ok && item.DefaultEffort != "" {
			want = item.DefaultEffort
		} else if id, ok := item.EffortVariants[""]; ok {
			return id, "", true
		}
	}
	id, ok := item.EffortVariants[want]
	return id, want, ok
}

// FoldsModelEffortVariants reports an agent whose catalog entries are folded
// per effort: one whose launch maps a model and effort back to its own id.
func FoldsModelEffortVariants(agentID string) bool {
	return agentID == "agy" || agentID == "cursor"
}

func foldedModel(catalog AgentModelCatalog, id string) *AgentModelInfo {
	for i := range catalog.Models {
		if catalog.Models[i].ID == id && len(catalog.Models[i].EffortVariants) > 0 {
			return &catalog.Models[i]
		}
	}
	return nil
}

func anyFolded(families []modelvariants.Family) bool {
	for _, family := range families {
		if family.Folded {
			return true
		}
	}
	return false
}

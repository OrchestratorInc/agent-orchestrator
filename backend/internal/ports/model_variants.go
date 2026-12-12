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
	if catalog.SelectionMode == ModelSelectionModeList || len(catalog.Models) < 2 {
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
	if len(models) < 2 {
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

// ModelEffortVariant is the catalog variant id that runs model at effort: the
// folded entry's own variant when the catalog folded model, otherwise model
// unchanged. A model id with its effort appended ("gpt-5.5-xhigh", as a picker
// names a folded model's level) resolves to the variant the agent listed
// ("gpt-5.5-extra-high"). ok is false when the catalog folded model but lists
// no variant at effort.
func ModelEffortVariant(catalog AgentModelCatalog, model, effort string) (string, bool) {
	if base, named, split := modelvariants.Split(model); split {
		for _, item := range catalog.Models {
			if item.ID == base && len(item.EffortVariants) > 0 {
				if id, ok := item.EffortVariants[named]; ok {
					return id, true
				}
			}
		}
	}
	for _, item := range catalog.Models {
		if item.ID != model || len(item.EffortVariants) == 0 {
			continue
		}
		if effort == "" {
			if id, ok := item.EffortVariants[""]; ok {
				return id, true
			}
			effort = item.DefaultEffort
		}
		id, ok := item.EffortVariants[effort]
		return id, ok
	}
	return model, true
}

func anyFolded(families []modelvariants.Family) bool {
	for _, family := range families {
		if family.Folded {
			return true
		}
	}
	return false
}

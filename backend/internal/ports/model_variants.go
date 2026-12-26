package ports

import (
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/modelvariants"
)

// CollapseModelEffortVariants folds per-effort catalog entries into one model with efforts.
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

// CollapseChatModelEffortVariants folds a conversation's per-effort models.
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

// ChatModelEffort splits a per-effort id into its folded model and effort; an offered explicit effort wins.
func ChatModelEffort(models []ChatModel, model, effort string) (string, string) {
	base, named, split := modelvariants.Split(model)
	if !split || slices.ContainsFunc(models, func(item ChatModel) bool { return item.ID == model }) {
		return model, effort
	}
	for _, item := range models {
		if item.ID != base || !slices.Contains(item.Efforts, named) {
			continue
		}
		if effort == "" {
			effort = named
		}
		return base, effort
	}
	return model, effort
}

// ModelEffortVariant returns the listed id and effort that run model at effort; an offered explicit effort wins.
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

// ListedModel finds id in catalog, or the folded model a per-effort id belongs to.
func ListedModel(catalog AgentModelCatalog, id string) *AgentModelInfo {
	for i := range catalog.Models {
		if catalog.Models[i].ID == id {
			return &catalog.Models[i]
		}
	}
	base, effort, _ := modelvariants.Split(id)
	if item := foldedModel(catalog, base); item != nil && item.EffortVariants[effort] != "" {
		return item
	}
	return nil
}

// FoldsModelEffortVariants reports an agent whose CLI catalog is folded per effort.
func FoldsModelEffortVariants(agentID string) bool {
	return agentID == "agy" || agentID == "cursor"
}

// FoldsChatModelEffortVariants reports an agent whose chat takes model and effort apart.
func FoldsChatModelEffortVariants(agentID string) bool {
	return agentID == "cursor"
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

package perplexity

import (
	"context"
	"encoding/json"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

// ListModels returns the models the signed-in account can use.
func ListModels(ctx context.Context, binary string) ([]ports.AgentModelInfo, error) {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	out, err := process.CommandContext(ctx, binary, "computer", "models", "--efforts", "--json").Output()
	if err != nil {
		return nil, errors.Errorf("perplexity: list models: %w", err)
	}
	return ParseModels(out)
}

// ParseModels reads `perplexity computer models --efforts --json`.
func ParseModels(output []byte) ([]ports.AgentModelInfo, error) {
	var response struct {
		Modes []struct {
			Mode    string `json:"mode"`
			Label   string `json:"label"`
			Default bool   `json:"default"`
		} `json:"modes"`
		Models []struct {
			Model         string   `json:"model"`
			Label         string   `json:"label"`
			Default       bool     `json:"default"`
			Efforts       []string `json:"efforts"`
			DefaultEffort string   `json:"default_effort"`
			Speeds        []struct {
				Model string `json:"model"`
				Label string `json:"label"`
			} `json:"speeds"`
		} `json:"models"`
	}
	if err := json.Unmarshal(output, &response); err != nil {
		return nil, err
	}
	models := make([]ports.AgentModelInfo, 0, len(response.Modes)+len(response.Models))
	for _, mode := range response.Modes {
		if mode.Mode != "" {
			models = append(models, ports.AgentModelInfo{ID: mode.Mode, Label: mode.Label, IsDefault: mode.Default, Efforts: []string{}})
		}
	}
	for _, item := range response.Models {
		if item.Model == "" {
			continue
		}
		info := ports.AgentModelInfo{ID: item.Model, Label: item.Label, IsDefault: item.Default, Efforts: append([]string{}, item.Efforts...), DefaultEffort: item.DefaultEffort}
		models = append(models, info)
		for _, speed := range item.Speeds {
			if speed.Model != "" && speed.Model != item.Model {
				variant := info
				variant.ID, variant.Label, variant.IsDefault = speed.Model, item.Label+" ("+speed.Label+")", false
				models = append(models, variant)
			}
		}
	}
	return models, nil
}

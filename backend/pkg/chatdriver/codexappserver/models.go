package codexappserver

import (
	"context"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/chatdriver"
)

type modelCatalogEntry struct {
	ID          string   `json:"id"`
	Model       string   `json:"model"`
	DisplayName string   `json:"displayName"`
	Description string   `json:"description"`
	IsDefault   bool     `json:"isDefault"`
	Hidden      bool     `json:"hidden"`
	DefaultEff  string   `json:"defaultReasoningEffort"`
	Inputs      []string `json:"inputModalities"`
	Efforts     []struct {
		ReasoningEffort string `json:"reasoningEffort"`
	} `json:"supportedReasoningEfforts"`
	ServiceTiers []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"serviceTiers"`
}

// ModelCatalogPage contains provider model entries and a pagination cursor.
type ModelCatalogPage struct {
	Data       []modelCatalogEntry `json:"data"`
	NextCursor *string             `json:"nextCursor"`
}

// Models converts visible catalog entries to driver models.
func (page ModelCatalogPage) Models() []chatdriver.Model {
	var models []chatdriver.Model
	for _, entry := range page.Data {
		if entry.Hidden {
			// The provider marks a model hidden when the account should not be
			// offered it. Showing it anyway would offer a choice that then fails.
			continue
		}
		id := entry.ID
		if id == "" {
			id = entry.Model
		}
		if id == "" {
			continue
		}
		efforts := make([]string, 0, len(entry.Efforts))
		for _, effort := range entry.Efforts {
			if effort.ReasoningEffort != "" {
				efforts = append(efforts, effort.ReasoningEffort)
			}
		}
		display := entry.DisplayName
		if display == "" {
			display = id
		}
		// The faster tier is named "Fast" and ids "priority"; the name identifies it.
		fastTier := ""
		for _, tier := range entry.ServiceTiers {
			if strings.EqualFold(tier.Name, "fast") || tier.ID == "fast" {
				fastTier = tier.ID
				break
			}
		}
		models = append(models, chatdriver.Model{
			ID: id, DisplayName: display, Description: entry.Description,
			Default: entry.IsDefault, Efforts: efforts, DefaultEffort: entry.DefaultEff,
			FastTier: fastTier,
			Inputs:   entry.Inputs,
		})
	}
	return models
}

// ListModelCatalog reads the provider model catalog.
func ListModelCatalog(ctx context.Context, connection *Connection, includeHidden bool) (ModelCatalogPage, error) {
	return listModelCatalog(ctx, connection, includeHidden, 20)
}

func listModelCatalog(ctx context.Context, connection *Connection, includeHidden bool, maxPages int) (ModelCatalogPage, error) {
	var result ModelCatalogPage
	cursor := ""
	for page := 0; maxPages == 0 || page < maxPages; page++ {
		params := map[string]any{}
		if includeHidden {
			params["includeHidden"] = true
		}
		if cursor != "" {
			params["cursor"] = cursor
		}
		var response ModelCatalogPage
		if err := connection.request(ctx, "model/list", params, &response); err != nil {
			return ModelCatalogPage{}, errors.Errorf("model/list: %w", err)
		}
		result.Data = append(result.Data, response.Data...)
		if response.NextCursor == nil || *response.NextCursor == "" {
			return result, nil
		}
		cursor = *response.NextCursor
	}
	return ModelCatalogPage{}, errors.New("Codex model catalog has too many pages")
}

func listModels(ctx context.Context, connection *conn) ([]chatdriver.Model, error) {
	page, err := listModelCatalog(ctx, connection, false, 0)
	return page.Models(), err
}

package codexappserver

import (
	"context"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver"
)

type ModelCatalogEntry struct {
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

type ModelCatalogPage struct {
	Data       []ModelCatalogEntry `json:"data"`
	NextCursor *string             `json:"nextCursor"`
}

func (page ModelCatalogPage) Models() []chatdriver.Model {
	models := make([]chatdriver.Model, 0, len(page.Data))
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

func ListModelCatalog(ctx context.Context, connection *Connection, includeHidden bool) (ModelCatalogPage, error) {
	var result ModelCatalogPage
	cursor := ""
	for page := 0; page < 20; page++ {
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
	page, err := ListModelCatalog(ctx, connection, false)
	return page.Models(), err
}

func ResolveModel(ctx context.Context, connection *Connection, requested string) (string, bool) {
	if requested == "" {
		return "", false
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	page, err := ListModelCatalog(ctx, connection, true)
	if err != nil || len(page.Data) == 0 {
		return requested, false
	}
	defaultModel := ""
	for _, model := range page.Data {
		if strings.TrimSpace(model.ID) == requested || strings.TrimSpace(model.Model) == requested {
			return requested, false
		}
		if model.IsDefault && defaultModel == "" {
			defaultModel = strings.TrimSpace(model.ID)
		}
	}
	return defaultModel, true
}

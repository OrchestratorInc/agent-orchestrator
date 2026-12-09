package chat

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// RunBackgroundTask executes a short provider turn without publishing a Chat
// controller or conversation into AO's durable session history.
func (s *Service) RunBackgroundTask(ctx context.Context, harness domain.AgentHarness, cfg ports.ChatStartConfig, prompt string) (string, error) {
	return s.runBackgroundTask(ctx, harness, cfg, prompt, harness == domain.HarnessClaudeCode)
}

func (s *Service) runBackgroundTask(ctx context.Context, harness domain.AgentHarness, cfg ports.ChatStartConfig, prompt string, preferHaiku bool) (_ string, err error) {
	if strings.TrimSpace(prompt) == "" {
		return "", errors.New("background task prompt is empty")
	}
	if s.newID == nil {
		return "", errors.New("background task id factory is unavailable")
	}
	driver, err := s.drivers.Driver(harness)
	if err != nil {
		return "", errors.Errorf("background task driver for %s: %w", harness, err)
	}

	cfg.SessionID = domain.SessionID("background-" + s.newID())
	cfg.ProviderScopeID = s.newID()
	cfg.ProviderIDsScoped = true
	cfg.Ephemeral = true
	cfg.Effort = ""
	cfg.ReadOnly = true
	cfg.DisableNetwork = true
	cfg.DisableTools = true
	conversation, err := driver.Start(ctx, cfg)
	if err != nil {
		return "", errors.Errorf("start background %s task: %w", harness, err)
	}
	defer func() {
		if cleanupErr := cleanupUnpublishedConversation(conversation, true); err == nil && cleanupErr != nil {
			err = errors.Errorf("stop background %s task: %w", harness, cleanupErr)
		}
	}()

	// Send the generation request as the turn itself. The input can describe
	// arbitrary work, and some providers act on it when it is sent unqualified.
	if instructions := strings.TrimSpace(cfg.SystemPrompt); instructions != "" {
		input, _ := json.Marshal(prompt)
		prompt = instructions + "\n\nInput data (JSON string):\n" + string(input)
	}
	return runBackgroundTurn(ctx, harness, conversation, prompt, preferHaiku)
}

func runBackgroundTurn(ctx context.Context, harness domain.AgentHarness, conversation ports.ChatConversation, prompt string, preferHaiku bool) (string, error) {
	settings, err := backgroundTaskSettings(ctx, conversation, preferHaiku)
	if err != nil {
		return "", errors.Errorf("configure background %s task: %w", harness, err)
	}
	turn, err := conversation.SendTurn(ctx, ports.ChatUserMessage{
		Text:     prompt,
		Origin:   domain.MessageOriginAutomation,
		Settings: settings,
	})
	if err != nil {
		return "", errors.Errorf("send background %s task: %w", harness, err)
	}
	if deferred, ok := conversation.(ports.ChatDeferredTurnStarter); ok {
		if err := deferred.StartDeferredTurn(turn.ProviderTurnID); err != nil {
			return "", errors.Errorf("start deferred background %s task: %w", harness, err)
		}
	}

	// The answer is the message the agent started last, with its latest text: an
	// earlier message that reopens can complete after it.
	order := map[string]int{}
	texts := map[string]string{}
	for {
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case event, ok := <-conversation.Events():
			if !ok {
				return "", errors.New("background task provider stopped before completing")
			}
			if event.ProviderTurnID != "" && event.ProviderTurnID != turn.ProviderTurnID {
				continue
			}
			switch event.Kind {
			case ports.ChatEventMessageDelta:
				if _, seen := order[event.ProviderItemID]; !seen {
					order[event.ProviderItemID] = len(order)
				}
			case ports.ChatEventMessageCompleted:
				if _, seen := order[event.ProviderItemID]; !seen {
					order[event.ProviderItemID] = len(order)
				}
				if text := strings.TrimSpace(event.Text); text != "" {
					texts[event.ProviderItemID] = text
				}
			case ports.ChatEventApprovalRequested, ports.ChatEventInputRequested:
				return "", errors.New("background task requested user interaction")
			case ports.ChatEventError:
				if event.Err != nil {
					return "", event.Err
				}
				return "", errors.New("background task provider reported an error")
			case ports.ChatEventTurnCompleted:
				if event.TurnState != domain.TurnStateCompleted {
					return "", errors.Errorf("background task ended with %s", event.TurnState)
				}
				answer, last := "", -1
				for item, text := range texts {
					if order[item] > last {
						answer, last = text, order[item]
					}
				}
				if answer == "" {
					return "", errors.New("background task returned no text")
				}
				return answer, nil
			}
		}
	}
}

// The provider's live catalog keeps this text-only call from inheriting an
// expensive reasoning setting or choosing a level its model cannot use.
func backgroundTaskSettings(ctx context.Context, conversation ports.ChatConversation, preferHaiku bool) (ports.ChatTurnSettings, error) {
	switch provider := conversation.(type) {
	case ports.ChatConfigOptionController:
		catalog, err := provider.ListConfigOptions(ctx)
		if err != nil {
			return ports.ChatTurnSettings{}, err
		}
		if preferHaiku {
			catalog = selectNamingHaiku(ctx, provider, catalog)
		}
		for _, option := range catalog {
			if option.Category != "thought_level" || option.Type != ports.ChatConfigOptionSelect {
				continue
			}
			values := make([]string, 0, len(option.Choices))
			for _, choice := range option.Choices {
				values = append(values, choice.Value)
			}
			if effort := lowestBackgroundEffort(values); effort != "" && effort != option.Current.Select {
				if _, err := provider.SetConfigOption(ctx, option.ID, ports.ChatConfigOptionValue{Select: effort}); err != nil {
					return ports.ChatTurnSettings{}, err
				}
			}
		}
	case ports.ChatModelLister:
		catalog, err := provider.ListModels(ctx)
		if err != nil {
			return ports.ChatTurnSettings{}, err
		}
		for _, model := range catalog {
			if model.Default {
				return ports.ChatTurnSettings{Effort: lowestBackgroundEffort(model.Efforts)}, nil
			}
		}
	}
	return ports.ChatTurnSettings{}, nil
}

// The scratch conversation starts on the session's selected model. Switch only
// to a Haiku offered by this account, using its native option ID and value.
func selectNamingHaiku(ctx context.Context, provider ports.ChatConfigOptionController, catalog []ports.ChatConfigOption) []ports.ChatConfigOption {
	for _, option := range catalog {
		if (option.ID != "model" && option.Category != "model") || option.Type != ports.ChatConfigOptionSelect {
			continue
		}
		for _, choice := range option.Choices {
			isHaiku := strings.Contains(strings.ToLower(choice.Value), "haiku") || strings.Contains(strings.ToLower(choice.Name), "haiku")
			if choice.Value == "" || !isHaiku {
				continue
			}
			if choice.Value != option.Current.Select {
				updated, err := provider.SetConfigOption(ctx, option.ID, ports.ChatConfigOptionValue{Select: choice.Value})
				if err == nil {
					return updated
				}
			}
			return catalog
		}
	}
	return catalog
}

func lowestBackgroundEffort(values []string) string {
	var best string
	bestRank := 8
	for _, value := range values {
		var rank int
		switch strings.ToLower(value) {
		case "none", "off":
			rank = 0
		case "minimal":
			rank = 1
		case "low":
			rank = 2
		case "medium":
			rank = 3
		case "high":
			rank = 4
		case "xhigh":
			rank = 5
		case "max":
			rank = 6
		case "ultra":
			rank = 7
		default:
			continue
		}
		if rank < bestRank {
			best, bestRank = value, rank
		}
	}
	return best
}

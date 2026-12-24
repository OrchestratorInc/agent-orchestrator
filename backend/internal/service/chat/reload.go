package chat

import (
	"context"
	"reflect"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// CanReloadChat reports whether ReloadChat can finish for id: its provider
// reloads its own tool servers or resumes its conversation after a restart. A
// session with no live provider restarts through its wake.
func (s *Service) CanReloadChat(id domain.SessionID) bool {
	controller, err := s.Controller(id)
	if err != nil || controller.State() == ports.ChatControllerStopped {
		return true
	}
	if _, ok := controller.conv.(ports.ChatMCPReloader); ok {
		return true
	}
	_, ok := controller.conv.(ports.ChatProviderHibernator)
	return ok && controller.Capabilities().Has(ports.ChatCapabilityResume)
}

// FreshLaunch prepares what a launch with this environment and workspace would
// give the provider: it refreshes the session's shared skills, reporting
// whether they changed, and builds the connectors, the servers Orchestrator
// adds besides its own.
type FreshLaunch func(env map[string]string, workspace string) (connectors []ports.ChatMCPServerConfig, skillsChanged bool)

// ReloadChat makes a session's provider pick up new MCP servers, skills and
// models. A provider that reloads its own tool servers does so in place when a
// fresh launch from its launch environment would bring the same connectors and
// no new skills. Any other is stopped once idle and resumed on its native
// conversation, which starts it on fresh configuration. Neither runs while the
// agent is busy.
func (s *Service) ReloadChat(ctx context.Context, id domain.SessionID, launch FreshLaunch) (ports.ChatReloadResult, error) {
	rec, err := s.requireChatSession(ctx, id)
	if err != nil {
		return ports.ChatReloadResult{}, err
	}
	inPlace := false
	controller, err := s.Controller(id)
	if err == nil && rec.HibernatedAt == nil && controller.State() == ports.ChatControllerReady {
		_, reloads := controller.conv.(ports.ChatMCPReloader)
		inPlace = reloads && s.freshLaunchMatches(id, launch)
	}
	if inPlace {
		_, err := controller.ReloadMCPServers(ctx)
		if errors.Is(err, ErrTurnRunning) || errors.Is(err, ErrControllerHandoff) {
			return ports.ChatReloadResult{}, nil
		}
		if err == nil {
			return ports.ChatReloadResult{Done: true, InPlace: true, DroppedEffort: s.dropUnofferedEffort(ctx, id)}, nil
		}
		s.log.Warn("in-place reload failed; restarting the agent instead", "session", id, "err", err)
	}
	if rec.HibernatedAt == nil {
		stopped, err := s.hibernateChat(ctx, id, hibernateOptions{reload: true, ignoreViews: true})
		if err != nil || !stopped {
			return ports.ChatReloadResult{}, err
		}
	}
	s.startBackgroundWake(id)
	if err := s.WaitForWake(ctx, id); err != nil {
		return ports.ChatReloadResult{}, err
	}
	if !s.HasLiveChatController(id) {
		return ports.ChatReloadResult{}, errors.New("the agent did not start again; send it a message or resume it to retry")
	}
	return ports.ChatReloadResult{Done: true, DroppedEffort: s.dropUnofferedEffort(ctx, id)}, nil
}

func (s *Service) freshLaunchMatches(id domain.SessionID, launch FreshLaunch) bool {
	s.mu.RLock()
	cfg, ok := s.startConfigs[domain.SessionConversationOwner(id)]
	s.mu.RUnlock()
	if !ok {
		return false
	}
	var started, current []ports.ChatMCPServerConfig
	for _, server := range cfg.MCPServers {
		if server.Name != "ao" {
			started = append(started, server)
		}
	}
	if launch != nil {
		var skillsChanged bool
		if current, skillsChanged = launch(cfg.Env, cfg.WorkspacePath); skillsChanged {
			return false
		}
	}
	if len(started) == 0 && len(current) == 0 {
		return true
	}
	byName := func(a, b ports.ChatMCPServerConfig) int { return strings.Compare(a.Name, b.Name) }
	slices.SortFunc(started, byName)
	slices.SortFunc(current, byName)
	return reflect.DeepEqual(started, current)
}

// dropUnofferedEffort clears a saved effort the provider refused on resume or
// no longer offers for the session's model, so later turns and resumes stop
// asking for it. The provider is the source of truth for what it offers; one
// that reports no efforts is left alone.
func (s *Service) dropUnofferedEffort(ctx context.Context, id domain.SessionID) string {
	controller, err := s.Controller(id)
	if err != nil {
		return ""
	}
	if err := controller.settingsGate.lock(ctx); err != nil {
		return ""
	}
	defer controller.settingsGate.unlock()
	previous := controller.Settings()
	saved := strings.TrimSpace(previous.ReasoningEffort)
	if saved == "" {
		return ""
	}
	refused := false
	if reporter, ok := controller.conv.(ports.ChatRejectedEffortReporter); ok {
		model, effort := reporter.RejectedEffort()
		refused = effort == saved && model == previous.Model
	}
	if !refused {
		offered, known := offeredEfforts(ctx, controller.conv, previous.Model)
		if !known || slices.Contains(offered, saved) {
			return ""
		}
	}
	next := previous
	next.ReasoningEffort = ""
	if err := controller.SetSettings(ctx, next); err != nil {
		s.log.Warn("could not clear an effort the agent no longer offers", "session", id, "effort", saved, "err", err)
		return ""
	}
	if forgetter, ok := controller.conv.(ports.ChatEffortForgetter); ok {
		forgetter.ForgetEffort(saved)
	}
	s.persistPickedSelection(id, previous, next)
	return saved
}

// offeredEfforts reads the efforts the provider offers now for model, from its
// live effort control or else its model list. known is false when it reports none.
func offeredEfforts(ctx context.Context, conv ports.ChatConversation, model string) (efforts []string, known bool) {
	if configurer, ok := conv.(ports.ChatConfigOptionController); ok {
		options, err := configurer.ListConfigOptions(ctx)
		if err != nil {
			return nil, false
		}
		for _, option := range options {
			if option.ID != "effort" && option.Category != "thought_level" {
				continue
			}
			known = true
			for _, choice := range option.Choices {
				efforts = append(efforts, choice.Value)
			}
		}
		return efforts, known
	}
	lister, ok := conv.(ports.ChatModelLister)
	if !ok {
		return nil, false
	}
	models, err := lister.ListModels(ctx)
	if err != nil {
		return nil, false
	}
	for _, item := range models {
		if item.ID == model || model == "" && item.Default {
			return item.Efforts, len(item.Efforts) > 0
		}
	}
	return nil, false
}

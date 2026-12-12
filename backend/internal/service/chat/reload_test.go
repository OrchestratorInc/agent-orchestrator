package chat_test

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// reloadingConversation is a provider that reloads its own tool servers, as
// Codex does, and reports an effort control, as ACP agents do.
type reloadingConversation struct {
	*hibernationConversation
	reloads   atomic.Int32
	efforts   []string
	rejected  string
	forgotten string
}

func (c *reloadingConversation) RejectedEffort() (model, effort string) { return "", c.rejected }

func (c *reloadingConversation) ForgetEffort(effort string) { c.forgotten = effort }

func (c *reloadingConversation) ReloadMCPServers(context.Context) (ports.ChatMCPReloadResult, error) {
	c.reloads.Add(1)
	return ports.ChatMCPReloadResult{}, nil
}

func (c *reloadingConversation) ListConfigOptions(context.Context) ([]ports.ChatConfigOption, error) {
	if c.efforts == nil {
		return nil, nil
	}
	choices := make([]ports.ChatConfigOptionChoice, 0, len(c.efforts))
	for _, effort := range c.efforts {
		choices = append(choices, ports.ChatConfigOptionChoice{Value: effort, Name: effort})
	}
	return []ports.ChatConfigOption{{ID: "effort", Type: ports.ChatConfigOptionSelect, Choices: choices}}, nil
}

func (c *reloadingConversation) SetConfigOption(ctx context.Context, _ string, _ ports.ChatConfigOptionValue) ([]ports.ChatConfigOption, error) {
	return c.ListConfigOptions(ctx)
}

func reloadingHarness(t *testing.T, efforts ...string) (*harness, *reloadingConversation, *[]string) {
	t.Helper()
	var reloading *reloadingConversation
	persisted := &[]string{}
	h, _ := hibernationHarnessWith(t, domain.TurnStateCompleted, func(opts *chatsvc.Options) {
		opts.HibernationEnabled = func() bool { return false }
		opts.OnEffortChanged = func(_ domain.SessionID, effort string) { *persisted = append(*persisted, effort) }
		driver := opts.Drivers.(fakeRegistry).driver.(fakeDriver)
		reloading = &reloadingConversation{hibernationConversation: driver.conv.(*hibernationConversation), efforts: efforts}
		driver.conv = reloading
		resumed := newFakeConversation()
		resumed.turnSeq = 2
		driver.resume = func(ports.ChatResumeConfig) (ports.ChatConversation, error) { return resumed, nil }
		opts.Drivers = fakeRegistry{driver: driver}
	})
	return h, reloading, persisted
}

func finishRunningTurn(t *testing.T, h *harness) {
	t.Helper()
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-2", TurnState: domain.TurnStateCompleted})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 2 && s.Turns[1].State == domain.TurnStateCompleted
	})
	if err := h.svc.DrainQueued(context.Background(), testSession); err != nil {
		t.Fatal(err)
	}
}

// An agent that asks for its own reload is inside a turn. The provider must
// keep running until that turn ends, then restart on its native conversation.
func TestReloadChatWaitsForTheTurnThenRestartsOnItsConversation(t *testing.T) {
	h, old, _ := versionRefreshHarness(t)
	ctx := context.Background()
	woke := wakeOnNewRelease(t, h, old, nil)
	startRunningTurn(t, h, "ao session reload", "provider-turn-2")

	result, err := h.svc.ReloadChat(ctx, testSession, nil)
	if err != nil || result.Done {
		t.Fatalf("reload during a turn = %+v, %v; want not done", result, err)
	}
	if old.calls.Load() != 0 {
		t.Fatal("the provider was stopped inside the running turn")
	}

	finishRunningTurn(t, h)
	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	result, err = h.svc.ReloadChat(waitCtx, testSession, nil)
	if err != nil || !result.Done || result.InPlace {
		t.Fatalf("reload after the turn = %+v, %v; want a restart", result, err)
	}
	if old.calls.Load() != 1 {
		t.Fatalf("provider stops = %d, want 1", old.calls.Load())
	}
	select {
	case <-woke:
	default:
		t.Fatal("the provider was not resumed on its conversation")
	}
	if !h.svc.HasLiveChatController(testSession) {
		t.Fatal("no live controller after the reload")
	}
}

// A provider that reloads its own tool servers does it in place, unless
// Orchestrator's connectors changed: those are only passed at start.
func TestReloadChatReloadsInPlaceUnlessConnectorsChanged(t *testing.T) {
	h, conv, _ := reloadingHarness(t)
	ctx := context.Background()
	startRunningTurn(t, h, "ao session reload", "provider-turn-2")
	if result, err := h.svc.ReloadChat(ctx, testSession, nil); err != nil || result.Done {
		t.Fatalf("in-place reload during a turn = %+v, %v; want not done", result, err)
	}
	finishRunningTurn(t, h)

	result, err := h.svc.ReloadChat(ctx, testSession, nil)
	if err != nil || !result.Done || !result.InPlace {
		t.Fatalf("reload = %+v, %v; want in place", result, err)
	}
	if conv.reloads.Load() != 1 || conv.calls.Load() != 0 {
		t.Fatalf("reloads = %d, stops = %d; want one reload and no stop", conv.reloads.Load(), conv.calls.Load())
	}

	wakeOnNewRelease(t, h, conv.hibernationConversation, nil)
	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	linear := func(map[string]string, string) ([]ports.ChatMCPServerConfig, bool) {
		return []ports.ChatMCPServerConfig{{Name: "linear", Type: "http", URL: "http://127.0.0.1/connectors/linear"}}, false
	}
	result, err = h.svc.ReloadChat(waitCtx, testSession, linear)
	if err != nil || !result.Done || result.InPlace {
		t.Fatalf("reload with a new connector = %+v, %v; want a restart", result, err)
	}
	if conv.calls.Load() != 1 {
		t.Fatalf("provider stops = %d, want 1", conv.calls.Load())
	}
}

// The provider is the source of truth for the efforts a model offers. A saved
// effort it no longer lists is cleared so later turns and resumes stop asking
// for it; one it still lists stays.
func TestReloadChatClearsAnEffortTheProviderNoLongerOffers(t *testing.T) {
	h, _, persisted := reloadingHarness(t, "low", "high")
	ctx := context.Background()
	settings := h.ctrl.Settings()
	settings.ReasoningEffort = "high"
	if err := h.ctrl.SetSettings(ctx, settings); err != nil {
		t.Fatal(err)
	}
	if result, err := h.svc.ReloadChat(ctx, testSession, nil); err != nil || result.DroppedEffort != "" {
		t.Fatalf("reload with an offered effort = %+v, %v; want it kept", result, err)
	}

	settings.ReasoningEffort = "medium"
	if err := h.ctrl.SetSettings(ctx, settings); err != nil {
		t.Fatal(err)
	}
	result, err := h.svc.ReloadChat(ctx, testSession, nil)
	if err != nil || result.DroppedEffort != "medium" {
		t.Fatalf("reload = %+v, %v; want medium dropped", result, err)
	}
	if got := h.ctrl.Settings().ReasoningEffort; got != "" {
		t.Fatalf("saved effort = %q, want cleared", got)
	}
	if len(*persisted) != 1 || (*persisted)[0] != "" {
		t.Fatalf("session effort updates = %q, want one clear", *persisted)
	}
}

// A provider with no effort control at all says nothing about efforts; the
// saved one is cleared only when the provider refused it on resume.
func TestReloadChatClearsAnEffortTheProviderRefusedOnResume(t *testing.T) {
	h, conv, _ := reloadingHarness(t)
	ctx := context.Background()
	settings := h.ctrl.Settings()
	settings.ReasoningEffort = "medium"
	if err := h.ctrl.SetSettings(ctx, settings); err != nil {
		t.Fatal(err)
	}
	if result, err := h.svc.ReloadChat(ctx, testSession, nil); err != nil || result.DroppedEffort != "" {
		t.Fatalf("reload with no effort control = %+v, %v; want the effort kept", result, err)
	}
	conv.rejected = "medium"
	if result, err := h.svc.ReloadChat(ctx, testSession, nil); err != nil || result.DroppedEffort != "medium" {
		t.Fatalf("reload after a refused effort = %+v, %v; want medium dropped", result, err)
	}
	if conv.forgotten != "medium" {
		t.Fatalf("provider fallback effort forgotten = %q, want medium", conv.forgotten)
	}
}

// An in-place reload restarts only tool servers. When the session's shared
// skills changed, the provider restarts instead, so the new skills load.
func TestReloadChatRestartsWhenSkillsChanged(t *testing.T) {
	h, conv, _ := reloadingHarness(t)
	ctx := context.Background()
	wakeOnNewRelease(t, h, conv.hibernationConversation, nil)
	skillsChanged := func(map[string]string, string) ([]ports.ChatMCPServerConfig, bool) { return nil, true }
	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	result, err := h.svc.ReloadChat(waitCtx, testSession, skillsChanged)
	if err != nil || !result.Done || result.InPlace {
		t.Fatalf("reload with changed skills = %+v, %v; want a restart", result, err)
	}
	if conv.reloads.Load() != 0 || conv.calls.Load() != 1 {
		t.Fatalf("reloads = %d, stops = %d; want a restart and no in-place reload", conv.reloads.Load(), conv.calls.Load())
	}
}

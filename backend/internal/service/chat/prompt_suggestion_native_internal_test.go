package chat

import (
	"context"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestProviderWritesSuggestionsOnlyForClaudeWorkersAPersonStarted(t *testing.T) {
	s := &Service{}
	user := StartConfig{SessionID: "s", Harness: domain.HarnessClaudeCode, Kind: domain.KindWorker, CreatedBy: domain.SessionCreatedByUser}
	if !s.providerWritesSuggestions(context.Background(), user) {
		t.Fatal("a Claude worker a person started should use Claude Code's suggestion")
	}
	for name, change := range map[string]func(*StartConfig){
		"spawned by an orchestrator": func(c *StartConfig) { c.CreatedBy = domain.SessionCreatedByOrchestrator },
		"spawned by automation":      func(c *StartConfig) { c.CreatedBy = domain.SessionCreatedByAutomation },
		"creator unknown":            func(c *StartConfig) { c.CreatedBy = "" },
		"orchestrator session":       func(c *StartConfig) { c.Kind = domain.KindOrchestrator },
		"Codex":                      func(c *StartConfig) { c.Harness = domain.HarnessCodex },
		"read-only":                  func(c *StartConfig) { c.ReadOnly = true },
	} {
		cfg := user
		change(&cfg)
		if s.providerWritesSuggestions(context.Background(), cfg) {
			t.Fatalf("%s: turned on Claude Code's suggestion", name)
		}
	}
}

func TestNativeSuggestionArrivesAfterTheTurnAndWaitEndsWhenNoneCan(t *testing.T) {
	now := time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC)
	s := &Service{now: func() time.Time { return now }}
	c := &Controller{now: func() time.Time { return now }}
	go func() {
		time.Sleep(300 * time.Millisecond)
		if err := c.apply(context.Background(), ports.ChatEvent{Kind: ports.ChatEventPromptSuggestion, Text: "Add a\nregression test"}); err != nil {
			t.Error(err)
		}
	}()
	if got := s.awaitNativeSuggestion(context.Background(), c, domain.ConversationTurn{CompletedAt: &now}); got != "Add a regression test" {
		t.Fatalf("suggestion = %q", got)
	}

	old := now.Add(-time.Minute)
	started := time.Now()
	if got := s.awaitNativeSuggestion(context.Background(), &Controller{}, domain.ConversationTurn{CompletedAt: &old}); got != "" || time.Since(started) > time.Second {
		t.Fatalf("old turn: suggestion %q after %s", got, time.Since(started))
	}
}

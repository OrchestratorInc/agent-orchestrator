package session

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

func TestIsBotSpawnLiftsHarnessRequirementOnlyForBotSessions(t *testing.T) {
	st := newFakeStore()
	st.sessions["home-1"] = domain.SessionRecord{ID: "home-1", Kind: domain.KindBot, BotID: "bot-1"}
	st.sessions["plain-1"] = domain.SessionRecord{ID: "plain-1", Kind: domain.KindWorker}
	st.sessions["proj-1"] = domain.SessionRecord{ID: "proj-1", Kind: domain.KindOrchestrator, ProjectID: "p"}
	svc := &Service{store: st}
	cases := []struct {
		name string
		cfg  ports.SpawnConfig
		want bool
	}{
		{"home session", ports.SpawnConfig{Kind: domain.KindBot, BotID: "bot-1"}, true},
		{"worker of a bot session", ports.SpawnConfig{Kind: domain.KindWorker, ParentSessionID: "home-1"}, true},
		{"worker of a plain session", ports.SpawnConfig{Kind: domain.KindWorker, ParentSessionID: "plain-1"}, false},
		{"worker of a project session", ports.SpawnConfig{Kind: domain.KindWorker, ParentSessionID: "proj-1"}, false},
		{"unknown parent", ports.SpawnConfig{Kind: domain.KindWorker, ParentSessionID: "gone"}, false},
		{"standalone worker", ports.SpawnConfig{Kind: domain.KindWorker}, false},
		{"project worker", ports.SpawnConfig{Kind: domain.KindWorker, ProjectID: "p"}, false},
	}
	for _, tc := range cases {
		if got := svc.isBotSpawn(context.Background(), tc.cfg); got != tc.want {
			t.Errorf("%s: isBotSpawn = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestStandaloneSpawnStillNeedsHarnessOutsideBots(t *testing.T) {
	svc := &Service{store: newFakeStore()}
	_, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{Kind: domain.KindWorker})
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Code != "HARNESS_REQUIRED" {
		t.Fatalf("Spawn error = %v, want HARNESS_REQUIRED", err)
	}
}

// A session without a project takes the Settings default agent when its spawn
// names none; a named agent always wins.
func TestStandaloneSpawnUsesTheSettingsDefaultAgent(t *testing.T) {
	fc := &fakeCommander{}
	svc := NewWithDeps(Deps{Manager: fc, Store: newFakeStore()})
	svc.SetStandaloneDefaultAgent(func(context.Context) domain.AgentHarness { return domain.HarnessCodex })
	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{Kind: domain.KindWorker}); err != nil {
		t.Fatal(err)
	}
	if fc.spawnedCfg.Harness != domain.HarnessCodex {
		t.Fatalf("harness = %q, want the standalone default", fc.spawnedCfg.Harness)
	}
	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode}); err != nil {
		t.Fatal(err)
	}
	if fc.spawnedCfg.Harness != domain.HarnessClaudeCode {
		t.Fatalf("harness = %q, want the named agent", fc.spawnedCfg.Harness)
	}

	unset := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: newFakeStore()})
	unset.SetStandaloneDefaultAgent(func(context.Context) domain.AgentHarness { return "" })
	_, _, _, err := unset.Spawn(context.Background(), ports.SpawnConfig{Kind: domain.KindWorker})
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Code != "HARNESS_REQUIRED" {
		t.Fatalf("without a default: %v, want HARNESS_REQUIRED", err)
	}
}

func TestMatchesSessionFilterByBotAndParent(t *testing.T) {
	worker := domain.SessionRecord{ID: "w", Kind: domain.KindWorker, BotID: "bot-1", ParentSessionID: "home-1"}
	other := domain.SessionRecord{ID: "o", Kind: domain.KindWorker}
	if !matchesSessionFilter(worker, ListFilter{BotID: "bot-1", ParentSessionID: "home-1"}) {
		t.Fatal("bot worker does not match its bot and parent")
	}
	if matchesSessionFilter(worker, ListFilter{BotID: "bot-2"}) || matchesSessionFilter(other, ListFilter{BotID: "bot-1"}) {
		t.Fatal("bot filter matched another bot's or a plain session")
	}
	if matchesSessionFilter(worker, ListFilter{ParentSessionID: "home-2"}) || matchesSessionFilter(other, ListFilter{ParentSessionID: "home-1"}) {
		t.Fatal("parent filter matched another parent's or a plain session")
	}
	if !matchesSessionFilter(other, ListFilter{}) {
		t.Fatal("empty filter dropped a plain session")
	}
}

func TestBotSpawnErrorsMapToAPIErrors(t *testing.T) {
	cases := []struct {
		err  error
		code string
	}{
		{fmt.Errorf("%w: \"web\" is missing", sessionmanager.ErrBotRepoBroken), "BOT_REPO_BROKEN"},
		{fmt.Errorf("%w: no bot named", sessionmanager.ErrBotSpawnInvalid), "BOT_SPAWN_INVALID"},
		{sessionmanager.ErrBotNeedsAgent, "BOT_AGENT_REQUIRED"},
		{fmt.Errorf("fork: %w", sessionmanager.ErrBotSessionUnsupported), "BOT_SESSION_UNSUPPORTED"},
		{sessionmanager.ErrBotsUnavailable, "BOTS_UNAVAILABLE"},
		{domain.ErrBotNotFound, "BOT_NOT_FOUND"},
		{fmt.Errorf("insert session: %w", domain.ErrBotRepoNotOwned), "BOT_REPO_NOT_OWNED"},
	}
	for _, tc := range cases {
		var apiErr *apierr.Error
		if mapped := toSpawnAPIError(tc.err); !errors.As(mapped, &apiErr) || apiErr.Code != tc.code {
			t.Errorf("%v => %v, want %s", tc.err, mapped, tc.code)
		}
	}
}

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
		{"worker naming repos", ports.SpawnConfig{Kind: domain.KindWorker, BotRepoNames: []string{"web"}}, true},
		{"worker of a bot session", ports.SpawnConfig{Kind: domain.KindWorker, ParentSessionID: "home-1"}, true},
		{"worker of a plain session", ports.SpawnConfig{Kind: domain.KindWorker, ParentSessionID: "plain-1"}, false},
		{"worker of a project session", ports.SpawnConfig{Kind: domain.KindWorker, ParentSessionID: "proj-1"}, false},
		{"unknown parent", ports.SpawnConfig{Kind: domain.KindWorker, ParentSessionID: "gone"}, false},
		{"standalone worker", ports.SpawnConfig{Kind: domain.KindWorker}, false},
		{"project worker", ports.SpawnConfig{Kind: domain.KindWorker, ProjectID: "p", BotRepoNames: []string{"web"}}, false},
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
		{fmt.Errorf("%w (bot repos: web, api)", sessionmanager.ErrBotSpawnNeedsRepo), "BOT_REPO_REQUIRED"},
		{fmt.Errorf("%w: docs (bot repos: web)", sessionmanager.ErrBotRepoNotAllowed), "BOT_REPO_NOT_ALLOWED"},
		{sessionmanager.ErrBotRepoOutsideBot, "BOT_REPO_OUTSIDE_BOT"},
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
	var apiErr *apierr.Error
	if errors.As(toSpawnAPIError(fmt.Errorf("%w: docs (bot repos: web)", sessionmanager.ErrBotRepoNotAllowed)), &apiErr) && apiErr.Message != "repo is not one of this bot's repos: docs (bot repos: web)" {
		t.Errorf("message = %q, want the bot's repos named", apiErr.Message)
	}
}

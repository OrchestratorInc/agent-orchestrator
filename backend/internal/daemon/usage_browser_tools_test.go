package daemon

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestUsageFlusherEmitsBrowserToolSwitch(t *testing.T) {
	store := sqlitetest.MustOpen(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "private-project", Path: "/private/repo", RegisteredAt: now}); err != nil {
		t.Fatal(err)
	}
	session, err := store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "private-project", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		Activity:  domain.Activity{State: domain.ActivityActive, LastActivityAt: now},
		CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	conversation, err := store.CreateConversation(ctx, "conv", domain.ConversationScopeSession, "private-project", session.ID, now)
	if err != nil {
		t.Fatal(err)
	}
	identity := &usageTestIdentity{}
	store.SetUsageTelemetryAllowed(func() bool { return !identity.optedOut })
	add := func(item, summary string) {
		t.Helper()
		if err := store.UpsertActivity(ctx, conversation.ID, "turn", domain.ConversationActivity{
			ID: item, Kind: domain.ActivityKindMCPTool, Status: domain.ActivityStatusCompleted,
			Summary: summary, ProviderItemID: item,
		}, now); err != nil {
			t.Fatal(err)
		}
	}
	add("one", "mcp__playwright__browser_navigate")
	sink := &usageTestSink{}
	f := &usageTelemetryFlusher{store: store, sink: sink, identity: identity, log: slog.Default()}
	f.flush(ctx, false)
	if len(sink.events) != 1 {
		t.Fatalf("events = %+v, want one", sink.events)
	}
	e := sink.events[0]
	if e.Name != "ao.usage.browser_tool_switch" || e.Payload["family"] != "playwright_mcp" ||
		e.Payload["count"] != int64(1) || e.Payload["after_ao_browser"] != false || e.Payload["harness"] != "claude-code" {
		t.Fatalf("event = %+v", e)
	}
	for _, key := range []string{"tool", "server", "summary", "command", "url"} {
		if _, ok := e.Payload[key]; ok {
			t.Fatalf("payload leaked %s", key)
		}
	}
	add("two", "mcp__playwright__browser_click")
	identity.optedOut = true
	f.flush(ctx, false)
	identity.optedOut = false
	f.flush(ctx, false)
	if len(sink.events) != 1 {
		t.Fatalf("sent counts from before opt-out: %+v", sink.events)
	}
}

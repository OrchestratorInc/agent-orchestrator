package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestUsageBrowserToolsCountNewActivitiesOnce(t *testing.T) {
	s := sqlitetest.MustOpenAt(t, t.TempDir())
	ctx := context.Background()
	seedProject(t, s, "project")
	session, err := s.CreateSession(ctx, sampleRecord("project"))
	if err != nil {
		t.Fatal(err)
	}
	conversation, err := s.CreateConversation(ctx, "conv", domain.ConversationScopeSession, "project", session.ID, testNow)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	upsert := func(item string, kind domain.ActivityKind, summary, detail string, at time.Time) {
		t.Helper()
		n++
		if err := s.UpsertActivity(ctx, conversation.ID, "turn", domain.ConversationActivity{
			ID: item + "-" + string(rune('a'+n)), Kind: kind, Status: domain.ActivityStatusCompleted,
			Summary: summary, Detail: []byte(detail), ProviderItemID: item,
		}, at); err != nil {
			t.Fatal(err)
		}
	}

	// Not counted while usage telemetry is off.
	upsert("off", domain.ActivityKindMCPTool, "mcp__playwright__browser_click", `{}`, testNow)
	s.SetUsageTelemetryAllowed(func() bool { return true })

	upsert("ao", domain.ActivityKindCommand, "", `{"command":"ao browser open https://private.example"}`, testNow)
	later := testNow.Add(time.Minute)
	upsert("pw1", domain.ActivityKindMCPTool, "mcp__playwright__browser_navigate", `{}`, later)
	upsert("pw1", domain.ActivityKindMCPTool, "mcp__playwright__browser_navigate", `{}`, later) // update, not new
	upsert("pw2", domain.ActivityKindMCPTool, "mcp__playwright__browser_click", `{}`, later)
	upsert("cu", domain.ActivityKindMCPTool, "Called ao/click", `{"server":"ao","toolName":"click"}`, later)
	upsert("other", domain.ActivityKindMCPTool, "mcp__ao__html_render", `{}`, later)

	batches, err := s.DrainUsageBrowserTools(ctx, 1000, false, "install-one")
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]int64{}
	for _, b := range batches {
		if !b.AfterAOBrowser || b.ProjectTelemetryID == "" {
			t.Fatalf("batch = %+v, want after_ao_browser and a telemetry id", b)
		}
		got[b.Family] = b.Count
	}
	if len(got) != 2 || got["playwright_mcp"] != 2 || got["computer_use"] != 1 {
		t.Fatalf("families = %v, want playwright_mcp=2 computer_use=1 (no ao_browser)", got)
	}
	if again, err := s.DrainUsageBrowserTools(ctx, 1000, false, "install-one"); err != nil || len(again) != 0 {
		t.Fatalf("second drain = %+v, %v; want nothing", again, err)
	}

	upsert("pw3", domain.ActivityKindMCPTool, "mcp__playwright__browser_click", `{}`, later)
	if err := s.DiscardUsageBrowserTools(ctx); err != nil {
		t.Fatal(err)
	}
	if left, err := s.DrainUsageBrowserTools(ctx, 1000, false, "install-one"); err != nil || len(left) != 0 {
		t.Fatalf("drain after discard = %+v, %v", left, err)
	}
}

func TestUsageBrowserToolsBeforeAOBrowserIsNotAfter(t *testing.T) {
	s := sqlitetest.MustOpenAt(t, t.TempDir())
	ctx := context.Background()
	seedProject(t, s, "project")
	s.SetUsageTelemetryAllowed(func() bool { return true })
	session, err := s.CreateSession(ctx, sampleRecord("project"))
	if err != nil {
		t.Fatal(err)
	}
	conversation, err := s.CreateConversation(ctx, "conv", domain.ConversationScopeSession, "project", session.ID, testNow)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.UpsertActivity(ctx, conversation.ID, "turn", domain.ConversationActivity{
		ID: "a1", Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusCompleted,
		Detail: []byte(`{"command":"npx playwright test"}`), ProviderItemID: "i1",
	}, testNow); err != nil {
		t.Fatal(err)
	}
	batches, err := s.DrainUsageBrowserTools(ctx, 1000, false, "install-one")
	if err != nil || len(batches) != 1 || batches[0].Family != "playwright_script" || batches[0].AfterAOBrowser {
		t.Fatalf("batches = %+v, %v; want one playwright_script, not after ao browser", batches, err)
	}
}

func TestUsageBrowserToolsCountEveryToolInOneCommand(t *testing.T) {
	s := sqlitetest.MustOpenAt(t, t.TempDir())
	ctx := context.Background()
	seedProject(t, s, "project")
	s.SetUsageTelemetryAllowed(func() bool { return true })
	session, err := s.CreateSession(ctx, sampleRecord("project"))
	if err != nil {
		t.Fatal(err)
	}
	conversation, err := s.CreateConversation(ctx, "conv", domain.ConversationScopeSession, "project", session.ID, testNow)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.UpsertActivity(ctx, conversation.ID, "turn", domain.ConversationActivity{
		ID: "a1", Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusCompleted,
		Detail: []byte(`{"command":"npx playwright test && ao browser snapshot"}`), ProviderItemID: "i1",
	}, testNow); err != nil {
		t.Fatal(err)
	}
	batches, err := s.DrainUsageBrowserTools(ctx, 1000, false, "install-one")
	if err != nil || len(batches) != 1 || batches[0].Family != "playwright_script" || batches[0].Count != 1 || !batches[0].AfterAOBrowser {
		t.Fatalf("batches = %+v, %v; want one playwright_script alongside ao browser", batches, err)
	}
}

// An ACP tool call starts without its input; the command arrives in an update.
func TestUsageBrowserToolsCountACommandNamedOnlyInAnUpdate(t *testing.T) {
	s := sqlitetest.MustOpenAt(t, t.TempDir())
	ctx := context.Background()
	seedProject(t, s, "project")
	s.SetUsageTelemetryAllowed(func() bool { return true })
	session, err := s.CreateSession(ctx, sampleRecord("project"))
	if err != nil {
		t.Fatal(err)
	}
	conversation, err := s.CreateConversation(ctx, "conv", domain.ConversationScopeSession, "project", session.ID, testNow)
	if err != nil {
		t.Fatal(err)
	}
	upsert := func(id string, status domain.ActivityStatus, summary, detail string) {
		t.Helper()
		if err := s.UpsertActivity(ctx, conversation.ID, "turn", domain.ConversationActivity{
			ID: id, Kind: domain.ActivityKindCommand, Status: status,
			Summary: summary, Detail: []byte(detail), ProviderItemID: "toolu_1",
		}, testNow); err != nil {
			t.Fatal(err)
		}
	}
	upsert("a1", domain.ActivityStatusRunning, "Terminal", `{"protocol":"acp","toolKind":"execute"}`)
	upsert("a2", domain.ActivityStatusRunning, "npx --yes playwright --version", `{"protocol":"acp","command":"npx --yes playwright --version"}`)
	upsert("a3", domain.ActivityStatusCompleted, "npx --yes playwright --version", `{"protocol":"acp","command":"npx --yes playwright --version"}`)
	batches, err := s.DrainUsageBrowserTools(ctx, 1000, false, "install-one")
	if err != nil || len(batches) != 1 || batches[0].Family != "playwright_script" || batches[0].Count != 1 {
		t.Fatalf("batches = %+v, %v; want playwright_script counted once", batches, err)
	}
}

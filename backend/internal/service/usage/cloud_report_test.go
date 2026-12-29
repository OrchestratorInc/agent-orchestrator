package usage

import (
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/pricing/catalogsync"
)

func TestCloudReportPricesAndBucketsCloudHours(t *testing.T) {
	now := time.Date(2026, 12, 3, 15, 40, 0, 0, time.UTC)
	reader := NewReportReader(nil, snapshotStub{testCatalog(t)})
	reader.now = func() time.Time { return now }
	at := func(hour int) time.Time { return time.Date(2026, 12, 3, hour, 0, 0, 0, time.UTC) }

	report, err := reader.CloudReport(1, 0, "UTC", []domain.CloudUsageHour{
		{Hour: at(14), SessionID: "s-1", SessionTitle: "Fix the build", Harness: "claude-code", ProjectID: "p-1",
			Upstream: "anthropic", Model: "claude-opus-5-5", Requests: 3,
			InputTokens: 10, CacheCreationInputTokens: 1000, CacheReadInputTokens: 2000, OutputTokens: 100},
		// An hour's input adds up many requests: it is not one long-context request.
		{Hour: at(15), SessionID: "s-2", Harness: "codex", ProjectID: "p-1",
			Upstream: "chatgpt", Model: "gpt-5.5", Requests: 40, InputTokens: 400_000},
		{Hour: at(15), SessionID: "s-2", Harness: "codex", ProjectID: "p-1",
			Upstream: "chatgpt", Model: "unknown-model", Requests: 1, InputTokens: 5},
		// Every response went without usage: no counted request, no tokens.
		{Hour: at(13), SessionID: "s-4", Harness: "codex", Upstream: "chatgpt", Model: "gpt-5.5"},
		// Outside the last 24 hours.
		{Hour: at(15).Add(-25 * time.Hour), SessionID: "s-3", Harness: "codex",
			Upstream: "chatgpt", Model: "gpt-5.5", Requests: 1, InputTokens: 7},
	})
	if err != nil {
		t.Fatal(err)
	}
	if report.Resolution != "hour" || len(report.Periods) != 24 || report.Periods[23] != "2026-12-03T15:00" {
		t.Fatalf("periods = %v (%s)", report.Periods, report.Resolution)
	}
	rows := map[string]domain.UsageReportRow{}
	for _, row := range report.Rows {
		rows[row.ModelID] = row
	}
	if _, ok := rows["gpt-5.5"]; !ok || len(rows) != 3 {
		t.Fatalf("rows = %+v", report.Rows)
	}
	claude := rows["claude-opus-5-5"]
	if claude.Period != "2026-12-03T14:00" || claude.Harness != domain.HarnessClaudeCode || claude.Speed != "standard" ||
		claude.Events != 3 || claude.PricedEvents != 3 || claude.InputTokens != 10 || claude.CacheWriteTokens != 1000 ||
		claude.CacheReadTokens != 2000 || claude.OutputTokens != 100 {
		t.Fatalf("claude row = %+v", claude)
	}
	// Nano-USD at the catalog's rates, cache writes at the five-minute rate.
	if claude.InputCostNanos != 10*5000 || claude.CacheWriteCostNanos != 1000*6250 || claude.CacheReadCostNanos != 2000*500 ||
		claude.OutputCostNanos != 100*25000 || claude.CostNanos != 50_000+6_250_000+1_000_000+2_500_000 {
		t.Fatalf("claude costs = %+v", claude)
	}
	if gpt := rows["gpt-5.5"]; gpt.Events != 40 || gpt.CostNanos != 400_000*5000 {
		t.Fatalf("gpt row = %+v", gpt)
	}
	if unknown := rows["unknown-model"]; unknown.Events != 1 || unknown.PricedEvents != 0 || unknown.CostNanos != 0 || unknown.InputTokens != 5 {
		t.Fatalf("unpriced row = %+v", unknown)
	}
	// s-4 had no counted request: it is not a session of the report.
	if len(report.Sessions) != 2 || report.Sessions[0].SessionID != "s-2" || report.Sessions[0].Events != 41 ||
		report.Sessions[1].Title != "Fix the build" || report.Sessions[1].ProjectID != "p-1" || report.Sessions[1].Tokens != 3110 ||
		!report.Sessions[1].LastUsedAt.Equal(at(14)) {
		t.Fatalf("sessions = %+v", report.Sessions)
	}

	if _, err := reader.CloudReport(91, 0, "UTC", nil); err == nil {
		t.Fatal("a 91-day window was read")
	}
}

func TestCloudReportPricesAgyGoogleHoursFromTheGeminiCatalog(t *testing.T) {
	// The required providers plus one Gemini model that Vertex lists too.
	table := strings.TrimSuffix(strings.TrimSpace(reportPriceTable), "}") + `,
"gemini/gemini-4-neon":{"litellm_provider":"gemini","mode":"chat","input_cost_per_token":0.000003,"output_cost_per_token":0.000015,"cache_read_input_token_cost":0.00000015},
"vertex_ai/gemini-4-neon":{"litellm_provider":"vertex_ai-language-models","mode":"chat","input_cost_per_token":0.000004,"output_cost_per_token":0.00002}
}`
	catalog, err := catalogsync.Catalog([]byte(table))
	if err != nil {
		t.Fatalf("build catalog: %v", err)
	}
	now := time.Date(2026, 12, 3, 15, 40, 0, 0, time.UTC)
	reader := NewReportReader(nil, snapshotStub{catalog.Snapshot()})
	reader.now = func() time.Time { return now }

	report, err := reader.CloudReport(1, 0, "UTC", []domain.CloudUsageHour{
		{Hour: time.Date(2026, 12, 3, 14, 0, 0, 0, time.UTC), SessionID: "s-agy", Harness: "agy",
			Upstream: "google", Model: "gemini-4-neon", Requests: 2, InputTokens: 1000, CacheReadInputTokens: 2000, OutputTokens: 100},
		// agy serves Claude through Google's API too: that hour is still Anthropic's.
		{Hour: time.Date(2026, 12, 3, 14, 0, 0, 0, time.UTC), SessionID: "s-agy", Harness: "agy",
			Upstream: "google", Model: "claude-opus-5-5", Requests: 1, InputTokens: 10, OutputTokens: 100},
	})
	if err != nil {
		t.Fatal(err)
	}
	rows := map[string]domain.UsageReportRow{}
	for _, row := range report.Rows {
		rows[row.ModelID] = row
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %+v", report.Rows)
	}
	// Gemini's own rates, not Vertex's copy of the same model.
	if row := rows["gemini-4-neon"]; row.PricedEvents != 2 || row.InputCostNanos != 1000*3000 || row.CacheReadCostNanos != 2000*150 || row.OutputCostNanos != 100*15000 {
		t.Fatalf("agy gemini row = %+v", row)
	}
	// Anthropic's rates (reportPriceTable), not "Not priced" from the Gemini catalog.
	if row := rows["claude-opus-5-5"]; row.PricedEvents != 1 || row.InputCostNanos != 10*5000 || row.OutputCostNanos != 100*25000 {
		t.Fatalf("agy claude row = %+v", row)
	}
}

func TestCloudReportKeepsUsageUnderTheAgentThatUsedItAfterASwitch(t *testing.T) {
	now := time.Date(2026, 12, 3, 15, 40, 0, 0, time.UTC)
	reader := NewReportReader(nil, snapshotStub{testCatalog(t)})
	reader.now = func() time.Time { return now }
	at := func(hour int) time.Time { return time.Date(2026, 12, 3, hour, 0, 0, 0, time.UTC) }

	// The session switched from Claude Code to Codex: every hour carries its
	// harness now, and the agent whose account made the requests.
	report, err := reader.CloudReport(1, 0, "UTC", []domain.CloudUsageHour{
		{Hour: at(13), SessionID: "s-1", Harness: "codex", Agent: "claude-code",
			Upstream: "anthropic", Model: "claude-opus-5-5", Requests: 2, InputTokens: 10, OutputTokens: 100},
		{Hour: at(15), SessionID: "s-1", Harness: "codex", Agent: "codex",
			Upstream: "chatgpt", Model: "gpt-5.5", Requests: 1, InputTokens: 20},
		// A session the caller can no longer see has no harness: its account's agent names it.
		{Hour: at(14), SessionID: "s-2", Agent: "claude-code",
			Upstream: "anthropic", Model: "claude-opus-5-5", Requests: 1, InputTokens: 5},
	})
	if err != nil {
		t.Fatal(err)
	}
	rows := map[string]domain.AgentHarness{}
	for _, row := range report.Rows {
		rows[row.Period+" "+row.ModelID] = row.Harness
	}
	want := map[string]domain.AgentHarness{
		"2026-12-03T13:00 claude-opus-5-5": domain.HarnessClaudeCode,
		"2026-12-03T14:00 claude-opus-5-5": domain.HarnessClaudeCode,
		"2026-12-03T15:00 gpt-5.5":         domain.HarnessCodex,
	}
	if len(rows) != len(want) {
		t.Fatalf("rows = %+v", report.Rows)
	}
	for key, harness := range want {
		if rows[key] != harness {
			t.Fatalf("row %s under %q, want %q (rows %+v)", key, rows[key], harness, report.Rows)
		}
	}
	sessions := map[domain.SessionID]domain.UsageReportSession{}
	for _, session := range report.Sessions {
		sessions[session.SessionID] = session
	}
	if s := sessions["s-1"]; len(sessions) != 2 || s.Harness != domain.HarnessCodex || s.Events != 3 {
		t.Fatalf("sessions = %+v", report.Sessions)
	}
	if s := sessions["s-2"]; s.Harness != domain.HarnessClaudeCode {
		t.Fatalf("unseen session = %+v", s)
	}
}

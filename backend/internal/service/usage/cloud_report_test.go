package usage

import (
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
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

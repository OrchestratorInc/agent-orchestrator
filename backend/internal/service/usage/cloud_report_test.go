package usage

import (
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/pricing/catalogsync"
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

func TestCloudReportPricesOneHourCacheWritesAtTheirRate(t *testing.T) {
	now := time.Date(2026, 12, 3, 15, 40, 0, 0, time.UTC)
	reader := NewReportReader(nil, snapshotStub{testCatalog(t)})
	reader.now = func() time.Time { return now }
	for _, tc := range []struct {
		name                           string
		write, write1h, want5m, want1h int64
	}{
		{"split", 1000, 800, 200, 800},
		{"a control plane that does not count them", 1000, 0, 1000, 0},
		{"no more than every write", 100, 800, 0, 100},
	} {
		report, err := reader.CloudReport(1, 0, "UTC", []domain.CloudUsageHour{{
			Hour: time.Date(2026, 12, 3, 13, 0, 0, 0, time.UTC), SessionID: "s-1", Harness: "claude-code",
			Upstream: "anthropic", Model: "claude-opus-5-5", Requests: 1, InputTokens: 3000,
		}, {
			Hour: time.Date(2026, 12, 3, 14, 0, 0, 0, time.UTC), SessionID: "s-1", Harness: "claude-code",
			Upstream: "anthropic", Model: "claude-opus-5-5", Requests: 1, InputTokens: 500,
			CacheCreationInputTokens: tc.write, CacheCreation1hInputTokens: tc.write1h, OutputTokens: 100,
		}})
		if err != nil {
			t.Fatal(err)
		}
		cost := tc.want5m*6250 + tc.want1h*10_000
		if len(report.Rows) != 2 || report.Rows[0].InputCostNanos != 3000*5000 || report.Rows[0].CacheWriteCostNanos != 0 ||
			report.Rows[1].CacheWriteTokens != tc.write || report.Rows[1].CacheWriteCostNanos != cost ||
			report.Rows[1].InputCostNanos != 500*5000 || report.Rows[1].CostNanos != cost+500*5000+100*25_000 {
			t.Fatalf("%s: rows = %+v, want cache writes at %d nanos", tc.name, report.Rows, cost)
		}
	}
}

func TestCloudReportPricesSpeedTiersAndLongContext(t *testing.T) {
	now := time.Date(2026, 12, 3, 15, 40, 0, 0, time.UTC)
	reader := NewReportReader(nil, snapshotStub{testCatalog(t)})
	reader.now = func() time.Time { return now }
	for _, tc := range []struct {
		name, model, tier, speed  string
		inputAbove, input, output int64
		inputRate, outputRate     int64
		savingsRate               int64
	}{
		{"priority", "gpt-6.1-sol", "priority", "priority", 0, 1000, 100, 10_000, 60_000, 9000},
		{"fast is OpenAI's newer name for priority", "gpt-6.1-sol", "fast", "priority", 0, 1000, 100, 10_000, 60_000, 9000},
		{"no tier", "gpt-6.1-sol", "", "standard", 0, 1000, 100, 5000, 30_000, 4500},
		{"a tier without a price", "gpt-6.1-sol", "scale", "unknown", 0, 1000, 100, 0, 0, 0},
		{"long context", "gpt-5.5", "", "standard", 272_000, 300_000, 100, 10_000, 45_000, 9000},
		{"below the model's long context", "gpt-5.5", "", "standard", 200_000, 600_000, 100, 5000, 30_000, 4500},
	} {
		report, err := reader.CloudReport(1, 0, "UTC", []domain.CloudUsageHour{{
			Hour: time.Date(2026, 12, 3, 14, 0, 0, 0, time.UTC), SessionID: "s-1", Harness: "codex",
			Upstream: "chatgpt", Model: tc.model, Requests: 1, InputTokens: tc.input, CacheReadInputTokens: 1000, OutputTokens: tc.output,
			ServiceTier: tc.tier, RequestInputAboveTokens: tc.inputAbove,
		}})
		if err != nil {
			t.Fatal(err)
		}
		if len(report.Rows) != 1 || report.Rows[0].Speed != tc.speed || report.Rows[0].InputTokens != tc.input ||
			report.Rows[0].CostNanos != tc.input*tc.inputRate+1000*(tc.inputRate-tc.savingsRate)+tc.output*tc.outputRate ||
			report.Rows[0].CacheSavingsNanos != 1000*tc.savingsRate {
			t.Errorf("%s: rows = %+v", tc.name, report.Rows)
		}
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

func TestCloudReportPricesGatewayModelsAtTheirVendorsRates(t *testing.T) {
	table := strings.TrimSuffix(strings.TrimSpace(reportPriceTable), "}") + `,
"claude-haiku-5-5":{"litellm_provider":"anthropic","mode":"chat","input_cost_per_token":0.0000001,"output_cost_per_token":0.0000005},
"gemini/gemini-4-neon":{"litellm_provider":"gemini","mode":"chat","input_cost_per_token":0.000003,"output_cost_per_token":0.000015},
"gemini/gemma-5":{"litellm_provider":"gemini","mode":"chat","input_cost_per_token":0.000003,"output_cost_per_token":0.000015},
"xai/grok-4.6":{"litellm_provider":"xai","mode":"chat","input_cost_per_token":0.000002,"output_cost_per_token":0.000006,"input_cost_per_token_above_200k_tokens":0.000004,"output_cost_per_token_above_200k_tokens":0.000012},
"deepseek/deepseek-v4":{"litellm_provider":"deepseek","mode":"chat","input_cost_per_token":0.000001,"output_cost_per_token":0.000002}
}`
	catalog, err := catalogsync.Catalog([]byte(table))
	if err != nil {
		t.Fatalf("build catalog: %v", err)
	}
	now := time.Date(2026, 12, 3, 15, 40, 0, 0, time.UTC)
	reader := NewReportReader(nil, snapshotStub{catalog.Snapshot()})
	reader.now = func() time.Time { return now }
	for _, tc := range []struct {
		upstream, model  string
		above, inputRate int64
	}{
		{"openrouter", "x-ai/grok-4.6", 0, 2000},
		{"openrouter", "x-ai/grok-4.6", 200_000, 4000},
		{"opencode", "grok-4.6", 0, 2000},
		{"openrouter", "google/gemini-4-neon", 0, 3000},
		{"openrouter", "anthropic/claude-haiku-5.5", 0, 100},
		// Other hosts serve these two at their own prices.
		{"openrouter", "deepseek/deepseek-v4", 0, 0},
		{"openrouter", "google/gemma-5", 0, 0},
		{"openrouter", "x-ai/grok-unlisted", 0, 0},
	} {
		report, err := reader.CloudReport(1, 0, "UTC", []domain.CloudUsageHour{{
			Hour: time.Date(2026, 12, 3, 14, 0, 0, 0, time.UTC), SessionID: "s-1", Harness: "opencode",
			Upstream: tc.upstream, Model: tc.model, Requests: 1, InputTokens: 1000, RequestInputAboveTokens: tc.above,
		}})
		if err != nil {
			t.Fatal(err)
		}
		if len(report.Rows) != 1 || report.Rows[0].ModelID != tc.model || report.Rows[0].CostNanos != 1000*tc.inputRate {
			t.Errorf("%s %s above %d: rows = %+v, want %d nanos a token", tc.upstream, tc.model, tc.above, report.Rows, tc.inputRate)
		}
	}
}

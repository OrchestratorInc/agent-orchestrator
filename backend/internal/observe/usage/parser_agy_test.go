package usage

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/protowire"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/pricing"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/pricing/catalogsync"
	usagesvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/usage"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
)

const agyTestConversationID = "7e58d1c1-4a55-4e47-8393-fb6413f594fe"

func agyVarint(number, value uint64) []byte {
	return protowire.AppendVarint(protowire.AppendTag(nil, protowire.Number(number), protowire.VarintType), value)
}

func agyBytes(number uint64, value []byte) []byte {
	return protowire.AppendBytes(protowire.AppendTag(nil, protowire.Number(number), protowire.BytesType), value)
}

func agyConcat(parts ...[]byte) []byte {
	var out []byte
	for _, part := range parts {
		out = append(out, part...)
	}
	return out
}

func agyUsage(model, input, output, cacheRead, thinking uint64, responseID string) []byte {
	usage := agyConcat(agyVarint(1, model), agyVarint(2, input), agyVarint(3, output))
	if cacheRead > 0 {
		usage = append(usage, agyVarint(5, cacheRead)...)
	}
	return agyConcat(usage, agyVarint(6, 24), agyBytes(7, []byte("bot-"+responseID)),
		agyVarint(9, thinking), agyVarint(10, output-thinking), agyBytes(11, []byte(responseID)))
}

func agyGeneration(model, input, output, cacheRead, thinking uint64, responseID, configName string, retries ...[]byte) []byte {
	usage := agyUsage(model, input, output, cacheRead, thinking, responseID)
	chat := agyBytes(4, usage)
	for _, retry := range append([][]byte{usage}, retries...) {
		chat = append(chat, agyBytes(17, agyBytes(2, retry))...)
	}
	config := agyVarint(1, model)
	if configName != "" {
		config = append(config, agyBytes(28, []byte(configName))...)
	}
	return agyConcat(agyBytes(1, chat), agyBytes(3, config))
}

func agyStep(responseID string, at time.Time) []byte {
	stamp := agyConcat(agyVarint(1, uint64(at.Unix())), agyVarint(2, uint64(at.Nanosecond())))
	return agyConcat(agyBytes(1, stamp), agyBytes(8, stamp), agyBytes(9, agyBytes(11, []byte(responseID))))
}

var agyTestStepAt = time.Date(2026, 11, 4, 11, 6, 3, 250_000_000, time.UTC)

func agyFixtureDB(t *testing.T) (string, func(idx int64, data []byte)) {
	t.Helper()
	path := filepath.Join(t.TempDir(), agyTestConversationID+".db")
	writer, err := sql.Open("sqlite", path)
	mustNoError(t, err)
	t.Cleanup(func() { _ = writer.Close() })
	_, err = writer.Exec(`CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx))`)
	mustNoError(t, err)
	_, err = writer.Exec(`CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, metadata blob, PRIMARY KEY (idx))`)
	mustNoError(t, err)
	_, err = writer.Exec(`INSERT INTO steps (idx, step_type, metadata) VALUES (0, 15, ?)`, agyStep("yFLbauGaL", agyTestStepAt))
	mustNoError(t, err)
	return path, func(idx int64, data []byte) {
		t.Helper()
		_, err := writer.Exec(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)`, idx, data, len(data))
		mustNoError(t, err)
	}
}

func TestReadAndParseAgyConversation(t *testing.T) {
	path, insert := agyFixtureDB(t)
	stepAt := agyTestStepAt
	insert(0, agyGeneration(1318, 8214, 532, 0, 485, "yFLbauGaL", "gemini-3.8-flash-high"))
	insert(1, agyGeneration(1318, 7678, 75, 16627, 19, "2VLbaordO", "",
		agyUsage(1318, 7000, 0, 0, 0, "failedFirstTry")))
	insert(2, agyGeneration(4242, 100, 10, 0, 0, "unknownModel", ""))
	insert(3, agyConcat(agyBytes(3, agyVarint(1, 1318))))

	ctx := context.Background()
	db, err := openSQLiteUsageDB(ctx, path)
	mustNoError(t, err)
	defer func() { _ = db.Close() }()
	records, err := readAgyGenerations(ctx, db, &parserStateEnvelope{}, 0, 10)
	mustNoError(t, err)
	if len(records) != 4 || records[0].Offset != 1 || records[2].Offset != 2 || records[3].Offset != 3 {
		t.Fatalf("records = %+v, want the newest usage-less row held back", records)
	}
	newer, err := readAgyGenerations(ctx, db, &parserStateEnvelope{}, 3, 10)
	mustNoError(t, err)
	if len(newer) != 0 {
		t.Fatalf("records after cursor 3 = %+v, want none until the newest row has usage", newer)
	}

	source := usageSource(domain.UsageSourceAgyConversation)
	source.NativeRootID = agyTestConversationID
	result := parseRecords(source, records, records[3].Offset, time.Now())
	if result.err != nil || len(result.Events) != 4 || result.Cursor.AnomalyCount != 0 {
		t.Fatalf("result = %+v", result)
	}
	first, cached, retry, unknown := result.Events[0], result.Events[1], result.Events[2], result.Events[3]
	for _, event := range result.Events {
		if !event.CreatedAt.Equal(stepAt) {
			t.Fatalf("call %s at %v, want the step's time or the previous call's", event.SourceEventKey, event.CreatedAt)
		}
	}
	later, err := readAgyGenerations(ctx, db, &parserStateEnvelope{}, 1, 10)
	mustNoError(t, err)
	laterResult := parseRecords(source, later, later[len(later)-1].Offset, time.Now())
	if len(laterResult.Events) != 3 {
		t.Fatalf("later events = %+v", laterResult.Events)
	}
	for _, event := range laterResult.Events {
		if !event.CreatedAt.Equal(stepAt) {
			t.Fatalf("unstamped call %s at %v, want the latest step's time", event.SourceEventKey, event.CreatedAt)
		}
	}
	if retry.ProviderMessageID != "failedFirstTry" || tokenValue(retry.Tokens.InputTokens) != 7000 {
		t.Fatalf("separately billed retry = %+v", retry)
	}
	if first.ModelID != "gemini-3.8-flash" || first.BillingProviderID != "gemini" ||
		first.ProviderID != domain.UsageProviderOpenAI || tokenValue(first.Tokens.InputTokens) != 8214 ||
		tokenValue(first.Tokens.OutputTokens) != 532 || first.ProviderMessageID != "yFLbauGaL" {
		t.Fatalf("first call = %+v", first)
	}
	if cached.ModelID != "gemini-3.8-flash" || tokenValue(cached.Tokens.InputTokens) != 24305 ||
		tokenValue(cached.Tokens.CachedInputTokens) != 16627 || tokenValue(cached.Tokens.UncachedInputTokens) != 7678 {
		t.Fatalf("cached call = %+v", cached)
	}
	if unknown.ModelID != "agy-model-4242" || unknown.BillingProviderID != "" ||
		first.SourceEventKey == cached.SourceEventKey {
		t.Fatalf("unknown-model call = %+v", unknown)
	}
}

func TestIngestorReadsAgyRowWithSeparatelyBilledRetry(t *testing.T) {
	ctx := context.Background()
	now := time.Unix(1700000000, 0).UTC()
	path, insert := agyFixtureDB(t)
	insert(0, agyGeneration(1318, 8214, 532, 0, 485, "yFLbauGaL", "gemini-3.8-flash-high"))
	insert(1, agyGeneration(1318, 7678, 75, 16627, 19, "2VLbaordO", "",
		agyUsage(1318, 7000, 0, 0, 0, "failedFirstTry")))
	store, session, source := seedAgySource(t, t.TempDir(), path, now)
	ingestor := NewIngestor(store, IngestorConfig{Clock: func() time.Time { return now }})

	_, err := ingestor.Ingest(ctx, source.ID)
	mustNoError(t, err)
	assertTokenAggregate(t, store, session.ID, 40126)
	persisted, ok, err := store.GetUsageSourceForIngestion(ctx, source.ID)
	mustNoError(t, err)
	if !ok || persisted.Source.ByteOffset != 2 || persisted.Source.LastErrorCode != "" {
		t.Fatalf("source cursor = %+v, want past both rows with no error", persisted.Source)
	}
}

func TestAgyCatalogModelStripsEffortSuffixes(t *testing.T) {
	for raw, want := range map[string]string{
		"claude-opus-4-6-thinking": "claude-opus-4-6",
		"gemini-3.8-flash-high":    "gemini-3.8-flash",
		"gemini-3.5-flash-low":     "gemini-3.5-flash",
		"gemini-4-hydrogen-xhigh":  "gemini-4-hydrogen",
		"gemini-4-neon-xhigh":      "gemini-4-neon",
		"Gemini-4-Carbon-Medium":   "gemini-4-carbon",
		"claude-opus-5-5-high":     "claude-opus-5-5",
		"gemini-3.1-pro-high":      "gemini-3.1-pro-preview",
		"gemini-4-hydrogen":        "gemini-4-hydrogen",
	} {
		if got := agyCatalogModel(raw); got != want {
			t.Errorf("agyCatalogModel(%q) = %q, want %q", raw, got, want)
		}
	}
	for model, want := range map[string]string{"gemini-4-hydrogen": "gemini", "claude-opus-5-5": "anthropic", "gpt-5.6": "openai", "agy-model-7": ""} {
		if got := agyBillingProvider(model); got != want {
			t.Errorf("agyBillingProvider(%q) = %q, want %q", model, got, want)
		}
	}
}

func seedAgySource(t *testing.T, dir, path string, now time.Time) (*sqlite.Store, domain.SessionRecord, domain.UsageSourceRecord) {
	t.Helper()
	ctx := context.Background()
	store, session := seedUsageTestSession(
		t, dir, "usage", domain.HarnessAgy, domain.ActivityActive, agyTestConversationID, now,
	)
	binding := seedUsageTestBinding(t, store, session, agyTestConversationID, domain.UsageBindingActive, now)
	identity, err := usagesvc.SourceIdentity(ctx, path)
	mustNoError(t, err)
	source, err := store.InsertUsageSource(ctx, domain.UsageSourceRecord{
		BindingID:       binding.ID,
		Kind:            domain.UsageSourceAgyConversation,
		NativeSessionID: agyTestConversationID,
		ArtifactPath:    path,
		FileIdentity:    identity,
		State:           domain.UsageSourcePending,
		UpdatedAt:       now,
	})
	mustNoError(t, err)
	return store, session, source
}

func replaceAgySource(t *testing.T, store *sqlite.Store, source domain.UsageSourceRecord, replacementPath string) domain.UsageSourceRecord {
	t.Helper()
	ctx := context.Background()
	identity, err := usagesvc.SourceIdentity(ctx, replacementPath)
	mustNoError(t, err)
	replacement, err := store.ReplaceUsageSource(ctx, source.ID, domain.UsageErrorArtifactReplaced, domain.UsageSourceRecord{
		BindingID: source.BindingID, Kind: source.Kind, NativeSessionID: source.NativeSessionID,
		ArtifactPath: replacementPath, FileIdentity: identity, Generation: source.Generation + 1,
		State: domain.UsageSourcePending, UpdatedAt: agyTestStepAt,
	}, agyTestStepAt)
	mustNoError(t, err)
	return replacement
}

func TestAgyLearnsLateNameAcrossIngestionChunks(t *testing.T) {
	ctx := context.Background()
	path, insert := agyFixtureDB(t)
	dir := t.TempDir()
	store, session, source := seedAgySource(t, dir, path, agyTestStepAt)
	manager := pricing.NewManager(testPricingSnapshot(t, "0.000001"))
	repairer := NewLegacyRepairer(store, manager, LegacyRepairerConfig{OnError: func(err error) { t.Error(err) }})
	ingestor := NewIngestor(store, IngestorConfig{Pricing: manager, RequestAttributionRepair: repairer.Repair})
	for idx := range 9 {
		insert(int64(idx), agyGeneration(4242, 100, 10, 20, 0, fmt.Sprint(idx), ""))
	}
	_, err := ingestor.Ingest(ctx, source.ID)
	mustNoError(t, err)
	assertLegacyStillNull(t, dir, source.ID)
	insert(9, agyGeneration(4242, 100, 10, 20, 0, "nine", ""))
	insert(10, agyGeneration(4242, 100, 10, 20, 0, "ten", "gpt-test-high"))
	_, err = ingestor.Ingest(ctx, source.ID)
	mustNoError(t, err)
	select {
	case <-repairer.trigger:
	default:
		t.Fatal("late model name did not trigger repair")
	}
	candidates, err := store.ListLegacyUsageEvents(ctx, source.ID)
	mustNoError(t, err)
	if len(candidates) != 9 {
		t.Fatalf("got %d open events, want only the nine from the first chunk", len(candidates))
	}
	mustNoError(t, repairer.Run(ctx))
	insert(11, agyGeneration(4242, 100, 10, 20, 0, "eleven", ""))
	_, err = ingestor.Ingest(ctx, source.ID)
	mustNoError(t, err)
	rows, err := store.ListUsageModelAggregates(ctx, session.ID)
	mustNoError(t, err)
	if len(rows) != 1 || rows[0].ModelID != "gpt-test" || rows[0].Cost.PricedEventCount != 12 || rows[0].Cost.PricedTotalNanos != 12*122_000 {
		t.Fatalf("repaired and newly ingested usage = %+v", rows)
	}

	replacementPath, replay := agyFixtureDB(t)
	replay(0, agyGeneration(4242, 100, 10, 20, 0, "0", ""))
	replay(1, agyGeneration(4242, 100, 10, 20, 0, "next", "gpt-test-low"))
	replacement := replaceAgySource(t, store, source, replacementPath)
	_, err = ingestor.Ingest(ctx, replacement.ID)
	mustNoError(t, err)
	assertTokenAggregate(t, store, session.ID, 13*(120+10))
	replay(2, agyGeneration(4242, 101, 10, 20, 0, "0", ""))
	_, err = ingestor.Ingest(ctx, replacement.ID)
	mustNoError(t, err)
	persisted, ok, err := store.GetUsageSourceForIngestion(ctx, replacement.ID)
	mustNoError(t, err)
	if !ok || persisted.Source.ByteOffset != 2 || persisted.Source.LastErrorCode != domain.UsageErrorSourceEventConflict {
		t.Fatalf("changed tokens did not stop replay: %+v", persisted.Source)
	}
}

func TestAgyRepairUsesStoredEnumOnRetiredSource(t *testing.T) {
	ctx := context.Background()
	path, insert := agyFixtureDB(t)
	insert(0, agyGeneration(1532, 100, 10, 20, 0, "new", "gemini-4-neon-high", agyUsage(1525, 100, 10, 20, 0, "retry")))
	insert(1, agyGeneration(4242, 100, 10, 20, 0, "unknown", ""))
	insert(2, agyGeneration(1556, 100, 10, 20, 0, "helium", ""))
	dir := t.TempDir()
	store, session, source := seedAgySource(t, dir, path, agyTestStepAt)
	catalog, err := catalogsync.Catalog([]byte(`{
        "anthropic/a":{"litellm_provider":"anthropic","mode":"chat","input_cost_per_token":0,"output_cost_per_token":0},
        "openai/b":{"litellm_provider":"openai","mode":"chat","input_cost_per_token":0,"output_cost_per_token":0},
        "zai/c":{"litellm_provider":"zai","mode":"chat","input_cost_per_token":0,"output_cost_per_token":0},
        "gemini/gemini-4-hydrogen":{"litellm_provider":"gemini","mode":"chat","input_cost_per_token":0.000001,"cache_read_input_token_cost":0.0000001,"output_cost_per_token":0.000002},
        "gemini/gemini-helium":{"litellm_provider":"gemini","mode":"chat","input_cost_per_token":0.000003,"cache_read_input_token_cost":0.0000001,"output_cost_per_token":0.000002},
        "gemini/gemini-4-neon":{"litellm_provider":"gemini","mode":"chat","input_cost_per_token":0.000002,"cache_read_input_token_cost":0.0000001,"output_cost_per_token":0.000002}
    }`))
	mustNoError(t, err)
	manager := pricing.NewManager(catalog.Snapshot())
	_, err = NewIngestor(store, IngestorConfig{Pricing: manager}).Ingest(ctx, source.ID)
	mustNoError(t, err)
	raw := openUsageRawDB(t, dir)
	var priced int
	mustNoError(t, raw.QueryRow(`SELECT count(*) FROM model_usage_events WHERE billing_provider_id='gemini' AND estimated_cost_nanos IS NOT NULL`).Scan(&priced))
	if priced != 3 {
		t.Fatalf("priced %d calls, want 3", priced)
	}
	_, err = raw.Exec(`UPDATE model_usage_events SET model_id='agy-model-' || json_extract(provider_usage_json,'$.modelEnum'), provider_usage_json=json_set(provider_usage_json,'$.model',''),
        billing_provider_id=NULL, billing_provider_source=NULL, estimated_cost_nanos=NULL, pricing_version=''
        WHERE model_id IN ('gemini-4-hydrogen','gemini-helium')`)
	mustNoError(t, err)
	_, err = store.MarkUsageSourceState(ctx, source.ID, domain.UsageSourceComplete, domain.UsageErrorArtifactReplaced, nil, agyTestStepAt)
	mustNoError(t, err)
	repairer := NewLegacyRepairer(store, manager, LegacyRepairerConfig{OnError: func(err error) { t.Error(err) }})
	mustNoError(t, repairer.Run(ctx))
	seq, err := store.LatestSeq(ctx)
	mustNoError(t, err)
	mustNoError(t, repairer.Run(ctx))
	again, err := store.LatestSeq(ctx)
	mustNoError(t, err)
	if again != seq {
		t.Fatal("second pass touched a binding")
	}
	rows, err := store.ListUsageModelAggregates(ctx, session.ID)
	mustNoError(t, err)
	candidates, err := store.ListLegacyUsageEvents(ctx, source.ID)
	mustNoError(t, err)
	if len(candidates) != 1 || candidates[0].ModelID != "agy-model-4242" || candidates[0].BillingProviderID != "" {
		t.Fatalf("unexpected remaining candidates: %+v", candidates)
	}
	want := map[string]int64{"gemini-4-neon": 222_000, "gemini-4-hydrogen": 122_000, "gemini-helium": 322_000, "agy-model-4242": 0}
	for _, row := range rows {
		if row.Cost.EventCount != 1 || row.Cost.PricedTotalNanos != want[row.ModelID] || tokenValue(row.Tokens.InputTokens) != 120 {
			t.Fatalf("unexpected repaired usage: %+v", row)
		}
		delete(want, row.ModelID)
	}
	if len(want) != 0 {
		t.Fatalf("missing models: %v", want)
	}
}

func seedLegacyAgySource(t *testing.T, dir string) (*sqlite.Store, domain.UsageSourceRecord, func(int64, []byte)) {
	t.Helper()
	ctx := context.Background()
	path, insert := agyFixtureDB(t)
	store, _, source := seedAgySource(t, dir, path, agyTestStepAt)
	ingestor := NewIngestor(store, IngestorConfig{})
	for idx := range 9 {
		insert(int64(idx), agyGeneration(4242, 100, 10, 20, 0, fmt.Sprint(idx), ""))
	}
	_, err := ingestor.Ingest(ctx, source.ID)
	mustNoError(t, err)
	insert(9, agyGeneration(4242, 100, 10, 20, 0, "named", "gpt-test-high"))
	_, err = ingestor.Ingest(ctx, source.ID)
	mustNoError(t, err)
	raw := openUsageRawDB(t, dir)
	_, err = raw.Exec(`UPDATE usage_sources SET parser_state_json = json_remove(parser_state_json, '$.agy') WHERE id = ?`, source.ID)
	mustNoError(t, err)
	return store, source, insert
}

func TestAgyRepairLearnsLateNameFromCompletedConversation(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	store, source, _ := seedLegacyAgySource(t, dir)
	_, err := store.MarkUsageSourceState(ctx, source.ID, domain.UsageSourceComplete, "", nil, agyTestStepAt)
	mustNoError(t, err)
	candidates, err := store.ListLegacyUsageEvents(ctx, source.ID)
	mustNoError(t, err)
	if len(candidates) != 9 || candidates[0].ModelID != "agy-model-4242" {
		t.Fatalf("expected nine legacy placeholders, got %+v", candidates)
	}
	manager := pricing.NewManager(testPricingSnapshot(t, "0.000001"))
	repairer := NewLegacyRepairer(store, manager, LegacyRepairerConfig{OnError: func(err error) { t.Error(err) }})
	mustNoError(t, repairer.Run(ctx))
	raw := openUsageRawDB(t, dir)
	var repaired int
	mustNoError(t, raw.QueryRow(`SELECT count(*) FROM model_usage_events
WHERE provider_message_id <> 'named' AND model_id = 'gpt-test' AND billing_provider_id = 'openai'
  AND estimated_cost_nanos = 122000 AND input_tokens = 120 AND cached_input_tokens = 20
  AND uncached_input_tokens = 100 AND output_tokens = 10`).Scan(&repaired))
	if repaired != 9 {
		t.Fatalf("got %d correctly priced rows with original tokens, want 9", repaired)
	}
}

func TestAgyUpgradeLearnsNameBeforeCursor(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	store, source, insert := seedLegacyAgySource(t, dir)
	insert(10, agyGeneration(4242, 100, 10, 20, 0, "after-upgrade", ""))
	manager := pricing.NewManager(testPricingSnapshot(t, "0.000001"))
	_, err := NewIngestor(store, IngestorConfig{Pricing: manager}).Ingest(ctx, source.ID)
	mustNoError(t, err)
	raw := openUsageRawDB(t, dir)
	var model string
	var cost sql.NullInt64
	mustNoError(t, raw.QueryRow(`SELECT model_id, estimated_cost_nanos FROM model_usage_events
WHERE provider_message_id = 'after-upgrade'`).Scan(&model, &cost))
	if model != "gpt-test" || !cost.Valid || cost.Int64 != 122_000 {
		t.Fatalf("new call got model %q and cost %+v, want gpt-test and 122000", model, cost)
	}
}

func TestAgyReplayPreservesPricedMixedEnumRetry(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	path, insert := agyFixtureDB(t)
	store, _, source := seedAgySource(t, dir, path, agyTestStepAt)
	manager := pricing.NewManager(testPricingSnapshot(t, "0.000001"))
	ingestor := NewIngestor(store, IngestorConfig{Pricing: manager})
	insert(0, agyGeneration(4242, 50, 5, 0, 0, "main", "gpt-test-high", agyUsage(4242, 100, 10, 20, 0, "retry")))
	_, err := ingestor.Ingest(ctx, source.ID)
	mustNoError(t, err)
	raw := openUsageRawDB(t, dir)
	_, err = raw.Exec(`UPDATE model_usage_events SET provider_usage_json = json_set(provider_usage_json, '$.modelEnum', 1525)
WHERE provider_message_id = 'retry'`)
	mustNoError(t, err)

	replacementPath, replay := agyFixtureDB(t)
	replay(0, agyGeneration(4242, 50, 5, 0, 0, "main", "gpt-test-high", agyUsage(1525, 100, 10, 20, 0, "retry")))
	replay(1, agyGeneration(4242, 100, 10, 20, 0, "later", "gpt-test-high"))
	replacement := replaceAgySource(t, store, source, replacementPath)
	_, err = ingestor.Ingest(ctx, replacement.ID)
	mustNoError(t, err)
	var total, preserved, later int
	mustNoError(t, raw.QueryRow(`SELECT count(*),
    count(*) FILTER (WHERE provider_message_id = 'retry' AND usage_source_id = ?
      AND model_id = 'gpt-test' AND billing_provider_id = 'openai' AND estimated_cost_nanos = 122000),
    count(*) FILTER (WHERE provider_message_id = 'later' AND usage_source_id = ?)
FROM model_usage_events`, source.ID, replacement.ID).Scan(&total, &preserved, &later))
	if total != 3 || preserved != 1 || later != 1 {
		t.Fatalf("got %d events, %d preserved retries, %d later calls, want 3, 1, 1", total, preserved, later)
	}

	replay(2, agyGeneration(4242, 100, 10, 20, 1, "later", "gpt-test-high"))
	_, err = ingestor.Ingest(ctx, replacement.ID)
	mustNoError(t, err)
	persisted, ok, err := store.GetUsageSourceForIngestion(ctx, replacement.ID)
	mustNoError(t, err)
	if !ok || persisted.Source.ByteOffset != 2 || persisted.Source.LastErrorCode != domain.UsageErrorSourceEventConflict {
		t.Fatalf("changed thinkingOutput did not stop replay: %+v", persisted.Source)
	}
}

func TestAgyRepairsPlaceholdersRehomedAfterTheFirstReplacementChunk(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	path, insert := agyFixtureDB(t)
	store, _, source := seedAgySource(t, dir, path, agyTestStepAt)
	insert(0, agyGeneration(4242, 100, 10, 20, 0, "first", ""))
	insert(1, agyGeneration(4242, 100, 10, 20, 0, "second", ""))
	_, err := NewIngestor(store, IngestorConfig{}).Ingest(ctx, source.ID)
	mustNoError(t, err)

	replacementPath, replay := agyFixtureDB(t)
	replay(0, agyGeneration(4242, 100, 10, 20, 0, "first", "gpt-test-high"))
	replay(1, agyGeneration(4242, 100, 10, 20, 0, "second", ""))
	replacement := replaceAgySource(t, store, source, replacementPath)
	manager := pricing.NewManager(testPricingSnapshot(t, "0.000001"))
	repairer := NewLegacyRepairer(store, manager, LegacyRepairerConfig{OnError: func(err error) { t.Error(err) }})
	ingestor := NewIngestor(store, IngestorConfig{
		Pricing: manager, SQLiteChunkRows: 1,
		RequestAttributionRepair: func() { mustNoError(t, repairer.Run(ctx)) },
	})
	raw := openUsageRawDB(t, dir)
	for chunk := 1; chunk <= 2; chunk++ {
		_, err = ingestor.Ingest(ctx, replacement.ID)
		mustNoError(t, err)
		var total, priced int
		mustNoError(t, raw.QueryRow(`SELECT count(*), count(*) FILTER (WHERE usage_source_id = ?
    AND model_id = 'gpt-test' AND billing_provider_id = 'openai' AND estimated_cost_nanos = 122000)
FROM model_usage_events`, replacement.ID).Scan(&total, &priced))
		if total != 2 || priced != chunk {
			t.Fatalf("after chunk %d got %d events, %d priced, want 2 events, %d priced", chunk, total, priced, chunk)
		}
	}
}

func TestAgyReplayKeepsLegacyAttributionForUnnamedZeroEnum(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	path, insert := agyFixtureDB(t)
	store, _, source := seedAgySource(t, dir, path, agyTestStepAt)
	ingestor := NewIngestor(store, IngestorConfig{Pricing: pricing.NewManager(testPricingSnapshot(t, "0.000001"))})
	insert(0, agyGeneration(0, 100, 10, 20, 0, "old", "gpt-test-high"))
	_, err := ingestor.Ingest(ctx, source.ID)
	mustNoError(t, err)

	replacementPath, replay := agyFixtureDB(t)
	replay(0, agyGeneration(0, 100, 10, 20, 0, "old", ""))
	replay(1, agyGeneration(4242, 100, 10, 20, 0, "later", "gpt-test-high"))
	replacement := replaceAgySource(t, store, source, replacementPath)
	_, err = ingestor.Ingest(ctx, replacement.ID)
	mustNoError(t, err)
	raw := openUsageRawDB(t, dir)
	var total, kept, later int
	mustNoError(t, raw.QueryRow(`SELECT count(*),
    count(*) FILTER (WHERE provider_message_id = 'old' AND usage_source_id = ?
      AND model_id = 'gpt-test' AND billing_provider_id = 'openai' AND estimated_cost_nanos = 122000),
    count(*) FILTER (WHERE provider_message_id = 'later' AND usage_source_id = ?)
FROM model_usage_events`, source.ID, replacement.ID).Scan(&total, &kept, &later))
	if total != 2 || kept != 1 || later != 1 {
		t.Fatalf("got %d events, %d preserved, %d later, want 2, 1, 1", total, kept, later)
	}

	replay(2, agyGeneration(0, 100, 10, 20, 0, "old", "claude-test"))
	_, err = ingestor.Ingest(ctx, replacement.ID)
	mustNoError(t, err)
	got, ok, err := store.GetUsageSourceForIngestion(ctx, replacement.ID)
	mustNoError(t, err)
	if !ok || got.Source.ByteOffset != 2 || got.Source.LastErrorCode != domain.UsageErrorSourceEventConflict {
		t.Fatal("a conflicting explicit model on an enum-less event must stop replay")
	}
}

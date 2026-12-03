package claudeacp

import (
	"bytes"
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func assistantRecord(id, at string, sidechain bool, model string, usage string) string {
	return fmt.Sprintf(`{"type":"assistant","isSidechain":%t,"timestamp":%q,"message":{"id":%q,"model":%q,"usage":%s}}`,
		sidechain, at, id, model, usage)
}

const (
	usageHour    = `{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":200000,"cache_creation_input_tokens":985,"cache_creation":{"ephemeral_1h_input_tokens":985,"ephemeral_5m_input_tokens":0}}`
	usageFiveMin = `{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":1000,"cache_creation_input_tokens":20,"cache_creation":{"ephemeral_1h_input_tokens":0,"ephemeral_5m_input_tokens":20}}`
	usageRead    = `{"input_tokens":3,"output_tokens":40,"cache_read_input_tokens":250000,"cache_creation_input_tokens":0,"cache_creation":{"ephemeral_1h_input_tokens":0,"ephemeral_5m_input_tokens":0}}`
	boundary     = `{"type":"system","subtype":"compact_boundary","timestamp":"2026-08-02T10:30:00Z"}`
)

func transcript(lines ...string) []byte {
	return []byte(strings.Join(lines, "\n") + "\n")
}

func TestPromptCacheTakesTheNewestMainThreadRequest(t *testing.T) {
	data := transcript(
		`{"type":"user","timestamp":"2026-08-02T09:59:00Z","message":{"content":"hi"}}`,
		assistantRecord("msg-1", "2026-08-02T10:00:00Z", false, "claude-opus", usageFiveMin),
		assistantRecord("msg-2", "2026-08-02T10:10:00.250Z", false, "claude-opus", usageHour),
		// The same response's next content block: the request began at the first.
		assistantRecord("msg-2", "2026-08-02T10:17:00Z", false, "claude-opus", usageHour),
		// A subagent's request and an API error do not touch the main cache.
		assistantRecord("msg-3", "2026-08-02T10:20:00Z", true, "claude-haiku", usageFiveMin),
		assistantRecord("msg-4", "2026-08-02T10:21:00Z", false, "<synthetic>", usageFiveMin),
		`not json`,
	)
	cache, settled := parsePromptCache(data, ports.PromptCache{})
	if !settled {
		t.Fatal("not settled")
	}
	want := time.Date(2026, 8, 2, 10, 10, 0, 250_000_000, time.UTC)
	if cache.RequestID != "msg-2" || !cache.RequestAt.Equal(want) || cache.TTL != time.Hour ||
		cache.ContextTokens != 200_000+985+10+5 || cache.CompactedAfter {
		t.Fatalf("cache = %+v", cache)
	}
}

func TestPromptCacheKeepsTheLastWrittenTTLAcrossAFullCacheHit(t *testing.T) {
	cache, _ := parsePromptCache(transcript(
		assistantRecord("msg-1", "2026-08-02T10:00:00Z", false, "m", usageHour),
		assistantRecord("msg-2", "2026-08-02T10:05:00Z", false, "m", usageRead),
	), ports.PromptCache{})
	if cache.RequestID != "msg-2" || cache.TTL != time.Hour || cache.ContextTokens != 250_043 {
		t.Fatalf("cache = %+v", cache)
	}
	cache, _ = parsePromptCache(transcript(assistantRecord("msg-1", "2026-08-02T10:00:00Z", false, "m", usageFiveMin)), ports.PromptCache{})
	if cache.TTL != 5*time.Minute {
		t.Fatalf("TTL = %s, want 5m", cache.TTL)
	}
}

func TestPromptCacheSeesACompactionAfterTheRequest(t *testing.T) {
	cache, _ := parsePromptCache(transcript(
		assistantRecord("msg-1", "2026-08-02T10:00:00Z", false, "m", usageHour),
		boundary,
		`{"type":"user","timestamp":"2026-08-02T10:30:01Z","isCompactSummary":true,"message":{"content":"summary"}}`,
	), ports.PromptCache{})
	if !cache.CompactedAfter || cache.RequestID != "msg-1" {
		t.Fatalf("cache = %+v, want compacted after msg-1", cache)
	}
	// Claude continues after compacting mid-turn: the new request has not been compacted.
	cache, _ = parsePromptCache(transcript(
		assistantRecord("msg-1", "2026-08-02T10:00:00Z", false, "m", usageHour),
		boundary,
		assistantRecord("msg-2", "2026-08-02T10:31:00Z", false, "m", usageHour),
	), ports.PromptCache{})
	if cache.CompactedAfter || cache.RequestID != "msg-2" {
		t.Fatalf("cache = %+v, want msg-2 not compacted", cache)
	}
}

func TestPromptCacheTailReadsOlderWindowsOnlyWhenNeeded(t *testing.T) {
	previous := promptCacheTailWindows
	promptCacheTailWindows = []int64{64, 1 << 20}
	t.Cleanup(func() { promptCacheTailWindows = previous })
	filler := `{"type":"user","timestamp":"2026-08-02T10:01:00Z","message":{"content":"` + strings.Repeat("x", 200) + `"}}`
	data := transcript(assistantRecord("msg-1", "2026-08-02T10:00:00Z", false, "m", usageHour), filler)
	cache, err := readPromptCacheTail(context.Background(), bytes.NewReader(data), int64(len(data)), ports.PromptCache{})
	if err != nil || cache.RequestID != "msg-1" || cache.TTL != time.Hour {
		t.Fatalf("cache = %+v, %v", cache, err)
	}
	data = transcript(filler)
	cache, err = readPromptCacheTail(context.Background(), bytes.NewReader(data), int64(len(data)), ports.PromptCache{IdleCompaction: &ports.IdleCompactionRule{MinTokens: 7}})
	if err != nil || !cache.RequestAt.IsZero() || cache.IdleCompaction == nil || cache.IdleCompaction.MinTokens != 7 {
		t.Fatalf("cache = %+v, %v, want no request and the policy kept", cache, err)
	}
}

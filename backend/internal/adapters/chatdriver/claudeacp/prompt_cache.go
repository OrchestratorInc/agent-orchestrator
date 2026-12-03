package claudeacp

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var _ ports.PromptCacheReader = (*checkpointDriver)(nil)

// promptCacheTailWindows are the transcript tails read, smallest first, until
// one holds a main-thread request or a compaction.
var promptCacheTailWindows = []int64{1 << 20, 16 << 20, 64 << 20}

// ReadPromptCache reads the conversation's cache position from its transcript
// and the installed Claude Code's idle-compaction rule with the user's
// settings for it. The rule is nil when that Claude Code has none.
func (d *checkpointDriver) ReadPromptCache(ctx context.Context, request ports.PromptCacheRequest) (ports.PromptCache, error) {
	config, ok := d.plugin.(ports.AgentNativeSessionConfigProvider)
	if !ok {
		return ports.PromptCache{}, ports.ErrChatCapabilityUnavailable
	}
	locator, ok := d.plugin.(ports.AgentTranscriptLocator)
	if !ok {
		return ports.PromptCache{}, ports.ErrChatCapabilityUnavailable
	}
	dir, err := config.NativeSessionConfigDir(ctx, request.Env)
	if err != nil {
		return ports.PromptCache{}, err
	}
	binary, err := d.plugin.ResolveBinary(ctx)
	if err != nil {
		return ports.PromptCache{}, fmt.Errorf("resolve claude executable: %w", err)
	}
	rule, found, err := readClaudeIdleRule(binary)
	if err != nil {
		return ports.PromptCache{}, err
	}
	var cache ports.PromptCache
	if found {
		settings := readClaudeSettings(dir, request.WorkspacePath, claudeEnvLookup(request.Env, os.Getenv))
		cache.IdleCompaction = settings.idleCompaction(rule, request.Env, os.Getenv)
	}
	if request.ProviderConversationID == "" {
		return cache, nil
	}
	path, found, err := locator.LocateTranscript(ctx, ports.NativeSessionRef{NativeSessionID: request.ProviderConversationID, ConfigDir: dir})
	if err != nil || !found {
		return cache, err
	}
	file, err := os.Open(path)
	if err != nil {
		return cache, err
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil {
		return cache, err
	}
	return readPromptCacheTail(ctx, file, info.Size(), cache)
}

type promptCacheRecord struct {
	Type      string `json:"type"`
	Subtype   string `json:"subtype"`
	Sidechain bool   `json:"isSidechain"`
	Timestamp string `json:"timestamp"`
	Message   struct {
		ID    string            `json:"id"`
		Model string            `json:"model"`
		Usage *promptCacheUsage `json:"usage"`
	} `json:"message"`
}

type promptCacheUsage struct {
	InputTokens              int64 `json:"input_tokens"`
	OutputTokens             int64 `json:"output_tokens"`
	CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
	CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
	CacheCreation            *struct {
		Ephemeral1h int64 `json:"ephemeral_1h_input_tokens"`
		Ephemeral5m int64 `json:"ephemeral_5m_input_tokens"`
	} `json:"cache_creation"`
}

// ttl is the lifetime this response wrote the cache with, zero when it wrote
// none or did not say.
func (u promptCacheUsage) ttl() time.Duration {
	switch {
	case u.CacheCreation == nil:
		return 0
	case u.CacheCreation.Ephemeral1h > 0:
		return time.Hour
	case u.CacheCreation.Ephemeral5m > 0:
		return 5 * time.Minute
	default:
		return 0
	}
}

// readPromptCacheTail reads windows from the end of the transcript, so a long
// conversation costs one small read. A window starting mid-line drops that line.
func readPromptCacheTail(ctx context.Context, file io.ReaderAt, size int64, cache ports.PromptCache) (ports.PromptCache, error) {
	for _, window := range promptCacheTailWindows {
		if err := ctx.Err(); err != nil {
			return cache, err
		}
		start := max(size-window, 0)
		data := make([]byte, size-start)
		if _, err := file.ReadAt(data, start); err != nil && err != io.EOF {
			return cache, fmt.Errorf("read claude transcript: %w", err)
		}
		if start > 0 {
			if cut := bytes.IndexByte(data, '\n'); cut >= 0 {
				data = data[cut+1:]
			} else {
				data = nil
			}
		}
		if parsed, settled := parsePromptCache(data, cache); settled || start == 0 {
			return parsed, nil
		}
	}
	return cache, nil
}

// parsePromptCache folds the transcript records in order. A response is one
// request: Claude Code writes one record per content block, all with the
// message id, and the first marks when the response began. settled reports a
// request or a compaction, either of which ends the search for older windows.
func parsePromptCache(data []byte, cache ports.PromptCache) (ports.PromptCache, bool) {
	settled := false
	for line := range bytes.SplitSeq(data, []byte{'\n'}) {
		line = bytes.TrimSpace(line)
		if len(line) == 0 {
			continue
		}
		var record promptCacheRecord
		if json.Unmarshal(line, &record) != nil {
			continue
		}
		if record.Type == "system" && record.Subtype == "compact_boundary" {
			settled = true
			cache.CompactedAfter = !cache.RequestAt.IsZero()
			continue
		}
		usage := record.Message.Usage
		if record.Type != "assistant" || record.Sidechain || usage == nil || record.Message.Model == "<synthetic>" {
			continue
		}
		at, err := time.Parse(time.RFC3339Nano, record.Timestamp)
		if err != nil {
			continue
		}
		settled = true
		if record.Message.ID == "" || record.Message.ID != cache.RequestID {
			cache.RequestID = record.Message.ID
			cache.RequestAt = at
			cache.CompactedAfter = false
		}
		if ttl := usage.ttl(); ttl != 0 {
			cache.TTL = ttl
		}
		cache.ContextTokens = usage.InputTokens + usage.CacheReadInputTokens + usage.CacheCreationInputTokens + usage.OutputTokens
	}
	return cache, settled
}

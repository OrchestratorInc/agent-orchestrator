package sessionmanager

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/sessionimport"
)

// The native registry provides positive evidence; missing/old registries cannot
// prove ownership. PID reuse remains a best-effort limitation of this check.
func hermesImportOwnedElsewhere(ctx context.Context, rec domain.SessionRecord) bool {
	source := rec.Metadata.ImportSource
	if source == nil || ctx.Err() != nil {
		return false
	}
	root, err := os.OpenRoot(source.ConfigDir)
	if err != nil {
		return false
	}
	defer func() { _ = root.Close() }()
	data, err := root.ReadFile(filepath.Join("runtime", "active_sessions.json"))
	if err != nil {
		return false
	}
	var registry struct {
		Entries []struct {
			SessionID string `json:"session_id"`
			PID       int    `json:"pid"`
		} `json:"entries"`
	}
	if json.Unmarshal(data, &registry) != nil {
		return false
	}
	id := source.NativeID
	if rec.Metadata.ProviderConversationID != "" {
		id = rec.Metadata.ProviderConversationID
	}
	ids := map[string]bool{source.NativeID: true, id: true}
	var liveIDs []string
	for _, entry := range registry.Entries {
		if entry.PID <= 0 || !processalive.Alive(entry.PID) {
			continue
		}
		if ids[entry.SessionID] {
			return true
		}
		liveIDs = append(liveIDs, entry.SessionID)
	}
	if len(liveIDs) == 0 {
		return false
	}
	lineageIDs, err := sessionimport.HermesLineageIDs(ctx, source.ConfigDir, id)
	if err != nil {
		// A live Hermes process exists and the compression lineage could not be
		// read to rule out that it holds a segment of this conversation.
		return true
	}
	for _, segmentID := range lineageIDs {
		ids[segmentID] = true
	}
	for _, liveID := range liveIDs {
		if ids[liveID] {
			return true
		}
	}
	return false
}

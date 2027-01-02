package memoryguard

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

// NoticeEvent names the system activity a memory-pressure stop leaves in the session's conversation.
const NoticeEvent = "memory_pressure.stopped"

// ConversationWriter is the store the notice is written through.
type ConversationWriter interface {
	ConversationForSession(ctx context.Context, id domain.SessionID) (domain.ConversationRecord, error)
	UpsertActivity(ctx context.Context, conversationID, providerTurnID string, activity domain.ConversationActivity, now time.Time) error
}

// WriteNotice adds a turn-less system row to the session's own conversation.
func WriteNotice(ctx context.Context, store ConversationWriter, e Event, now time.Time) error {
	conversation, err := store.ConversationForSession(ctx, e.SessionID)
	if err != nil {
		return errors.Errorf("find conversation for %s: %w", e.SessionID, err)
	}
	detail, err := json.Marshal(struct {
		Event       string `json:"event"`
		Pressure    string `json:"pressure"`
		Hibernated  bool   `json:"hibernated"`
		Bytes       uint64 `json:"memoryBytes"`
		GrowthBytes uint64 `json:"growthBytes"`
		Survivors   int    `json:"survivingProcesses"`
	}{NoticeEvent, e.Level.String(), e.Hibernated, e.Bytes, e.GrowthBytes, e.Survivors})
	if err != nil {
		return errors.Errorf("encode memory pressure notice: %w", err)
	}
	launch := e.Fence.RuntimeLaunchID + e.Fence.ControllerGeneration
	return store.UpsertActivity(ctx, conversation.ID, "", domain.ConversationActivity{
		ID:             uuid.NewString(),
		Kind:           domain.ActivityKindSystem,
		Status:         domain.ActivityStatusCompleted,
		Summary:        NoticeText(e),
		Detail:         detail,
		ProviderItemID: "memory-pressure:" + string(e.SessionID) + ":" + launch,
	}, now)
}

// NoticeText is the one line the user reads in the stopped session.
func NoticeText(e Event) string {
	level, held := "high", formatBytes(e.Bytes)
	if e.Level == LevelCritical {
		level = "critical"
	}
	if e.Hibernated {
		return fmt.Sprintf("Paused while idle to ease %s memory pressure (used %s). Your next message starts it again.", level, held)
	}
	return fmt.Sprintf("Stopped to ease %s memory pressure (used %s). Its chat and files are kept.", level, held)
}

func formatBytes(b uint64) string {
	return fmt.Sprintf("%.1f GB", float64(b)/float64(uint64(1)<<30))
}

// ReadPressureFile reads an injected level: normal, warn or critical, or 1, 2 or 4.
func ReadPressureFile(path string) (procmem.Pressure, error) {
	raw, err := os.ReadFile(path) //nolint:gosec // The operator names this development file.
	if err != nil {
		return procmem.Pressure{}, errors.Errorf("read injected memory pressure: %w", err)
	}
	switch value := strings.ToLower(strings.TrimSpace(string(raw))); value {
	case "normal", "1":
		return procmem.Pressure{Raw: 1, Source: SourceInjected}, nil
	case "warn", "2":
		return procmem.Pressure{Raw: 2, Source: SourceInjected}, nil
	case "critical", "4":
		return procmem.Pressure{Raw: 4, Source: SourceInjected}, nil
	default:
		return procmem.Pressure{}, errors.Errorf("injected memory pressure %q is not normal, warn or critical", value)
	}
}

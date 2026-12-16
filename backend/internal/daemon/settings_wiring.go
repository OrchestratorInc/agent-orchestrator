package daemon

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	settingssvc "github.com/aoagents/agent-orchestrator/backend/internal/service/settings"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// settingsStore adapts the SQLite store to the settings service's Store.
//
// The two define their own snapshot types so neither depends on the other's; this
// is the one place that knows both, keeping the translation in the wiring.
type settingsStore struct {
	store *sqlite.Store
	// accountHandoffChanged, when set, is signalled (coalesced) after account
	// handoff is turned on or off, so the usage-limit loop resting while
	// handoff was off scans again at once.
	accountHandoffChanged chan<- struct{}
}

var _ settingssvc.Store = settingsStore{}

func (s settingsStore) GetAppSettings(ctx context.Context) (settingssvc.Snapshot, error) {
	row, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return settingssvc.Snapshot{}, err
	}
	return settingssvc.Snapshot{
		DefaultSessionMode:   row.DefaultSessionMode,
		HarnessDefaults:      row.HarnessDefaults,
		VersionRefresh:       row.VersionRefresh,
		ComputerUse:          row.ComputerUse,
		ClaudeInChrome:       row.ClaudeInChrome,
		CommitAttribution:    row.CommitAttribution,
		SkillSharing:         row.SkillSharing,
		Canvas:               row.Canvas,
		BotsExperience:       row.BotsExperience,
		OrchestratorMode:     row.OrchestratorMode,
		SessionRetentionDays: row.SessionRetentionDays,
		AccountHandoff:       row.AccountHandoff,
		ArchiveOnMerge:       row.ArchiveOnMerge,
		CloudOffload:         settingssvc.CloudOffload{Enabled: row.CloudOffload, MaxWorkers: row.CloudOffloadMaxWorkers},
		UpdatedAt:            row.UpdatedAt,
	}, nil
}

func (s settingsStore) SetDefaultSessionMode(
	ctx context.Context,
	mode domain.SessionMode,
	now time.Time,
) error {
	return s.store.SetDefaultSessionMode(ctx, mode, now)
}

func (s settingsStore) SetVersionRefresh(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetVersionRefresh(ctx, enabled, now)
}

func (s settingsStore) SetComputerUse(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetComputerUse(ctx, enabled, now)
}

func (s settingsStore) SetClaudeInChrome(ctx context.Context, mode domain.ClaudeInChromeMode, now time.Time) error {
	return s.store.SetClaudeInChrome(ctx, mode, now)
}

func (s settingsStore) SetCommitAttribution(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetCommitAttribution(ctx, enabled, now)
}

func (s settingsStore) SetArchiveOnMerge(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetArchiveOnMerge(ctx, enabled, now)
}

func (s settingsStore) SetCloudOffload(ctx context.Context, enabled bool, maxWorkers int, now time.Time) error {
	return s.store.SetCloudOffload(ctx, enabled, maxWorkers, now)
}

func (s settingsStore) SetSkillSharing(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetSkillSharing(ctx, enabled, now)
}

func (s settingsStore) SetCanvas(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetCanvas(ctx, enabled, now)
}

func (s settingsStore) SetBotsExperience(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetBotsExperience(ctx, enabled, now)
}

func (s settingsStore) SetOrchestratorMode(ctx context.Context, mode domain.OrchestratorMode, now time.Time) error {
	return s.store.SetOrchestratorMode(ctx, mode, now)
}

func (s settingsStore) SetSessionRetentionDays(ctx context.Context, days int, now time.Time) error {
	return s.store.SetSessionRetentionDays(ctx, days, now)
}

func (s settingsStore) SetAccountHandoff(ctx context.Context, enabled bool, now time.Time) error {
	if err := s.store.SetAccountHandoff(ctx, enabled, now); err != nil {
		return err
	}
	if s.accountHandoffChanged != nil {
		select {
		case s.accountHandoffChanged <- struct{}{}:
		default:
		}
	}
	return nil
}

func (s settingsStore) SetHarnessDefault(ctx context.Context, agent domain.AgentHarness, value domain.HarnessDefault, now time.Time) error {
	return s.store.SetHarnessDefault(ctx, agent, value, now)
}

// emitCloudOffloadChanged reports a saved cloud offload change: on or off, the limit, and where it was made.
func emitCloudOffloadChanged(sink ports.EventSink, value settingssvc.CloudOffload, source string) {
	if sink == nil {
		return
	}
	sink.Emit(context.Background(), ports.TelemetryEvent{
		Name:       "ao.orchestrators.cloud_offload_changed",
		Source:     "daemon",
		OccurredAt: time.Now().UTC(),
		Level:      ports.TelemetryLevelInfo,
		Payload: map[string]any{
			"enabled":           value.Enabled,
			"max_cloud_workers": value.MaxWorkers,
			"source":            source,
		},
	})
}

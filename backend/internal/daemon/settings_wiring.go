package daemon

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	settingssvc "github.com/aoagents/agent-orchestrator/backend/internal/service/settings"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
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
		DefaultSessionMode:        row.DefaultSessionMode,
		HarnessDefaults:           row.HarnessDefaults,
		VersionRefresh:            row.VersionRefresh,
		ComputerUse:               row.ComputerUse,
		ClaudeInChrome:            row.ClaudeInChrome,
		CommitAttribution:         row.CommitAttribution,
		MoreArtifacts:             row.MoreArtifacts,
		TestSuite:                 row.TestSuite,
		SkillSharing:              row.SkillSharing,
		BrowserScripts:            row.BrowserScripts,
		BackgroundCI:              row.BackgroundCI,
		NotificationsRevamp:       row.NotificationsRevamp,
		NewAgentsHost:             row.NewAgentsHost,
		OrchestratorMode:          row.OrchestratorMode,
		OrchestratorNotifications: row.OrchestratorNotifications,
		SessionRetentionDays:      row.SessionRetentionDays,
		AccountHandoff:            row.AccountHandoff,
		ArchiveOnMerge:            row.ArchiveOnMerge,
		StandaloneDefault:         row.StandaloneDefault,
		UpdatedAt:                 row.UpdatedAt,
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

func (s settingsStore) SetMoreArtifacts(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetMoreArtifacts(ctx, enabled, now)
}

func (s settingsStore) SetTestSuite(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetTestSuite(ctx, enabled, now)
}

func (s settingsStore) SetArchiveOnMerge(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetArchiveOnMerge(ctx, enabled, now)
}

func (s settingsStore) SetNewAgentsHost(ctx context.Context, hostID string, now time.Time) error {
	return s.store.SetNewAgentsHost(ctx, hostID, now)
}

func (s settingsStore) SetSkillSharing(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetSkillSharing(ctx, enabled, now)
}

func (s settingsStore) SetBrowserScripts(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetBrowserScripts(ctx, enabled, now)
}

func (s settingsStore) SetBackgroundCI(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetBackgroundCI(ctx, enabled, now)
}

func (s settingsStore) SetNotificationsRevamp(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetNotificationsRevamp(ctx, enabled, now)
}

func (s settingsStore) SetOrchestratorMode(ctx context.Context, mode domain.OrchestratorMode, now time.Time) error {
	return s.store.SetOrchestratorMode(ctx, mode, now)
}

func (s settingsStore) SetOrchestratorNotifications(ctx context.Context, update domain.OrchestratorNotificationsUpdate, now time.Time) error {
	return s.store.SetOrchestratorNotifications(ctx, update, now)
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

func (s settingsStore) SetStandaloneDefault(ctx context.Context, value domain.StandaloneDefault, now time.Time) error {
	return s.store.SetStandaloneDefault(ctx, value, now)
}

// The session manager reads default models through its SessionModeDefaults,
// which is the settings service; this keeps that optional reader wired.
var _ sessionmanager.SavedModelDefaults = (*settingssvc.Service)(nil)

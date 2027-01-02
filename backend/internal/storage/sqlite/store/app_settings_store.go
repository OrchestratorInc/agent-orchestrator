package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// Daemon-owned user preferences.
//
// The row is seeded by migration, so a read is a plain SELECT and no caller has
// to handle "settings do not exist yet".

// AppSettings is the durable preference set. Field-compatible with
// service/settings.Snapshot, which the daemon wiring adapts.
type AppSettings struct {
	HarnessDefaults map[string]domain.HarnessDefault
	// DefaultSessionMode is the interface a new session gets when the spawn does
	// not name one. Never applied to an existing session: only an explicit
	// interface transition changes a live session's committed mode, so
	// changing this only affects sessions created afterwards.
	DefaultSessionMode domain.SessionMode
	// VersionRefresh moves idle open sessions to a harness release installed
	// while they ran.
	VersionRefresh bool
	// ComputerUse gives new chat sessions tools to drive desktop apps through
	// Cua Driver.
	ComputerUse bool
	// ClaudeInChrome overrides Claude's own Claude in Chrome setting for every
	// Claude Code launch; empty follows Claude's.
	ClaudeInChrome domain.ClaudeInChromeMode
	// CommitAttribution is the Orchestrator attribution beta: new sessions
	// credit Orchestrator on their commits and PRs.
	CommitAttribution bool
	// MoreArtifacts is the More Artifacts preview: slides are edited in the
	// artifact viewer, and new sessions are told how to write them.
	MoreArtifacts bool
	// TestSuite is the Test suite preview: agents test their change in the running
	// app before they open it.
	TestSuite bool
	// SkillSharing gives every agent the user's skills it does not load itself.
	SkillSharing bool
	// BrowserScripts lets agents run scripts in the Browser panel. On by default.
	BrowserScripts bool
	// Canvas is the design canvas (Developer mode): new chat sessions get the
	// canvas tools.
	Canvas       bool
	BackgroundCI bool
	// NotificationsRevamp mirrors the app's Notifications revamp preview
	// (Developer mode). Off by default.
	NotificationsRevamp bool
	// NewAgentsHost is the ID of the host new chats and tests run on, or empty
	// for this computer.
	NewAgentsHost string
	// OrchestratorMode is which interface the app shows.
	OrchestratorMode domain.OrchestratorMode
	// OrchestratorNotifications is which V2 orchestrator messages notify the user.
	OrchestratorNotifications domain.OrchestratorNotifications
	// SessionRetentionDays is how long an archived session is kept before the
	// daemon deletes it; 0 keeps it.
	SessionRetentionDays int
	AccountHandoff       bool
	// ArchiveOnMerge archives a worker session once all its pull requests merge.
	ArchiveOnMerge bool
	// StandaloneDefault is what a session without a project starts with when
	// its spawn names no agent or model.
	StandaloneDefault domain.StandaloneDefault
	UpdatedAt         time.Time
}

// GetAppSettings reads the preference row.
func (s *Store) GetAppSettings(ctx context.Context) (AppSettings, error) {
	row, err := s.qr.GetAppSettings(ctx)
	if err != nil {
		return AppSettings{}, errors.Errorf("read app settings: %w", err)
	}
	defaults := make(map[string]domain.HarnessDefault)
	if err := json.Unmarshal([]byte(row.HarnessDefaults), &defaults); err != nil {
		return AppSettings{}, errors.Errorf("read harness defaults: %w", err)
	}
	var standalone domain.StandaloneDefault
	if err := json.Unmarshal([]byte(row.StandaloneDefault), &standalone); err != nil {
		return AppSettings{}, errors.Errorf("read standalone default: %w", err)
	}
	return AppSettings{
		HarnessDefaults: defaults,
		// Normalized on read: a value written by a build that knows a mode this
		// one does not must still resolve to something dispatchable.
		DefaultSessionMode:  domain.NormalizeSessionMode(row.DefaultSessionMode),
		VersionRefresh:      row.VersionRefresh,
		ComputerUse:         row.ComputerUse,
		ClaudeInChrome:      domain.ClaudeInChromeMode(row.ClaudeInChrome),
		CommitAttribution:   row.CommitAttribution,
		MoreArtifacts:       row.MoreArtifacts,
		TestSuite:           row.TestSuite,
		SkillSharing:        row.SkillSharing,
		BrowserScripts:      row.BrowserScripts,
		Canvas:              row.Canvas,
		BackgroundCI:        row.BackgroundCI,
		NotificationsRevamp: row.NotificationsRevamp,
		NewAgentsHost:       row.NewAgentsHost,
		OrchestratorMode:    domain.OrchestratorMode(row.OrchestratorMode).WithDefault(),
		OrchestratorNotifications: domain.OrchestratorNotifications{
			NeedsYou: row.OrchestratorNeedsYouNotifications,
			Routines: row.OrchestratorRoutineNotifications,
		},
		SessionRetentionDays: int(row.SessionRetentionDays),
		AccountHandoff:       row.AccountHandoff,
		ArchiveOnMerge:       row.ArchiveOnMerge,
		StandaloneDefault:    standalone,
		UpdatedAt:            row.UpdatedAt,
	}, nil
}

// SetDefaultSessionMode persists the default interface for new sessions.
func (s *Store) SetDefaultSessionMode(ctx context.Context, mode domain.SessionMode, now time.Time) error {
	if !mode.Valid() {
		return errors.Errorf("invalid session mode %q", mode)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetDefaultSessionMode(ctx, gen.SetDefaultSessionModeParams{
		DefaultSessionMode: mode,
		UpdatedAt:          now,
	}); err != nil {
		return errors.Errorf("set session mode: %w", err)
	}
	return nil
}

// SetVersionRefresh persists whether open sessions move to new harness releases.
func (s *Store) SetVersionRefresh(ctx context.Context, enabled bool, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetVersionRefresh(ctx, gen.SetVersionRefreshParams{
		VersionRefresh: enabled,
		UpdatedAt:      now,
	}); err != nil {
		return errors.Errorf("set version refresh: %w", err)
	}
	return nil
}

// SetComputerUse persists whether new chat sessions get the computer-use tools.
func (s *Store) SetComputerUse(ctx context.Context, enabled bool, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetComputerUse(ctx, gen.SetComputerUseParams{
		ComputerUse: enabled,
		UpdatedAt:   now,
	}); err != nil {
		return errors.Errorf("set computer use: %w", err)
	}
	return nil
}

// SetClaudeInChrome persists the app's Claude in Chrome choice.
func (s *Store) SetClaudeInChrome(ctx context.Context, mode domain.ClaudeInChromeMode, now time.Time) error {
	if !mode.Valid() {
		return errors.Errorf("invalid Claude in Chrome mode %q", mode)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetClaudeInChrome(ctx, gen.SetClaudeInChromeParams{
		ClaudeInChrome: string(mode),
		UpdatedAt:      now,
	}); err != nil {
		return errors.Errorf("set claude in chrome: %w", err)
	}
	return nil
}

// SetCommitAttribution persists the Orchestrator attribution beta switch.
func (s *Store) SetCommitAttribution(ctx context.Context, enabled bool, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetCommitAttribution(ctx, gen.SetCommitAttributionParams{
		CommitAttribution: enabled,
		UpdatedAt:         now,
	}); err != nil {
		return errors.Errorf("set commit attribution: %w", err)
	}
	return nil
}

// SetMoreArtifacts persists the More Artifacts preview switch.
func (s *Store) SetMoreArtifacts(ctx context.Context, enabled bool, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetMoreArtifacts(ctx, gen.SetMoreArtifactsParams{MoreArtifacts: enabled, UpdatedAt: now}); err != nil {
		return errors.Errorf("set more artifacts: %w", err)
	}
	return nil
}

// SetTestSuite persists the Test suite preview switch.
func (s *Store) SetTestSuite(ctx context.Context, enabled bool, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetTestSuite(ctx, gen.SetTestSuiteParams{TestSuite: enabled, UpdatedAt: now}); err != nil {
		return errors.Errorf("set test suite: %w", err)
	}
	return nil
}

// SetArchiveOnMerge persists whether worker sessions archive once their pull requests merge.
func (s *Store) SetArchiveOnMerge(ctx context.Context, enabled bool, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetArchiveOnMerge(ctx, gen.SetArchiveOnMergeParams{
		ArchiveOnMerge: enabled,
		UpdatedAt:      now,
	}); err != nil {
		return errors.Errorf("set archive on merge: %w", err)
	}
	return nil
}

// SetNewAgentsHost persists the host new chats and tests run on.
func (s *Store) SetNewAgentsHost(ctx context.Context, hostID string, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetNewAgentsHost(ctx, gen.SetNewAgentsHostParams{
		NewAgentsHost: hostID,
		UpdatedAt:     now,
	}); err != nil {
		return errors.Errorf("set the host of new agents: %w", err)
	}
	return nil
}

// SetSkillSharing persists whether agents get the user's skills they miss.
func (s *Store) SetSkillSharing(ctx context.Context, enabled bool, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetSkillSharing(ctx, gen.SetSkillSharingParams{
		SkillSharing: enabled,
		UpdatedAt:    now,
	}); err != nil {
		return errors.Errorf("set skill sharing: %w", err)
	}
	return nil
}

// SetBrowserScripts persists whether agents may run scripts in the Browser panel.
func (s *Store) SetBrowserScripts(ctx context.Context, enabled bool, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetBrowserScripts(ctx, gen.SetBrowserScriptsParams{
		BrowserScripts: enabled,
		UpdatedAt:      now,
	}); err != nil {
		return errors.Errorf("set browser scripts: %w", err)
	}
	return nil
}

// SetCanvas persists whether new chat sessions get the design canvas.
func (s *Store) SetCanvas(ctx context.Context, enabled bool, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetCanvas(ctx, gen.SetCanvasParams{Canvas: enabled, UpdatedAt: now}); err != nil {
		return errors.Errorf("set canvas: %w", err)
	}
	return nil
}

// SetBackgroundCI persists the Background CI switch.
func (s *Store) SetBackgroundCI(ctx context.Context, enabled bool, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetBackgroundCI(ctx, gen.SetBackgroundCIParams{BackgroundCI: enabled, UpdatedAt: now}); err != nil {
		return errors.Errorf("set background-ci: %w", err)
	}
	return nil
}

// SetNotificationsRevamp persists the app's Notifications revamp switch.
// Turning it off also dismisses the session-reply notifications it let in, so
// no list (the phone's inbox included) keeps showing them.
func (s *Store) SetNotificationsRevamp(ctx context.Context, enabled bool, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "set notifications revamp", func(q *gen.Queries) error {
		if err := q.SetNotificationsRevamp(ctx, gen.SetNotificationsRevampParams{
			NotificationsRevamp: enabled,
			UpdatedAt:           now,
		}); err != nil {
			return err
		}
		if enabled {
			return nil
		}
		_, err := q.DismissNotificationsByType(ctx, domain.NotificationTurnFinished)
		return err
	})
}

// SetOrchestratorMode persists which interface the app shows.
func (s *Store) SetOrchestratorMode(ctx context.Context, mode domain.OrchestratorMode, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetOrchestratorMode(ctx, gen.SetOrchestratorModeParams{
		OrchestratorMode: string(mode),
		UpdatedAt:        now,
	}); err != nil {
		return errors.Errorf("set orchestrator mode: %w", err)
	}
	return nil
}

// SetOrchestratorNotifications persists the switches the update names.
func (s *Store) SetOrchestratorNotifications(ctx context.Context, update domain.OrchestratorNotificationsUpdate, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "set orchestrator notifications", func(q *gen.Queries) error {
		row, err := q.GetAppSettings(ctx)
		if err != nil {
			return err
		}
		params := gen.SetOrchestratorNotificationsParams{
			OrchestratorNeedsYouNotifications: row.OrchestratorNeedsYouNotifications,
			OrchestratorRoutineNotifications:  row.OrchestratorRoutineNotifications,
			UpdatedAt:                         now,
		}
		if update.NeedsYou != nil {
			params.OrchestratorNeedsYouNotifications = *update.NeedsYou
		}
		if update.Routines != nil {
			params.OrchestratorRoutineNotifications = *update.Routines
		}
		return q.SetOrchestratorNotifications(ctx, params)
	})
}

// SetSessionRetentionDays persists how long archived sessions are kept.
func (s *Store) SetSessionRetentionDays(ctx context.Context, days int, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetSessionRetentionDays(ctx, gen.SetSessionRetentionDaysParams{
		SessionRetentionDays: int64(days),
		UpdatedAt:            now,
	}); err != nil {
		return errors.Errorf("set session retention: %w", err)
	}
	return nil
}

// SetAccountHandoff stores the usage-limit account handoff setting.
func (s *Store) SetAccountHandoff(ctx context.Context, enabled bool, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetAccountHandoff(ctx, gen.SetAccountHandoffParams{
		AccountHandoff: enabled,
		UpdatedAt:      now,
	}); err != nil {
		return errors.Errorf("set account handoff: %w", err)
	}
	return nil
}

// SetHarnessDefault updates one entry atomically so concurrent saves for other
// harnesses cannot overwrite each other. Empty values remove the override.
func (s *Store) SetHarnessDefault(ctx context.Context, agent domain.AgentHarness, value domain.HarnessDefault, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	path := `$."` + string(agent) + `"`
	if value.IsZero() {
		return s.qw.ResetHarnessDefault(ctx, gen.ResetHarnessDefaultParams{HarnessPath: path, UpdatedAt: now})
	}
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return s.qw.SetHarnessDefault(ctx, gen.SetHarnessDefaultParams{HarnessPath: path, Config: string(data), UpdatedAt: now})
}

// SetStandaloneDefault replaces the default for sessions without a project.
func (s *Store) SetStandaloneDefault(ctx context.Context, value domain.StandaloneDefault, now time.Time) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetStandaloneDefault(ctx, gen.SetStandaloneDefaultParams{StandaloneDefault: string(data), UpdatedAt: now}); err != nil {
		return errors.Errorf("set standalone default: %w", err)
	}
	return nil
}

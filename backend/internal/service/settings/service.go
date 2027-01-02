// Package settings owns AO's daemon-side user preferences.
//
// It exists so every spawn surface — desktop, mobile, `ao spawn`, headless —
// resolves one value. A renderer-held preference would look correct in Settings
// while disagreeing with the CLI, which is worse than having no control.
package settings

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Store is the durable preference surface.
type Store interface {
	GetAppSettings(ctx context.Context) (Snapshot, error)
	SetDefaultSessionMode(ctx context.Context, mode domain.SessionMode, now time.Time) error
	SetHarnessDefault(ctx context.Context, agent domain.AgentHarness, value domain.HarnessDefault, now time.Time) error
	SetVersionRefresh(ctx context.Context, enabled bool, now time.Time) error
	SetComputerUse(ctx context.Context, enabled bool, now time.Time) error
	SetCommitAttribution(ctx context.Context, enabled bool, now time.Time) error
	SetMoreArtifacts(ctx context.Context, enabled bool, now time.Time) error
	SetTestSuite(ctx context.Context, enabled bool, now time.Time) error
	SetSkillSharing(ctx context.Context, enabled bool, now time.Time) error
	SetBrowserScripts(ctx context.Context, enabled bool, now time.Time) error
	SetBackgroundCI(ctx context.Context, enabled bool, now time.Time) error
	SetSessionRetentionDays(ctx context.Context, days int, now time.Time) error
	SetAccountHandoff(ctx context.Context, enabled bool, now time.Time) error
	SetArchiveOnMerge(ctx context.Context, enabled bool, now time.Time) error
	SetNewAgentsHost(ctx context.Context, hostID string, now time.Time) error
	SetStandaloneDefault(ctx context.Context, value domain.StandaloneDefault, now time.Time) error
}

// Snapshot is the current preference set.
type Snapshot struct {
	HarnessDefaults map[string]domain.HarnessDefault
	// StandaloneDefault is the agent and model a session without a project
	// starts with when its spawn names none (Settings, Agents).
	StandaloneDefault      domain.StandaloneDefault
	DefaultSessionMode     domain.SessionMode
	ChatHibernationEnabled bool
	// VersionRefresh moves idle open sessions to a harness release installed
	// while they ran (Settings, General). On by default.
	VersionRefresh bool
	// ComputerUse gives new chat sessions the computer-use tools and their
	// standing instruction (Settings, Computer use agents). Off by default.
	ComputerUse bool
	// ClaudeInChrome overrides Claude's own Claude in Chrome setting for every
	// Claude Code launch (Settings, Agents, Claude Code). Empty follows Claude's.
	ClaudeInChrome domain.ClaudeInChromeMode
	// CommitAttribution is the Orchestrator attribution beta (Settings,
	// Advanced, in Developer mode): new sessions credit Orchestrator on their
	// commits and PRs, unless the project turns a part off. Off by default.
	CommitAttribution bool
	// MoreArtifacts is the Artifacts v2 preview (Settings, General, in
	// Developer mode). Off by default.
	MoreArtifacts bool
	// TestSuite is the Test suite preview (Settings, General, in Developer mode):
	// agents test their change in the running app before they open it. Off by default.
	TestSuite bool
	// SkillSharing gives every agent the user's skills it does not load itself
	// (Settings, General). Off by default.
	SkillSharing bool
	// BrowserScripts lets agents run scripts in the Browser panel (Settings,
	// Browser). Off puts every browser command back on agent-browser. On by default.
	BrowserScripts bool
	BackgroundCI   bool
	// NotificationsRevamp mirrors the app's Notifications revamp preview
	// (Settings, Developer mode), which the app keeps in step with its own
	// switch. Off by default. While it is off the daemon records no
	// session-reply notifications.
	NotificationsRevamp bool
	// NewAgentsHost is the ID of the host new chats and `ao verify` run on
	// (Settings, Remote hosts), or empty for this computer. The app keeps it in
	// step with its own choice.
	NewAgentsHost string
	// OrchestratorMode is which interface the app shows over the same
	// projects. It gates nothing in the daemon.
	OrchestratorMode domain.OrchestratorMode
	// OrchestratorNotifications is which V2 orchestrator messages notify the
	// user (Settings, Notifications).
	OrchestratorNotifications domain.OrchestratorNotifications
	// SessionRetentionDays is how long an archived session whose worktree is
	// released is kept before the daemon deletes it (Settings, General). 0, the
	// default, keeps it.
	SessionRetentionDays int
	AccountHandoff       bool
	// ArchiveOnMerge archives a worker session once all its pull requests
	// merge (Settings, General). On by default; off keeps sessions open.
	ArchiveOnMerge bool
	UpdatedAt      time.Time
}

// Offering reports which AO offerings this daemon exposes to clients. It is
// resolved once at boot from daemon config: offering gates are a deployment
// decision, not a user preference, so they ride alongside the preferences the
// settings endpoint serves rather than living in the durable store.
type Offering struct {
	// Client is the deployment's client identity (AO_CLIENT); empty when unset.
	Client string
	// LocalEnabled reports whether the local offering is available.
	LocalEnabled bool
	// CloudOffering reports whether the cloud offering is available
	// (AO_CLOUD_OFFERING, on unless switched off).
	CloudOffering bool
	// CloudControlPlaneURL is the cloud control plane base URL; empty when
	// no control plane is configured.
	CloudControlPlaneURL string
	// TrackerIntakeEnabled reports the AO_TRACKER_INTAKE gate. Clients need it
	// to avoid offering a per-project intake control the daemon will ignore.
	TrackerIntakeEnabled bool
	LocalOnly            bool
	LocalOnlyForced      bool
}

// OfferingFromConfig derives the offering gates from daemon config.
func OfferingFromConfig(cfg config.Config) Offering {
	return Offering{
		Client:               cfg.Client,
		LocalEnabled:         cfg.LocalOffering,
		CloudOffering:        cfg.CloudOffering,
		CloudControlPlaneURL: cfg.CloudControlPlaneURL,
		TrackerIntakeEnabled: cfg.TrackerIntake,
		LocalOnly:            cfg.LocalOnly,
		LocalOnlyForced:      cfg.LocalOnlyForced,
	}
}

// CloudEnabled resolves the effective cloud gate: on for everyone whenever the
// offering is available and a control plane is configured. A missing
// control-plane URL fails closed instead of surfacing broken cloud UI.
func (o Offering) CloudEnabled() bool {
	return o.CloudOffering && o.CloudControlPlaneURL != ""
}

// ChatCapability reports which harnesses can run in chat mode, so the UI can warn
// that choosing chat narrows the agents available rather than letting the user
// discover it at spawn time.
type ChatCapability interface {
	SupportsChat(harness domain.AgentHarness) bool
}

// Service reads and writes preferences.
type Service struct {
	store           Store
	chat            ChatCapability
	offering        Offering
	now             func() time.Time
	chatHibernation atomic.Bool
	// harnessDefaultMu makes a harness preference patch one read-modify-write,
	// so two patches to the same harness cannot each restore what the other changed.
	harnessDefaultMu sync.Mutex
	// versionRefresh caches the durable toggle: 0 unread, 1 on, 2 off.
	versionRefresh atomic.Int32
	// cuaInstalled reports whether Cua Driver is installed; nil skips the check.
	cuaInstalled atomic.Pointer[func(context.Context) (bool, error)]
	// claudeInChromeChanged is told after the Claude in Chrome choice is saved.
	claudeInChromeChanged atomic.Pointer[func()]
	// archiveOnMergeTurnedOn is told after Archive on merge is saved on.
	archiveOnMergeTurnedOn atomic.Pointer[func()]
	moreArtifactsTurnedOff atomic.Pointer[func()]
	// claudeInChrome is the last Claude in Chrome choice read or saved, kept
	// for a read that fails. A save bumps claudeInChromeGen, so a read that
	// began before it cannot put the old choice back.
	claudeInChromeMu  sync.Mutex
	claudeInChromeGen uint64
	claudeInChrome    *domain.ClaudeInChromeMode
	modeChanged       atomic.Pointer[func(context.Context, domain.OrchestratorMode)]
	// testSuiteChanged is told after Test suite is saved. testSuiteMu keeps saving
	// and telling one step, so that the last one told is the one saved.
	testSuiteMu      sync.Mutex
	testSuiteChanged atomic.Pointer[func(context.Context, bool)]
}

// SetOrchestratorModeChanged supplies what runs after the mode is saved.
func (s *Service) SetOrchestratorModeChanged(changed func(context.Context, domain.OrchestratorMode)) {
	s.modeChanged.Store(&changed)
}

// OrchestratorMode is the saved mode, V1 when it cannot be read.
func (s *Service) OrchestratorMode(ctx context.Context) domain.OrchestratorMode {
	mode, err := s.LoadOrchestratorMode(ctx)
	if err != nil {
		return domain.OrchestratorModeV1
	}
	return mode
}

// LoadOrchestratorMode is the saved mode, or the error that kept it from being read.
func (s *Service) LoadOrchestratorMode(ctx context.Context) (domain.OrchestratorMode, error) {
	snapshot, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return "", err
	}
	return snapshot.OrchestratorMode.WithDefault(), nil
}

// errCuaDriverMissing refuses turning computer use on without Cua Driver.
var errCuaDriverMissing = apierr.Conflict("COMPUTER_USE_NOT_INSTALLED", "Install Cua Driver in Settings > Computer use agents before letting agents use this computer.", nil)

// SetCuaDriverInstalled supplies the check SetComputerUse runs before turning
// computer use on.
func (s *Service) SetCuaDriverInstalled(installed func(context.Context) (bool, error)) {
	s.cuaInstalled.Store(&installed)
}

// New builds the service.
func New(store Store, chat ChatCapability, offering Offering, now func() time.Time) *Service {
	if now == nil {
		now = func() time.Time { return time.Now().UTC() }
	}
	return &Service{store: store, chat: chat, offering: offering, now: now}
}

// Offering reports the boot-resolved offering gates.
func (s *Service) Offering() Offering {
	return s.offering
}

// Get returns the current preferences.
func (s *Service) Get(ctx context.Context) (Snapshot, error) {
	gen := s.claudeInChromeReadGen()
	snapshot, err := s.store.GetAppSettings(ctx)
	snapshot.ChatHibernationEnabled = s.chatHibernation.Load()
	if err == nil {
		s.cacheVersionRefresh(snapshot.VersionRefresh)
		s.publishClaudeInChrome(gen, snapshot.ClaudeInChrome, false)
	}
	return snapshot, err
}

// AccountHandoffEnabled reports the "Move to another account at a usage limit" setting.
func (s *Service) AccountHandoffEnabled(ctx context.Context) bool {
	snapshot, err := s.store.GetAppSettings(ctx)
	return err == nil && snapshot.AccountHandoff
}

// SetAccountHandoff turns the usage-limit account handoff on or off.
func (s *Service) SetAccountHandoff(ctx context.Context, enabled bool) (Snapshot, error) {
	if err := s.store.SetAccountHandoff(ctx, enabled, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

func (s *Service) cacheVersionRefresh(enabled bool) {
	if enabled {
		s.versionRefresh.Store(1)
	} else {
		s.versionRefresh.Store(2)
	}
}

// VersionRefreshEnabled reports the user's "move open sessions to new
// versions" toggle. It reads the store once and then serves the cached value;
// an unreadable store counts as off until a read succeeds.
func (s *Service) VersionRefreshEnabled(ctx context.Context) bool {
	switch s.versionRefresh.Load() {
	case 1:
		return true
	case 2:
		return false
	}
	snapshot, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return false
	}
	s.cacheVersionRefresh(snapshot.VersionRefresh)
	return snapshot.VersionRefresh
}

// SetVersionRefresh changes whether idle open sessions move to new harness releases.
func (s *Service) SetVersionRefresh(ctx context.Context, enabled bool) (Snapshot, error) {
	if err := s.store.SetVersionRefresh(ctx, enabled, s.now()); err != nil {
		return Snapshot{}, err
	}
	s.cacheVersionRefresh(enabled)
	return s.Get(ctx)
}

// ComputerUseEnabled reports the user's "Let agents use this computer"
// toggle. It is read once per session spawn, so it goes to the store each
// time; an unreadable store counts as off.
func (s *Service) ComputerUseEnabled(ctx context.Context) bool {
	snapshot, err := s.store.GetAppSettings(ctx)
	return err == nil && snapshot.ComputerUse
}

// SetComputerUse changes whether new chat sessions get the computer-use tools.
// Turning it on needs Cua Driver installed; turning it off always works.
func (s *Service) SetComputerUse(ctx context.Context, enabled bool) (Snapshot, error) {
	if installed := s.cuaInstalled.Load(); enabled && installed != nil {
		ok, err := (*installed)(ctx)
		if err != nil {
			return Snapshot{}, err
		}
		if !ok {
			return Snapshot{}, errCuaDriverMissing
		}
	}
	if err := s.store.SetComputerUse(ctx, enabled, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// CommitAttributionEnabled reports the Orchestrator attribution beta switch.
// The session manager reads it at spawn; a read failure counts as off.
func (s *Service) CommitAttributionEnabled(ctx context.Context) bool {
	snapshot, err := s.store.GetAppSettings(ctx)
	return err == nil && snapshot.CommitAttribution
}

// SetCommitAttribution switches the Orchestrator attribution beta. Sessions
// already running keep what they started with.
func (s *Service) SetCommitAttribution(ctx context.Context, enabled bool) (Snapshot, error) {
	if err := s.store.SetCommitAttribution(ctx, enabled, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// MoreArtifactsEnabled reports the Artifacts v2 preview switch. The session
// manager reads it when it writes a session's instructions, and playbackcopy
// before it copies a video; a read failure counts as off.
func (s *Service) MoreArtifactsEnabled(ctx context.Context) bool {
	snapshot, err := s.store.GetAppSettings(ctx)
	return err == nil && snapshot.MoreArtifacts
}

// SetMoreArtifactsObserver supplies what runs after Artifacts v2 is saved off.
func (s *Service) SetMoreArtifactsObserver(turnedOff func()) {
	s.moreArtifactsTurnedOff.Store(&turnedOff)
}

// SetMoreArtifacts switches the Artifacts v2 preview. Sessions already
// running keep the instructions they started with.
func (s *Service) SetMoreArtifacts(ctx context.Context, enabled bool) (Snapshot, error) {
	if err := s.store.SetMoreArtifacts(ctx, enabled, s.now()); err != nil {
		return Snapshot{}, err
	}
	if turnedOff := s.moreArtifactsTurnedOff.Load(); !enabled && turnedOff != nil && *turnedOff != nil {
		(*turnedOff)()
	}
	return s.Get(ctx)
}

// TestSuiteEnabled reports the Test suite preview switch. A read failure counts
// as off.
func (s *Service) TestSuiteEnabled(ctx context.Context) bool {
	snapshot, err := s.store.GetAppSettings(ctx)
	return err == nil && snapshot.TestSuite
}

// SetTestSuiteChanged supplies what runs after the switch is saved.
func (s *Service) SetTestSuiteChanged(changed func(ctx context.Context, enabled bool)) {
	s.testSuiteChanged.Store(&changed)
}

// SetTestSuite switches the Test suite preview. Sessions already running keep
// the instructions they started with; its commands follow at once.
func (s *Service) SetTestSuite(ctx context.Context, enabled bool) (Snapshot, error) {
	s.testSuiteMu.Lock()
	defer s.testSuiteMu.Unlock()
	if err := s.store.SetTestSuite(ctx, enabled, s.now()); err != nil {
		return Snapshot{}, err
	}
	if changed := s.testSuiteChanged.Load(); changed != nil {
		(*changed)(ctx, enabled)
	}
	return s.Get(ctx)
}

// ArchiveOnMergeEnabled reports whether merged worker sessions are archived. It
// is read at each merge; a read failure counts as off, so nothing is archived
// on an unreadable setting.
func (s *Service) ArchiveOnMergeEnabled(ctx context.Context) bool {
	snapshot, err := s.store.GetAppSettings(ctx)
	return err == nil && snapshot.ArchiveOnMerge
}

// SetArchiveOnMergeObserver supplies what runs after Archive on merge is saved on.
func (s *Service) SetArchiveOnMergeObserver(turnedOn func()) {
	s.archiveOnMergeTurnedOn.Store(&turnedOn)
}

// SetArchiveOnMerge switches archive on merge for open and future worker sessions.
func (s *Service) SetArchiveOnMerge(ctx context.Context, enabled bool) (Snapshot, error) {
	if err := s.store.SetArchiveOnMerge(ctx, enabled, s.now()); err != nil {
		return Snapshot{}, err
	}
	if turnedOn := s.archiveOnMergeTurnedOn.Load(); enabled && turnedOn != nil && *turnedOn != nil {
		(*turnedOn)()
	}
	return s.Get(ctx)
}

// SkillSharingEnabled reports whether sessions get the user's skills their agent
// misses. A read failure counts as off.
func (s *Service) SkillSharingEnabled(ctx context.Context) bool {
	snapshot, err := s.store.GetAppSettings(ctx)
	return err == nil && snapshot.SkillSharing
}

// SetSkillSharing switches skill sharing. A running chat's / menu and messages
// follow at once; the folders an agent loaded follow at its next resume.
func (s *Service) SetSkillSharing(ctx context.Context, enabled bool) (Snapshot, error) {
	if err := s.store.SetSkillSharing(ctx, enabled, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// SetNewAgentsHost saves the host new chats and tests run on. Empty is this
// computer.
func (s *Service) SetNewAgentsHost(ctx context.Context, hostID string) (Snapshot, error) {
	if err := s.store.SetNewAgentsHost(ctx, strings.TrimSpace(hostID), s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// BrowserScriptsEnabled reports whether agents may run scripts in the Browser
// panel. A failed read counts as off, so it never undoes a person's off.
func (s *Service) BrowserScriptsEnabled(ctx context.Context) bool {
	snapshot, err := s.store.GetAppSettings(ctx)
	return err == nil && snapshot.BrowserScripts
}

// SetBrowserScripts switches browser scripts. It takes effect at the next
// browser command.
func (s *Service) SetBrowserScripts(ctx context.Context, enabled bool) (Snapshot, error) {
	if err := s.store.SetBrowserScripts(ctx, enabled, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// BackgroundCIEnabled reports the Background CI setting; a failed read counts as off.
func (s *Service) BackgroundCIEnabled(ctx context.Context) bool {
	snapshot, err := s.store.GetAppSettings(ctx)
	return err == nil && snapshot.BackgroundCI
}

// SetBackgroundCI turns Background CI on or off.
func (s *Service) SetBackgroundCI(ctx context.Context, enabled bool) (Snapshot, error) {
	if err := s.store.SetBackgroundCI(ctx, enabled, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// ClaudeInChromeStore persists the Claude in Chrome choice. It is separate
// from Store so stores that predate it need not implement it.
type ClaudeInChromeStore interface {
	SetClaudeInChrome(ctx context.Context, mode domain.ClaudeInChromeMode, now time.Time) error
}

// ErrInvalidClaudeInChrome marks a mode other than follow, on or off.
var ErrInvalidClaudeInChrome = errors.New("claude in chrome mode must be follow, on or off")

// ErrClaudeInChromeUnsupported reports a store that cannot save the choice.
var ErrClaudeInChromeUnsupported = errors.New("claude in chrome setting is not supported by this store")

// ClaudeInChromeMode reports the saved choice. A read that fails keeps the
// last choice read or saved; with none yet, it follows Claude's own setting,
// the stored default.
func (s *Service) ClaudeInChromeMode(ctx context.Context) domain.ClaudeInChromeMode {
	gen := s.claudeInChromeReadGen()
	snapshot, err := s.store.GetAppSettings(ctx)
	if err != nil {
		s.claudeInChromeMu.Lock()
		defer s.claudeInChromeMu.Unlock()
		if s.claudeInChrome != nil {
			return *s.claudeInChrome
		}
		return domain.ClaudeInChromeFollow
	}
	s.publishClaudeInChrome(gen, snapshot.ClaudeInChrome, false)
	return snapshot.ClaudeInChrome
}

func (s *Service) claudeInChromeReadGen() uint64 {
	s.claudeInChromeMu.Lock()
	defer s.claudeInChromeMu.Unlock()
	return s.claudeInChromeGen
}

// publishClaudeInChrome keeps mode as the last choice. A save always wins; a
// read wins only if no save happened since it began at gen.
func (s *Service) publishClaudeInChrome(gen uint64, mode domain.ClaudeInChromeMode, saved bool) {
	s.claudeInChromeMu.Lock()
	defer s.claudeInChromeMu.Unlock()
	if saved {
		s.claudeInChromeGen++
	} else if gen != s.claudeInChromeGen {
		return
	}
	s.claudeInChrome = &mode
}

// SetClaudeInChromeObserver supplies what runs after the choice is saved.
func (s *Service) SetClaudeInChromeObserver(changed func()) {
	s.claudeInChromeChanged.Store(&changed)
}

// SetClaudeInChrome saves whether Claude Code launches follow Claude's own
// Claude in Chrome setting or turn it on or off.
func (s *Service) SetClaudeInChrome(ctx context.Context, mode domain.ClaudeInChromeMode) (Snapshot, error) {
	if !mode.Valid() {
		return Snapshot{}, ErrInvalidClaudeInChrome
	}
	store, ok := s.store.(ClaudeInChromeStore)
	if !ok {
		return Snapshot{}, ErrClaudeInChromeUnsupported
	}
	if err := store.SetClaudeInChrome(ctx, mode, s.now()); err != nil {
		return Snapshot{}, err
	}
	s.publishClaudeInChrome(0, mode, true)
	if changed := s.claudeInChromeChanged.Load(); changed != nil && *changed != nil {
		(*changed)()
	}
	return s.Get(ctx)
}

// NotificationsRevampStore persists the Notifications revamp switch. It is
// separate from Store so stores that predate it need not implement it.
type NotificationsRevampStore interface {
	SetNotificationsRevamp(ctx context.Context, enabled bool, now time.Time) error
}

// ErrNotificationsRevampUnsupported reports a store that cannot save the switch.
var ErrNotificationsRevampUnsupported = errors.New("notifications revamp setting is not supported by this store")

// NotificationsRevampEnabled reports whether the app's Notifications revamp
// preview is on. It is read each time a session reply could notify; a read
// failure counts as off.
func (s *Service) NotificationsRevampEnabled(ctx context.Context) bool {
	snapshot, err := s.store.GetAppSettings(ctx)
	return err == nil && snapshot.NotificationsRevamp
}

// SetNotificationsRevamp saves the app's Notifications revamp switch.
func (s *Service) SetNotificationsRevamp(ctx context.Context, enabled bool) (Snapshot, error) {
	store, ok := s.store.(NotificationsRevampStore)
	if !ok {
		return Snapshot{}, ErrNotificationsRevampUnsupported
	}
	if err := store.SetNotificationsRevamp(ctx, enabled, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// OrchestratorModeStore persists the Orchestrator mode.
type OrchestratorModeStore interface {
	SetOrchestratorMode(ctx context.Context, mode domain.OrchestratorMode, now time.Time) error
}

// ErrOrchestratorModeUnsupported reports a store that cannot save the mode.
var ErrOrchestratorModeUnsupported = errors.New("orchestrator mode setting is not supported by this store")

// ErrInvalidOrchestratorMode reports a mode other than v1 or v2.
var ErrInvalidOrchestratorMode = errors.New("orchestrator mode must be v1 or v2")

// SetOrchestratorMode switches which interface the app shows and which prompt
// orchestrator sessions get.
func (s *Service) SetOrchestratorMode(ctx context.Context, mode domain.OrchestratorMode) (Snapshot, error) {
	if !mode.Valid() {
		return Snapshot{}, ErrInvalidOrchestratorMode
	}
	store, ok := s.store.(OrchestratorModeStore)
	if !ok {
		return Snapshot{}, ErrOrchestratorModeUnsupported
	}
	if err := store.SetOrchestratorMode(ctx, mode, s.now()); err != nil {
		return Snapshot{}, err
	}
	if changed := s.modeChanged.Load(); changed != nil && *changed != nil {
		(*changed)(ctx, mode)
	}
	return s.Get(ctx)
}

// OrchestratorNotificationsStore persists the orchestrator notification switches.
type OrchestratorNotificationsStore interface {
	SetOrchestratorNotifications(ctx context.Context, update domain.OrchestratorNotificationsUpdate, now time.Time) error
}

// ErrOrchestratorNotificationsUnsupported reports a store that cannot save the switches.
var ErrOrchestratorNotificationsUnsupported = errors.New("orchestrator notification settings are not supported by this store")

// OrchestratorNotifications is the saved switches, or the defaults when they cannot be read.
func (s *Service) OrchestratorNotifications(ctx context.Context) domain.OrchestratorNotifications {
	snapshot, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return domain.DefaultOrchestratorNotifications()
	}
	return snapshot.OrchestratorNotifications
}

// SetOrchestratorNotifications saves the switches the update names.
func (s *Service) SetOrchestratorNotifications(ctx context.Context, update domain.OrchestratorNotificationsUpdate) (Snapshot, error) {
	store, ok := s.store.(OrchestratorNotificationsStore)
	if !ok {
		return Snapshot{}, ErrOrchestratorNotificationsUnsupported
	}
	if err := store.SetOrchestratorNotifications(ctx, update, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// DefaultSessionMode resolves the default for a spawn that named no mode. A read
// failure falls back to the compatibility default rather than failing the spawn:
// an unreadable preference should not stop work.
func (s *Service) DefaultSessionMode(ctx context.Context) domain.SessionMode {
	snapshot, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return domain.DefaultSessionMode
	}
	return domain.NormalizeSessionMode(snapshot.DefaultSessionMode)
}

// SetDefaultSessionMode changes the default for sessions created afterwards.
//
// It deliberately does not touch existing sessions or their controllers. This
// is a preference for future sessions, not an implicit migration of the present.
func (s *Service) SetDefaultSessionMode(ctx context.Context, mode domain.SessionMode) (Snapshot, error) {
	if !mode.Valid() {
		return Snapshot{}, errors.Errorf("%w: %q", ports.ErrChatUnsupported, mode)
	}
	if err := s.store.SetDefaultSessionMode(ctx, mode, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// maxSessionRetentionDays bounds the retention setting to ten years.
const maxSessionRetentionDays = 3650

// SetSessionRetentionDays sets how long archived sessions are kept; 0 keeps
// them. The daemon's next cleanup pass applies it.
func (s *Service) SetSessionRetentionDays(ctx context.Context, days int) (Snapshot, error) {
	if days < 0 || days > maxSessionRetentionDays {
		return Snapshot{}, apierr.Invalid("SESSION_RETENTION_INVALID", fmt.Sprintf("days must be between 0 and %d", maxSessionRetentionDays), nil)
	}
	if err := s.store.SetSessionRetentionDays(ctx, days, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// ChatHibernationEnabled is false on every daemon boot until Developer Mode
// enables it through the settings route.
func (s *Service) ChatHibernationEnabled() bool { return s.chatHibernation.Load() }

// SetChatHibernationEnabled changes the in-memory hibernation gate.
func (s *Service) SetChatHibernationEnabled(ctx context.Context, enabled bool) (Snapshot, error) {
	if !enabled {
		// Disabling must take effect even if reading the response later fails.
		s.chatHibernation.Store(false)
	}
	snapshot, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return Snapshot{}, err
	}
	if enabled {
		s.chatHibernation.Store(true)
	}
	snapshot.ChatHibernationEnabled = enabled
	return snapshot, nil
}

// ChatHarnesses lists the harnesses that can run in chat mode today.
func (s *Service) ChatHarnesses(candidates []domain.AgentHarness) []domain.AgentHarness {
	if s.chat == nil {
		return nil
	}
	var out []domain.AgentHarness
	for _, harness := range candidates {
		if s.chat.SupportsChat(harness) {
			out = append(out, harness)
		}
	}
	return out
}

// maxDisabledModels bounds the picker denylist; the largest catalog (OpenCode
// via models.dev) lists under 9,000 models.
const maxDisabledModels = 20000

// normalizeDisabledModels trims and de-duplicates ids, keeping the given order.
func normalizeDisabledModels(ids []string) ([]string, bool) {
	if len(ids) > maxDisabledModels {
		return nil, false
	}
	out := make([]string, 0, len(ids))
	seen := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || len(id) > 256 || strings.ContainsFunc(id, unicode.IsControl) {
			return nil, false
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	if len(out) == 0 {
		return nil, true
	}
	return out, true
}

// ErrInvalidHarnessDefault marks invalid preference input at the API boundary.
var ErrInvalidHarnessDefault = errors.New("invalid harness default")

// ErrUnknownHarness marks a preference for a harness AO does not know.
var ErrUnknownHarness = errors.New("unknown harness")

// DefaultPermissions is the mode harness's new sessions start in when neither
// the session nor its project sets one; empty when the user chose none.
func (s *Service) DefaultPermissions(ctx context.Context, harness domain.AgentHarness) domain.PermissionMode {
	snapshot, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return ""
	}
	return snapshot.HarnessDefaults[string(harness)].Permissions
}

// HarnessDefaultPatch changes one harness's preference. A nil field keeps
// what is saved; an empty value clears it.
type HarnessDefaultPatch struct {
	DisabledModels *[]string
	Permissions    *domain.PermissionMode
	DefaultModel   *string
	DefaultEffort  *string
}

// SetHarnessDefault changes the selected harness's preference. The store
// writes only that harness's entry, so concurrent saves for other harnesses
// are kept.
func (s *Service) SetHarnessDefault(ctx context.Context, agent domain.AgentHarness, patch HarnessDefaultPatch) (Snapshot, error) {
	if !slices.Contains(domain.AllHarnesses, agent) {
		return Snapshot{}, errors.Errorf("%w %q", ErrUnknownHarness, agent)
	}
	s.harnessDefaultMu.Lock()
	defer s.harnessDefaultMu.Unlock()
	saved, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return Snapshot{}, err
	}
	value := saved.HarnessDefaults[string(agent)]
	if patch.DisabledModels != nil {
		disabled, ok := normalizeDisabledModels(*patch.DisabledModels)
		if !ok {
			return Snapshot{}, errors.Errorf("%w: disabled models must be at most %d model ids of up to 256 characters", ErrInvalidHarnessDefault, maxDisabledModels)
		}
		value.DisabledModels = disabled
	}
	if patch.Permissions != nil {
		if *patch.Permissions != "" && (agent != domain.HarnessClaudeCode || !slices.Contains(ports.PermissionModesStrictestFirst, *patch.Permissions)) {
			return Snapshot{}, errors.Errorf("%w: %s does not take default permissions %q", ErrInvalidHarnessDefault, agent, *patch.Permissions)
		}
		value.Permissions = *patch.Permissions
	}
	if patch.DefaultModel != nil {
		model, ok := normalizeChoice(*patch.DefaultModel, 256)
		if !ok {
			return Snapshot{}, errors.Errorf("%w: default model must be a model id of up to 256 characters", ErrInvalidHarnessDefault)
		}
		value.DefaultModel = model
	}
	if patch.DefaultEffort != nil {
		effort, ok := normalizeChoice(*patch.DefaultEffort, 64)
		if !ok {
			return Snapshot{}, errors.Errorf("%w: default effort must be a level of up to 64 characters", ErrInvalidHarnessDefault)
		}
		value.DefaultEffort = effort
	}
	if err := s.store.SetHarnessDefault(ctx, agent, value, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// normalizeChoice trims a model id or effort level; empty is valid and clears it.
func normalizeChoice(value string, maxLen int) (string, bool) {
	value = strings.TrimSpace(value)
	if len(value) > maxLen || strings.ContainsFunc(value, unicode.IsControl) {
		return "", false
	}
	return value, true
}

// ErrInvalidStandaloneDefault marks invalid standalone default input.
var ErrInvalidStandaloneDefault = errors.New("invalid standalone default")

// SetStandaloneDefault replaces the default for sessions without a project.
// An empty agent clears it; a model or effort needs an agent.
func (s *Service) SetStandaloneDefault(ctx context.Context, value domain.StandaloneDefault) (Snapshot, error) {
	value.Agent = domain.AgentHarness(strings.TrimSpace(string(value.Agent)))
	if value.Agent != "" && !slices.Contains(domain.AllHarnesses, value.Agent) {
		return Snapshot{}, errors.Errorf("%w %q", ErrUnknownHarness, value.Agent)
	}
	model, modelOK := normalizeChoice(value.Model, 256)
	effort, effortOK := normalizeChoice(value.Effort, 64)
	if !modelOK || !effortOK {
		return Snapshot{}, errors.Errorf("%w: model must be up to 256 characters and effort up to 64", ErrInvalidStandaloneDefault)
	}
	if value.Agent == "" && (model != "" || effort != "") {
		return Snapshot{}, errors.Errorf("%w: a model or effort needs an agent", ErrInvalidStandaloneDefault)
	}
	value.Model, value.Effort = model, effort
	if err := s.store.SetStandaloneDefault(ctx, value, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// HarnessDefault is the saved preference for one harness; zero when it
// cannot be read, so a spawn falls back to the agent's own default.
func (s *Service) HarnessDefault(ctx context.Context, agent domain.AgentHarness) domain.HarnessDefault {
	snapshot, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return domain.HarnessDefault{}
	}
	return snapshot.HarnessDefaults[string(agent)]
}

// StandaloneDefault is the saved default for sessions without a project;
// zero when it cannot be read.
func (s *Service) StandaloneDefault(ctx context.Context) domain.StandaloneDefault {
	snapshot, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return domain.StandaloneDefault{}
	}
	return snapshot.StandaloneDefault
}

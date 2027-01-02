package controllers

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	settingssvc "github.com/aoagents/agent-orchestrator/backend/internal/service/settings"
)

// SettingsService is the controller-facing preferences contract.
type SettingsService interface {
	Get(ctx context.Context) (settingssvc.Snapshot, error)
	SetDefaultSessionMode(ctx context.Context, mode domain.SessionMode) (settingssvc.Snapshot, error)
	SetHarnessDefault(ctx context.Context, agent domain.AgentHarness, patch settingssvc.HarnessDefaultPatch) (settingssvc.Snapshot, error)
	SetStandaloneDefault(ctx context.Context, value domain.StandaloneDefault) (settingssvc.Snapshot, error)
	SetChatHibernationEnabled(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetSkillSharing(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetNewAgentsHost(ctx context.Context, hostID string) (settingssvc.Snapshot, error)
	SetBrowserScripts(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetBackgroundCI(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetVersionRefresh(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetComputerUse(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetCommitAttribution(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetMoreArtifacts(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetTestSuite(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetSessionRetentionDays(ctx context.Context, days int) (settingssvc.Snapshot, error)
	SetAccountHandoff(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetArchiveOnMerge(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	ChatHarnesses(candidates []domain.AgentHarness) []domain.AgentHarness
	Offering() settingssvc.Offering
}

// SettingsController owns the daemon-owned preference routes.
//
// These are daemon-owned rather than renderer-owned on purpose: desktop, mobile,
// and the CLI all resolve the same value, so a preference held in one client would
// disagree with the others.
type SettingsController struct {
	Svc SettingsService
	// ClaudeInChrome reports the Claude in Chrome page; nil answers 501.
	ClaudeInChrome ClaudeInChromeStatusSource
	// DataDir holds this computer's id for Cloud skills.
	DataDir string
	// Orchestrators marks each orchestrator's conversation when Orchestrator
	// V2 is turned off; nil leaves the conversations unmarked.
	Orchestrators OrchestratorModeMarker
	// BrowserScriptsAvailable reports whether the desktop can run scripts; nil means it can.
	BrowserScriptsAvailable func() bool
}

// OrchestratorModeMarker marks, in each project's orchestrator conversation,
// where it went back from Orchestrator V2 to V1.
type OrchestratorModeMarker interface {
	MarkOrchestratorsV1(ctx context.Context)
}

// Register mounts the settings routes.
func (c *SettingsController) Register(r chi.Router) { //nolint:dupl // route tables share one shape by design; each line is a distinct route
	r.Get("/settings", c.get)
	r.Patch("/settings/session-interface", c.setSessionInterface)
	r.Patch("/settings/chat-hibernation", c.setChatHibernation)
	r.Patch("/settings/skill-sharing", c.setSkillSharing)
	r.Patch("/settings/new-agents-host", c.setNewAgentsHost)
	r.Patch("/settings/browser-scripts", c.setBrowserScripts)
	c.registerSharedSkills(r)
	r.Patch("/settings/background-ci", c.setBackgroundCI)
	r.Patch("/settings/notifications-revamp", c.setNotificationsRevamp)
	r.Patch("/settings/orchestrator-notifications", c.setOrchestratorNotifications)
	r.Patch("/settings/orchestrator-mode", c.setOrchestratorMode)
	r.Patch("/settings/version-refresh", c.setVersionRefresh)
	r.Patch("/settings/computer-use", c.setComputerUse)
	r.Get("/settings/claude-in-chrome", c.getClaudeInChrome)
	r.Patch("/settings/claude-in-chrome", c.setClaudeInChrome)
	r.Patch("/settings/commit-attribution", c.setCommitAttribution)
	r.Patch("/settings/more-artifacts", c.setMoreArtifacts)
	r.Patch("/settings/test-suite", c.setTestSuite)
	r.Patch("/settings/session-retention", c.setSessionRetention)
	r.Patch("/settings/account-handoff", c.setAccountHandoff)
	r.Patch("/settings/archive-on-merge", c.setArchiveOnMerge)
	r.Patch("/settings/local-only", c.setLocalOnly)
	r.Patch("/settings/harness-defaults/{agent}", c.setHarnessDefault)
	r.Put("/settings/standalone-default", c.setStandaloneDefault)
}

func (c *SettingsController) get(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/settings")
		return
	}
	snapshot, err := c.Svc.Get(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

func (c *SettingsController) setSessionInterface(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/session-interface")
		return
	}
	var req UpdateSessionInterfaceRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}

	// Parsed strictly: an unrecognized value is rejected rather than collapsing to
	// a default the caller did not ask for.
	mode, err := domain.ParseSessionMode(req.DefaultSessionMode)
	if err != nil || mode == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"SESSION_MODE_INVALID", `defaultSessionMode must be "chat" or "tui"`, nil)
		return
	}

	snapshot, err := c.Svc.SetDefaultSessionMode(r.Context(), mode)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

func (c *SettingsController) setChatHibernation(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/chat-hibernation")
		return
	}
	var req UpdateChatHibernationRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_HIBERNATION_INVALID", "enabled must be true or false", nil)
		return
	}
	snapshot, err := c.Svc.SetChatHibernationEnabled(r.Context(), *req.Enabled)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

func (c *SettingsController) setSkillSharing(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/skill-sharing")
		return
	}
	var req UpdateSkillSharingRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"SKILL_SHARING_INVALID", "enabled must be true or false", nil)
		return
	}
	snapshot, err := c.Svc.SetSkillSharing(r.Context(), *req.Enabled)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

func (c *SettingsController) setNewAgentsHost(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/new-agents-host")
		return
	}
	var req UpdateNewAgentsHostRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.HostID == nil || len(*req.HostID) > maxHostIDLength {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"NEW_AGENTS_HOST_INVALID", "hostId must be a host's ID, or empty for this computer", nil)
		return
	}
	snapshot, err := c.Svc.SetNewAgentsHost(r.Context(), *req.HostID)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

func (c *SettingsController) browserScripts(snapshot settingssvc.Snapshot) *bool {
	if c.BrowserScriptsAvailable != nil && !c.BrowserScriptsAvailable() {
		return nil
	}
	return &snapshot.BrowserScripts
}

func (c *SettingsController) setBrowserScripts(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/browser-scripts")
		return
	}
	c.patchOptionalSwitch(w, r, "/api/v1/settings/browser-scripts", "BROWSER_SCRIPTS_INVALID", nil, c.Svc.SetBrowserScripts)
}

func (c *SettingsController) setBackgroundCI(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/background-ci")
		return
	}
	var req UpdateBackgroundCIRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"BACKGROUND_CI_INVALID", "enabled must be true or false", nil)
		return
	}
	snapshot, err := c.Svc.SetBackgroundCI(r.Context(), *req.Enabled)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

// patchOptionalSwitch saves an `{"enabled": bool}` switch whose service setter
// is optional. unsupported is the setter's error for a store that cannot save it.
func (c *SettingsController) patchOptionalSwitch(w http.ResponseWriter, r *http.Request, path, invalidCode string, unsupported error,
	set func(context.Context, bool) (settingssvc.Snapshot, error),
) {
	var req struct {
		Enabled *bool `json:"enabled"`
	}
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			invalidCode, "enabled must be true or false", nil)
		return
	}
	snapshot, err := set(r.Context(), *req.Enabled)
	if err != nil && errors.Is(err, unsupported) {
		// The service has the setter but its store cannot save it.
		apispec.NotImplemented(w, r, "PATCH", path)
		return
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

// NotificationsRevampSettings switches the Notifications revamp setting. It is
// separate from SettingsService so services that predate it need not
// implement it.
type NotificationsRevampSettings interface {
	SetNotificationsRevamp(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
}

// setNotificationsRevamp saves the app's Notifications revamp switch. While it
// is off the daemon records no session-reply notifications.
func (c *SettingsController) setNotificationsRevamp(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(NotificationsRevampSettings)
	if c.Svc == nil || !ok {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/notifications-revamp")
		return
	}
	c.patchOptionalSwitch(w, r, "/api/v1/settings/notifications-revamp", "NOTIFICATIONS_REVAMP_INVALID",
		settingssvc.ErrNotificationsRevampUnsupported, svc.SetNotificationsRevamp)
}

// OrchestratorModeSettings switches the Orchestrator mode. It is separate
// from SettingsService so services that predate V2 need not implement it.
type OrchestratorModeSettings interface {
	SetOrchestratorMode(ctx context.Context, mode domain.OrchestratorMode) (settingssvc.Snapshot, error)
}

// setOrchestratorMode switches which interface the app shows. Nothing in the
// daemon reads it; going back to V1 marks the orchestrators' conversations.
func (c *SettingsController) setOrchestratorMode(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(OrchestratorModeSettings)
	if c.Svc == nil || !ok {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/orchestrator-mode")
		return
	}
	var req UpdateOrchestratorModeRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	snapshot, err := svc.SetOrchestratorMode(r.Context(), req.Mode)
	if errors.Is(err, settingssvc.ErrInvalidOrchestratorMode) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"ORCHESTRATOR_MODE_INVALID", "mode must be v1 or v2", nil)
		return
	}
	if errors.Is(err, settingssvc.ErrOrchestratorModeUnsupported) {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/orchestrator-mode")
		return
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if c.Orchestrators != nil && req.Mode == domain.OrchestratorModeV1 {
		// The mode is saved; the markers are written even if the client has gone.
		c.Orchestrators.MarkOrchestratorsV1(context.WithoutCancel(r.Context()))
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

// OrchestratorNotificationsSettings switches the orchestrator notifications.
// It is separate from SettingsService so services that predate it need not
// implement it.
type OrchestratorNotificationsSettings interface {
	SetOrchestratorNotifications(ctx context.Context, update domain.OrchestratorNotificationsUpdate) (settingssvc.Snapshot, error)
}

func (c *SettingsController) setOrchestratorNotifications(w http.ResponseWriter, r *http.Request) {
	const path = "/api/v1/settings/orchestrator-notifications"
	svc, ok := c.Svc.(OrchestratorNotificationsSettings)
	if c.Svc == nil || !ok {
		apispec.NotImplemented(w, r, "PATCH", path)
		return
	}
	var req UpdateOrchestratorNotificationsRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.NeedsYou == nil && req.Routines == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"ORCHESTRATOR_NOTIFICATIONS_INVALID", "needsYou or routines is required", nil)
		return
	}
	snapshot, err := svc.SetOrchestratorNotifications(r.Context(), domain.OrchestratorNotificationsUpdate{NeedsYou: req.NeedsYou, Routines: req.Routines})
	if errors.Is(err, settingssvc.ErrOrchestratorNotificationsUnsupported) {
		apispec.NotImplemented(w, r, "PATCH", path)
		return
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

// ClaudeInChromeSettings saves the Claude in Chrome choice. It is separate
// from SettingsService so services that predate it need not implement it.
type ClaudeInChromeSettings interface {
	SetClaudeInChrome(ctx context.Context, mode domain.ClaudeInChromeMode) (settingssvc.Snapshot, error)
}

func (c *SettingsController) setClaudeInChrome(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(ClaudeInChromeSettings)
	if c.Svc == nil || !ok {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/claude-in-chrome")
		return
	}
	var req UpdateClaudeInChromeRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	mode, valid := claudeInChromeModeFromWire(req.Mode)
	if !valid {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CLAUDE_IN_CHROME_INVALID", "mode must be follow, on or off", nil)
		return
	}
	snapshot, err := svc.SetClaudeInChrome(r.Context(), mode)
	if errors.Is(err, settingssvc.ErrClaudeInChromeUnsupported) {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/claude-in-chrome")
		return
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

// ClaudeInChromeStatusSource reports what the Claude in Chrome settings page
// shows.
type ClaudeInChromeStatusSource interface {
	ClaudeInChromeStatus(ctx context.Context) (domain.ClaudeInChromeStatus, error)
}

func (c *SettingsController) getClaudeInChrome(w http.ResponseWriter, r *http.Request) {
	if c.ClaudeInChrome == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/settings/claude-in-chrome")
		return
	}
	status, err := c.ClaudeInChrome.ClaudeInChromeStatus(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	overrides := make([]ClaudeInChromeOverrideDTO, 0, len(status.Overrides))
	for _, override := range status.Overrides {
		overrides = append(overrides, ClaudeInChromeOverrideDTO{ProjectID: override.ProjectID, Name: override.Name, On: override.On})
	}
	envelope.WriteJSON(w, http.StatusOK, ClaudeInChromeStatusResponse{
		Mode:          claudeInChromeModeToWire(status.Mode),
		ClaudeSetting: status.ClaudeSetting,
		Enabled:       status.Enabled,
		SignIn:        string(status.SignIn),
		Progress: ClaudeInChromeProgressDTO{
			Open: status.Progress.Open, Restarting: status.Progress.Restarting, Restarted: status.Progress.Restarted,
		},
		Overrides: overrides,
	})
}

func claudeInChromeModeFromWire(mode string) (domain.ClaudeInChromeMode, bool) {
	switch mode {
	case "follow":
		return domain.ClaudeInChromeFollow, true
	case "on":
		return domain.ClaudeInChromeOn, true
	case "off":
		return domain.ClaudeInChromeOff, true
	default:
		return "", false
	}
}

func claudeInChromeModeToWire(mode domain.ClaudeInChromeMode) string {
	if mode == domain.ClaudeInChromeFollow {
		return "follow"
	}
	return string(mode)
}

func (c *SettingsController) setVersionRefresh(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/version-refresh")
		return
	}
	var req UpdateVersionRefreshRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"VERSION_REFRESH_INVALID", "enabled must be true or false", nil)
		return
	}
	snapshot, err := c.Svc.SetVersionRefresh(r.Context(), *req.Enabled)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

func (c *SettingsController) setComputerUse(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/computer-use")
		return
	}
	var req UpdateComputerUseRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"COMPUTER_USE_INVALID", "enabled must be true or false", nil)
		return
	}
	snapshot, err := c.Svc.SetComputerUse(r.Context(), *req.Enabled)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

func (c *SettingsController) setSessionRetention(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/session-retention")
		return
	}
	var req UpdateSessionRetentionRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Days == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"SESSION_RETENTION_INVALID", "days is required; use 0 to keep archived sessions", nil)
		return
	}
	snapshot, err := c.Svc.SetSessionRetentionDays(r.Context(), *req.Days)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

func (c *SettingsController) setAccountHandoff(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/account-handoff")
		return
	}
	var req UpdateAccountHandoffRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"ACCOUNT_HANDOFF_INVALID", "enabled must be true or false", nil)
		return
	}
	snapshot, err := c.Svc.SetAccountHandoff(r.Context(), *req.Enabled)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

func (c *SettingsController) setArchiveOnMerge(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/archive-on-merge")
		return
	}
	var req UpdateArchiveOnMergeRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"ARCHIVE_ON_MERGE_INVALID", "enabled must be true or false", nil)
		return
	}
	snapshot, err := c.Svc.SetArchiveOnMerge(r.Context(), *req.Enabled)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

func (c *SettingsController) setLocalOnly(w http.ResponseWriter, r *http.Request) {
	if c.DataDir == "" {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/local-only")
		return
	}
	var req UpdateLocalOnlyRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"LOCAL_ONLY_INVALID", "enabled must be true or false", nil)
		return
	}
	if err := config.SaveLocalOnly(c.DataDir, *req.Enabled); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *SettingsController) response(snapshot settingssvc.Snapshot) SettingsResponse {
	// Reported so the client can warn that choosing chat narrows which agents are
	// available, instead of letting the user discover it at spawn time.
	chatHarnesses := c.Svc.ChatHarnesses(domain.AllHarnesses)
	names := make([]string, 0, len(chatHarnesses))
	for _, harness := range chatHarnesses {
		names = append(names, string(harness))
	}
	offering := c.Svc.Offering()
	return SettingsResponse{
		DefaultSessionMode:     string(snapshot.DefaultSessionMode),
		HarnessDefaults:        snapshot.HarnessDefaults,
		StandaloneDefault:      snapshot.StandaloneDefault,
		ChatHarnesses:          names,
		Client:                 offering.Client,
		LocalEnabled:           offering.LocalEnabled,
		ChatHibernationEnabled: snapshot.ChatHibernationEnabled,
		VersionRefresh:         snapshot.VersionRefresh,
		ComputerUse:            snapshot.ComputerUse,
		ClaudeInChrome:         claudeInChromeModeToWire(snapshot.ClaudeInChrome),
		CommitAttribution:      snapshot.CommitAttribution,
		MoreArtifacts:          snapshot.MoreArtifacts,
		TestSuite:              snapshot.TestSuite,
		SkillSharing:           snapshot.SkillSharing,
		BrowserScripts:         c.browserScripts(snapshot),
		BackgroundCI:           snapshot.BackgroundCI,
		NotificationsRevamp:    snapshot.NotificationsRevamp,
		NewAgentsHost:          snapshot.NewAgentsHost,
		OrchestratorMode:       snapshot.OrchestratorMode.WithDefault(),
		OrchestratorNotifications: OrchestratorNotificationSettings{
			NeedsYou: snapshot.OrchestratorNotifications.NeedsYou,
			Routines: snapshot.OrchestratorNotifications.Routines,
		},
		SessionRetentionDays: snapshot.SessionRetentionDays,
		CloudEnabled:         offering.CloudEnabled(),
		AccountHandoff:       snapshot.AccountHandoff,
		ArchiveOnMerge:       snapshot.ArchiveOnMerge,
		CloudControlPlaneURL: offering.CloudControlPlaneURL,
		TrackerIntakeEnabled: offering.TrackerIntakeEnabled,
		LocalOnly:            offering.LocalOnly,
		LocalOnlyForced:      offering.LocalOnlyForced,
	}
}

func (c *SettingsController) setHarnessDefault(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/harness-defaults/{agent}")
		return
	}
	var req UpdateHarnessDefaultRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.DisabledModels == nil && req.Permissions == nil && req.DefaultModel == nil && req.DefaultEffort == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "HARNESS_DEFAULT_INVALID", "name at least one of disabledModels, permissions, defaultModel, or defaultEffort; use an empty disabledModels list to offer every model", nil)
		return
	}
	agent := domain.AgentHarness(chi.URLParam(r, "agent"))
	snapshot, err := c.Svc.SetHarnessDefault(r.Context(), agent, settingssvc.HarnessDefaultPatch{
		DisabledModels: req.DisabledModels, Permissions: req.Permissions, DefaultModel: req.DefaultModel, DefaultEffort: req.DefaultEffort,
	})
	if errors.Is(err, settingssvc.ErrUnknownHarness) {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "HARNESS_NOT_FOUND", err.Error(), nil)
		return
	}
	if errors.Is(err, settingssvc.ErrInvalidHarnessDefault) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "HARNESS_DEFAULT_INVALID", err.Error(), nil)
		return
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

func (c *SettingsController) setStandaloneDefault(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/settings/standalone-default")
		return
	}
	var req UpdateStandaloneDefaultRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	snapshot, err := c.Svc.SetStandaloneDefault(r.Context(), domain.StandaloneDefault{
		Agent: domain.AgentHarness(req.Agent), Model: req.Model, Effort: req.Effort,
	})
	if errors.Is(err, settingssvc.ErrUnknownHarness) || errors.Is(err, settingssvc.ErrInvalidStandaloneDefault) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "STANDALONE_DEFAULT_INVALID", err.Error(), nil)
		return
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

func (c *SettingsController) setCommitAttribution(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/commit-attribution")
		return
	}
	var req UpdateCommitAttributionRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"COMMIT_ATTRIBUTION_INVALID", "enabled must be true or false", nil)
		return
	}
	snapshot, err := c.Svc.SetCommitAttribution(r.Context(), *req.Enabled)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

func (c *SettingsController) setTestSuite(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/test-suite")
		return
	}
	var req UpdateTestSuiteRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"TEST_SUITE_INVALID", "enabled must be true or false", nil)
		return
	}
	snapshot, err := c.Svc.SetTestSuite(r.Context(), *req.Enabled)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

func (c *SettingsController) setMoreArtifacts(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/more-artifacts")
		return
	}
	var req UpdateMoreArtifactsRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"MORE_ARTIFACTS_INVALID", "enabled must be true or false", nil)
		return
	}
	snapshot, err := c.Svc.SetMoreArtifacts(r.Context(), *req.Enabled)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

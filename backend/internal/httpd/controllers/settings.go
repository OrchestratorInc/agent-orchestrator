package controllers

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"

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
	SetHarnessDefault(ctx context.Context, agent domain.AgentHarness, value domain.HarnessDefault) (settingssvc.Snapshot, error)
	SetChatHibernationEnabled(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetSkillSharing(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetCanvas(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetVersionRefresh(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetComputerUse(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetCommitAttribution(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
	SetSessionRetentionDays(ctx context.Context, days int) (settingssvc.Snapshot, error)
	SetAccountHandoff(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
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
	// Orchestrators marks each orchestrator's conversation when Orchestrator
	// V2 is turned off; nil leaves the conversations unmarked.
	Orchestrators OrchestratorModeMarker
}

// OrchestratorModeMarker marks, in each project's orchestrator conversation,
// where it went back from Orchestrator V2 to V1.
type OrchestratorModeMarker interface {
	MarkOrchestratorsV1(ctx context.Context)
}

// Register mounts the settings routes.
func (c *SettingsController) Register(r chi.Router) {
	r.Get("/settings", c.get)
	r.Patch("/settings/session-interface", c.setSessionInterface)
	r.Patch("/settings/chat-hibernation", c.setChatHibernation)
	r.Patch("/settings/skill-sharing", c.setSkillSharing)
	r.Patch("/settings/canvas", c.setCanvas)
	r.Patch("/settings/bots-experience", c.setBotsExperience)
	r.Patch("/settings/orchestrator-mode", c.setOrchestratorMode)
	r.Patch("/settings/version-refresh", c.setVersionRefresh)
	r.Patch("/settings/computer-use", c.setComputerUse)
	r.Patch("/settings/commit-attribution", c.setCommitAttribution)
	r.Patch("/settings/session-retention", c.setSessionRetention)
	r.Patch("/settings/account-handoff", c.setAccountHandoff)
	r.Patch("/settings/harness-defaults/{agent}", c.setHarnessDefault)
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

func (c *SettingsController) setCanvas(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/canvas")
		return
	}
	var req UpdateCanvasRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CANVAS_INVALID", "enabled must be true or false", nil)
		return
	}
	snapshot, err := c.Svc.SetCanvas(r.Context(), *req.Enabled)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
}

// BotsExperienceSettings switches the Bots Experience setting. It is separate
// from SettingsService so services that predate bots need not implement it.
type BotsExperienceSettings interface {
	SetBotsExperience(ctx context.Context, enabled bool) (settingssvc.Snapshot, error)
}

// setBotsExperience switches whether the app shows the bot UI. Nothing in the
// daemon is gated on it: the bot routes and the CLI work either way.
func (c *SettingsController) setBotsExperience(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(BotsExperienceSettings)
	if c.Svc == nil || !ok {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/bots-experience")
		return
	}
	var req UpdateBotsExperienceRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"BOTS_EXPERIENCE_INVALID", "enabled must be true or false", nil)
		return
	}
	snapshot, err := svc.SetBotsExperience(r.Context(), *req.Enabled)
	if errors.Is(err, settingssvc.ErrBotsExperienceUnsupported) {
		// The service has the setter but its store cannot save it.
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/settings/bots-experience")
		return
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.response(snapshot))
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
		ChatHarnesses:          names,
		Client:                 offering.Client,
		LocalEnabled:           offering.LocalEnabled,
		ChatHibernationEnabled: snapshot.ChatHibernationEnabled,
		VersionRefresh:         snapshot.VersionRefresh,
		ComputerUse:            snapshot.ComputerUse,
		CommitAttribution:      snapshot.CommitAttribution,
		SkillSharing:           snapshot.SkillSharing,
		Canvas:                 snapshot.Canvas,
		BotsExperience:         snapshot.BotsExperience,
		OrchestratorMode:       snapshot.OrchestratorMode.WithDefault(),
		SessionRetentionDays:   snapshot.SessionRetentionDays,
		CloudEnabled:           offering.CloudEnabled(),
		AccountHandoff:         snapshot.AccountHandoff,
		CloudControlPlaneURL:   offering.CloudControlPlaneURL,
		TrackerIntakeEnabled:   offering.TrackerIntakeEnabled,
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
	if req.DisabledModels == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "HARNESS_DEFAULT_INVALID", "disabledModels is required; use an empty list to offer every model", nil)
		return
	}
	agent := domain.AgentHarness(chi.URLParam(r, "agent"))
	snapshot, err := c.Svc.SetHarnessDefault(r.Context(), agent, domain.HarnessDefault{DisabledModels: *req.DisabledModels})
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

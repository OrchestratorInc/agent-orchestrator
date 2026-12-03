package controllers

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/cloudsuggest"
)

// CloudSuggestionService relays cloud suggestions between agents and the
// desktop app (internal/service/cloudsuggest).
type CloudSuggestionService interface {
	Submit(sessionID, reason string, workers int) (cloudsuggest.Request, error)
	Pending() []cloudsuggest.Request
	Resolve(id, outcome, blockedBy string) (cloudsuggest.Request, error)
	SetReport(report cloudsuggest.Report) error
	Advice(sessionID string, workers int) cloudsuggest.Advice
}

// CloudSuggestionsController serves `ao cloud advise` and `ao cloud suggest`
// to agents, and the matching state and request routes to the desktop app.
// Every route sits under /api/v1/desktop, so the mobile LAN listener never
// serves them; the agent routes also need the calling session's capability,
// so no other local process can raise a suggestion in a session's name.
type CloudSuggestionsController struct {
	Svc          CloudSuggestionService
	Sessions     PaneSessionLookup
	Capabilities SessionCapabilityValidator
}

// CloudAdviceQuery names how many workers the agent is about to start.
type CloudAdviceQuery struct {
	Workers *int64 `query:"workers,omitempty" minimum:"0" maximum:"100" description:"Workers the agent is about to start; 0 or absent for one long task."`
}

// CloudSuggestionSignals is the app's coarse view of this computer.
type CloudSuggestionSignals struct {
	MemoryUsedPct        *int   `json:"memoryUsedPct,omitempty" description:"Memory used, in percent, counted like Activity Monitor on macOS."`
	MemoryPressure       string `json:"memoryPressure,omitempty" enum:"normal,warn,critical" description:"macOS memory pressure level, when reported."`
	OnBattery            *bool  `json:"onBattery,omitempty" description:"Running on battery power."`
	BatteryPct           *int   `json:"batteryPct,omitempty" description:"Battery level, 0 to 100."`
	Charging             *bool  `json:"charging,omitempty" description:"The battery is charging."`
	Thermal              string `json:"thermal,omitempty" enum:"nominal,fair,serious,critical" description:"macOS thermal state."`
	LidClosedKeepAwake   *bool  `json:"lidClosedKeepAwake,omitempty" description:"The user keeps this Mac awake with the lid closed."`
	RunningLocalSessions int    `json:"runningLocalSessions" description:"Local sessions running now."`
	SignedIn             bool   `json:"signedIn" description:"Signed in to Orchestrator Cloud."`
	Entitled             *bool  `json:"entitled,omitempty" description:"The Cloud organization has a plan that runs cloud sessions."`
	FreeCloudMinutesLeft *int   `json:"freeCloudMinutesLeft,omitempty" description:"Free Orchestrator Cloud minutes left, when the organization has a free allowance."`
	Strained             bool   `json:"strained" description:"This computer counts as strained: memory at or over the threshold, or on battery when that counts."`
	StrainMemory         bool   `json:"strainMemory" description:"Memory is at or over the threshold."`
	StrainBattery        bool   `json:"strainBattery" description:"On battery, and running on battery counts as strain."`
}

// CloudSuggestionConfig is the thresholds the app applies and the user's switch.
type CloudSuggestionConfig struct {
	Enabled             bool `json:"enabled" description:"Cloud suggestions are on for the organization."`
	UserEnabled         bool `json:"userEnabled" description:"The user's switch: Suggest Orchestrator Cloud when this Mac is busy."`
	WorkersMin          int  `json:"workersMin"`
	MemoryUsedPct       int  `json:"memoryUsedPct"`
	OnBattery           bool `json:"onBattery"`
	ParallelSessionsMin int  `json:"parallelSessionsMin"`
	LongSessionMinutes  int  `json:"longSessionMinutes"`
	BatteryLowPct       int  `json:"batteryLowPct"`
	SnoozeDays          int  `json:"snoozeDays"`
	MaxPerSession       int  `json:"maxPerSession"`
	RequireGithubRemote bool `json:"requireGithubRemote"`
}

// CloudSuggestionSessionState is the app's verdict for one local session.
type CloudSuggestionSessionState struct {
	SessionID string `json:"sessionId"`
	WouldShow bool   `json:"wouldShow" description:"A suggestion about this session would show if an agent asked now."`
	BlockedBy string `json:"blockedBy,omitempty" description:"The gate that refuses it: user_switch_off, cloud_unavailable, snoozed, session_cap, remote_host, in_cloud, no_github_remote, no_sessions."`
	Showing   string `json:"showing,omitempty" description:"Rule of a suggestion about this session on screen now."`
}

// CloudSuggestionStateRequest is the app's latest state, reported every few seconds while it runs.
type CloudSuggestionStateRequest struct {
	Signals  CloudSuggestionSignals        `json:"signals"`
	Config   CloudSuggestionConfig         `json:"config"`
	Sessions []CloudSuggestionSessionState `json:"sessions"`
}

// CloudSuggestionRequest is an agent's ask to show the suggestion.
type CloudSuggestionRequest struct {
	Reason  string `json:"reason" description:"Why cloud would help, in a short sentence. Shown to the user after it is cut to 140 characters and stripped of links and markup."`
	Workers *int   `json:"workers,omitempty" minimum:"0" maximum:"100" description:"Workers the plan starts; 0 or absent for one long task."`
}

// CloudSuggestionRequestView is a request and what became of it.
type CloudSuggestionRequestView struct {
	ID          string `json:"id"`
	SessionID   string `json:"sessionId"`
	Reason      string `json:"reason" description:"The sanitised reason."`
	Workers     int    `json:"workers"`
	RequestedAt string `json:"requestedAt" format:"date-time"`
	Outcome     string `json:"outcome,omitempty" enum:"shown,accepted,dismissed,snoozed,blocked,expired" description:"Empty while the app has not answered."`
	BlockedBy   string `json:"blockedBy,omitempty" description:"The gate that refused it, when blocked."`
	ResolvedAt  string `json:"resolvedAt,omitempty" format:"date-time"`
}

// CloudSuggestionSubmitResponse answers `ao cloud suggest`.
type CloudSuggestionSubmitResponse struct {
	Request CloudSuggestionRequestView `json:"request"`
	// WouldShow is the app's last verdict for this session; the app decides again when it picks the request up.
	WouldShow bool   `json:"wouldShow" description:"The app's last verdict for this session. It checks every gate again when it picks the request up."`
	BlockedBy string `json:"blockedBy,omitempty" description:"Why it would not show, when it would not."`
}

// CloudAdviceResponse answers `ao cloud advise`.
type CloudAdviceResponse struct {
	SessionID   string                      `json:"sessionId"`
	Available   bool                        `json:"available" description:"The desktop app reported this computer's state recently."`
	ReportedAt  string                      `json:"reportedAt,omitempty" format:"date-time"`
	Recommend   bool                        `json:"recommend" description:"Moving this work to Orchestrator Cloud would help and a suggestion would show: run ao cloud suggest."`
	Reasons     []string                    `json:"reasons" description:"Why it would help: memory_high, on_battery, many_sessions, battery_low."`
	WouldShow   bool                        `json:"wouldShow" description:"A suggestion would show if asked now."`
	BlockedBy   string                      `json:"blockedBy,omitempty" description:"Why a suggestion would not show: app_not_running, unknown_session, or a gate."`
	Showing     string                      `json:"showing,omitempty" description:"Rule of a suggestion about this session on screen now."`
	Signals     *CloudSuggestionSignals     `json:"signals,omitempty"`
	Config      *CloudSuggestionConfig      `json:"config,omitempty"`
	LastRequest *CloudSuggestionRequestView `json:"lastRequest,omitempty" description:"This session's latest request and what the user did with it."`
}

// CloudSuggestionRequestsResponse lists the requests waiting for the app.
type CloudSuggestionRequestsResponse struct {
	Requests []CloudSuggestionRequestView `json:"requests"`
}

// CloudSuggestionRequestIDParam names a request.
type CloudSuggestionRequestIDParam struct {
	RequestID string `path:"requestId"`
}

// CloudSuggestionOutcomeRequest records what became of a request.
type CloudSuggestionOutcomeRequest struct {
	Outcome   string `json:"outcome" enum:"shown,accepted,dismissed,snoozed,blocked,expired"`
	BlockedBy string `json:"blockedBy,omitempty" description:"The gate that refused it, for blocked."`
}

// Register mounts the routes.
func (c *CloudSuggestionsController) Register(r chi.Router) {
	r.Get("/desktop/cloud-suggestions/sessions/{sessionId}/advice", c.advice)
	r.Post("/desktop/cloud-suggestions/sessions/{sessionId}/requests", c.submit)
	r.Put("/desktop/cloud-suggestions/state", c.setState)
	r.Get("/desktop/cloud-suggestions/requests", c.pending)
	r.Post("/desktop/cloud-suggestions/requests/{requestId}/outcome", c.resolve)
}

func (c *CloudSuggestionsController) authorize(w http.ResponseWriter, r *http.Request, sessionID domain.SessionID) bool {
	if c.Sessions == nil || c.Capabilities == nil {
		apispec.NotImplemented(w, r, r.Method, r.URL.Path)
		return false
	}
	sess, err := c.Sessions.Get(r.Context(), sessionID)
	if err != nil {
		envelope.WriteError(w, r, err)
		return false
	}
	if sess.IsTerminated {
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "SESSION_TERMINATED", "Session is terminated", nil)
		return false
	}
	if !c.Capabilities.Valid(sessionID, strings.TrimSpace(r.Header.Get(browserCapabilityHeader)), sess.Metadata.BrowserCapabilityVerifier) {
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "CLOUD_SUGGESTION_CAPABILITY_INVALID",
			"Cloud suggestions need the owning session's capability; run ao cloud from inside that session", nil)
		return false
	}
	return true
}

func (c *CloudSuggestionsController) advice(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/desktop/cloud-suggestions/sessions/{sessionId}/advice")
		return
	}
	sessionID := chi.URLParam(r, "sessionId")
	workers := 0
	if raw := r.URL.Query().Get("workers"); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 0 || parsed > cloudsuggest.MaxWorkers {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_WORKERS", "workers must be between 0 and 100", nil)
			return
		}
		workers = parsed
	}
	if !c.authorize(w, r, domain.SessionID(sessionID)) {
		return
	}
	advice := c.Svc.Advice(sessionID, workers)
	envelope.WriteJSON(w, http.StatusOK, cloudAdviceView(sessionID, advice))
}

func (c *CloudSuggestionsController) submit(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/desktop/cloud-suggestions/sessions/{sessionId}/requests")
		return
	}
	sessionID := chi.URLParam(r, "sessionId")
	if !c.authorize(w, r, domain.SessionID(sessionID)) {
		return
	}
	var in CloudSuggestionRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	workers := 0
	if in.Workers != nil {
		workers = *in.Workers
	}
	req, err := c.Svc.Submit(sessionID, in.Reason, workers)
	switch {
	case errors.Is(err, cloudsuggest.ErrReasonRequired):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "REASON_REQUIRED", "Pass a short reason, in words", nil)
		return
	case errors.Is(err, cloudsuggest.ErrInvalidWorkers):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_WORKERS", "workers must be between 0 and 100", nil)
		return
	case err != nil:
		envelope.WriteError(w, r, err)
		return
	}
	advice := c.Svc.Advice(sessionID, workers)
	envelope.WriteJSON(w, http.StatusAccepted, CloudSuggestionSubmitResponse{
		Request:   cloudRequestView(req),
		WouldShow: advice.WouldShow,
		BlockedBy: advice.BlockedBy,
	})
}

func (c *CloudSuggestionsController) setState(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPut, "/api/v1/desktop/cloud-suggestions/state")
		return
	}
	var in CloudSuggestionStateRequest
	// A real report is a few kilobytes; the app must not be able to make the
	// daemon hold an unbounded blob.
	r.Body = http.MaxBytesReader(w, r.Body, 256<<10)
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if err := c.Svc.SetReport(cloudReport(in)); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_CLOUD_SUGGESTION_STATE", "The state report could not be read", nil)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *CloudSuggestionsController) pending(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/desktop/cloud-suggestions/requests")
		return
	}
	pending := c.Svc.Pending()
	views := make([]CloudSuggestionRequestView, 0, len(pending))
	for _, req := range pending {
		views = append(views, cloudRequestView(req))
	}
	envelope.WriteJSON(w, http.StatusOK, CloudSuggestionRequestsResponse{Requests: views})
}

func (c *CloudSuggestionsController) resolve(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/desktop/cloud-suggestions/requests/{requestId}/outcome")
		return
	}
	var in CloudSuggestionOutcomeRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	req, err := c.Svc.Resolve(chi.URLParam(r, "requestId"), in.Outcome, in.BlockedBy)
	switch {
	case errors.Is(err, cloudsuggest.ErrInvalidOutcome):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_OUTCOME", "Unknown outcome", nil)
		return
	case errors.Is(err, cloudsuggest.ErrUnknownRequest):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "CLOUD_SUGGESTION_NOT_FOUND", "No such cloud suggestion request", nil)
		return
	case err != nil:
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, cloudRequestView(req))
}

func cloudTime(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339Nano)
}

func cloudRequestView(req cloudsuggest.Request) CloudSuggestionRequestView {
	return CloudSuggestionRequestView{
		ID:          req.ID,
		SessionID:   req.SessionID,
		Reason:      req.Reason,
		Workers:     req.Workers,
		RequestedAt: cloudTime(req.RequestedAt),
		Outcome:     req.Outcome,
		BlockedBy:   req.BlockedBy,
		ResolvedAt:  cloudTime(req.ResolvedAt),
	}
}

func cloudAdviceView(sessionID string, advice cloudsuggest.Advice) CloudAdviceResponse {
	out := CloudAdviceResponse{
		SessionID:  sessionID,
		Available:  advice.Available,
		ReportedAt: cloudTime(advice.ReportedAt),
		Recommend:  advice.Recommend,
		Reasons:    advice.Reasons,
		WouldShow:  advice.WouldShow,
		BlockedBy:  advice.BlockedBy,
		Showing:    advice.Showing,
	}
	if out.Reasons == nil {
		out.Reasons = []string{}
	}
	if advice.Signals != nil {
		signals := CloudSuggestionSignals(*advice.Signals)
		out.Signals = &signals
	}
	if advice.Config != nil {
		config := CloudSuggestionConfig(*advice.Config)
		out.Config = &config
	}
	if advice.LastRequest != nil {
		last := cloudRequestView(*advice.LastRequest)
		out.LastRequest = &last
	}
	return out
}

func cloudReport(in CloudSuggestionStateRequest) cloudsuggest.Report {
	sessions := make([]cloudsuggest.SessionState, 0, len(in.Sessions))
	for _, s := range in.Sessions {
		sessions = append(sessions, cloudsuggest.SessionState(s))
	}
	return cloudsuggest.Report{
		Signals:  cloudsuggest.Signals(in.Signals),
		Config:   cloudsuggest.Config(in.Config),
		Sessions: sessions,
	}
}

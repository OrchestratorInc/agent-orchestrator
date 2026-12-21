package controllers

import (
	"context"
	"net/http"
	"os"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/computeruse"
)

// ComputerUse is the controller-facing contract for the Cua Driver integration.
type ComputerUse interface {
	Status(ctx context.Context) (computeruse.Status, error)
	SummaryStatus(ctx context.Context) computeruse.Status
	StartDaemon(ctx context.Context) (computeruse.Status, error)
	GrantPermissions(ctx context.Context) (computeruse.Status, error)
	Doctor(ctx context.Context) (string, error)
	AgentTools(ctx context.Context) ([]computeruse.AgentTool, error)
	Call(ctx context.Context, request computeruse.CallRequest) (computeruse.CallResult, error)

	RemoteSettings(ctx context.Context) (computeruse.RemoteSettings, error)
	SetRemoteDevice(ctx context.Context, deviceID string, on bool) (computeruse.RemoteSettings, error)
	ClearRemoteTarget(ctx context.Context) (computeruse.RemoteSettings, error)
	UpdateRemoteTarget(ctx context.Context, hostID, url, credential string) (computeruse.RemoteSettings, error)
	RemoteOffer(ctx context.Context) (computeruse.RemoteOffer, error)
	RemoteAgentTools(ctx context.Context, deviceID, name, hostID string) ([]computeruse.AgentTool, error)
	ServeRemoteCall(ctx context.Context, request computeruse.RemoteCallRequest) (computeruse.RemoteCallResult, error)
	LentAgentTools(ctx context.Context) ([]computeruse.AgentTool, error)
	ServeLentCall(ctx context.Context, hostID string, request computeruse.RemoteCallRequest) (computeruse.RemoteCallResult, error)
	SessionTarget(ctx context.Context, sessionID string) (string, error)

	Timeline(ctx context.Context, sessionID string) ([]computeruse.TimelineEntry, error)
	ScreenshotPath(ctx context.Context, sessionID, name string) (string, error)

	EngineConfig(ctx context.Context) (computeruse.EngineConfigView, error)
	UpdateEngineConfig(ctx context.Context, patch computeruse.UpdateEngineConfigRequest) (computeruse.EngineConfigView, error)
	Metrics(ctx context.Context) (computeruse.MetricsSummary, error)
	RunTask(ctx context.Context, req computeruse.TaskRequest) (computeruse.TaskResult, error)
	ActiveSessions(ctx context.Context) ([]computeruse.SessionSnapshot, error)
	StopSession(ctx context.Context, sessionID, reason string) (computeruse.StopSessionResponse, error)
	ServeWebSocket(w http.ResponseWriter, r *http.Request)
}

// ComputerUseController owns the /computer-use routes behind Settings and the
// computer-use tools, and the /remote-computer-use routes agents on the user's
// other computers call. /computer-use is loopback-only; /remote-computer-use is
// also served, authenticated, on the remote-host listener, and refuses every
// call until the user lets other computers use this one.
type ComputerUseController struct {
	Svc ComputerUse
	// DeviceName names a paired device by ID. A call that a device token
	// authenticated is shown under that name, not the one in its body.
	DeviceName func(id string) (string, bool)
}

// Register mounts the computer-use routes on the supplied router.
func (c *ComputerUseController) Register(r chi.Router) {
	r.Get("/computer-use/status", c.status)
	r.Post("/computer-use/daemon/start", c.startDaemon)
	r.Post("/computer-use/permissions/grant", c.grantPermissions)
	r.Get("/computer-use/doctor", c.doctor)
	r.Get("/computer-use/agent-tools", c.agentTools)
	r.Post("/computer-use/call", c.call)
	r.Get("/computer-use/remote", c.remoteSettings)
	r.Put("/computer-use/remote/devices/{deviceId}", c.setRemoteDevice)
	r.Delete("/computer-use/remote/target", c.clearRemoteTarget)
	r.Patch("/computer-use/remote/target", c.updateRemoteTarget)
	r.Get("/computer-use/lent/tools", c.lentAgentTools)
	r.Post("/computer-use/lent/call", c.lentCall)
	r.Get("/computer-use/sessions/{sessionId}/timeline", c.timeline)
	r.Get("/computer-use/sessions/{sessionId}/target", c.sessionTarget)
	r.Get("/computer-use/sessions/{sessionId}/screenshots/{name}", c.screenshot)
	r.Get("/computer-use/config", c.engineConfig)
	r.Patch("/computer-use/config", c.updateEngineConfig)
	r.Get("/computer-use/metrics", c.metrics)
	r.Post("/computer-use/tasks", c.runTask)
	r.Get("/computer-use/sessions", c.activeSessions)
	r.Post("/computer-use/sessions/{sessionId}/stop", c.stopSession)
	r.Get("/computer-use/ws", c.ws)

	r.Get("/remote-computer-use/status", c.remoteOffer)
	r.Get("/remote-computer-use/agent-tools", c.remoteAgentTools)
	r.Post("/remote-computer-use/call", c.remoteCall)
}

func (c *ComputerUseController) status(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/computer-use/status")
		return
	}
	if r.URL.Query().Get("summary") == "true" {
		writeComputerUse(w, r, http.StatusOK)(c.Svc.SummaryStatus(r.Context()), nil)
		return
	}
	writeComputerUse(w, r, http.StatusOK)(c.Svc.Status(r.Context()))
}

func (c *ComputerUseController) startDaemon(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/computer-use/daemon/start")
		return
	}
	writeComputerUse(w, r, http.StatusOK)(c.Svc.StartDaemon(r.Context()))
}

func (c *ComputerUseController) grantPermissions(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/computer-use/permissions/grant")
		return
	}
	writeComputerUse(w, r, http.StatusAccepted)(c.Svc.GrantPermissions(r.Context()))
}

func (c *ComputerUseController) doctor(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/computer-use/doctor")
		return
	}
	report, err := c.Svc.Doctor(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ComputerUseDoctorResponse{Report: report})
}

func (c *ComputerUseController) agentTools(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/computer-use/agent-tools")
		return
	}
	tools, err := c.Svc.AgentTools(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ComputerUseAgentToolsResponse{Tools: tools})
}

func (c *ComputerUseController) call(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/computer-use/call")
		return
	}
	var request computeruse.CallRequest
	if err := decodeJSONStrict(r, &request); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_COMPUTER_USE_CALL", "invalid computer-use call", nil)
		return
	}
	result, err := c.Svc.Call(r.Context(), request)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, result)
}

func (c *ComputerUseController) remoteSettings(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/computer-use/remote")
		return
	}
	writeRemoteSettings(w, r)(c.Svc.RemoteSettings(r.Context()))
}

func (c *ComputerUseController) setRemoteDevice(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/computer-use/remote/devices/{deviceId}")
		return
	}
	var request UpdateComputerUseRemoteDeviceRequest
	if err := decodeJSONStrict(r, &request); err != nil || request.On == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "COMPUTER_USE_REMOTE_INVALID", "on must be true or false", nil)
		return
	}
	writeRemoteSettings(w, r)(c.Svc.SetRemoteDevice(r.Context(), chi.URLParam(r, "deviceId"), *request.On))
}

func (c *ComputerUseController) clearRemoteTarget(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "DELETE", "/api/v1/computer-use/remote/target")
		return
	}
	writeRemoteSettings(w, r)(c.Svc.ClearRemoteTarget(r.Context()))
}

func (c *ComputerUseController) updateRemoteTarget(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/computer-use/remote/target")
		return
	}
	var request UpdateComputerUseRemoteTargetRequest
	if err := decodeJSONStrict(r, &request); err != nil || request.HostID == "" || request.URL == "" || request.Credential == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "COMPUTER_USE_REMOTE_INVALID", "hostId, url and credential are required", nil)
		return
	}
	writeRemoteSettings(w, r)(c.Svc.UpdateRemoteTarget(r.Context(), request.HostID, request.URL, request.Credential))
}

func (c *ComputerUseController) remoteOffer(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/remote-computer-use/status")
		return
	}
	offer, err := c.Svc.RemoteOffer(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, offer)
}

func (c *ComputerUseController) remoteAgentTools(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/remote-computer-use/agent-tools")
		return
	}
	if !remoteDeviceCaller(w, r) {
		return
	}
	credential := requestscope.CredentialFrom(r.Context())
	tools, err := c.Svc.RemoteAgentTools(r.Context(), credential.DeviceID, c.deviceName(credential.DeviceID), r.URL.Query().Get("callerHostId"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ComputerUseAgentToolsResponse{Tools: tools})
}

func (c *ComputerUseController) remoteCall(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/remote-computer-use/call")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, computeruse.MaxRemoteCallBodyBytes)
	var request RemoteComputerUseCallRequest
	if err := decodeJSONStrict(r, &request); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_COMPUTER_USE_CALL", "invalid computer-use call", nil)
		return
	}
	if !remoteDeviceCaller(w, r) {
		return
	}
	// The calling computer is the paired device that authenticated: its ID
	// keys its activity and screenshots, and its registered name is shown, so
	// a caller cannot pass for another or crowd the activity list.
	credential := requestscope.CredentialFrom(r.Context())
	request.Caller = credential.DeviceID
	if name := c.deviceName(credential.DeviceID); name != "" {
		request.CallerName = name
	}
	result, err := c.Svc.ServeRemoteCall(r.Context(), request)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, result)
}

func (c *ComputerUseController) lentAgentTools(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/computer-use/lent/tools")
		return
	}
	tools, err := c.Svc.LentAgentTools(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ComputerUseAgentToolsResponse{Tools: tools})
}

func (c *ComputerUseController) lentCall(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/computer-use/lent/call")
		return
	}
	hostID := r.URL.Query().Get("hostId")
	r.Body = http.MaxBytesReader(w, r.Body, computeruse.MaxRemoteCallBodyBytes)
	var request RemoteComputerUseCallRequest
	if err := decodeJSONStrict(r, &request); err != nil || hostID == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_COMPUTER_USE_CALL", "invalid computer-use call", nil)
		return
	}
	result, err := c.Svc.ServeLentCall(r.Context(), hostID, request)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, result)
}

func (c *ComputerUseController) deviceName(deviceID string) string {
	if c.DeviceName == nil {
		return ""
	}
	name, _ := c.DeviceName(deviceID)
	return name
}

// errRemoteDeviceRequired refuses a computer-use call that a pairing
// password, the account token, or no credential authenticated.
var errRemoteDeviceRequired = apierr.Forbidden("COMPUTER_USE_REMOTE_DEVICE_REQUIRED",
	"Only a computer paired with this one as a device can use it for computer use. Connections with the pairing password or through the account cannot.")

// remoteDeviceCaller lets a call to /remote-computer-use through only when a
// paired device's token authenticated it: the pairing password and the
// account token travel in plain HTTP on a local network and grant the whole
// remote-host API, so they must not also drive this computer's desktop.
func remoteDeviceCaller(w http.ResponseWriter, r *http.Request) bool {
	credential := requestscope.CredentialFrom(r.Context())
	if credential.Kind == requestscope.CredentialDevice && credential.DeviceID != "" {
		return true
	}
	envelope.WriteError(w, r, errRemoteDeviceRequired)
	return false
}

func (c *ComputerUseController) timeline(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/computer-use/sessions/{sessionId}/timeline")
		return
	}
	entries, err := c.Svc.Timeline(r.Context(), chi.URLParam(r, "sessionId"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ComputerUseTimelineResponse{Entries: entries})
}

// sessionTarget reports where one session's computer-use calls run, which
// can differ from where computer use runs now for a session that started earlier.
func (c *ComputerUseController) sessionTarget(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/computer-use/sessions/{sessionId}/target")
		return
	}
	target, err := c.Svc.SessionTarget(r.Context(), chi.URLParam(r, "sessionId"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ComputerUseSessionTargetResponse{Target: target})
}

// screenshot serves one saved screenshot. A name is never reused, so the
// response may be cached for good.
func (c *ComputerUseController) screenshot(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/computer-use/sessions/{sessionId}/screenshots/{name}")
		return
	}
	name := chi.URLParam(r, "name")
	path, err := c.Svc.ScreenshotPath(r.Context(), chi.URLParam(r, "sessionId"), name)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	file, err := os.Open(path)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "COMPUTER_USE_SCREENSHOT_NOT_FOUND", "The screenshot is no longer available.", nil)
		return
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, name, info.ModTime(), file)
}

func writeRemoteSettings(w http.ResponseWriter, r *http.Request) func(computeruse.RemoteSettings, error) {
	return func(settings computeruse.RemoteSettings, err error) {
		if err != nil {
			envelope.WriteError(w, r, err)
			return
		}
		envelope.WriteJSON(w, http.StatusOK, settings)
	}
}

func writeComputerUse(w http.ResponseWriter, r *http.Request, okStatus int) func(computeruse.Status, error) {
	return func(status computeruse.Status, err error) {
		if err != nil {
			envelope.WriteError(w, r, err)
			return
		}
		envelope.WriteJSON(w, okStatus, status)
	}
}

func (c *ComputerUseController) engineConfig(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/computer-use/config")
		return
	}
	cfg, err := c.Svc.EngineConfig(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, cfg)
}

func (c *ComputerUseController) updateEngineConfig(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/computer-use/config")
		return
	}
	var req UpdateComputerUseEngineConfigRequest
	if err := decodeJSONStrict(r, &req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_COMPUTER_USE_CONFIG", "invalid computer-use engine config", nil)
		return
	}
	cfg, err := c.Svc.UpdateEngineConfig(r.Context(), req)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, cfg)
}

func (c *ComputerUseController) metrics(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/computer-use/metrics")
		return
	}
	summary, err := c.Svc.Metrics(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, summary)
}

func (c *ComputerUseController) runTask(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/computer-use/tasks")
		return
	}
	var req ComputerUseTaskRequest
	if err := decodeJSONStrict(r, &req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_COMPUTER_USE_TASK", "invalid computer-use task request", nil)
		return
	}
	res, err := c.Svc.RunTask(r.Context(), req)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, res)
}

func (c *ComputerUseController) activeSessions(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/computer-use/sessions")
		return
	}
	sessions, err := c.Svc.ActiveSessions(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ComputerUseSessionsResponse{Sessions: sessions})
}

func (c *ComputerUseController) stopSession(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/computer-use/sessions/{sessionId}/stop")
		return
	}
	var req ComputerUseStopSessionRequest
	if r.Body != nil && r.ContentLength != 0 {
		_ = decodeJSONStrict(r, &req)
	}
	res, err := c.Svc.StopSession(r.Context(), chi.URLParam(r, "sessionId"), req.Reason)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, res)
}

func (c *ComputerUseController) ws(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/computer-use/ws")
		return
	}
	c.Svc.ServeWebSocket(w, r)
}

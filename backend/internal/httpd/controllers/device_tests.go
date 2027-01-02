package controllers

import (
	"encoding/json"
	"io"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/devicetest"
)

type DeviceTestsController struct {
	Runner *devicetest.Runner
}

func (c *DeviceTestsController) Register(r chi.Router) {
	r.Post("/device-tests", c.handle)
}

type deviceTestAction struct {
	Action    string `json:"action"`
	RequestID string `json:"requestId"`
}

type cancelResponse struct {
	Cancelled bool               `json:"cancelled"`
	Running   *bool              `json:"running,omitempty"`
	Result    *devicetest.Result `json:"result,omitempty"`
}

func (c *DeviceTestsController) handle(w http.ResponseWriter, r *http.Request) {
	if c.Runner == nil {
		envelope.WriteAPIError(w, r, http.StatusNotImplemented, "error", "not_implemented", "Device testing is not available on this host.", nil)
		return
	}

	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64*1024))
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "error", "bad_request", "Request body too large.", nil)
		return
	}

	if len(body) == 0 || string(body) == "null" {
		c.poll(w, r)
		return
	}

	var action deviceTestAction
	if err := json.Unmarshal(body, &action); err == nil && action.Action == "cancel" {
		if action.RequestID == "" {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "error", "bad_request", "Missing requestId for cancel.", nil)
			return
		}
		c.Runner.CancelTest(action.RequestID)
		status, err := c.Runner.PollTest(r.Context(), action.RequestID)
		if err != nil {
			envelope.WriteJSON(w, http.StatusOK, cancelResponse{Cancelled: true})
			return
		}
		resp := cancelResponse{
			Cancelled: true,
			Running:   &status.Running,
			Result:    status.Result,
		}
		envelope.WriteJSON(w, http.StatusOK, resp)
		return
	}

	var req devicetest.StartRequest
	if err := json.Unmarshal(body, &req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "error", "bad_request", "Invalid request body.", nil)
		return
	}
	if req.RequestID == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "error", "bad_request", "Missing requestId.", nil)
		return
	}

	status, err := c.Runner.StartTest(r.Context(), req)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}

	code := http.StatusAccepted
	if status.Result != nil {
		code = http.StatusOK
	}
	envelope.WriteJSON(w, code, status)
}

func (c *DeviceTestsController) poll(w http.ResponseWriter, r *http.Request) {
	requestID := r.URL.Query().Get("requestId")
	if requestID == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "error", "bad_request", "Missing requestId query parameter.", nil)
		return
	}

	status, err := c.Runner.PollTest(r.Context(), requestID)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}

	code := http.StatusAccepted
	if status.Result != nil {
		code = http.StatusOK
	}
	envelope.WriteJSON(w, code, status)
}

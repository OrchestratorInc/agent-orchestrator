package controllers

import (
	"context"
	"encoding/json"
	"io"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
)

type DeviceTestRunner interface {
	StartTest(ctx context.Context, req DeviceTestStartRequest) (DeviceTestStatus, error)
	PollTest(ctx context.Context, requestID string) (DeviceTestStatus, error)
}

type DeviceTestStartRequest struct {
	RequestID   string `json:"requestId"`
	Platform    string `json:"platform"`
	BuildRef    string `json:"buildRef"`
	TestPlan    string `json:"testPlan"`
	DataCapture string `json:"dataCapture"`
	DeviceID    string `json:"deviceId"`
}

type DeviceTestResult struct {
	Passed    bool              `json:"passed"`
	Summary   string            `json:"summary"`
	Logs      string            `json:"logs,omitempty"`
	Artifacts []string          `json:"artifacts,omitempty"`
	Metrics   map[string]string `json:"metrics,omitempty"`
}

type DeviceTestStatus struct {
	Running bool              `json:"running"`
	Result  *DeviceTestResult `json:"result,omitempty"`
}

type DeviceTestsController struct {
	Runner DeviceTestRunner
}

func (c *DeviceTestsController) Register(r chi.Router) {
	r.Post("/device-tests", c.handle)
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

	var req DeviceTestStartRequest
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

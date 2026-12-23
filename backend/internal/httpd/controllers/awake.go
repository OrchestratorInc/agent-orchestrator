package controllers

import (
	"context"
	"encoding/json"
	"io"
	"net/http"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	awakesvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/awake"
)

// AwakeService defines loopback-only desktop wake operations.
type AwakeService interface {
	Status() domain.AwakeState
	Start(context.Context, domain.StartAwakeRequest) error
	StopAll(context.Context) error
	Resume(context.Context) error
}

// AwakeController serves desktop wake routes.
type AwakeController struct{ Svc AwakeService }

func (c *AwakeController) fail(w http.ResponseWriter, r *http.Request, err error) {
	status := http.StatusInternalServerError
	kind := "internal"
	if errors.Is(err, awakesvc.ErrValidation) {
		status = http.StatusBadRequest
		kind = "invalid_request"
	}
	envelope.WriteAPIError(w, r, status, kind, "AWAKE", err.Error(), nil)
}
func (c *AwakeController) available(w http.ResponseWriter, r *http.Request) bool {
	if c.Svc != nil {
		return true
	}
	envelope.WriteAPIError(w, r, http.StatusNotImplemented, "not_implemented", "AWAKE", "Stay Awake is not available in this daemon", nil)
	return false
}
func (c *AwakeController) decode(w http.ResponseWriter, r *http.Request, value any) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 65536))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "invalid_request", "AWAKE", "invalid Stay Awake request", nil)
		return false
	}
	if decoder.Decode(new(any)) != io.EOF {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "invalid_request", "AWAKE", "expected one Stay Awake request", nil)
		return false
	}
	return true
}
func (c *AwakeController) reply(w http.ResponseWriter, r *http.Request, err error) {
	if err != nil {
		c.fail(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.Svc.Status())
}

// Status returns current wake state.
func (c *AwakeController) Status(w http.ResponseWriter, r *http.Request) {
	if c.available(w, r) {
		c.reply(w, r, nil)
	}
}

// Start starts a wake request.
func (c *AwakeController) Start(w http.ResponseWriter, r *http.Request) {
	if !c.available(w, r) {
		return
	}
	var body domain.StartAwakeRequest
	if c.decode(w, r, &body) {
		c.reply(w, r, c.Svc.Start(r.Context(), body))
	}
}

// Stop releases this adapter's wake ownership.
func (c *AwakeController) Stop(w http.ResponseWriter, r *http.Request) {
	if c.available(w, r) {
		c.reply(w, r, c.Svc.StopAll(r.Context()))
	}
}

// Resume checks fresh host readings before clearing a safety stop.
func (c *AwakeController) Resume(w http.ResponseWriter, r *http.Request) {
	if c.available(w, r) {
		c.reply(w, r, c.Svc.Resume(r.Context()))
	}
}

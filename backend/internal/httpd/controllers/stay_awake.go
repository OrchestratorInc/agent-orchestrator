package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
)

// AwakeHold is the saved wake choice Connect Mobile keeps.
type AwakeHold interface {
	AwakeHoldStatus() KeepAwakeStatus
	SetAwakeHold(on, lidClosed bool) error
}

// StayAwakeController serves one switch over both owners that keep this computer awake.
type StayAwakeController struct {
	Awake AwakeService
	Hold  AwakeHold
}

// StayAwakeResponse is the state of the Stay Awake switch.
type StayAwakeResponse struct {
	Supported    bool   `json:"supported"`
	On           bool   `json:"on"`
	Active       bool   `json:"active"`
	PauseReason  string `json:"pauseReason,omitempty" enum:"low_battery,critical_heat,battery_unknown"`
	NeedsLidOpen bool   `json:"needsLidOpen"`
}

// SetStayAwakeRequest is the body of PUT /api/v1/stay-awake.
type SetStayAwakeRequest struct {
	On *bool `json:"on" required:"true"`
}

const (
	lidSettleTimeout = 4 * time.Second // the wake helper scans every two seconds
	lidSettlePoll    = 200 * time.Millisecond
)

func (c *StayAwakeController) state() StayAwakeResponse {
	if c.Hold == nil {
		return StayAwakeResponse{}
	}
	hold := c.Hold.AwakeHoldStatus()
	if !hold.Supported {
		return StayAwakeResponse{}
	}
	res := StayAwakeResponse{Supported: true, On: hold.Enabled || hold.Active, Active: hold.Active, PauseReason: hold.PauseReason}
	lid := hold.LidActive
	if c.Awake != nil {
		desktop := c.Awake.Status()
		for _, session := range desktop.Sessions {
			res.On = res.On || session.EndedAt == nil
		}
		res.On = res.On || desktop.Active
		res.Active = res.Active || desktop.Active
		lid = lid || desktop.LidActive
		if res.PauseReason == "" && desktop.Paused {
			switch desktop.Reason {
			case "low_battery", "critical_heat", "battery_unknown":
				res.PauseReason = desktop.Reason
			}
		}
	}
	if !res.On || res.Active {
		res.PauseReason = ""
	}
	res.NeedsLidOpen = res.Active && hold.HasBattery && !lid
	return res
}

// Get returns the state of the Stay Awake switch.
func (c *StayAwakeController) Get(w http.ResponseWriter, _ *http.Request) {
	envelope.WriteJSON(w, http.StatusOK, c.state())
}

// Set turns Stay Awake on or off.
func (c *StayAwakeController) Set(w http.ResponseWriter, r *http.Request) {
	var body SetStayAwakeRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&body); err != nil || body.On == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "invalid_request", "STAY_AWAKE", "invalid Stay Awake request", nil)
		return
	}
	if c.Hold == nil || !c.Hold.AwakeHoldStatus().Supported {
		envelope.WriteAPIError(w, r, http.StatusNotImplemented, "not_implemented", "STAY_AWAKE_UNSUPPORTED", "Stay Awake needs a Mac", nil)
		return
	}
	// A phone may disconnect right after the tap.
	ctx := context.WithoutCancel(r.Context())
	var err error
	if *body.On {
		err = c.turnOn()
	} else {
		err = c.turnOff(ctx)
	}
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "STAY_AWAKE", err.Error(), nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.state())
}

func (c *StayAwakeController) turnOn() error {
	if !c.Hold.AwakeHoldStatus().LidSupported {
		return c.Hold.SetAwakeHold(true, false)
	}
	if err := c.Hold.SetAwakeHold(true, true); err != nil {
		return c.Hold.SetAwakeHold(true, false)
	}
	for deadline := time.Now().Add(lidSettleTimeout); time.Now().Before(deadline); time.Sleep(lidSettlePoll) {
		hold := c.Hold.AwakeHoldStatus()
		if hold.LidActive || (hold.LidReason != "" && hold.LidReason != "starting" && hold.LidReason != "helper_unavailable") {
			break
		}
	}
	return nil
}

func (c *StayAwakeController) turnOff(ctx context.Context) error {
	var desktop error
	if c.Awake != nil {
		desktop = c.Awake.StopAll(ctx)
	}
	return errors.Join(desktop, c.Hold.SetAwakeHold(false, false))
}

package controllers

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentexit"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/resourcestop"
)

// ResourceStopService knows which local agents stopped because this computer ran out of disk space or memory.
type ResourceStopService interface {
	// Settled waits, within ctx, for the exits already reported to be judged.
	Settled(ctx context.Context)
	List() ([]resourcestop.Stop, resourcestop.Disk)
	Dismiss(id domain.SessionID)
	ObserveExit(ctx context.Context, r agentexit.Report)
}

// settleLimit is how long a list waits for exits still being judged.
const settleLimit = 2 * time.Second

// ResourceStopsController serves those stops to the desktop app, and takes the exit reports they are found from.
// Every route sits under /api/v1/desktop, so the mobile LAN listener never serves them.
type ResourceStopsController struct {
	Svc ResourceStopService
}

// ResourceStop is one agent that stopped because the computer ran out of something.
type ResourceStop struct {
	SessionID string `json:"sessionId"`
	ProjectID string `json:"projectId,omitempty"`
	Name      string `json:"name,omitempty" description:"The session's name when it stopped."`
	Cause     string `json:"cause" enum:"out_of_disk,out_of_memory"`
	StoppedAt string `json:"stoppedAt" format:"date-time"`
}

// ResourceDisk is the volume with the least room among those local agents use.
type ResourceDisk struct {
	FreeBytes  int64 `json:"freeBytes" description:"What a program can still write, counting space the system frees by itself."`
	TotalBytes int64 `json:"totalBytes"`
}

// ResourceStopsResponse lists the stops to show, oldest first.
type ResourceStopsResponse struct {
	Stops []ResourceStop `json:"stops"`
	Disk  *ResourceDisk  `json:"disk,omitempty" description:"Absent when free space could not be read."`
}

// AgentExitRequest is how an agent process ended, sent by the helper that ran it.
type AgentExitRequest struct {
	SessionID      string `json:"sessionId"`
	LaunchID       string `json:"launchId,omitempty" description:"The terminal launch that ended; absent for a chat."`
	ExitCode       int64  `json:"exitCode"`
	Signal         int    `json:"signal,omitempty" description:"The Unix signal that ended it."`
	Output         string `json:"output,omitempty" description:"The end of the process's error output."`
	MemoryCritical bool   `json:"memoryCritical,omitempty" description:"Memory was critical just after the exit."`
	At             string `json:"at" format:"date-time"`
}

// Register mounts the routes.
func (c *ResourceStopsController) Register(r chi.Router) {
	r.Get("/desktop/resource-stops", c.list)
	r.Delete("/desktop/resource-stops/{sessionId}", c.dismiss)
	r.Post("/desktop/resource-stops/exits", c.exit)
}

func (c *ResourceStopsController) list(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/desktop/resource-stops")
		return
	}
	// The app asks this before it starts a stopped agent again: an exit reported a moment ago must count.
	settle, cancel := context.WithTimeout(r.Context(), settleLimit)
	defer cancel()
	c.Svc.Settled(settle)
	stops, disk := c.Svc.List()
	out := ResourceStopsResponse{Stops: make([]ResourceStop, 0, len(stops))}
	for _, stop := range stops {
		out.Stops = append(out.Stops, ResourceStop{
			SessionID: string(stop.SessionID), ProjectID: string(stop.ProjectID), Name: stop.Name,
			Cause: string(stop.Cause), StoppedAt: cloudTime(stop.At),
		})
	}
	if disk.TotalBytes > 0 {
		out.Disk = &ResourceDisk{FreeBytes: int64(disk.FreeBytes), TotalBytes: int64(disk.TotalBytes)} //nolint:gosec // volume sizes fit an int64.
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *ResourceStopsController) dismiss(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodDelete, "/api/v1/desktop/resource-stops/{sessionId}")
		return
	}
	c.Svc.Dismiss(sessionID(r))
	w.WriteHeader(http.StatusNoContent)
}

func (c *ResourceStopsController) exit(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/desktop/resource-stops/exits")
		return
	}
	var in agentexit.Report
	r.Body = http.MaxBytesReader(w, r.Body, 8*agentexit.MaxOutput)
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if strings.TrimSpace(in.SessionID) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "SESSION_ID_REQUIRED", "sessionId is required", nil)
		return
	}
	c.Svc.ObserveExit(r.Context(), in)
	w.WriteHeader(http.StatusNoContent)
}

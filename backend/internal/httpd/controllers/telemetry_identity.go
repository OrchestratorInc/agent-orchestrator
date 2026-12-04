package controllers

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// TelemetryIdentityController lets a paired phone adopt the desktop's telemetry
// identity and opt-out. Like EndpointsController it sits outside /api/v1/mobile
// (404 on the LAN socket) and is authenticated: the identity names a person.
type TelemetryIdentityController struct {
	Source           ports.TelemetryIdentityStore
	LifetimeSessions func(context.Context) (int64, error)
	// LifetimeWork counts worker and standalone sessions ever started; the
	// desktop's exit feedback prompt asks only installs where it is zero.
	LifetimeWork func(context.Context) (int64, error)
	// DaemonVersion is this daemon's release. The phone tags its own error
	// reports with it, because a paired daemon can be older than the app.
	DaemonVersion string
}

// Register mounts the telemetry identity route on the supplied router.
func (c *TelemetryIdentityController) Register(r chi.Router) {
	r.Get("/telemetry/identity", c.get)
}

func (c *TelemetryIdentityController) get(w http.ResponseWriter, r *http.Request) {
	if c.Source == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/telemetry/identity")
		return
	}
	snap := c.Source.Snapshot()
	resp := TelemetryIdentityResponse{OptedOut: snap.OptedOut, DaemonVersion: c.DaemonVersion}
	if !snap.OptedOut {
		// Account identifiers leave the daemon only while the user shares them
		// (Snapshot already withholds the GitHub login otherwise). The distinct
		// ID is always the anonymous install-scoped one.
		resp.DistinctID = ports.TelemetryIdentity{InstallID: snap.InstallID, AnonymousID: snap.AnonymousID}.DistinctID()
		resp.InstallID = snap.InstallID
		if c.Source.SharesIdentity() {
			resp.CloudUserID = snap.CloudUserID
		}
		resp.GitHubLogin = snap.GitHubLogin
		resp.GitHubSignedIn = snap.GitHubSignedIn
		if snap.CloudUserKnown {
			signedIn := snap.CloudUserID != ""
			resp.IsSignedIn = &signedIn
		}
		if c.LifetimeSessions != nil {
			if count, err := c.LifetimeSessions(r.Context()); err == nil {
				resp.LifetimeSessions = &count
			}
		}
		if c.LifetimeWork != nil {
			if count, err := c.LifetimeWork(r.Context()); err == nil {
				resp.LifetimeWorkSessions = &count
			}
		}
	}
	envelope.WriteJSON(w, http.StatusOK, resp)
}

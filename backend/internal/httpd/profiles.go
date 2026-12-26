package httpd

import (
	"log/slog"
	"net"
	"net/http"
	"runtime"
	"runtime/pprof"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/teamcredential"
	"github.com/go-chi/chi/v5"
)

const runtimeProfilePrefix = "/debug/pprof"

func mountRuntimeProfiles(r chi.Router, credentials *teamcredential.Credentials, log *slog.Logger) {
	for _, name := range []string{"heap", "goroutine"} {
		r.Get(runtimeProfilePrefix+"/"+name, func(w http.ResponseWriter, req *http.Request) {
			peer, _, err := net.SplitHostPort(req.RemoteAddr)
			if err != nil || !net.ParseIP(peer).IsLoopback() || !localControlRequest(req) {
				notFoundJSON(w, req)
				return
			}
			w.Header().Set("Cache-Control", "no-store")
			if !credentials.Valid("", req.Header.Get(teamcredential.Header)) {
				envelope.WriteAPIError(w, req, http.StatusUnauthorized, "unauthorized", "PROFILE_CREDENTIAL_REQUIRED", "Principal credential required", nil)
				return
			}
			if name == "heap" && req.URL.Query().Get("gc") == "1" {
				runtime.GC()
			}
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			if err := pprof.Lookup(name).WriteTo(w, 0); err != nil {
				log.Debug("Could not write runtime profile", "profile", name, "error", err)
			}
		})
	}
}

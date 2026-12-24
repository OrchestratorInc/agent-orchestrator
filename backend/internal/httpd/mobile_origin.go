package httpd

import (
	"net/http"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
)

const hostUpdatePath = "/api/v1/remote-host/update"

// Mobile controls create remote access and disclose pairing credentials. They
// require exact renderer origins even when other APIs allow paired mobile clients.
// Run this before CORS so rejected preflights cannot acquire a browser grant.
func remoteAccessControlPath(path string) bool {
	for _, prefix := range []string{"/api/v1/mobile", "/api/v1/access/tokens", "/api/v1/linked-projects/connect"} {
		if path == prefix || strings.HasPrefix(path, prefix+"/") {
			return true
		}
	}
	return false
}

func mobileControlOriginMiddleware(allowedOrigins []string) func(http.Handler) http.Handler {
	allowed := exactAllowedOrigins(allowedOrigins)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hostUpdate := r.URL.Path == hostUpdatePath || r.URL.Path == hostUpdatePath+"/check"
			if !remoteAccessControlPath(r.URL.Path) && !hostUpdate {
				next.ServeHTTP(w, r)
				return
			}
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Add("Vary", "Origin")
			w.Header().Add("Vary", "Sec-Fetch-Site")
			origins := r.Header.Values("Origin")
			trusted := len(origins) == 0 && r.Header.Get("Sec-Fetch-Site") == ""
			if len(origins) == 1 && origins[0] != "" {
				_, trusted = allowed[origins[0]]
			}
			if !trusted {
				message := "Origin is not allowed to manage remote access or agent tokens"
				if hostUpdate {
					message = "Origin is not allowed to update this host"
				}
				envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "ORIGIN_FORBIDDEN", message, nil)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

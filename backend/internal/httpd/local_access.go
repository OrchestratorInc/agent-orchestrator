package httpd

import (
	"crypto/subtle"
	"net"
	"net/http"
	"strconv"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/localonly"
)

func localAccess(next http.Handler, token string, port int, origins []string) http.Handler {
	allowed := exactAllowedOrigins(origins)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, p, err := net.SplitHostPort(r.Host)
		if err != nil || p != strconv.Itoa(port) || (host != "127.0.0.1" && host != "::1" && host != "localhost" && !localContentHost(r, host)) || r.URL.IsAbs() || len(r.Header.Values("Origin")) > 1 || !browserRequestAllowed(r, allowed) {
			writeOriginForbidden(w, r)
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			if _, ok := allowed[origin]; !ok {
				writeOriginForbidden(w, r)
				return
			}
			if r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != "" {
				corsMiddleware(origins)(http.NotFoundHandler()).ServeHTTP(w, r)
				return
			}
		}
		credential := token
		if id := r.Header.Get(caller.Header); id != "" {
			credential = caller.SessionKey(id)
			if r.Header.Get("Authorization") != "" || r.Header.Get("Origin") != "" {
				writeOriginForbidden(w, r)
				return
			}
		}
		if len(credential) != 64 || len(r.Header.Values(localonly.Header)) != 1 || subtle.ConstantTimeCompare([]byte(r.Header.Get(localonly.Header)), []byte(credential)) != 1 {
			envelope.WriteAPIError(w, r, http.StatusUnauthorized, "unauthorized", "LOCAL_AUTH_REQUIRED", "Local daemon credential required", nil)
			return
		}
		r.Header.Del(localonly.Header)
		if len(r.Header.Values(caller.Header)) > 1 || len(r.Header.Get(caller.Header)) > 128 || strings.ContainsAny(r.Header.Get(caller.Header), "\r\n, ") {
			writeOriginForbidden(w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func localContentHost(r *http.Request, host string) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
		return false
	}
	if isPreviewHost(r.Host) {
		return true
	}
	if host == "ao-media.localhost" {
		return isMediaFileRequest(r) || isPreviewFileRequest(r) || isRenderDocumentRequest(r)
	}
	if host == "ao-events.localhost" {
		return strings.HasSuffix(r.URL.Path, "/events") || strings.HasSuffix(r.URL.Path, "/stream")
	}
	return false
}

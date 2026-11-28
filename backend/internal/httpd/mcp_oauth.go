package httpd

import (
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/mcpauth"
)

// mountMCPOAuth registers the daemon's OAuth server for local MCP clients
// (ADR 0007). The routes sit outside /api/v1 at the paths OAuth clients look
// for, answer only for a loopback Host, and are blocked by path on the LAN
// listener. A nil service mounts nothing.
func mountMCPOAuth(r chi.Router, svc *mcpauth.Service) {
	if svc == nil {
		return
	}
	r.Get("/.well-known/oauth-protected-resource", loopbackOnly(svc.ProtectedResourceMetadata))
	r.Get("/.well-known/oauth-protected-resource/api/v1/mcp", loopbackOnly(svc.ProtectedResourceMetadata))
	r.Get("/.well-known/oauth-authorization-server", loopbackOnly(svc.AuthorizationServerMetadata))
	r.Post("/oauth/register", loopbackOnly(svc.Register))
	r.Get("/oauth/authorize", loopbackOnly(svc.Authorize))
	r.Post("/oauth/authorize", loopbackOnly(svc.Authorize))
	r.Post("/oauth/token", loopbackOnly(svc.Token))
	r.Post("/oauth/revoke", loopbackOnly(svc.Revoke))
}

// loopbackOnly answers 404 unless the request named the daemon by a loopback
// host, which shuts out DNS-rebinding pages.
func loopbackOnly(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !mcpauth.LoopbackHost(r) {
			notFoundJSON(w, r)
			return
		}
		h(w, r)
	}
}

// mcpApprovalPageRequest reports a browser request for the MCP approval page
// that the CORS boundary must let through: the navigation that opens it, and
// the form it posts back to its own origin. mcpauth checks the POST's Origin
// again and protects the form with an unguessable request id.
func mcpApprovalPageRequest(r *http.Request) bool {
	if r.URL.Path != "/oauth/authorize" || !mcpauth.LoopbackHost(r) {
		return false
	}
	origins := r.Header.Values("Origin")
	switch r.Method {
	case http.MethodGet:
		// A navigation carries no Origin; a cross-site fetch() would read
		// nothing, since no CORS headers are sent.
		return len(origins) == 0
	case http.MethodPost:
		return len(origins) == 1 && origins[0] == "http://"+r.Host
	}
	return false
}

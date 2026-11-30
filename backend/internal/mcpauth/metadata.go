package mcpauth

import (
	"net/http"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

var scopesSupported = []string{string(domain.MCPScopeRead), string(domain.MCPScopeFull)}

// ProtectedResourceMetadata serves RFC 9728 metadata for the MCP endpoint at
// /.well-known/oauth-protected-resource and its /api/v1/mcp suffix form.
func (s *Service) ProtectedResourceMetadata(w http.ResponseWriter, r *http.Request) {
	writeOAuthJSON(w, http.StatusOK, map[string]any{
		"resource":                 ResourceURL(r),
		"authorization_servers":    []string{issuer(r)},
		"scopes_supported":         scopesSupported,
		"bearer_methods_supported": []string{"header"},
		"resource_name":            "Orchestrator",
	})
}

// AuthorizationServerMetadata serves RFC 8414 metadata at
// /.well-known/oauth-authorization-server.
func (s *Service) AuthorizationServerMetadata(w http.ResponseWriter, r *http.Request) {
	base := issuer(r)
	writeOAuthJSON(w, http.StatusOK, map[string]any{
		"issuer":                                         base,
		"authorization_endpoint":                         base + "/oauth/authorize",
		"token_endpoint":                                 base + "/oauth/token",
		"registration_endpoint":                          base + "/oauth/register",
		"revocation_endpoint":                            base + "/oauth/revoke",
		"response_types_supported":                       []string{"code"},
		"grant_types_supported":                          []string{"authorization_code", "refresh_token"},
		"code_challenge_methods_supported":               []string{"S256"},
		"token_endpoint_auth_methods_supported":          []string{"none"},
		"revocation_endpoint_auth_methods_supported":     []string{"none"},
		"scopes_supported":                               scopesSupported,
		"authorization_response_iss_parameter_supported": true,
	})
}

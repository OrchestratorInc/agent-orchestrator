package mcpauth

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const (
	maxRegisterBody   = 16 << 10
	maxRedirectURIs   = 5
	maxRedirectURILen = 2048
	maxClientNameLen  = 80
	defaultClientName = "MCP client"
)

type registerRequest struct {
	ClientName              string   `json:"client_name"`
	RedirectURIs            []string `json:"redirect_uris"`
	GrantTypes              []string `json:"grant_types"`
	ResponseTypes           []string `json:"response_types"`
	TokenEndpointAuthMethod string   `json:"token_endpoint_auth_method"`
}

// Register is RFC 7591 dynamic client registration for public clients with
// loopback redirect URIs.
func (s *Service) Register(w http.ResponseWriter, r *http.Request) {
	if !nativeOnly(w, r) {
		return
	}
	var in registerRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRegisterBody))
	if err := dec.Decode(&in); err != nil || dec.Decode(&struct{}{}) != io.EOF {
		writeOAuthError(w, http.StatusBadRequest, "invalid_client_metadata", "body must be a JSON client metadata object")
		return
	}
	if len(in.RedirectURIs) == 0 || len(in.RedirectURIs) > maxRedirectURIs {
		writeOAuthError(w, http.StatusBadRequest, "invalid_redirect_uri", "give 1 to 5 redirect_uris")
		return
	}
	for _, uri := range in.RedirectURIs {
		if len(uri) > maxRedirectURILen || !validRedirectURI(uri) {
			writeOAuthError(w, http.StatusBadRequest, "invalid_redirect_uri", "redirect_uris must be loopback http(s) URLs")
			return
		}
	}
	for _, gt := range in.GrantTypes {
		if gt != "authorization_code" && gt != "refresh_token" {
			writeOAuthError(w, http.StatusBadRequest, "invalid_client_metadata", "only authorization_code and refresh_token grants are supported")
			return
		}
	}
	for _, rt := range in.ResponseTypes {
		if rt != "code" {
			writeOAuthError(w, http.StatusBadRequest, "invalid_client_metadata", "only the code response type is supported")
			return
		}
	}

	ctx := r.Context()
	now := s.now()
	if err := s.store.PruneMCPOAuth(ctx, now, now.Add(-unapprovedClientTTL)); err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "could not register the client")
		return
	}
	n, err := s.store.CountUnapprovedMCPClients(ctx)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "could not register the client")
		return
	}
	if n >= maxUnapprovedClients {
		writeOAuthError(w, http.StatusTooManyRequests, "temporarily_unavailable", "too many unapproved clients; approve or wait for old registrations to expire")
		return
	}
	id, err := randomToken(16)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "could not register the client")
		return
	}
	client := domain.MCPClient{ID: "c_" + id, Name: cleanClientName(in.ClientName), RedirectURIs: in.RedirectURIs, CreatedAt: now}
	if err := s.store.InsertMCPClient(ctx, client); err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "could not register the client")
		return
	}
	s.log.Info("mcp client registered", "client", client.ID, "name", client.Name)
	// Every client is public: whatever auth method it asked for, it gets none.
	writeOAuthJSON(w, http.StatusCreated, map[string]any{
		"client_id":                  client.ID,
		"client_id_issued_at":        now.Unix(),
		"client_name":                client.Name,
		"redirect_uris":              client.RedirectURIs,
		"grant_types":                []string{"authorization_code", "refresh_token"},
		"response_types":             []string{"code"},
		"token_endpoint_auth_method": "none",
	})
}

// cleanClientName keeps a short, printable, single-line display name.
func cleanClientName(name string) string {
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || r == utf8.RuneError {
			return -1
		}
		return r
	}, name)
	name = strings.Join(strings.Fields(name), " ")
	if utf8.RuneCountInString(name) > maxClientNameLen {
		name = string([]rune(name)[:maxClientNameLen])
	}
	if name == "" {
		return defaultClientName
	}
	return name
}

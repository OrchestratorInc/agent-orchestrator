package mcpauth

import (
	"errors"
	"net/http"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

var (
	// ErrNoToken means the request carried no bearer token.
	ErrNoToken = errors.New("no bearer token")
	// ErrInvalidToken means the token is unknown, revoked, expired, or for
	// another resource.
	ErrInvalidToken = errors.New("invalid bearer token")
)

// Authenticate returns the approved app behind a request to /api/v1/mcp. It
// returns ErrNoToken or ErrInvalidToken for a request to refuse with 401;
// any other error is the store failing.
func (s *Service) Authenticate(r *http.Request) (Caller, error) {
	token, ok := bearerToken(r)
	if !ok {
		return Caller{}, ErrNoToken
	}
	ctx := r.Context()
	grant, err := s.store.MCPGrantByAccessHash(ctx, hashToken(token))
	if errors.Is(err, domain.ErrMCPGrantNotFound) {
		return Caller{}, ErrInvalidToken
	}
	if err != nil {
		return Caller{}, err
	}
	now := s.now()
	if !now.Before(grant.AccessExpiresAt) || !sameResource(grant.Resource, ResourceURL(r)) || !grant.Scope.Valid() {
		return Caller{}, ErrInvalidToken
	}
	if now.Sub(grant.LastUsedAt) >= touchInterval {
		if err := s.store.TouchMCPGrant(ctx, grant.ID, now); err != nil {
			s.log.Warn("record mcp app last use", "grant", grant.ID, "err", err)
		}
	}
	return Caller{GrantID: grant.ID, App: grant.ClientName, Scope: grant.Scope}, nil
}

func bearerToken(r *http.Request) (string, bool) {
	scheme, token, ok := strings.Cut(r.Header.Get("Authorization"), " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return "", false
	}
	token = strings.TrimSpace(token)
	return token, token != ""
}

// WriteUnauthorized answers 401 with the challenge MCP clients follow to sign
// in (RFC 9728 section 5.1).
func WriteUnauthorized(w http.ResponseWriter, r *http.Request, err error) {
	challenge := `Bearer resource_metadata="` + ResourceMetadataURL(r) + `"`
	description := "sign in to use Orchestrator's MCP tools"
	if errors.Is(err, ErrInvalidToken) {
		challenge += `, error="invalid_token", error_description="the access token is invalid or expired"`
		description = "the access token is invalid or expired"
	}
	w.Header().Set("WWW-Authenticate", challenge)
	writeOAuthError(w, http.StatusUnauthorized, "invalid_token", description)
}

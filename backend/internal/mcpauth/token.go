package mcpauth

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const maxFormBody = 16 << 10

// nativeOnly refuses browser requests to the client-facing endpoints. MCP
// clients call them from native code; a web page always sends Origin.
func nativeOnly(w http.ResponseWriter, r *http.Request) bool {
	if r.Header.Get("Origin") != "" {
		writeOAuthError(w, http.StatusForbidden, "invalid_request", "browser requests are not accepted")
		return false
	}
	return true
}

func parseForm(w http.ResponseWriter, r *http.Request) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxFormBody)
	if err := r.ParseForm(); err != nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "body must be application/x-www-form-urlencoded")
		return false
	}
	return true
}

// Token exchanges an authorization code or a refresh token for tokens.
func (s *Service) Token(w http.ResponseWriter, r *http.Request) {
	if !nativeOnly(w, r) || !parseForm(w, r) {
		return
	}
	switch r.PostForm.Get("grant_type") {
	case "authorization_code":
		s.exchangeCode(w, r)
	case "refresh_token":
		s.refresh(w, r)
	default:
		writeOAuthError(w, http.StatusBadRequest, "unsupported_grant_type", "use authorization_code or refresh_token")
	}
}

func (s *Service) exchangeCode(w http.ResponseWriter, r *http.Request) {
	form := r.PostForm
	// Taking the code first makes every attempt, good or bad, use it up.
	code, ok := s.takeCode(form.Get("code"))
	if !ok {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "the code is invalid, expired or already used")
		return
	}
	if form.Get("client_id") != code.clientID || form.Get("redirect_uri") != code.redirectURI {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "client_id and redirect_uri must match the authorization request")
		return
	}
	if !pkceMatches(form.Get("code_verifier"), code.challenge) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "code_verifier does not match the code_challenge")
		return
	}
	if resource := form.Get("resource"); resource != "" && !sameResource(resource, code.resource) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_target", "resource must match the authorization request")
		return
	}
	access, refresh, err := newTokenPair()
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "could not issue tokens")
		return
	}
	id, err := randomToken(12)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "could not issue tokens")
		return
	}
	now := s.now()
	grant := domain.MCPGrant{
		ID: "g_" + id, ClientID: code.clientID, Scope: code.scope, Resource: code.resource,
		AccessTokenHash: hashToken(access), AccessExpiresAt: now.Add(AccessTokenTTL),
		RefreshTokenHash: hashToken(refresh), RefreshExpiresAt: now.Add(RefreshTokenTTL),
		CreatedAt: now, LastUsedAt: now,
	}
	if err := s.store.InsertMCPGrant(r.Context(), grant); err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "could not issue tokens")
		return
	}
	writeTokens(w, access, refresh, grant.Scope)
}

func (s *Service) refresh(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	form := r.PostForm
	oldHash := hashToken(form.Get("refresh_token"))
	grant, err := s.store.MCPGrantByRefreshHash(ctx, oldHash)
	if errors.Is(err, domain.ErrMCPGrantNotFound) {
		// A rotated-away refresh token coming back means it leaked or the
		// client is confused; either way the grant is no longer trusted.
		id, prevErr := s.store.MCPGrantIDByPreviousRefreshHash(ctx, oldHash)
		switch {
		case prevErr == nil:
			if !s.revokeReusedGrant(ctx, w, id) {
				return
			}
		case !errors.Is(prevErr, domain.ErrMCPGrantNotFound):
			writeOAuthError(w, http.StatusServiceUnavailable, "temporarily_unavailable", "could not check the refresh token")
			return
		}
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "the refresh token is invalid or revoked")
		return
	}
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "could not refresh tokens")
		return
	}
	now := s.now()
	if form.Get("client_id") != grant.ClientID || !now.Before(grant.RefreshExpiresAt) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "the refresh token is invalid or expired")
		return
	}
	if wantFull, ok := parseRequestedScope(form.Get("scope")); !ok || (wantFull && grant.Scope != domain.MCPScopeFull) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_scope", "a refresh cannot widen the approved access")
		return
	}
	access, refresh, err := newTokenPair()
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "could not refresh tokens")
		return
	}
	grant.AccessTokenHash, grant.AccessExpiresAt = hashToken(access), now.Add(AccessTokenTTL)
	grant.RefreshTokenHash, grant.RefreshExpiresAt = hashToken(refresh), now.Add(RefreshTokenTTL)
	grant.LastUsedAt = now
	if err := s.store.RotateMCPGrant(ctx, grant, oldHash); err != nil {
		if errors.Is(err, domain.ErrMCPGrantNotFound) {
			// Another request rotated this token first: the same token was
			// used twice, so treat it as reuse.
			if !s.revokeReusedGrant(ctx, w, grant.ID) {
				return
			}
			writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "the refresh token was already used")
			return
		}
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "could not refresh tokens")
		return
	}
	writeTokens(w, access, refresh, grant.Scope)
}

// revokeReusedGrant revokes a grant whose refresh token was used twice. It
// writes an error and returns false when the revocation could not be stored,
// so the client retries instead of believing the grant is gone.
func (s *Service) revokeReusedGrant(ctx context.Context, w http.ResponseWriter, id string) bool {
	if err := s.store.DeleteMCPGrant(ctx, id); err != nil && !errors.Is(err, domain.ErrMCPGrantNotFound) {
		s.log.Error("revoke reused mcp grant", "grant", id, "err", err)
		writeOAuthError(w, http.StatusServiceUnavailable, "temporarily_unavailable", "could not revoke the reused refresh token; try again")
		return false
	}
	s.log.Warn("mcp refresh token reused; grant revoked", "grant", id)
	return true
}

func newTokenPair() (access, refresh string, err error) {
	a, err := randomToken(32)
	if err != nil {
		return "", "", err
	}
	rt, err := randomToken(32)
	if err != nil {
		return "", "", err
	}
	return accessTokenPrefix + a, refreshTokenPrefix + rt, nil
}

func writeTokens(w http.ResponseWriter, access, refresh string, scope domain.MCPScope) {
	writeOAuthJSON(w, http.StatusOK, map[string]any{
		"access_token":  access,
		"token_type":    "Bearer",
		"expires_in":    int(AccessTokenTTL.Seconds()),
		"refresh_token": refresh,
		"scope":         string(scope),
	})
}

// Revoke is RFC 7009 token revocation: revoking either token of a grant
// revokes the grant. It answers 200 whether or not the token was known.
func (s *Service) Revoke(w http.ResponseWriter, r *http.Request) {
	if !nativeOnly(w, r) || !parseForm(w, r) {
		return
	}
	ctx := r.Context()
	hash := hashToken(strings.TrimSpace(r.PostForm.Get("token")))
	grant, err := s.store.MCPGrantByAccessHash(ctx, hash)
	if errors.Is(err, domain.ErrMCPGrantNotFound) {
		grant, err = s.store.MCPGrantByRefreshHash(ctx, hash)
	}
	switch {
	case err == nil:
		if delErr := s.store.DeleteMCPGrant(ctx, grant.ID); delErr != nil && !errors.Is(delErr, domain.ErrMCPGrantNotFound) {
			writeOAuthError(w, http.StatusServiceUnavailable, "temporarily_unavailable", "could not revoke the token")
			return
		}
		s.log.Info("mcp token revoked by client", "grant", grant.ID)
	case !errors.Is(err, domain.ErrMCPGrantNotFound):
		writeOAuthError(w, http.StatusServiceUnavailable, "temporarily_unavailable", "could not revoke the token")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
}

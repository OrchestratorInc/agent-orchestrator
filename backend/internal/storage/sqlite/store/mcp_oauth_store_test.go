package store_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestMCPOAuthClientsAndGrants(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)

	if _, err := s.GetMCPClient(ctx, "missing"); !errors.Is(err, domain.ErrMCPClientNotFound) {
		t.Fatalf("missing client err = %v", err)
	}
	client := domain.MCPClient{ID: "c1", Name: "Claude Code", RedirectURIs: []string{"http://127.0.0.1:5000/callback"}, CreatedAt: now}
	if err := s.InsertMCPClient(ctx, client); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetMCPClient(ctx, "c1")
	if err != nil || got.Name != "Claude Code" || len(got.RedirectURIs) != 1 || got.RedirectURIs[0] != client.RedirectURIs[0] {
		t.Fatalf("client = %+v, %v", got, err)
	}
	if n, err := s.CountUnapprovedMCPClients(ctx); err != nil || n != 1 {
		t.Fatalf("unapproved = %d, %v", n, err)
	}

	grant := domain.MCPGrant{
		ID: "g1", ClientID: "c1", Scope: domain.MCPScopeRead, Resource: "http://127.0.0.1:3001/api/v1/mcp",
		AccessTokenHash: "a1", AccessExpiresAt: now.Add(time.Hour),
		RefreshTokenHash: "r1", RefreshExpiresAt: now.Add(30 * 24 * time.Hour),
		CreatedAt: now, LastUsedAt: now,
	}
	if err := s.InsertMCPGrant(ctx, grant); err != nil {
		t.Fatal(err)
	}
	if n, _ := s.CountUnapprovedMCPClients(ctx); n != 0 {
		t.Fatalf("approved client still counted as unapproved: %d", n)
	}
	byAccess, err := s.MCPGrantByAccessHash(ctx, "a1")
	if err != nil || byAccess.ID != "g1" || byAccess.ClientName != "Claude Code" || byAccess.Scope != domain.MCPScopeRead {
		t.Fatalf("by access = %+v, %v", byAccess, err)
	}
	if _, err := s.MCPGrantByAccessHash(ctx, "nope"); !errors.Is(err, domain.ErrMCPGrantNotFound) {
		t.Fatalf("unknown access hash err = %v", err)
	}

	// Rotation replaces both tokens and remembers the old refresh hash.
	rotated := grant
	rotated.AccessTokenHash, rotated.RefreshTokenHash, rotated.LastUsedAt = "a2", "r2", now.Add(time.Minute)
	if err := s.RotateMCPGrant(ctx, rotated, "r1"); err != nil {
		t.Fatal(err)
	}
	if err := s.RotateMCPGrant(ctx, rotated, "r1"); !errors.Is(err, domain.ErrMCPGrantNotFound) {
		t.Fatalf("a second rotation from the same refresh token must lose: %v", err)
	}
	if _, err := s.MCPGrantByAccessHash(ctx, "a1"); !errors.Is(err, domain.ErrMCPGrantNotFound) {
		t.Fatalf("old access token still valid: %v", err)
	}
	if g, err := s.MCPGrantByRefreshHash(ctx, "r2"); err != nil || g.ID != "g1" {
		t.Fatalf("by refresh = %+v, %v", g, err)
	}
	if id, err := s.MCPGrantIDByPreviousRefreshHash(ctx, "r1"); err != nil || id != "g1" {
		t.Fatalf("reuse lookup = %q, %v", id, err)
	}
	if _, err := s.MCPGrantIDByPreviousRefreshHash(ctx, ""); !errors.Is(err, domain.ErrMCPGrantNotFound) {
		t.Fatalf("empty previous hash must match nothing: %v", err)
	}

	if err := s.TouchMCPGrant(ctx, "g1", now.Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	list, err := s.ListMCPGrants(ctx)
	if err != nil || len(list) != 1 || !list[0].LastUsedAt.Equal(now.Add(2*time.Minute)) {
		t.Fatalf("list = %+v, %v", list, err)
	}

	if err := s.DeleteMCPGrant(ctx, "g1"); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteMCPGrant(ctx, "g1"); !errors.Is(err, domain.ErrMCPGrantNotFound) {
		t.Fatalf("second revoke err = %v", err)
	}
	if _, err := s.MCPGrantByRefreshHash(ctx, "r2"); !errors.Is(err, domain.ErrMCPGrantNotFound) {
		t.Fatalf("revoked refresh token still valid: %v", err)
	}
}

func TestMCPOAuthPrune(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	for _, c := range []domain.MCPClient{
		{ID: "old-unapproved", Name: "a", RedirectURIs: []string{}, CreatedAt: now.Add(-48 * time.Hour)},
		{ID: "new-unapproved", Name: "b", RedirectURIs: []string{}, CreatedAt: now},
		{ID: "old-approved", Name: "c", RedirectURIs: []string{}, CreatedAt: now.Add(-48 * time.Hour)},
		{ID: "expired", Name: "d", RedirectURIs: []string{}, CreatedAt: now.Add(-48 * time.Hour)},
	} {
		if err := s.InsertMCPClient(ctx, c); err != nil {
			t.Fatal(err)
		}
	}
	live := domain.MCPGrant{ID: "live", ClientID: "old-approved", Scope: domain.MCPScopeFull, AccessTokenHash: "a1", RefreshTokenHash: "r1",
		AccessExpiresAt: now, RefreshExpiresAt: now.Add(time.Hour), CreatedAt: now, LastUsedAt: now}
	dead := domain.MCPGrant{ID: "dead", ClientID: "expired", Scope: domain.MCPScopeFull, AccessTokenHash: "a2", RefreshTokenHash: "r2",
		AccessExpiresAt: now, RefreshExpiresAt: now.Add(-time.Hour), CreatedAt: now, LastUsedAt: now}
	for _, g := range []domain.MCPGrant{live, dead} {
		if err := s.InsertMCPGrant(ctx, g); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.PruneMCPOAuth(ctx, now, now.Add(-24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]bool{"old-unapproved": false, "new-unapproved": true, "old-approved": true, "expired": false} {
		_, err := s.GetMCPClient(ctx, id)
		if exists := err == nil; exists != want {
			t.Errorf("client %s exists = %v, want %v (%v)", id, exists, want, err)
		}
	}
	list, _ := s.ListMCPGrants(ctx)
	if len(list) != 1 || list[0].ID != "live" {
		t.Fatalf("grants after prune = %+v", list)
	}
}

func TestMCPOAuthRejectsUnknownScope(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	if err := s.InsertMCPClient(ctx, domain.MCPClient{ID: "c", Name: "x", RedirectURIs: []string{}, CreatedAt: now}); err != nil {
		t.Fatal(err)
	}
	err := s.InsertMCPGrant(ctx, domain.MCPGrant{ID: "g", ClientID: "c", Scope: "admin", AccessTokenHash: "a", RefreshTokenHash: "r",
		AccessExpiresAt: now, RefreshExpiresAt: now, CreatedAt: now, LastUsedAt: now})
	if err == nil {
		t.Fatal("scope outside read/full accepted")
	}
}

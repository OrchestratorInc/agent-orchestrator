package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// InsertMCPClient records a registered MCP OAuth client.
func (s *Store) InsertMCPClient(ctx context.Context, c domain.MCPClient) error {
	uris, err := json.Marshal(c.RedirectURIs)
	if err != nil {
		return err
	}
	if err := s.writeMu.LockContext(ctx); err != nil {
		return err
	}
	defer s.writeMu.Unlock()
	return s.qw.InsertMCPClient(ctx, gen.InsertMCPClientParams{
		ID: c.ID, Name: c.Name, RedirectUris: string(uris), CreatedAt: c.CreatedAt,
	})
}

// GetMCPClient returns a registered client or domain.ErrMCPClientNotFound.
func (s *Store) GetMCPClient(ctx context.Context, id string) (domain.MCPClient, error) {
	row, err := s.qr.SelectMCPClient(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.MCPClient{}, domain.ErrMCPClientNotFound
	}
	if err != nil {
		return domain.MCPClient{}, err
	}
	var uris []string
	if err := json.Unmarshal([]byte(row.RedirectUris), &uris); err != nil {
		return domain.MCPClient{}, err
	}
	return domain.MCPClient{ID: row.ID, Name: row.Name, RedirectURIs: uris, CreatedAt: row.CreatedAt}, nil
}

// CountUnapprovedMCPClients counts clients that hold no grant.
func (s *Store) CountUnapprovedMCPClients(ctx context.Context) (int64, error) {
	return s.qr.CountUnapprovedMCPClients(ctx)
}

// PruneMCPOAuth deletes grants whose refresh token expired and clients that
// registered before before but were never approved.
func (s *Store) PruneMCPOAuth(ctx context.Context, now, before time.Time) error {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return err
	}
	defer s.writeMu.Unlock()
	if _, err := s.qw.DeleteExpiredMCPGrantsBefore(ctx, now); err != nil {
		return err
	}
	_, err := s.qw.DeleteUnapprovedMCPClientsBefore(ctx, before)
	return err
}

// InsertMCPGrant records an approval and its first tokens' hashes.
func (s *Store) InsertMCPGrant(ctx context.Context, g domain.MCPGrant) error {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return err
	}
	defer s.writeMu.Unlock()
	return s.qw.InsertMCPGrant(ctx, gen.InsertMCPGrantParams{
		ID:               g.ID,
		ClientID:         g.ClientID,
		Scope:            string(g.Scope),
		Resource:         g.Resource,
		AccessTokenHash:  g.AccessTokenHash,
		AccessExpiresAt:  g.AccessExpiresAt,
		RefreshTokenHash: g.RefreshTokenHash,
		RefreshExpiresAt: g.RefreshExpiresAt,
		CreatedAt:        g.CreatedAt,
		LastUsedAt:       g.LastUsedAt,
	})
}

// MCPGrantByAccessHash returns the grant an access token hash belongs to.
func (s *Store) MCPGrantByAccessHash(ctx context.Context, hash string) (domain.MCPGrant, error) {
	row, err := s.qr.SelectMCPGrantByAccessHash(ctx, hash)
	if err != nil {
		return domain.MCPGrant{}, notFoundAs(err, domain.ErrMCPGrantNotFound)
	}
	return mcpGrant(gen.ListMCPGrantsRow(row)), nil
}

// MCPGrantByRefreshHash returns the grant a current refresh token hash
// belongs to.
func (s *Store) MCPGrantByRefreshHash(ctx context.Context, hash string) (domain.MCPGrant, error) {
	row, err := s.qr.SelectMCPGrantByRefreshHash(ctx, hash)
	if err != nil {
		return domain.MCPGrant{}, notFoundAs(err, domain.ErrMCPGrantNotFound)
	}
	return mcpGrant(gen.ListMCPGrantsRow(row)), nil
}

// MCPGrantIDByPreviousRefreshHash returns the grant whose last rotated-away
// refresh token has this hash: a sign that the old token was reused.
func (s *Store) MCPGrantIDByPreviousRefreshHash(ctx context.Context, hash string) (string, error) {
	id, err := s.qr.SelectMCPGrantIDByPreviousRefreshHash(ctx, hash)
	if err != nil {
		return "", notFoundAs(err, domain.ErrMCPGrantNotFound)
	}
	return id, nil
}

// RotateMCPGrant replaces a grant's tokens if its refresh token is still
// oldRefreshHash. It returns domain.ErrMCPGrantNotFound when another refresh
// won the race or the grant was revoked.
func (s *Store) RotateMCPGrant(ctx context.Context, g domain.MCPGrant, oldRefreshHash string) error {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return err
	}
	defer s.writeMu.Unlock()
	n, err := s.qw.RotateMCPGrant(ctx, gen.RotateMCPGrantParams{
		AccessTokenHash:     g.AccessTokenHash,
		AccessExpiresAt:     g.AccessExpiresAt,
		RefreshTokenHash:    g.RefreshTokenHash,
		RefreshExpiresAt:    g.RefreshExpiresAt,
		LastUsedAt:          g.LastUsedAt,
		ID:                  g.ID,
		OldRefreshTokenHash: oldRefreshHash,
	})
	if err != nil {
		return err
	}
	if n == 0 {
		return domain.ErrMCPGrantNotFound
	}
	return nil
}

// TouchMCPGrant records when a grant was last used.
func (s *Store) TouchMCPGrant(ctx context.Context, id string, at time.Time) error {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return err
	}
	defer s.writeMu.Unlock()
	return s.qw.TouchMCPGrant(ctx, gen.TouchMCPGrantParams{LastUsedAt: at, ID: id})
}

// ListMCPGrants returns every grant with its client's name, oldest first.
func (s *Store) ListMCPGrants(ctx context.Context) ([]domain.MCPGrant, error) {
	rows, err := s.qr.ListMCPGrants(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]domain.MCPGrant, 0, len(rows))
	for _, row := range rows {
		out = append(out, mcpGrant(row))
	}
	return out, nil
}

// DeleteMCPGrant revokes a grant. It returns domain.ErrMCPGrantNotFound when
// there was none.
func (s *Store) DeleteMCPGrant(ctx context.Context, id string) error {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return err
	}
	defer s.writeMu.Unlock()
	n, err := s.qw.DeleteMCPGrant(ctx, id)
	if err != nil {
		return err
	}
	if n == 0 {
		return domain.ErrMCPGrantNotFound
	}
	return nil
}

func mcpGrant(row gen.ListMCPGrantsRow) domain.MCPGrant {
	return domain.MCPGrant{
		ID:               row.ID,
		ClientID:         row.ClientID,
		ClientName:       row.ClientName,
		Scope:            domain.MCPScope(row.Scope),
		Resource:         row.Resource,
		AccessTokenHash:  row.AccessTokenHash,
		AccessExpiresAt:  row.AccessExpiresAt,
		RefreshTokenHash: row.RefreshTokenHash,
		RefreshExpiresAt: row.RefreshExpiresAt,
		CreatedAt:        row.CreatedAt,
		LastUsedAt:       row.LastUsedAt,
	}
}

func notFoundAs(err, notFound error) error {
	if errors.Is(err, sql.ErrNoRows) {
		return notFound
	}
	return err
}

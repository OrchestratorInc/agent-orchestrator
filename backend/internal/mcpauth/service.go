// Package mcpauth is the daemon's OAuth 2.1 authorization server for MCP
// clients, and the bearer check on POST /api/v1/mcp (ADR 0007).
//
// Clients register themselves (RFC 7591), are public clients that must use
// PKCE (RFC 7636, S256), and are approved by the user on a loopback page that
// asks for a one-time pairing code from Settings or `ao mcp pair`. Only
// SHA-256 hashes of tokens are stored. Every route here is served on the
// loopback listener only.
package mcpauth

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
)

// Token and code lifetimes.
const (
	AccessTokenTTL  = time.Hour
	RefreshTokenTTL = 30 * 24 * time.Hour
	// authCodeTTL is how long an issued authorization code may be exchanged.
	authCodeTTL = 60 * time.Second
	// pendingTTL is how long an approval page stays usable.
	pendingTTL = 10 * time.Minute
	// unapprovedClientTTL is how long a registered but never approved client
	// is kept.
	unapprovedClientTTL = 24 * time.Hour
	// touchInterval limits how often last-used times are written.
	touchInterval = time.Minute
)

// Limits on what unauthenticated callers can make the daemon hold.
const (
	maxUnapprovedClients = 32
	maxPending           = 32
	maxAuthCodes         = 32
	maxCodeAttempts      = 5
)

// Store persists clients and grants.
type Store interface {
	InsertMCPClient(ctx context.Context, c domain.MCPClient) error
	GetMCPClient(ctx context.Context, id string) (domain.MCPClient, error)
	CountUnapprovedMCPClients(ctx context.Context) (int64, error)
	PruneMCPOAuth(ctx context.Context, now, before time.Time) error
	InsertMCPGrant(ctx context.Context, g domain.MCPGrant) error
	MCPGrantByAccessHash(ctx context.Context, hash string) (domain.MCPGrant, error)
	MCPGrantByRefreshHash(ctx context.Context, hash string) (domain.MCPGrant, error)
	MCPGrantIDByPreviousRefreshHash(ctx context.Context, hash string) (string, error)
	RotateMCPGrant(ctx context.Context, g domain.MCPGrant, oldRefreshHash string) error
	TouchMCPGrant(ctx context.Context, id string, at time.Time) error
	ListMCPGrants(ctx context.Context) ([]domain.MCPGrant, error)
	DeleteMCPGrant(ctx context.Context, id string) error
}

// Caller is the approved app behind an MCP request.
type Caller struct {
	GrantID string
	App     string
	Scope   domain.MCPScope
}

type callerKey struct{}

// WithCaller returns ctx carrying the MCP caller.
func WithCaller(ctx context.Context, c Caller) context.Context {
	return context.WithValue(ctx, callerKey{}, c)
}

// CallerFrom returns the MCP caller on ctx.
func CallerFrom(ctx context.Context) (Caller, bool) {
	c, ok := ctx.Value(callerKey{}).(Caller)
	return c, ok
}

// App is an approved MCP app as Settings and the CLI show it.
type App struct {
	ID         string
	Name       string
	Scope      domain.MCPScope
	CreatedAt  time.Time
	LastUsedAt time.Time
}

// Options configures a Service.
type Options struct {
	// Now is the clock; nil is the wall clock.
	Now func() time.Time
	Log *slog.Logger
}

// Service is the OAuth server and bearer check.
type Service struct {
	store   Store
	now     func() time.Time
	log     *slog.Logger
	pairing *mobilebridge.PairingCodes

	mu      sync.Mutex
	pending map[string]*pendingAuth // approval page id -> request
	codes   map[string]authCode     // hash of authorization code -> grant to issue
}

// New returns a Service backed by store.
func New(store Store, opts Options) *Service {
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	log := opts.Log
	if log == nil {
		log = slog.Default()
	}
	return &Service{
		store: store,
		now:   now,
		log:   log,
		// A separate set from mobile pairing, so neither kind of code can
		// approve the other kind of access.
		pairing: mobilebridge.NewPairingCodes(now),
		pending: map[string]*pendingAuth{},
		codes:   map[string]authCode{},
	}
}

// IssuePairingCode returns a one-time code that approves one MCP app.
func (s *Service) IssuePairingCode() (string, time.Time, error) {
	return s.pairing.Issue()
}

// ListApps returns the approved apps, oldest first.
func (s *Service) ListApps(ctx context.Context) ([]App, error) {
	now := s.now()
	if err := s.store.PruneMCPOAuth(ctx, now, now.Add(-unapprovedClientTTL)); err != nil {
		return nil, err
	}
	grants, err := s.store.ListMCPGrants(ctx)
	if err != nil {
		return nil, err
	}
	apps := make([]App, 0, len(grants))
	for _, g := range grants {
		apps = append(apps, App{ID: g.ID, Name: g.ClientName, Scope: g.Scope, CreatedAt: g.CreatedAt, LastUsedAt: g.LastUsedAt})
	}
	return apps, nil
}

// ErrAppNotFound reports revoking an app that is not approved.
var ErrAppNotFound = errors.New("mcp app not found")

// RevokeApp removes an app's access; its next request gets 401.
func (s *Service) RevokeApp(ctx context.Context, id string) error {
	err := s.store.DeleteMCPGrant(ctx, id)
	if errors.Is(err, domain.ErrMCPGrantNotFound) {
		return ErrAppNotFound
	}
	if err == nil {
		s.log.Info("mcp app revoked", "grant", id)
	}
	return err
}

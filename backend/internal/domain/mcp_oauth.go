package domain

import (
	"errors"
	"time"
)

// MCPScope is the access an approved MCP app holds (ADR 0007).
type MCPScope string

const (
	// MCPScopeRead allows tools that only look: projects, sessions, history,
	// reviews and events.
	MCPScopeRead MCPScope = "read"
	// MCPScopeFull also allows tools that act: spawn, send, interrupt, kill,
	// restore and asking an orchestrator.
	MCPScopeFull MCPScope = "full"
)

// Valid reports whether s is a known scope.
func (s MCPScope) Valid() bool { return s == MCPScopeRead || s == MCPScopeFull }

// Allows reports whether a holder of s may use a tool that needs need.
func (s MCPScope) Allows(need MCPScope) bool {
	return s == MCPScopeFull || (s == MCPScopeRead && need == MCPScopeRead)
}

// MCPClient is an app that registered with the daemon's MCP OAuth server.
type MCPClient struct {
	ID           string
	Name         string
	RedirectURIs []string
	CreatedAt    time.Time
}

// MCPGrant is one approval of one MCP client. Only token hashes are kept.
type MCPGrant struct {
	ID               string
	ClientID         string
	ClientName       string
	Scope            MCPScope
	Resource         string
	AccessTokenHash  string
	AccessExpiresAt  time.Time
	RefreshTokenHash string
	RefreshExpiresAt time.Time
	CreatedAt        time.Time
	LastUsedAt       time.Time
}

var (
	// ErrMCPClientNotFound reports an unknown MCP OAuth client id.
	ErrMCPClientNotFound = errors.New("mcp client not found")
	// ErrMCPGrantNotFound reports an unknown or revoked MCP grant or token.
	ErrMCPGrantNotFound = errors.New("mcp grant not found")
)

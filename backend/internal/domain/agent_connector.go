package domain

import "time"

// AgentConnectorStatus is how an agent's CLI last found one connector.
type AgentConnectorStatus string

const (
	// AgentConnectorConnected means the connector answered and its tools load.
	AgentConnectorConnected AgentConnectorStatus = "connected"
	// AgentConnectorNeedsAuth means the connector is added but its own sign-in
	// (for example Google's) is missing or expired, on the provider's site.
	AgentConnectorNeedsAuth AgentConnectorStatus = "needs_auth"
	// AgentConnectorFailed means the connector could not be reached.
	AgentConnectorFailed AgentConnectorStatus = "failed"
	// AgentConnectorUnknown means the CLI reported a state AO does not recognize.
	AgentConnectorUnknown AgentConnectorStatus = "unknown"
	// AgentConnectorAvailable means the provider offers the connector but the
	// account has not connected it yet (a suggested ChatGPT app).
	AgentConnectorAvailable AgentConnectorStatus = "available"
	// AgentConnectorDisabled means the account connected it but the CLI's own
	// configuration turns it off, so sessions do not load it.
	AgentConnectorDisabled AgentConnectorStatus = "disabled"
)

// AgentConnector is one connector an account's own provider account carries,
// such as a claude.ai connector or a ChatGPT app (Gmail, Google Drive).
type AgentConnector struct {
	Name   string
	Status AgentConnectorStatus
	// ConnectURL is the provider page that connects or manages this one
	// connector, when the provider names one (Codex: its ChatGPT app page).
	ConnectURL string
}

// AgentMCPServer is one MCP server an account's CLI loads from its own
// configuration, apart from the provider account's connectors.
type AgentMCPServer struct {
	Name   string
	Status AgentConnectorStatus
	Tools  int
}

// AgentConnectorSet is what one read of an account's connectors finds.
type AgentConnectorSet struct {
	// Connectors are the provider account's connectors (claude.ai connectors,
	// connected ChatGPT apps).
	Connectors []AgentConnector
	// Suggested are the provider's own connectors the account has not
	// connected yet.
	Suggested []AgentConnector
	// MCPServers are the servers the CLI's configuration adds.
	MCPServers []AgentMCPServer
}

// AgentConnectorsUnavailable says why an account cannot load connectors at
// all, so no list is read for it.
type AgentConnectorsUnavailable string

const (
	// AgentConnectorsSetupToken means a `claude setup-token` token signs the
	// account in; it is limited to inference and cannot load claude.ai
	// connectors (#9101).
	AgentConnectorsSetupToken AgentConnectorsUnavailable = "setup_token"
	// AgentConnectorsAPIKey means an API key signs the account in, which has no
	// provider account behind it.
	AgentConnectorsAPIKey AgentConnectorsUnavailable = "api_key"
	// AgentConnectorsUnsupported means the account's provider has no connectors.
	AgentConnectorsUnsupported AgentConnectorsUnavailable = "unsupported"
)

// AgentConnectorsReading is the last connector list read for one account.
// Unavailable set means no list was read; Error set means the read failed.
type AgentConnectorsReading struct {
	AccountID   string
	Unavailable AgentConnectorsUnavailable
	Connectors  []AgentConnector
	Suggested   []AgentConnector
	MCPServers  []AgentMCPServer
	Error       string
	CheckedAt   time.Time
}

package ports

import (
	"context"
	"errors"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Safe account-protocol failures cross the adapter/service boundary without
// retaining raw provider messages, which may contain request or account details.
var (
	ErrCodexOAuthTokenRevoked           = errors.New("codex oauth token revoked")
	ErrCodexCapacityRequestRejected     = errors.New("codex capacity request rejected")
	ErrCodexCapacityProviderUnavailable = errors.New("codex capacity provider unavailable")
	ErrCodexAccountLogoutUnsupported    = errors.New("codex account logout unsupported")
)

// CodexAccountContext selects the isolated Codex home used by one structured
// account client. AO-owned homes always force Codex's file credential store.
type CodexAccountContext struct {
	Home    string
	Managed bool
}

// CodexAccountObservation is the safe subset of account/read retained by AO.
type CodexAccountObservation struct {
	Authentication domain.AgentAuthenticationState
	Method         domain.CodexAuthMethod
	Email          *string
	WorkspaceID    string
	WorkspaceName  string
}

// CodexCapacityObservation is normalized provider data before cache freshness
// and safe display reasons are applied by the daemon-owned coordinator.
type CodexCapacityObservation struct {
	Plan              *string
	Overall           *domain.CodexCapacityBucket
	AdditionalBuckets []domain.CodexCapacityBucket
	ResetCredits      *domain.CodexResetCreditsSummary
	ObservedAt        time.Time
	Partial           bool
	// AutoResumeResetsAt retains a safe rolling deadline before display
	// normalization discards quota-kind and completeness information.
	AutoResumeResetsAt *time.Time `json:"-"`
	// DroppedBucket is set when a reported bucket failed normalization or
	// disagreed with the overall bucket that has the same limit id.
	DroppedBucket bool `json:"-"`
}

// CodexUsageObservation is the deliberately small, display-safe subset of
// account/usage/read retained in daemon memory.
type CodexUsageObservation struct {
	LatestDayTokens           *int64
	LatestDayStartDate        *string
	LifetimeTokens            *int64
	PeakDailyTokens           *int64
	LongestRunningTurnSeconds *int64
	CurrentStreakDays         *int64
	LongestStreakDays         *int64
	ObservedAt                time.Time
}

// CodexAccountEventKind identifies a display-safe app-server account notification.
type CodexAccountEventKind string

const (
	// CodexAccountEventUpdated is emitted when the active Codex account changes.
	CodexAccountEventUpdated CodexAccountEventKind = "account_updated"
	// CodexAccountEventCapacityUpdated is a sparse provider rate-limit update.
	CodexAccountEventCapacityUpdated CodexAccountEventKind = "capacity_updated"
)

// CodexAccountEvent is a normalized account notification. Error details are
// intentionally reduced to a boolean so provider output cannot leak to logs or
// API responses.
type CodexAccountEvent struct {
	Kind     CodexAccountEventKind
	Success  bool
	Failed   bool
	Capacity *CodexCapacityObservation
}

// CodexAccountClient owns one app-server process for one account credential home.
type CodexAccountClient interface {
	Read(ctx context.Context, refreshToken bool) (CodexAccountObservation, error)
	Logout(ctx context.Context) error
	ReadCapacity(ctx context.Context) (CodexCapacityObservation, error)
	ReadUsage(ctx context.Context) (CodexUsageObservation, error)
	ConsumeResetCredit(ctx context.Context, idempotencyKey string) (domain.CodexResetCreditOutcome, error)
	Events() <-chan CodexAccountEvent
	Close() error
}

// CodexAccountClientFactory opens structured account clients and detects the
// installed protocol surface without exposing transport details to services.
type CodexAccountClientFactory interface {
	Open(ctx context.Context, account CodexAccountContext) (CodexAccountClient, error)
	Capabilities(ctx context.Context) domain.CodexAccountCapabilities
}

// CodexApp is one ChatGPT app Codex's app-server lists for an account. The
// list is ChatGPT's whole app directory; Accessible marks the apps the
// account has connected.
type CodexApp struct {
	ID         string
	Name       string
	InstallURL string // the app's ChatGPT page, https://chatgpt.com/... only
	Accessible bool
	Enabled    bool // false when config.toml turns the app off
	// OpenAICatalog marks OpenAI's own apps (Gmail, Google Drive, ...), as
	// opposed to the third-party directory.
	OpenAICatalog bool
}

// CodexMCPAuth is how an MCP server Codex loads authenticates.
type CodexMCPAuth string

// CodexMCPAuthNotLoggedIn means the server needs a sign-in it does not have;
// the other values (unsupported, bearerToken, oAuth) need nothing more.
const CodexMCPAuthNotLoggedIn CodexMCPAuth = "notLoggedIn"

// CodexMCPServer is one MCP server Codex loads for an account.
type CodexMCPServer struct {
	Name  string
	Auth  CodexMCPAuth
	Tools int
}

// CodexConnectorReader lists an account's ChatGPT apps and MCP servers. It is
// optional on a CodexAccountClient so clients without it need not stub it.
type CodexConnectorReader interface {
	ListApps(ctx context.Context) ([]CodexApp, error)
	ListMCPServers(ctx context.Context) ([]CodexMCPServer, error)
}
